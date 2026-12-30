import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isValidTraceSha256, readTraceBlobAsync } from './cas-ro.ts';
import { forEachChunk, sqlPlaceholders } from './db.ts';
import { safeParseJson } from './json.ts';
import {
  contextSections, TRACE_TEXT_REF, type ContextSizes, type TraceAnnotation, type TraceSummary, type TurnContextManifest,
} from './turn-context.ts';

export const DEFAULT_TRACE_TURN_LIMIT = 100;
export const MAX_TRACE_TURN_LIMIT = 500;
export const DEFAULT_RECENT_TRACE_ACTOR_LIMIT = 50;
export const MAX_RECENT_TRACE_ACTOR_LIMIT = 200;
const MAX_DELEGATED_ACTORS_PER_PARENT = 32;
const SQL_IN_CHUNK_SIZE = 200;
const TERMINAL_ACTOR_STATUS_SET = new Set(['exited', 'closed', 'killed']);

export interface TraceFilter {
  actorId?: string;
  messageId?: string;
  turnId?: string;
  issueId?: string;
  published?: boolean;
  handoffOnly?: boolean;
  annotatedOnly?: boolean;
  limit?: number;
  cursor?: string;
}

export interface TraceTurnHeader extends TraceSummary {
  actorId: string;
  messageId: string;
  turnId: string;
  createdAt: number;
  status: string;
  sizes: ContextSizes;
  annotationCount: number;
  contextManifestCasSha256: string;
  /** SQL-only labels used by the timeline. They are intentionally available
   * without hydrating the CAS manifest. */
  headline: string;
  preview: string;
  triggerPreview: string;
  requestKinds: string[];
  delegatedActors: TraceDelegatedActor[];
  /** Set when the timeline row survives but its diagnostic CAS details were reclaimed. */
  detailsReclaimed?: boolean;
}
export interface TraceDelegatedActor {
  id: string;
  name: string;
  status: string;
  parentId: string | null;
  issueIds: string[];
}
export interface TraceTurn extends TraceTurnHeader {
  manifest: TurnContextManifest;
  annotations: TraceAnnotation[];
}
export interface TraceTurnPage {
  turns: TraceTurnHeader[];
  hasMore: boolean;
  nextCursor: string | null;
}

const EMPTY_SIZES: ContextSizes = {
  system: { chars: 0, estimatedTokens: 0 },
  memory: { chars: 0, estimatedTokens: 0 },
  handoff: { chars: 0, estimatedTokens: 0 },
  world: { chars: 0, estimatedTokens: 0 },
  embed: { chars: 0, estimatedTokens: 0 },
  history: { chars: 0, estimatedTokens: 0 },
};

function parseTraceCursor(cursor?: string): { createdAt: number; rowid: number } | null {
  if (!cursor) return null;
  const m = /^(\d+):(\d+)$/.exec(cursor.trim());
  if (!m) return null;
  const createdAt = Number(m[1]);
  const rowid = Number(m[2]);
  if (!Number.isSafeInteger(createdAt) || !Number.isSafeInteger(rowid)) return null;
  return { createdAt, rowid };
}

function clampTraceLimit(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_TRACE_TURN_LIMIT;
  return Math.max(1, Math.min(MAX_TRACE_TURN_LIMIT, Math.trunc(raw)));
}

export function listTraceAnnotations(db: DatabaseSync, filter: TraceFilter = {}): TraceAnnotation[] {
  const conditions: string[] = [];
  const args: string[] = [];
  for (const [column, id] of [
    ['actor_id', filter.actorId], ['message_id', filter.messageId], ['issue_id', filter.issueId],
  ] as const) {
    if (id) { conditions.push(`${column} = ?`); args.push(id); }
  }
  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  const rows = db.prepare(`SELECT * FROM trace_annotations ${where} ORDER BY created_at, id`).all(...args);
  return rows.map(row => ({
    id: String(row.id), actor_id: String(row.actor_id), message_id: String(row.message_id),
    issue_id: row.issue_id == null ? null : String(row.issue_id), section: row.section as TraceAnnotation['section'],
    severity: row.severity as TraceAnnotation['severity'], tag: String(row.tag), summary: String(row.summary),
    evidence_refs: safeParseJson<string[]>(row.evidence_refs as string, []),
    created_by: row.created_by as TraceAnnotation['created_by'], created_at: Number(row.created_at),
  }));
}

function batchLoadAnnotationCounts(db: DatabaseSync, messageIds: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  if (messageIds.length === 0) return counts;
  forEachChunk(messageIds, SQL_IN_CHUNK_SIZE, (chunk) => {
    const rows = db.prepare(
      `SELECT message_id, COUNT(*) AS cnt FROM trace_annotations WHERE message_id IN (${sqlPlaceholders(chunk.length)}) GROUP BY message_id`,
    ).all(...chunk) as Array<{ message_id: string; cnt: number }>;
    for (const row of rows) {
      counts.set(String(row.message_id), Number(row.cnt));
    }
  });
  return counts;
}

