import type { DatabaseSync } from 'node:sqlite';
import { isValidTraceSha256 } from '../cas-ro.ts';
import { forEachChunk, sqlPlaceholders } from '../db.ts';
import { safeParseJson } from '../json.ts';
import {
  type ContextSizes,
  type TraceAnnotation,
  type TraceSummary,
  type TurnContextManifest,
} from '../turn-context.ts';

export const DEFAULT_TRACE_TURN_LIMIT = 100;
export const MAX_TRACE_TURN_LIMIT = 500;
const MAX_DELEGATED_ACTORS_PER_PARENT = 32;
export const SQL_IN_CHUNK_SIZE = 200;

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

export interface TraceDelegatedActor {
  id: string;
  name: string;
  status: string;
  parentId: string | null;
  issueIds: string[];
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

export interface TraceTurn extends TraceTurnHeader {
  manifest: TurnContextManifest;
  annotations: TraceAnnotation[];
  /** Reconstructed CLI context, separate from measured request bodies. Static
   * exports use references into their own page to avoid copying whole sessions. */
  sessionHistory?: Array<{
    messageId: string;
    requests: Array<Pick<TurnContextManifest['requests'][number], 'at' | 'historyAndTools' | 'steps' | 'response' | 'harness'>>;
  }>;
  sessionMessageIds?: string[];
  sessionIncomplete?: boolean;
  /** A private static export may carry one session row only as a lookup
   * record. The offline sidebar hides these rows, while the native viewer
   * still resolves sessionMessageIds against them. */
  offlineOnly?: boolean;
  previousMessageId?: string;
  deliveries?: Array<{ seq: number; kind: string; text: string; createdAt: number; issueId?: string }>;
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

function normalizeTraceMessageId(raw: string): string {
  const trimmed = raw.trim();
  const unprefixed = trimmed.startsWith('msg-trace:') ? trimmed.slice('msg-trace:'.length).trim() : trimmed;
  return unprefixed.replace(/^(?:turn:){2,}/, 'turn:');
}

function parseInboxReference(raw: string): { seq: number; actorId?: string } | null {
  const value = raw.trim();
  const match = /^inbox:(?:(.+):)?(\d+)$/.exec(value) ?? /^(\d+)$/.exec(value);
  if (!match) return null;
  const seq = Number(match[2] ?? match[1]);
  if (!Number.isSafeInteger(seq) || seq < 1) return null;
  return { seq, ...(match[2] && match[1] ? { actorId: match[1] } : {}) };
}

function traceMessageForTurn(
  db: DatabaseSync,
  turnId: string,
  actorId?: string,
  issueId?: string,
  postedAt?: number,
): string | null {
  const conditions = [
    `m.role = 'assistant' AND instr(m.meta, '"contextManifestCasSha256"') > 0
      AND json_valid(m.meta) AND json_type(m.meta, '$.contextManifestCasSha256') = 'text'`,
    `(json_extract(m.meta, '$.detailsReclaimed') = 1 OR EXISTS (
      SELECT 1 FROM trace_context_refs r WHERE r.message_id=m.id
        AND r.sha256=json_extract(m.meta,'$.contextManifestCasSha256')
    ))`,
    '(m.id = ? OR m.turn_id = ?)',
  ];
  const args: Array<string | number | null> = [turnId, turnId];
  if (actorId) { conditions.push('m.actor_id = ?'); args.push(actorId); }
  if (issueId) {
    conditions.push(`EXISTS (SELECT 1 FROM json_each(m.meta,'$.contextSummary.issueIds') j WHERE j.value=?)`);
    args.push(issueId);
  }
  // A tool can post before its request is sealed. For multiple attachments
  // prefer the first boundary at or after the post, then the last boundary.
  const order = postedAt === undefined ? '' : 'CASE WHEN m.created_at >= ? THEN m.created_at END IS NULL, CASE WHEN m.created_at >= ? THEN m.created_at END,';
  if (postedAt !== undefined) args.push(postedAt, postedAt);
  const row = db.prepare(`SELECT m.id FROM messages_meta m WHERE ${conditions.join(' AND ')} ORDER BY ${order} m.created_at DESC, m.rowid DESC LIMIT 1`).get(...args) as { id?: string } | undefined;
  return typeof row?.id === 'string' ? row.id : null;
}

function traceMessageForActorAt(
  db: DatabaseSync,
  actorId: string,
  postedAt: number,
  issueId?: string,
): string | null {
  const conditions = [
    `m.actor_id = ? AND m.role = 'assistant' AND instr(m.meta, '"contextManifestCasSha256"') > 0
      AND json_valid(m.meta) AND json_type(m.meta, '$.contextManifestCasSha256') = 'text'`,
    `(json_extract(m.meta, '$.detailsReclaimed') = 1 OR EXISTS (
      SELECT 1 FROM trace_context_refs r WHERE r.message_id=m.id
        AND r.sha256=json_extract(m.meta,'$.contextManifestCasSha256')
    ))`,
  ];
  const args: Array<string | number> = [actorId];
  if (issueId) {
    conditions.push(`EXISTS (SELECT 1 FROM json_each(m.meta,'$.contextSummary.issueIds') j WHERE j.value=?)`);
    args.push(issueId);
  }
  // Reports can be separated from their assistant row by a short persistence
  // delay, but must never bind to a later day's first snapshot.
  conditions.push('m.created_at BETWEEN ? AND ?');
  const windowStart = postedAt - 3_600_000;
  const windowEnd = postedAt + 3_600_000;
  const row = db.prepare(`SELECT m.id FROM messages_meta m WHERE ${conditions.join(' AND ')}
    ORDER BY ABS(m.created_at - ?), m.created_at, m.rowid LIMIT 1`).get(...args, windowStart, windowEnd, postedAt) as { id?: string } | undefined;
  return typeof row?.id === 'string' ? row.id : null;
}

function traceMessageForHistoricalActorAt(db: DatabaseSync, actorId: string, postedAt: number): string | null {
  const row = db.prepare(`SELECT id FROM messages_meta
    WHERE actor_id = ? AND role = 'assistant'
      AND kind NOT IN ('note','compact','usage_watermark')
      AND created_at BETWEEN ? AND ?
    ORDER BY ABS(created_at - ?), created_at, rowid LIMIT 1`).get(
    actorId, postedAt - 3_600_000, postedAt + 3_600_000, postedAt,
  ) as { id?: string } | undefined;
  return typeof row?.id === 'string' ? row.id : null;
}

function traceMessageForHistoricalTurn(db: DatabaseSync, turnId: string, actorId?: string, postedAt?: number): string | null {
  const conditions = ["role = 'assistant'", "kind NOT IN ('note','compact','usage_watermark')", '(id = ? OR turn_id = ?)'];
  const args: Array<string> = [turnId, turnId];
  if (actorId) { conditions.push('actor_id = ?'); args.push(actorId); }
  if (postedAt !== undefined) {
    conditions.push('created_at BETWEEN ? AND ?');
    args.push(String(postedAt - 3_600_000), String(postedAt + 3_600_000));
  }
  const order = postedAt === undefined ? 'created_at DESC, rowid DESC' : 'ABS(created_at - ?), created_at, rowid';
  const row = db.prepare(`SELECT id FROM messages_meta WHERE ${conditions.join(' AND ')} ORDER BY ${order} LIMIT 1`).get(
    ...args, ...(postedAt === undefined ? [] : [String(postedAt)]),
  ) as { id?: string } | undefined;
  return typeof row?.id === 'string' ? row.id : null;
}

/** Resolve Console's inbox-backed message IDs to the assistant trace message that produced them. */
export function resolveTraceMessageId(db: DatabaseSync, rawId: string, actorId?: string, issueId?: string): string | null {
  const normalized = normalizeTraceMessageId(rawId);
  const direct = db.prepare(`SELECT id FROM messages_meta WHERE id = ? AND role = 'assistant'`).get(normalized) as { id?: string } | undefined;
  if (typeof direct?.id === 'string') return direct.id;
  const ref = parseInboxReference(normalized);
  if (!ref) return null;
  const inbox = db.prepare(`SELECT target_actor_id, sender_id, payload, created_at FROM inbox WHERE seq = ?`).get(ref.seq) as {
    target_actor_id?: string; sender_id?: string; payload?: string; created_at?: number;
  } | undefined;
  if (!inbox || (ref.actorId && ref.actorId !== inbox.target_actor_id && ref.actorId !== inbox.sender_id)) return null;
  const payload = safeParseJson<Record<string, unknown>>(typeof inbox.payload === 'string' ? inbox.payload : null, {});
  const payloadTurn = [payload.turnId, payload.turn_id].find((value): value is string => typeof value === 'string' && Boolean(value.trim()));
  const sender = typeof inbox.sender_id === 'string' ? inbox.sender_id : '';
  const target = typeof inbox.target_actor_id === 'string' ? inbox.target_actor_id : '';
  // A worker's report is produced by the sender. Its payload normally carries
  // the turn id, while older posts need a timestamp-based assistant-row lookup.
  if ((!actorId || actorId === sender) && sender && sender !== 'user') {
    const byPayload = payloadTurn ? (traceMessageForTurn(db, payloadTurn.trim(), sender, issueId, inbox.created_at)
      ?? (issueId ? traceMessageForTurn(db, payloadTurn.trim(), sender, undefined, inbox.created_at) : null)) : null;
    if (byPayload) return byPayload;
    const fallback = traceMessageForActorAt(db, sender, Number(inbox.created_at ?? 0), issueId)
      ?? (issueId ? traceMessageForActorAt(db, sender, Number(inbox.created_at ?? 0)) : null)
      ?? traceMessageForHistoricalTurn(db, payloadTurn ?? '', sender, Number(inbox.created_at ?? 0))
      ?? traceMessageForHistoricalActorAt(db, sender, Number(inbox.created_at ?? 0));
    if (fallback) return fallback;
  }
  // A command is consumed by the target worker. The user-role inbox marker is
  // the most precise join, with turn_attempt_inbox as a compatibility fallback.
  if (actorId && actorId === target) {
    const row = db.prepare(`SELECT turn_id FROM messages_meta
      WHERE actor_id = ? AND role = 'user' AND json_valid(meta)
        AND json_extract(meta, '$.inboxSeq') = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(target, ref.seq) as { turn_id?: string } | undefined;
    if (row?.turn_id) {
      const byInboxSeq = traceMessageForTurn(db, String(row.turn_id), target, issueId)
        ?? (issueId ? traceMessageForTurn(db, String(row.turn_id), target) : null)
        ?? traceMessageForHistoricalTurn(db, String(row.turn_id), target);
      if (byInboxSeq) return byInboxSeq;
    }
  }
  try {
    const attempt = db.prepare(`SELECT a.turn_id, a.actor_id FROM turn_attempt_inbox l JOIN turn_attempts a
      ON a.actor_id = l.actor_id AND a.attempt_id = l.attempt_id
      WHERE l.inbox_seq = ? ${actorId ? 'AND a.actor_id = ?' : ''}
      ORDER BY a.updated_at DESC, a.attempt_num DESC LIMIT 1`).get(...(actorId ? [ref.seq, actorId] : [ref.seq])) as { turn_id?: string; actor_id?: string } | undefined;
    return attempt?.turn_id
      ? (traceMessageForTurn(db, String(attempt.turn_id), actorId ?? attempt.actor_id, issueId)
        ?? (issueId ? traceMessageForTurn(db, String(attempt.turn_id), actorId ?? attempt.actor_id) : null)
        ?? traceMessageForHistoricalTurn(db, String(attempt.turn_id), actorId ?? attempt.actor_id))
      : null;
  } catch {
    return null;
  }
}

/** Read actual owner-facing deliveries. A command string alone does not
 * establish whether a post succeeded or what a file-backed post contained. */
export function traceDeliveries(db: DatabaseSync, header: TraceTurnHeader, issueId?: string): TraceTurn['deliveries'] {
  const start = Math.max(0, header.createdAt - 3_600_000);
  const end = header.createdAt + 60_000;
  const rows = db.prepare(`SELECT seq, kind, ref_id, payload, created_at FROM inbox
    WHERE sender_id = ? AND target_actor_id <> sender_id AND kind IN ('message','report','issue_say')
      AND json_valid(payload) AND (
        COALESCE(json_extract(payload,'$.turnId'),json_extract(payload,'$.turn_id')) = ?
        OR (COALESCE(json_extract(payload,'$.turnId'),json_extract(payload,'$.turn_id')) IS NULL
          AND created_at BETWEEN ? AND ?)
      ) ORDER BY created_at, seq`).all(header.actorId, header.turnId, start, end);
  const deliveries: NonNullable<TraceTurn['deliveries']> = [];
  for (const row of rows) {
    const payload = safeParseJson<Record<string, unknown>>(String(row.payload), {});
    const payloadTurn = [payload.turnId, payload.turn_id].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    if (payloadTurn && payloadTurn !== header.turnId) continue;
    const bindings = [row.ref_id, payload.issueId, payload.issue, ...(Array.isArray(payload.issueIds) ? payload.issueIds : [])]
      .filter((v): v is string => typeof v === 'string' && /^I\d+$/.test(v));
    if (issueId && bindings.length > 0 && !bindings.includes(issueId)) continue;
    const text = [payload.text, payload.body, payload.message].find((v): v is string => typeof v === 'string' && !!v.trim());
    if (!text) continue;
    const candidate = payloadTurn
      ? traceMessageForTurn(db, header.turnId, header.actorId, undefined, Number(row.created_at))
      : traceMessageForActorAt(db, header.actorId, Number(row.created_at));
    const matchedMessage = candidate === header.messageId
      ? candidate
      : (payloadTurn
        ? traceMessageForHistoricalTurn(db, header.turnId, header.actorId, Number(row.created_at))
        : traceMessageForHistoricalActorAt(db, header.actorId, Number(row.created_at)));
    if (matchedMessage !== header.messageId) continue;
    deliveries.push({
      seq: Number(row.seq), kind: String(row.kind), text, createdAt: Number(row.created_at),
      ...(bindings[0] ? { issueId: bindings[0] } : {}),
    });
  }
  return deliveries.length ? deliveries : undefined;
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
      a.name AS actorName, a.parent_id AS parentId, a.issue_id AS actorIssueId, a.model AS actorModel,
      m.summary AS messageSummary, m.kind AS messageKind,
      CASE WHEN json_valid(m.meta) THEN json_extract(m.meta,'$.contextManifestCasSha256') END AS contextManifestCasSha256,
      CASE WHEN json_valid(m.meta) THEN json_extract(m.meta,'$.detailsReclaimed') END AS detailsReclaimed,
      CASE WHEN json_valid(m.meta) THEN json_extract(m.meta,'$.contextSummary') END AS summary,
      CASE WHEN json_valid(m.meta) THEN json_extract(m.meta,'$.contextSizes') END AS sizes,
      CASE WHEN json_valid(m.meta) THEN json_extract(m.meta,'$.contextSummary.headline') END AS summaryHeadline,
      CASE WHEN json_valid(m.meta) THEN COALESCE(json_extract(m.meta,'$.triggerPreview'), json_extract(m.meta,'$.contextSummary.triggerPreview')) END AS triggerPreview,
      CASE WHEN json_valid(m.meta) THEN json_extract(m.meta,'$.requestKinds') END AS requestKinds,
      CASE WHEN json_valid(m.meta) THEN json_extract(m.meta,'$.model') END AS metaModel,
      CASE WHEN json_valid(m.meta) THEN json_extract(m.meta,'$.delegateProvider') END AS delegateProvider,
      CASE WHEN json_valid(m.meta) THEN json_extract(m.meta,'$.runtimeMode') END AS runtimeMode,
      CASE WHEN json_valid(m.meta) THEN COALESCE(nullif(trim(json_extract(m.meta,'$.agySessionId')),''), nullif(trim(json_extract(m.meta,'$.externalSessionId')),''), nullif(trim(json_extract(m.meta,'$.conversationId')),''), nullif(trim(json_extract(m.meta,'$.usageOwnerSessionId')),'')) END AS cliSessionId`;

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
  if (filter.actorId !== '__leaf_release_canary__') conditions.push("m.actor_id <> '__leaf_release_canary__'");
  if (filter.actorId) { conditions.push('m.actor_id = ?'); args.push(filter.actorId); }
  if (filter.messageId) {
    const messageId = normalizeTraceMessageId(filter.messageId);
    conditions.push('m.id = ?');
    args.push(messageId);
  }
  if (filter.turnId) {
    const turnId = normalizeTraceMessageId(filter.turnId);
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

  const exactTraceLookup = !filter.published && Boolean(filter.messageId || filter.turnId);
  if (filter.issueId && !filter.messageId && !exactTraceLookup) {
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

  if (filter.issueId && !exactTraceLookup) {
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
  const resolvedMessageId = filter.messageId
    ? resolveTraceMessageId(db, filter.messageId, filter.actorId, filter.issueId)
    : null;
  const effectiveFilter = filter.messageId && resolvedMessageId ? { ...filter, messageId: resolvedMessageId } : filter;
  const { sql, args, limit } = buildTraceTurnsQuery(effectiveFilter);
  let rawRows = db.prepare(sql).all(...args) as Array<{
    rowId: number;
    messageId: string;
    actorId: string;
    turnId: string;
    createdAt: number;
    status: string;
    actorName: string | null;
    parentId: string | null;
    actorIssueId: string | null;
    actorModel: string | null;
    messageSummary: string;
    messageKind: string;
    contextManifestCasSha256: string;
    detailsReclaimed: number;
    summary: string | null;
    sizes: string | null;
    summaryHeadline: string | null;
    triggerPreview: string | null;
    requestKinds: string | null;
    metaModel: string | null;
    delegateProvider: string | null;
    runtimeMode: string | null;
    cliSessionId: string | null;
  }>;
  // Before context manifests were introduced, assistant rows still contain
  // the complete persisted response and (often) inline tool steps. Keep those
  // rows reachable for explicit owner trace links and worker timelines. The
  // default global list remains on the manifest partial index above.
  if (!filter.published && !filter.handoffOnly && (filter.actorId || filter.messageId || filter.turnId)
    && (rawRows.length === 0 || Boolean(filter.actorId && !filter.messageId && !filter.turnId))) {
    const historical: string[] = [
      "m.role = 'assistant'",
      "m.kind NOT IN ('note','compact','usage_watermark')",
      "m.actor_id <> '__leaf_release_canary__'",
      "NOT (json_valid(m.meta) = 1 AND COALESCE(json_type(m.meta,'$.contextManifestCasSha256') = 'text' AND length(json_extract(m.meta,'$.contextManifestCasSha256')) = 64, 0))",
    ];
    const historicalArgs: Array<string | number> = [];
    if (filter.actorId) { historical.push('m.actor_id = ?'); historicalArgs.push(filter.actorId); }
    if (effectiveFilter.messageId) { historical.push('m.id = ?'); historicalArgs.push(normalizeTraceMessageId(effectiveFilter.messageId)); }
    if (filter.turnId) {
      const turnId = normalizeTraceMessageId(filter.turnId);
      historical.push('(m.turn_id = ? OR m.id = ?)'); historicalArgs.push(turnId, turnId);
    }
    const historicalExactLookup = Boolean(effectiveFilter.messageId || filter.turnId);
    if (filter.issueId && !historicalExactLookup) {
      historical.push(`(a.kind = 'worker' AND (a.issue_id = ?
        OR (json_valid(m.meta) AND EXISTS (SELECT 1 FROM json_each(m.meta,'$.contextSummary.issueIds') j WHERE j.value = ?))
        OR EXISTS (SELECT 1 FROM inbox i WHERE (i.sender_id = m.actor_id OR i.target_actor_id = m.actor_id)
          AND (i.ref_id = ? OR (json_valid(i.payload) AND (
            json_extract(i.payload,'$.issueId') = ? OR json_extract(i.payload,'$.issue') = ?
            OR EXISTS (SELECT 1 FROM json_each(i.payload,'$.issueIds') x WHERE x.value = ?)
          ))))))`);
      historicalArgs.push(filter.issueId, filter.issueId, filter.issueId, filter.issueId, filter.issueId, filter.issueId);
    }
    const historicalCursor = parseTraceCursor(filter.cursor);
    if (historicalCursor) {
      historical.push('(m.created_at, m.rowid) < (?, ?)');
      historicalArgs.push(historicalCursor.createdAt, historicalCursor.rowid);
    }
    if (filter.annotatedOnly) historical.push('EXISTS (SELECT 1 FROM trace_annotations t WHERE t.message_id = m.id)');
    const historicalLimit = clampTraceLimit(filter.limit) + 1;
    const historicalRows = db.prepare(`SELECT ${TRACE_TURN_SELECT_COLUMNS.replace(
      "json_extract(m.meta,'$.contextManifestCasSha256') AS contextManifestCasSha256",
      "COALESCE(json_extract(m.meta,'$.contextManifestCasSha256'),'') AS contextManifestCasSha256",
    )} FROM messages_meta m LEFT JOIN actors a ON m.actor_id=a.id
      WHERE ${historical.join(' AND ')} ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`).all(
      ...historicalArgs, historicalLimit,
    ) as typeof rawRows;
    if (rawRows.length === 0) rawRows = historicalRows;
    else {
      const seen = new Set(rawRows.map((row) => String(row.messageId)));
      rawRows = [...rawRows, ...historicalRows.filter((row) => !seen.has(String(row.messageId)))]
        .sort((left, right) => Number(right.createdAt) - Number(left.createdAt) || Number(right.rowId) - Number(left.rowId));
    }
  }
  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const lastRow = pageRows.at(-1);
  const nextCursor = hasMore && lastRow ? `${Number(lastRow.createdAt)}:${Number(lastRow.rowId)}` : null;
  const counts = batchLoadAnnotationCounts(db, pageRows.map((row) => String(row.messageId)));
  const delegated = batchLoadDelegatedActors(db, pageRows.map((row) => String(row.actorId)));
  const turns: TraceTurnHeader[] = pageRows.map(({ rowId: _rowId, summary, sizes, messageSummary, messageKind, summaryHeadline, triggerPreview, requestKinds, actorName, parentId, actorIssueId, actorModel, metaModel, delegateProvider, runtimeMode, cliSessionId, ...row }) => {
    const defaultSummary: TraceSummary = {
      mode: 'api',
      model: '',
      requestCount: 0,
      hasHandoff: false,
      issueIds: [],
      actorName: typeof actorName === 'string' && actorName ? actorName : String(row.actorId),
      parentId: typeof parentId === 'string' && parentId ? parentId : null,
    };
    const parsedSummaryValue = safeParseJson<TraceSummary>(typeof summary === 'string' ? summary : null, defaultSummary);
    const parsedSummary: TraceSummary =
      parsedSummaryValue && typeof parsedSummaryValue === 'object' && !Array.isArray(parsedSummaryValue)
        ? parsedSummaryValue
        : defaultSummary;
    const hasContextSummary = parsedSummary !== defaultSummary;
    const parsedSizesValue = safeParseJson<ContextSizes>(typeof sizes === 'string' ? sizes : null, EMPTY_SIZES);
    const parsedSizes: ContextSizes =
      parsedSizesValue && typeof parsedSizesValue === 'object' && !Array.isArray(parsedSizesValue)
        ? parsedSizesValue
        : EMPTY_SIZES;
    const parsedKindsValue = safeParseJson<unknown>(typeof requestKinds === 'string' ? requestKinds : null, parsedSummary.requestKinds ?? []);
    const parsedKinds = Array.isArray(parsedKindsValue)
      ? parsedKindsValue.filter((item): item is string => typeof item === 'string')
      : (parsedSummary.requestKinds ?? []);
    const contextManifestCasSha256 = typeof row.contextManifestCasSha256 === 'string' ? row.contextManifestCasSha256 : '';
    const historicalRow = !contextManifestCasSha256;
    const hasNonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
    const cliRow = hasNonEmpty(delegateProvider)
      || (hasNonEmpty(runtimeMode) && runtimeMode.trim().toLowerCase() !== 'api')
      || hasNonEmpty(cliSessionId);
    const fallbackMode: TraceSummary['mode'] = cliRow ? 'cli' : 'api';
    const resolvedMode: TraceSummary['mode'] = (hasContextSummary && parsedSummary.mode) || fallbackMode;
    const requestCount = Number.isFinite(parsedSummary.requestCount) && parsedSummary.requestCount > 0
      ? parsedSummary.requestCount
      : (historicalRow ? 1 : 0);
    const actorIssueIds = typeof actorIssueId === 'string' && actorIssueId ? [actorIssueId] : [];
    const fallbackKind = `${resolvedMode || messageKind || 'request'}${requestCount > 1 ? ` ×${requestCount}` : ''}`;
    const preview = cleanPreview(triggerPreview, cleanPreview(parsedSummary.triggerPreview, cleanPreview(messageSummary, `${parsedSummary.actorName || row.actorId} 的一次模型请求`)));
    const headline = cleanPreview(summaryHeadline, cleanPreview(parsedSummary.headline, cleanPreview(messageSummary, preview)));
    const actorLinks = delegated.get(String(row.actorId)) ?? [];
    const messageId = String(row.messageId);
    return {
      ...parsedSummary,
      mode: resolvedMode,
      model: (hasContextSummary && parsedSummary.model) || (typeof metaModel === 'string' && metaModel) || (typeof actorModel === 'string' && actorModel) || (historicalRow ? 'historical' : ''),
      requestCount,
      issueIds: hasContextSummary && parsedSummary.issueIds?.length ? parsedSummary.issueIds : actorIssueIds,
      actorName: (hasContextSummary && parsedSummary.actorName) || ((typeof actorName === 'string' && actorName) || String(row.actorId)),
      parentId: hasContextSummary && parsedSummary.parentId !== undefined ? parsedSummary.parentId : ((typeof parentId === 'string' && parentId) || null),
      actorId: String(row.actorId),
      messageId,
      turnId: String(row.turnId),
      createdAt: Number(row.createdAt),
      status: String(row.status),
      contextManifestCasSha256,
      ...(isValidTraceSha256(contextManifestCasSha256) && Number(row.detailsReclaimed) === 1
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
