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
const SQL_IN_CHUNK_SIZE = 200;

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
  /** Set when the timeline row survives but its diagnostic CAS details were reclaimed. */
  detailsReclaimed?: boolean;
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

// This predicate also selects the partial index. No history/step bodies or CAS
// data are loaded for the timeline. Rows remain visible after their detail blob
// is reclaimed so the retained summary can report that state explicitly.
export function listTraceTurnsPage(db: DatabaseSync, filter: TraceFilter = {}): TraceTurnPage {
  const conditions = [
    `m.role = 'assistant' AND instr(m.meta, '"contextManifestCasSha256"') > 0
      AND json_valid(m.meta) AND json_type(m.meta, '$.contextManifestCasSha256') = 'text'`,
    `(json_extract(m.meta, '$.detailsReclaimed') = 1 OR EXISTS (
      SELECT 1 FROM trace_context_refs r WHERE r.message_id=m.id
        AND r.sha256=json_extract(m.meta,'$.contextManifestCasSha256')
    ))`,
  ];
  const args: Array<string | number> = [];
  if (filter.actorId) { conditions.push('m.actor_id = ?'); args.push(filter.actorId); }
  if (filter.messageId) { conditions.push('m.id = ?'); args.push(filter.messageId); }
  if (filter.turnId) { conditions.push('(m.turn_id = ? OR m.id = ?)'); args.push(filter.turnId, filter.turnId); }
  if (filter.issueId) {
    conditions.push(`EXISTS (SELECT 1 FROM json_each(m.meta,'$.contextSummary.issueIds') j WHERE j.value=?)`);
    args.push(filter.issueId);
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
    conditions.push('(m.created_at < ? OR (m.created_at = ? AND m.rowid < ?))');
    args.push(cursor.createdAt, cursor.createdAt, cursor.rowid);
  }
  const limit = clampTraceLimit(filter.limit);
  args.push(limit + 1);
  const rawRows = db.prepare(`SELECT m.rowid AS rowId, m.id AS messageId, m.actor_id AS actorId, COALESCE(m.turn_id,m.id) AS turnId,
      m.created_at AS createdAt, COALESCE(a.status,'archived') AS status,
      json_extract(m.meta,'$.contextManifestCasSha256') AS contextManifestCasSha256,
      json_extract(m.meta,'$.detailsReclaimed') AS detailsReclaimed,
      json_extract(m.meta,'$.contextSummary') AS summary, json_extract(m.meta,'$.contextSizes') AS sizes
    FROM messages_meta m LEFT JOIN actors a ON m.actor_id=a.id
    WHERE ${conditions.join(' AND ')} ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`).all(...args) as Array<{
    rowId: number;
    messageId: string;
    actorId: string;
    turnId: string;
    createdAt: number;
    status: string;
    contextManifestCasSha256: string;
    detailsReclaimed: number;
    summary: string;
    sizes: string;
  }>;
  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const lastRow = pageRows.at(-1);
  const nextCursor = hasMore && lastRow ? `${Number(lastRow.createdAt)}:${Number(lastRow.rowId)}` : null;
  const counts = batchLoadAnnotationCounts(db, pageRows.map((row) => String(row.messageId)));
  const turns: TraceTurnHeader[] = pageRows.map(({ rowId: _rowId, summary, sizes, ...row }) => {
    const parsedSummary = safeParseJson<TraceSummary>(String(summary), {
      mode: 'api',
      model: '',
      requestCount: 0,
      hasHandoff: false,
      issueIds: [],
      actorName: String(row.actorId),
      parentId: null,
    });
    const parsedSizes = safeParseJson<ContextSizes>(String(sizes), EMPTY_SIZES);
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

export function traceOverview(db: DatabaseSync, turns: TraceTurnHeader[], includeRecent = false): TraceOverview {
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
    const issue = { id, title, status, updatedAt, actorIds: [], ...totals() };
    issues.set(id, issue);
    return issue;
  };
  if (includeRecent) {
    const recent = db.prepare(`SELECT id,title,status,updated_at FROM issues WHERE status IN ('todo','doing')
      OR id IN (SELECT id FROM issues ORDER BY updated_at DESC LIMIT 30)`).all();
    for (const row of recent) addIssue(String(row.id), String(row.title), String(row.status), Number(row.updated_at));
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
  const active = (issue: TraceIssue) => Number(issue.status === 'doing' || issue.status === 'todo');
  return {
    ...overview, actors: [...actors.values()],
    issues: [...issues.values()].sort((a, b) => active(b) - active(a) || b.updatedAt - a.updatedAt),
  };
}

export class TraceUnavailableError extends Error {
  constructor() { super('Trace data missing or corrupt'); }
}

class TraceDetailsReclaimedError extends Error {
  constructor() { super('Trace details reclaimed by CAS quota'); }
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
    return { ...header, manifest, annotations };
  } catch (error) {
    if (!(error instanceof TraceDetailsReclaimedError)) throw error;
    // A retained assistant summary is still useful after the diagnostic CAS
    // detail has been reclaimed by the byte quota. Keep the timeline row and
    // expose an explicit marker instead of failing the whole trace view.
    return reclaimed();
  }
}