function cleanPreview(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text || text === '{}' || text === 'null' || text === 'undefined') return fallback;
  return text.slice(0, 240);
}

function clampRecentActorLimit(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_RECENT_TRACE_ACTOR_LIMIT;
  return Math.max(1, Math.min(MAX_RECENT_TRACE_ACTOR_LIMIT, Math.trunc(raw)));
}

function isActiveActorStatus(status: string): boolean {
  return !TERMINAL_ACTOR_STATUS_SET.has(status);
}

function batchLoadDelegatedActors(db: DatabaseSync, actorIds: readonly string[]): Map<string, TraceDelegatedActor[]> {
  const out = new Map<string, TraceDelegatedActor[]>();
  const uniqueIds = [...new Set(actorIds.filter(Boolean))];
  if (!uniqueIds.length) return out;
  const pageIdSet = new Set(uniqueIds);
  const addLink = (ownerId: string, actor: TraceDelegatedActor) => {
    let list = out.get(ownerId);
    if (!list) out.set(ownerId, list = []);
    if (!list.some((item) => item.id === actor.id)) list.push(actor);
  };
  const toDelegated = (row: {
    id: string; name: string; status: string; parent_id: string | null; issue_id: string | null;
  }): TraceDelegatedActor => ({
    id: String(row.id),
    name: String(row.name),
    status: String(row.status),
    parentId: row.parent_id == null ? null : String(row.parent_id),
    issueIds: row.issue_id ? [String(row.issue_id)] : [],
  });
  // Always load every actor referenced directly on the current page.
  forEachChunk(uniqueIds, SQL_IN_CHUNK_SIZE, (chunk) => {
    const rows = db.prepare(`SELECT id,name,status,parent_id,issue_id FROM actors
      WHERE id IN (${sqlPlaceholders(chunk.length)})`).all(...chunk) as Array<{
      id: string; name: string; status: string; parent_id: string | null; issue_id: string | null;
    }>;
    for (const row of rows) {
      const actor = toDelegated(row);
      const ownerId = actor.parentId && pageIdSet.has(actor.parentId) ? actor.parentId : actor.id;
      addLink(ownerId, actor);
    }
  });
  // Bound child expansion per parent so root turns never embed thousands of exited historical workers.
  const activeChildrenStmt = db.prepare(`SELECT id,name,status,parent_id,issue_id FROM actors
    WHERE parent_id = ? AND status NOT IN ('exited','closed','killed')
    ORDER BY updated_at DESC, id LIMIT ?`);
  const recentChildrenStmt = db.prepare(`SELECT id,name,status,parent_id,issue_id FROM actors
    WHERE parent_id = ?
    ORDER BY updated_at DESC, id LIMIT ?`);
  for (const parentId of uniqueIds) {
    const activeRows = activeChildrenStmt.all(parentId, MAX_DELEGATED_ACTORS_PER_PARENT) as Array<{
      id: string; name: string; status: string; parent_id: string | null; issue_id: string | null;
    }>;
    let addedChildren = 0;
    for (const row of activeRows) {
      addLink(parentId, toDelegated(row));
      addedChildren += 1;
    }
    if (addedChildren < MAX_DELEGATED_ACTORS_PER_PARENT) {
      const recentRows = recentChildrenStmt.all(parentId, MAX_DELEGATED_ACTORS_PER_PARENT) as Array<{
        id: string; name: string; status: string; parent_id: string | null; issue_id: string | null;
      }>;
      for (const row of recentRows) {
        const list = out.get(parentId);
        if (list && list.length >= MAX_DELEGATED_ACTORS_PER_PARENT) break;
        addLink(parentId, toDelegated(row));
      }
    }
  }
  return out;
}

const TRACE_TURN_SELECT_COLUMNS = `m.rowid AS rowId, m.id AS messageId, m.actor_id AS actorId, COALESCE(m.turn_id,m.id) AS turnId,
      m.created_at AS createdAt, COALESCE(a.status,'archived') AS status,
      m.summary AS messageSummary, m.kind AS messageKind,
      json_extract(m.meta,'$.contextManifestCasSha256') AS contextManifestCasSha256,
      json_extract(m.meta,'$.detailsReclaimed') AS detailsReclaimed,
      json_extract(m.meta,'$.contextSummary') AS summary, json_extract(m.meta,'$.contextSizes') AS sizes,
      json_extract(m.meta,'$.contextSummary.headline') AS summaryHeadline,
      COALESCE(json_extract(m.meta,'$.triggerPreview'), json_extract(m.meta,'$.contextSummary.triggerPreview')) AS triggerPreview,
      json_extract(m.meta,'$.requestKinds') AS requestKinds`;

export function buildTraceTurnsQuery(filter: TraceFilter = {}): {
  sql: string;
  args: Array<string | number>;
  limit: number;
} {
  const conditions = [
    `m.role = 'assistant' AND instr(m.meta, '"contextManifestCasSha256"') > 0
      AND json_valid(m.meta) AND json_type(m.meta, '$.contextManifestCasSha256') = 'text'`,
    `(json_extract(m.meta, '$.detailsReclaimed') = 1 OR EXISTS (
      SELECT 1 FROM trace_context_refs r WHERE r.message_id=m.id
        AND r.sha256=json_extract(m.meta,'$.contextManifestCasSha256')
    ))`,
  ];
  const args: Array<string | number> = [];
  const normalizeTraceFilterId = (raw: string): string => {
    const trimmed = raw.trim();
    return trimmed.startsWith('msg-trace:') ? trimmed.slice('msg-trace:'.length).trim() : trimmed;
  };
  if (filter.actorId) { conditions.push('m.actor_id = ?'); args.push(filter.actorId); }
  if (filter.messageId) {
    const messageId = normalizeTraceFilterId(filter.messageId);
    conditions.push('m.id = ?');
    args.push(messageId);
  }
  if (filter.turnId) {
    const turnId = normalizeTraceFilterId(filter.turnId);
    conditions.push('(m.turn_id = ? OR m.id = ?)');
    args.push(turnId, turnId);
  }
  if (filter.handoffOnly) {
    conditions.push(`json_extract(m.meta,'$.contextSummary.hasHandoff') = 1`);
  }
  if (filter.annotatedOnly) {
    conditions.push(`EXISTS (SELECT 1 FROM trace_annotations t WHERE t.message_id = m.id)`);
  }
  // Publish completed work, including successful children which have exited.
  // Only explicit lifecycle flags can remove a branch.
  if (filter.published) {
    conditions.push(`a.status <> 'killed' AND m.kind IN ('assistant','delegate')
      AND json_extract(m.meta,'$.failed') IS NOT 1 AND json_extract(m.meta,'$.aborted') IS NOT 1
      AND json_extract(m.meta,'$.staleContextConflict') IS NOT 1`);
  }
  const cursor = parseTraceCursor(filter.cursor);
  if (cursor) {
    conditions.push('(m.created_at, m.rowid) < (?, ?)');
    args.push(cursor.createdAt, cursor.rowid);
  }
  const limit = clampTraceLimit(filter.limit);
  const fetchLimit = limit + 1;

  if (filter.issueId && !filter.messageId) {
    // Partition issue matches into primary-issue index seeks + narrow multi-issue scan,
    // pushing ORDER BY + LIMIT into each branch so SQLite never scans all traced history.
    const branchFrom = filter.published
      ? 'FROM messages_meta m LEFT JOIN actors a ON m.actor_id=a.id'
      : 'FROM messages_meta m';
    const sharedWhere = conditions.join(' AND ');
    const sql = `WITH cand AS (
      SELECT rid, cat FROM (
        SELECT m.rowid AS rid, m.created_at AS cat ${branchFrom}
        WHERE ${sharedWhere}
          AND json_type(m.meta, '$.contextSummary.issueIds[0]') = 'text'
          AND json_extract(m.meta, '$.contextSummary.issueIds[0]') = ?
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?
      )
      UNION ALL
      SELECT rid, cat FROM (
        SELECT m.rowid AS rid, m.created_at AS cat ${branchFrom}
        WHERE ${sharedWhere}
          AND json_type(m.meta, '$.contextSummary.issueIds') = 'array'
          AND json_array_length(m.meta, '$.contextSummary.issueIds') > 1
          AND json_extract(m.meta, '$.contextSummary.issueIds[0]') IS NOT ?
          AND EXISTS (SELECT 1 FROM json_each(m.meta, '$.contextSummary.issueIds') j WHERE j.value = ?)
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?
      )
    )
    SELECT ${TRACE_TURN_SELECT_COLUMNS}
    FROM cand JOIN messages_meta m ON m.rowid = cand.rid LEFT JOIN actors a ON m.actor_id=a.id
    ORDER BY cand.cat DESC, cand.rid DESC LIMIT ?`;
    return {
      sql,
      args: [
        ...args, filter.issueId, fetchLimit,
        ...args, filter.issueId, filter.issueId, fetchLimit,
        fetchLimit,
      ],
      limit,
    };
  }

  if (filter.issueId) {
    conditions.push(`EXISTS (SELECT 1 FROM json_each(m.meta,'$.contextSummary.issueIds') j WHERE j.value=?)`);
    args.push(filter.issueId);
  }
  const sql = `SELECT ${TRACE_TURN_SELECT_COLUMNS}
    FROM messages_meta m LEFT JOIN actors a ON m.actor_id=a.id
    WHERE ${conditions.join(' AND ')} ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`;
  return { sql, args: [...args, fetchLimit], limit };
}

// This predicate also selects the partial index. No history/step bodies or CAS
// data are loaded for the timeline. Rows remain visible after their detail blob
// is reclaimed so the retained summary can report that state explicitly.
export function listTraceTurnsPage(db: DatabaseSync, filter: TraceFilter = {}): TraceTurnPage {
  const { sql, args, limit } = buildTraceTurnsQuery(filter);
  const rawRows = db.prepare(sql).all(...args) as Array<{
    rowId: number;
    messageId: string;
    actorId: string;
    turnId: string;
    createdAt: number;
    status: string;
    messageSummary: string;
    messageKind: string;
    contextManifestCasSha256: string;
    detailsReclaimed: number;
    summary: string | null;
    sizes: string | null;
    summaryHeadline: string | null;
    triggerPreview: string | null;
    requestKinds: string | null;
  }>;
  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const lastRow = pageRows.at(-1);
  const nextCursor = hasMore && lastRow ? `${Number(lastRow.createdAt)}:${Number(lastRow.rowId)}` : null;
  const counts = batchLoadAnnotationCounts(db, pageRows.map((row) => String(row.messageId)));
  const delegated = batchLoadDelegatedActors(db, pageRows.map((row) => String(row.actorId)));
  const turns: TraceTurnHeader[] = pageRows.map(({ rowId: _rowId, summary, sizes, messageSummary, messageKind, summaryHeadline, triggerPreview, requestKinds, ...row }) => {
    const defaultSummary: TraceSummary = {
      mode: 'api',
      model: '',
      requestCount: 0,
      hasHandoff: false,
      issueIds: [],
      actorName: String(row.actorId),
      parentId: null,
    };
    const parsedSummaryValue = safeParseJson<TraceSummary>(typeof summary === 'string' ? summary : null, defaultSummary);
    const parsedSummary: TraceSummary =
      parsedSummaryValue && typeof parsedSummaryValue === 'object' && !Array.isArray(parsedSummaryValue)
        ? parsedSummaryValue
        : defaultSummary;
    const parsedSizesValue = safeParseJson<ContextSizes>(typeof sizes === 'string' ? sizes : null, EMPTY_SIZES);
    const parsedSizes: ContextSizes =
      parsedSizesValue && typeof parsedSizesValue === 'object' && !Array.isArray(parsedSizesValue)
        ? parsedSizesValue
        : EMPTY_SIZES;
    const parsedKindsValue = safeParseJson<unknown>(typeof requestKinds === 'string' ? requestKinds : null, parsedSummary.requestKinds ?? []);
    const parsedKinds = Array.isArray(parsedKindsValue)
      ? parsedKindsValue.filter((item): item is string => typeof item === 'string')
      : (parsedSummary.requestKinds ?? []);
    const fallbackKind = `${parsedSummary.mode || messageKind || 'request'}${parsedSummary.requestCount > 1 ? ` ×${parsedSummary.requestCount}` : ''}`;
    const preview = cleanPreview(triggerPreview, cleanPreview(parsedSummary.triggerPreview, cleanPreview(messageSummary, `${parsedSummary.actorName || row.actorId} 的一次模型请求`)));
    const headline = cleanPreview(summaryHeadline, cleanPreview(parsedSummary.headline, cleanPreview(messageSummary, preview)));
    const actorLinks = delegated.get(String(row.actorId)) ?? [];
    const messageId = String(row.messageId);
    return {
      ...parsedSummary,
      actorId: String(row.actorId),
      messageId,
      turnId: String(row.turnId),
      createdAt: Number(row.createdAt),
      status: String(row.status),
      contextManifestCasSha256: String(row.contextManifestCasSha256),
      ...(isValidTraceSha256(String(row.contextManifestCasSha256)) && Number(row.detailsReclaimed) === 1
        ? { detailsReclaimed: true }
        : {}),
      sizes: parsedSizes,
      annotationCount: counts.get(messageId) ?? 0,
      headline,
      preview,
      triggerPreview: cleanPreview(triggerPreview, preview),
      requestKinds: parsedKinds.length ? parsedKinds : [fallbackKind],
      delegatedActors: actorLinks,
    };
  });
  return { turns, hasMore, nextCursor };
}

export function listTraceTurns(db: DatabaseSync, filter: TraceFilter = {}): TraceTurnHeader[] {
  return listTraceTurnsPage(db, filter).turns;
}

interface Totals {
  turnCount: number;
  requestCount: number;
  annotationCount: number;
  totalChars: number;
  estimatedTokens: number;
}

function totals(): Totals {
  return { turnCount: 0, requestCount: 0, annotationCount: 0, totalChars: 0, estimatedTokens: 0 };
}

export interface TraceActor extends Totals {
  id: string;
  name: string;
  parentId: string | null;
  status: string;
  issueIds: string[];
  updatedAt: number;
}

export interface TraceIssue extends Totals {
  id: string;
  title: string;
  status: string;
  updatedAt: number;
  actorIds: string[];
}

export interface TraceOverview extends Totals {
  actors: TraceActor[];
  issues: TraceIssue[];
}

export interface TraceOverviewOptions {
  includeRecent?: boolean;
  selectedActorId?: string;
  selectedIssueId?: string;
  recentActorLimit?: number;
}

type OverviewActorRow = {
  id: string;
  name: string;
  status: string;
  parent_id: string | null;
  issue_id: string | null;
  updated_at: number;
};

export function traceOverview(
  db: DatabaseSync,
  turns: TraceTurnHeader[],
  options: boolean | TraceOverviewOptions = false,
): TraceOverview {
  const opts: TraceOverviewOptions = typeof options === 'boolean' ? { includeRecent: options } : options;
  const includeRecent = Boolean(opts.includeRecent);
  const recentActorLimit = clampRecentActorLimit(opts.recentActorLimit);
  const actors = new Map<string, TraceActor>();
  const issues = new Map<string, TraceIssue>();
  const overview = totals();
  const counted = new Map<Totals, Set<string>>();
  function count(bucket: Totals, turn: TraceTurnHeader) {
    let ids = counted.get(bucket);
    if (!ids) counted.set(bucket, ids = new Set());
    ids.add(turn.turnId);
    bucket.turnCount = ids.size;
    bucket.requestCount += turn.requestCount;
    bucket.annotationCount += turn.annotationCount;
    for (const section of contextSections) {
      bucket.totalChars += turn.sizes[section].chars;
      bucket.estimatedTokens += turn.sizes[section].estimatedTokens;
    }
  }
  const addIssue = (id: string, title: string, status: string, updatedAt: number): TraceIssue => {
    const existing = issues.get(id);
    if (existing) return existing;
    const issue = { id, title, status, updatedAt, actorIds: [], ...totals() };
    issues.set(id, issue);
    return issue;
  };
  const addActorRow = (row: OverviewActorRow): TraceActor => {
    const id = String(row.id);
    const existing = actors.get(id);
    if (existing) return existing;
    const actor: TraceActor = {
      id,
      name: String(row.name),
      status: String(row.status),
      parentId: row.parent_id == null ? null : String(row.parent_id),
      issueIds: row.issue_id ? [String(row.issue_id)] : [],
      updatedAt: Number(row.updated_at),
      ...totals(),
    };
    actors.set(actor.id, actor);
    if (row.issue_id) {
      const issue = issues.get(String(row.issue_id));
      if (issue && !issue.actorIds.includes(actor.id)) issue.actorIds.push(actor.id);
    }
    return actor;
  };
  if (includeRecent) {
    const recent = db.prepare(`SELECT id,title,status,updated_at FROM issues WHERE status IN ('todo','doing')
      OR id IN (SELECT id FROM issues ORDER BY updated_at DESC LIMIT 30)`).all();
    for (const row of recent) addIssue(String(row.id), String(row.title), String(row.status), Number(row.updated_at));
    if (opts.selectedIssueId && !issues.has(opts.selectedIssueId)) {
      const selectedIssue = db.prepare(`SELECT id,title,status,updated_at FROM issues WHERE id = ?`).get(opts.selectedIssueId) as {
        id: string; title: string; status: string; updated_at: number;
      } | undefined;
      if (selectedIssue) {
        addIssue(String(selectedIssue.id), String(selectedIssue.title), String(selectedIssue.status), Number(selectedIssue.updated_at));
      }
    }
    // Keep the live actor selector useful without loading thousands of exited historical workers:
    // include root + active actors, a bounded recent window, filter-scoped actors, and actors on the current page.
    const activeCap = Math.max(recentActorLimit * 4, MAX_RECENT_TRACE_ACTOR_LIMIT);
    const activeActorRows = db.prepare(`SELECT id,name,status,parent_id,issue_id,updated_at FROM actors
      WHERE kind = 'root' OR (kind = 'worker' AND status IN ('idle','running','held','waiting'))
      ORDER BY updated_at DESC, id LIMIT ?`).all(activeCap) as OverviewActorRow[];
    for (const row of activeActorRows) addActorRow(row);

    const recentActorRows = db.prepare(`SELECT id,name,status,parent_id,issue_id,updated_at FROM actors
      ORDER BY updated_at DESC, id LIMIT ?`).all(recentActorLimit) as OverviewActorRow[];
    for (const row of recentActorRows) addActorRow(row);

    if (opts.selectedIssueId) {
      const issueActorRows = db.prepare(`SELECT id,name,status,parent_id,issue_id,updated_at FROM actors
        WHERE issue_id = ? ORDER BY updated_at DESC, id LIMIT ?`).all(opts.selectedIssueId, recentActorLimit) as OverviewActorRow[];
      for (const row of issueActorRows) addActorRow(row);
    }

    const referencedActorIds = new Set<string>();
    if (opts.selectedActorId && !actors.has(opts.selectedActorId)) {
      referencedActorIds.add(opts.selectedActorId);
    }
    for (const turn of turns) {
      if (turn.actorId && !actors.has(turn.actorId)) referencedActorIds.add(turn.actorId);
      if (turn.parentId && !actors.has(turn.parentId)) referencedActorIds.add(turn.parentId);
    }
    if (referencedActorIds.size > 0) {
      const loadedParentIds = new Set<string>();
      forEachChunk([...referencedActorIds], SQL_IN_CHUNK_SIZE, (chunk) => {
        const rows = db.prepare(
          `SELECT id,name,status,parent_id,issue_id,updated_at FROM actors WHERE id IN (${sqlPlaceholders(chunk.length)})`,
        ).all(...chunk) as OverviewActorRow[];
        for (const row of rows) {
          addActorRow(row);
          if (row.parent_id && !actors.has(String(row.parent_id))) {
            loadedParentIds.add(String(row.parent_id));
          }
        }
      });
      if (loadedParentIds.size > 0) {
        forEachChunk([...loadedParentIds], SQL_IN_CHUNK_SIZE, (chunk) => {
          const rows = db.prepare(
            `SELECT id,name,status,parent_id,issue_id,updated_at FROM actors WHERE id IN (${sqlPlaceholders(chunk.length)})`,
          ).all(...chunk) as OverviewActorRow[];
          for (const row of rows) addActorRow(row);
        });
      }
    }
  }
  const missingIssueIds = new Set<string>();
  for (const turn of turns) {
    for (const id of turn.issueIds) {
      if (!issues.has(id)) missingIssueIds.add(id);
    }
  }
  if (missingIssueIds.size > 0) {
    forEachChunk([...missingIssueIds], SQL_IN_CHUNK_SIZE, (chunk) => {
      const rows = db.prepare(
        `SELECT id,title,status,updated_at FROM issues WHERE id IN (${sqlPlaceholders(chunk.length)})`,
      ).all(...chunk) as Array<{ id: string; title: string; status: string; updated_at: number }>;
      for (const row of rows) {
        addIssue(String(row.id), String(row.title), String(row.status), Number(row.updated_at));
      }
    });
  }
  for (const turn of turns) {
    count(overview, turn);
    let actor = actors.get(turn.actorId);
    if (!actor) {
      actor = { id: turn.actorId, name: turn.actorName, status: turn.status, parentId: turn.parentId,
        issueIds: [], updatedAt: turn.createdAt, ...totals() };
      actors.set(actor.id, actor);
    }
    count(actor, turn);
    for (const id of turn.issueIds) {
      let issue = issues.get(id);
      if (!issue) {
        issue = addIssue(id, id, 'archived', turn.createdAt);
      }
      count(issue, turn);
      if (!actor.issueIds.includes(id)) actor.issueIds.push(id);
      if (!issue.actorIds.includes(actor.id)) issue.actorIds.push(actor.id);
    }
  }
  const activeIssue = (issue: TraceIssue) => Number(issue.status === 'doing' || issue.status === 'todo');
  const activeActor = (actor: TraceActor) => Number(isActiveActorStatus(actor.status));
  return {
    ...overview,
    actors: [...actors.values()].sort(
      (a, b) => activeActor(b) - activeActor(a) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    ),
    issues: [...issues.values()].sort((a, b) => activeIssue(b) - activeIssue(a) || b.updatedAt - a.updatedAt),
  };
}

export class TraceUnavailableError extends Error {
  constructor() { super('Trace data missing or corrupt'); }
}

class TraceDetailsReclaimedError extends Error {
  constructor() { super('Trace details reclaimed by CAS quota'); }
}

type TraceManifestAnchor = { messageId: string; turnId: string; createdAt: number; manifest: TurnContextManifest };

/** Resolve the session's original CLI request before attaching inherited data
 * to a resume request. Session metadata gives us a direct indexed lookup, so a
 * long-running session does not lose its root after an arbitrary row window. */
async function findCliSessionAnchor(
  db: DatabaseSync,
  tracesDir: string,
  header: TraceTurnHeader,
): Promise<TraceManifestAnchor | null> {
  const sessionRow = db.prepare(`SELECT
      json_extract(meta,'$.agySessionId') AS agySessionId,
      json_extract(meta,'$.externalSessionId') AS externalSessionId,
      json_extract(meta,'$.conversationId') AS conversationId
    FROM messages_meta WHERE id = ?`).get(header.messageId) as {
      agySessionId?: unknown; externalSessionId?: unknown; conversationId?: unknown;
    } | undefined;
  const sessionIds = [...new Set([
    sessionRow?.agySessionId, sessionRow?.externalSessionId, sessionRow?.conversationId,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0))];
  const rows = sessionIds.length > 0
    ? db.prepare(`SELECT id, turn_id AS turnId, created_at AS createdAt,
        json_extract(meta,'$.contextManifestCasSha256') AS sha
      FROM messages_meta
      WHERE actor_id = ? AND role = 'assistant' AND created_at <= ? AND id <> ?
        AND instr(meta, '"contextManifestCasSha256"') > 0
        AND (
          json_extract(meta,'$.agySessionId') IN (${sessionIds.map(() => '?').join(',')}) OR
          json_extract(meta,'$.externalSessionId') IN (${sessionIds.map(() => '?').join(',')}) OR
          json_extract(meta,'$.conversationId') IN (${sessionIds.map(() => '?').join(',')})
        )
      ORDER BY created_at ASC, rowid ASC`).all(
        header.actorId, header.createdAt, header.messageId, ...sessionIds, ...sessionIds, ...sessionIds,
      ) as Array<{ id: string; turnId: string | null; createdAt: number; sha: string | null; }>
    : db.prepare(`SELECT id, turn_id AS turnId, created_at AS createdAt,
        json_extract(meta,'$.contextManifestCasSha256') AS sha
      FROM messages_meta
      WHERE actor_id = ? AND role = 'assistant' AND created_at <= ?
        AND id <> ? AND instr(meta, '"contextManifestCasSha256"') > 0
      ORDER BY created_at DESC, rowid DESC LIMIT 24`).all(header.actorId, header.createdAt, header.messageId) as Array<{
        id: string; turnId: string | null; createdAt: number; sha: string | null;
      }>;
  for (const row of rows) {
    if (!isValidTraceSha256(String(row.sha ?? ''))) continue;
    try {
      const refs = db.prepare('SELECT sha256 FROM trace_context_refs WHERE message_id=?').all(String(row.id));
      const allowed = new Set(refs.map((ref) => String(ref.sha256)));
      if (!allowed.has(String(row.sha))) continue;
      const read = async (sha: string): Promise<string> => {
        if (!isValidTraceSha256(sha) || !allowed.has(sha)) throw new TraceUnavailableError();
        const body = await readTraceBlobAsync(tracesDir, sha);
        if (!body || createHash('sha256').update(body).digest('hex') !== sha) throw new TraceUnavailableError();
        return body.toString('utf8');
      };
      const raw = await read(String(row.sha));
      const text = new Map<string, string>();
      for (const sha of allowed) {
        if (sha === row.sha) continue;
        try { text.set(sha, await read(sha)); } catch { /* candidate may be reclaimed */ }
      }
      const manifest = JSON.parse(raw, (_key, value) => {
        if (typeof value !== 'string' || !value.startsWith(TRACE_TEXT_REF)) return value;
        return value.slice(TRACE_TEXT_REF.length).split('.').map((id) => text.get(id) ?? '').join('');
      }) as TurnContextManifest;
      const request = manifest?.requests?.find((item) => item.mode === 'cli' && item.kind === 'main' &&
        (Boolean(item.systemPrompt) || Boolean(item.memories?.block)));
      if (request) return {
        messageId: String(row.id), turnId: String(row.turnId ?? row.id), createdAt: Number(row.createdAt), manifest,
      };
    } catch {
      // A single reclaimed or malformed historical row must not hide later
      // valid anchors or make the trace endpoint fail.
    }
  }
  return null;
}

function estimateTraceTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

function attachInheritedPrefix(
  manifest: TurnContextManifest,
  anchor: TraceManifestAnchor,
): TurnContextManifest {
  const anchorRequest = anchor.manifest.requests.find((item) => item.mode === 'cli' && item.kind === 'main' &&
    (Boolean(item.systemPrompt) || Boolean(item.memories?.block)));
  if (!anchorRequest) return manifest;
  return {
    ...manifest,
    requests: manifest.requests.map((request) => {
      if (request.mode !== 'cli' || request.kind !== 'resume') return request;
      const missingSystem = !request.systemPrompt;
      const missingMemory = !request.memories?.block && request.memories?.included.length === 0;
      if (!missingSystem && !missingMemory) return request;
      const anchorSystemPrompt = anchorRequest.systemPrompt ?? '';
      const anchorMemoryBlock = anchorRequest.memories?.block ?? '';
      // Match TurnTrace.measureContext on Anchor Turn 1: subtract `<memory>`
      // from `systemPrompt` so memory bytes are never counted twice.
      const inheritedSystemText = missingSystem
        ? (anchorMemoryBlock ? anchorSystemPrompt.replace(anchorMemoryBlock, '') : anchorSystemPrompt)
        : '';
      const inheritedMemoryText = missingMemory ? anchorMemoryBlock : '';
      return {
        ...request,
        ...(missingSystem && anchorRequest.systemPrompt ? { inheritedSystemPrompt: anchorRequest.systemPrompt } : {}),
        ...(missingMemory && anchorRequest.memories ? { inheritedMemories: anchorRequest.memories } : {}),
        inheritedSizes: {
          system: { chars: inheritedSystemText.length, estimatedTokens: estimateTraceTokens(inheritedSystemText) },
          memory: { chars: inheritedMemoryText.length, estimatedTokens: estimateTraceTokens(inheritedMemoryText) },
        },
        inheritedFrom: {
          messageId: anchor.messageId, turnId: anchor.turnId, createdAt: anchor.createdAt,
        },
      };
    }),
  };
}

/** Verify membership and content before decoding. References are one level
 * deep, so even a tool returning a literal marker cannot read a second blob. */
export async function readTraceTurn(db: DatabaseSync, tracesDir: string, header: TraceTurnHeader): Promise<TraceTurn> {
  const annotations = listTraceAnnotations(db, { messageId: header.messageId });
  const reclaimed = (): TraceTurn => ({
    ...header,
    detailsReclaimed: true,
    manifest: { version: 1, requests: [] },
    annotations,
  });
  if (header.detailsReclaimed) return reclaimed();
  const refs = db.prepare('SELECT sha256 FROM trace_context_refs WHERE message_id=?').all(header.messageId);
  // The timeline and detail reads can straddle a committed quota sweep.
  if (!refs.length && db.prepare(`SELECT 1 FROM messages_meta WHERE id = ? AND json_valid(meta)
      AND json_extract(meta, '$.detailsReclaimed') = 1
      AND json_extract(meta, '$.contextManifestCasSha256') = ?`).get(header.messageId, header.contextManifestCasSha256)) {
    return reclaimed();
  }
  const allowed = new Set(refs.map(r => r.sha256));
  async function load(sha: string): Promise<string> {
    if (!isValidTraceSha256(sha) || !allowed.has(sha)) throw new TraceUnavailableError();
    let body: Buffer | undefined;
    try {
      body = await readTraceBlobAsync(tracesDir, sha);
    } catch {
      // A present but unreadable or malformed blob is corruption.  Only an
      // absent file is a quota-reclamation signal.
      throw new TraceUnavailableError();
    }
    if (body === undefined) throw new TraceDetailsReclaimedError();
    if (createHash('sha256').update(body).digest('hex') !== sha) throw new TraceUnavailableError();
    return body.toString('utf8');
  }
  try {
    const raw = await load(header.contextManifestCasSha256);
    const text = new Map<string, string>();
    const ids = [...allowed].filter((id): id is string => typeof id === 'string' && id !== header.contextManifestCasSha256);
    for (let i = 0; i < ids.length; i += 8) {
      await Promise.all(ids.slice(i, i + 8).map(async id => text.set(id, await load(id))));
    }
    let manifest: TurnContextManifest;
    try {
      manifest = JSON.parse(raw, (_key, v) => {
        if (typeof v !== 'string' || !v.startsWith(TRACE_TEXT_REF)) return v;
        return v.slice(TRACE_TEXT_REF.length).split('.').map(id => {
          if (!text.has(id)) throw new TraceUnavailableError();
          return text.get(id);
        }).join('');
      }) as TurnContextManifest;
    } catch (error) {
      if (error instanceof TraceUnavailableError) throw error;
      throw new TraceUnavailableError();
    }
    if (manifest?.version !== 1 || !Array.isArray(manifest.requests)) throw new TraceUnavailableError();
    const needsAnchor = manifest.requests.some((request) => request.mode === 'cli' && request.kind === 'resume' &&
      (!request.systemPrompt || (!request.memories?.block && request.memories?.included.length === 0)));
    if (needsAnchor) {
      const anchor = await findCliSessionAnchor(db, tracesDir, header);
      if (anchor) manifest = attachInheritedPrefix(manifest, anchor);
    }
    return { ...header, manifest, annotations };
  } catch (error) {
    if (!(error instanceof TraceDetailsReclaimedError)) throw error;
    // A retained assistant summary is still useful after the diagnostic CAS
    // detail has been reclaimed by the byte quota. Keep the timeline row and
    // expose an explicit marker instead of failing the whole trace view.
    return reclaimed();
  }
}
