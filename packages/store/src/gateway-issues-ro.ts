import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  buildLexicalFtsQuery,
  escapeLikePattern,
} from '../../platform/src/index.ts';
import { forEachChunk, hasTable, readDbVersionSnapshot, sqlPlaceholders } from './db.ts';
import { issueListStatusFilter } from './issue-list-status.ts';
import { CLOSED_ISSUE_SQL, isClosedIssueStatus } from './issue-status.ts';
import { HANDLED_INBOX_WHERE, HANDLED_ISSUE_WHERE } from './inbox-hot-paths.ts';
import {
  extractIssueStage,
  mapRawIssueRow,
  mergeBlockedBy,
  type DecodedIssueRecord,
  type DecodedSyncAction,
  type RawIssueProjectionRow,
} from './record-helpers.ts';
import type { ReadOnlyStoreContext } from './watermarks.ts';

const ID_CHUNK_SIZE = 500;
const MAX_SEARCH_TOKENS = 24;

const MEANINGFUL_ISSUE_SYNC_KEYS = new Set([
  'status', 'stage', 'assignee', 'assignee_id', 'assigneeId', 'title', 'priority',
  'need', 'minutes', 'due', 'parent', 'parent_id', 'parentId', 'blockedBy', 'why', 'reason',
  'startsApprovalRound', 'decision', 'action', 'approved', 'rejected', 'approval',
  'deferUntil', 'defer_until', 'workerId', 'workerName',
  'result',
  'body', 'note', 'closeReason', 'participants', 'snooze', 'rating',
]);
const EXPLICIT_HISTORY_KEYS = [
  'why', 'reason', 'decision', 'action', 'approved', 'rejected', 'workerId', 'workerName', 'result',
] as const;
const DIFF_HISTORY_KEYS = [
  'status', 'stage', 'assignee', 'title', 'priority', 'need', 'minutes', 'due', 'parent',
  'body', 'note', 'deferUntil', 'defer_until',
  'closeReason', 'participants', 'snooze', 'rating', 'blockedBy',
] as const;

export interface BatchedIssueDepEdge {
  issue_id: string;
  blocked_by_id: string;
  created_at: number;
}

export interface BatchedIssueDeps {
  blockedByMap: Map<string, string[]>;
  blocksMap: Map<string, string[]>;
  edges: BatchedIssueDepEdge[];
}

const MAX_ISSUE_COUNT_CACHE_ENTRIES = 64;

interface IssueCountCacheState {
  dv: number;
  sv: number;
  tc: number;
  counts: Map<string, number>;
}

const issueCountCacheByDb = new WeakMap<DatabaseSync, IssueCountCacheState>();

export interface RoIssueListFilter {
  state?: 'open' | 'active' | 'closed' | 'handled' | 'all' | 'todo' | 'doing' | 'done' | 'cancelled';
  status?: string;
  sort?: 'priority' | 'updated';
  q?: string;
  assignee?: string;
  parent?: string;
  cursor?: number;
  limit?: number;
  /** When true, selects and returns full `body` on list items (default false). */
  includeBody?: boolean;
}

export interface RoIssueEvent {
  type: string;
  at: number;
  by: string;
  assignee?: string;
  stage?: string;
  title?: string;
  no?: number;
  note?: string;
  need?: string;
  minutes?: number;
  priorityFloor?: unknown;
  sources: string[];
  [key: string]: unknown;
}

export interface RoIssueListQueryResult {
  at: number;
  counts: { open: number; closed: number };
  rows: RawIssueProjectionRow[];
  more: boolean;
  offset: number;
  limit: number;
  total: number;
}

/**
 * Batch-loads blockedBy and blocks dependency lists for a page of issue IDs
 * in 2 SQLite queries instead of 2*N N+1 queries, preserving created_at ASC order.
 */
export function batchLoadIssueDeps(
  db: DatabaseSync,
  issueIds: readonly string[],
): BatchedIssueDeps {
  const blockedByMap = new Map<string, string[]>();
  const blocksMap = new Map<string, string[]>();
  const edges: BatchedIssueDepEdge[] = [];

  if (issueIds.length === 0) {
    return { blockedByMap, blocksMap, edges };
  }

  const uniqueIds = issueIds.length > 1 ? [...new Set(issueIds)] : issueIds;
  const seenEdges = new Set<string>();

  forEachChunk(uniqueIds, ID_CHUNK_SIZE, (chunk) => {
    const ph = sqlPlaceholders(chunk.length);

    const blockedByRows = db
      .prepare(
        `SELECT issue_id, blocked_by_id, created_at
         FROM issue_deps
         WHERE issue_id IN (${ph})
         ORDER BY created_at ASC`,
      )
      .all(...chunk) as unknown as BatchedIssueDepEdge[];

    for (const r of blockedByRows) {
      let arr = blockedByMap.get(r.issue_id);
      if (!arr) {
        arr = [];
        blockedByMap.set(r.issue_id, arr);
      }
      if (!arr.includes(r.blocked_by_id)) arr.push(r.blocked_by_id);
      const edgeKey = `${r.issue_id}\0${r.blocked_by_id}`;
      if (!seenEdges.has(edgeKey)) {
        seenEdges.add(edgeKey);
        edges.push({
          issue_id: r.issue_id,
          blocked_by_id: r.blocked_by_id,
          created_at: Number(r.created_at ?? 0),
        });
      }
    }

    const blocksRows = db
      .prepare(
        `SELECT blocked_by_id, issue_id, created_at
         FROM issue_deps
         WHERE blocked_by_id IN (${ph})
         ORDER BY created_at ASC`,
      )
      .all(...chunk) as unknown as BatchedIssueDepEdge[];

    for (const r of blocksRows) {
      let arr = blocksMap.get(r.blocked_by_id);
      if (!arr) {
        arr = [];
        blocksMap.set(r.blocked_by_id, arr);
      }
      if (!arr.includes(r.issue_id)) arr.push(r.issue_id);
      const edgeKey = `${r.issue_id}\0${r.blocked_by_id}`;
      if (!seenEdges.has(edgeKey)) {
        seenEdges.add(edgeKey);
        edges.push({
          issue_id: r.issue_id,
          blocked_by_id: r.blocked_by_id,
          created_at: Number(r.created_at ?? 0),
        });
      }
    }
  });

  if (edges.length > 1) {
    edges.sort((a, b) => a.created_at - b.created_at);
  }

  return { blockedByMap, blocksMap, edges };
}

export function queryIssueListPage(
  ctx: ReadOnlyStoreContext,
  filter: RoIssueListFilter = {},
): RoIssueListQueryResult {
  if (ctx.db.isTransaction) return readIssueListPage(ctx, filter);
  ctx.db.exec('BEGIN');
  try {
    const page = readIssueListPage(ctx, filter);
    ctx.db.exec('COMMIT');
    return page;
  } catch (err) {
    if (ctx.db.isTransaction) ctx.db.exec('ROLLBACK');
    throw err;
  }
}

function readIssueListPage(ctx: ReadOnlyStoreContext, filter: RoIssueListFilter): RoIssueListQueryResult {
  const stateFilter = (filter.status ?? filter.state ?? 'open').trim().toLowerCase();
  const limit = Math.max(1, Math.min(filter.limit ?? 50, 500));
  const offset = Math.max(0, filter.cursor ?? 0);
  const q = filter.q?.trim() ?? '';

  const where: string[] = [];
  const params: (string | number)[] = [];

  let fromSql = 'issues i';
  let orderSql = 'ORDER BY i.priority ASC, i.updated_at DESC, i.num DESC';

  if (stateFilter === 'handled') {
    where.push(`NOT (i.status NOT IN ${CLOSED_ISSUE_SQL} AND EXISTS (SELECT 1 FROM owner_requests r WHERE r.issue_id=i.id AND r.resolved_at IS NULL))`);
    // Build one set of qualifying IDs. IN deduplicates matches across both sources.
    where.push(`i.id IN (
      SELECT id FROM issues WHERE ${HANDLED_ISSUE_WHERE}
      UNION ALL
      SELECT ib.ref_id FROM inbox ib WHERE ib.ref_id IS NOT NULL AND ${HANDLED_INBOX_WHERE}
    )`);
    orderSql = 'ORDER BY i.updated_at DESC, i.num DESC';
  } else {
    const status = issueListStatusFilter(stateFilter, { onUnknown: 'empty' });
    if (status.sql) where.push(status.sql);
    params.push(...status.params);
  }

  if (filter.sort === 'updated') {
    orderSql = 'ORDER BY i.updated_at DESC, i.num DESC';
  } else if (filter.sort === 'priority') {
    orderSql = 'ORDER BY i.priority ASC, i.updated_at DESC, i.num DESC';
  }

  if (filter.assignee) {
    where.push(`i.assignee_id = ?`);
    params.push(filter.assignee);
  }
  if (filter.parent) {
    where.push(`i.parent_id = ?`);
    params.push(filter.parent);
  }

  const selectCols =
    filter.includeBody === true ? ctx.aliasedIssueSelectCols : ctx.aliasedIssueListSelectCols;

  const snap = readDbVersionSnapshot(ctx.db);
  let countCache: Map<string, number> | null = null;
  if (snap) {
    let entry = issueCountCacheByDb.get(ctx.db);
    if (!entry || entry.dv !== snap.dataVersion || entry.sv !== snap.schemaVersion || entry.tc !== snap.totalChanges) {
      entry = {
        dv: snap.dataVersion,
        sv: snap.schemaVersion,
        tc: snap.totalChanges,
        counts: new Map<string, number>(),
      };
      issueCountCacheByDb.set(ctx.db, entry);
    }
    countCache = entry.counts;
  }

  const runIssuePage = (
    curFrom: string,
    curWhere: readonly string[],
    curParams: readonly (string | number)[],
    curOrder: string,
  ): { allRows: RawIssueProjectionRow[]; total: number } => {
    const whereSql = curWhere.length > 0 ? `WHERE ${curWhere.join(' AND ')}` : '';
    const listSql = `SELECT ${selectCols} FROM ${curFrom} ${whereSql} ${curOrder} LIMIT ? OFFSET ?`;
    const allRows = ctx.db
      .prepare(listSql)
      .all(...curParams, limit + 1, offset) as unknown as RawIssueProjectionRow[];
    const countSql = `SELECT COUNT(*) AS cnt FROM ${curFrom} ${whereSql}`;
    const cacheKey = countCache ? `${countSql}\0${JSON.stringify(curParams)}` : '';
    if (countCache) {
      const cachedTotal = countCache.get(cacheKey);
      if (cachedTotal !== undefined) {
        return { allRows, total: cachedTotal };
      }
    }
    const countRow = ctx.db
      .prepare(countSql)
      .get(...curParams) as { cnt: number };
    const total = Number(countRow.cnt);
    if (countCache) {
      if (countCache.size >= MAX_ISSUE_COUNT_CACHE_ENTRIES && !countCache.has(cacheKey)) {
        const oldest = countCache.keys().next().value;
        if (oldest !== undefined) countCache.delete(oldest);
      }
      countCache.set(cacheKey, total);
    }
    return { allRows, total };
  };

  let pageResult: { allRows: RawIssueProjectionRow[]; total: number } | null = null;
  if (q) {
    const lexicalFts = buildLexicalFtsQuery(q);
    if (lexicalFts && hasTable(ctx.db, 'issues_fts_v2')) {
      try {
        pageResult = runIssuePage(
          'issues_fts_v2 f JOIN issues i ON i.rowid = f.rowid',
          [...where, 'issues_fts_v2 MATCH ?'],
          [...params, lexicalFts],
          'ORDER BY bm25(issues_fts_v2, 10.0, 5.0, 1.0), i.updated_at DESC',
        );
      } catch {
        pageResult = null;
      }
    }
    if (!pageResult) {
      const likeWhere = [...where];
      const likeParams = [...params];
      const tokens = [...new Set(q.split(/\s+/).filter(Boolean))].slice(0, MAX_SEARCH_TOKENS);
      for (const tok of tokens) {
        const pat = escapeLikePattern(tok);
        likeWhere.push(`(i.id LIKE ? ESCAPE '\\' OR i.title LIKE ? ESCAPE '\\' OR i.body LIKE ? ESCAPE '\\')`);
        likeParams.push(pat, pat, pat);
      }
      pageResult = runIssuePage(fromSql, likeWhere, likeParams, orderSql);
    }
  } else {
    pageResult = runIssuePage(fromSql, where, params, orderSql);
  }

  const allRows = pageResult.allRows;
  const more = allRows.length > limit;
  const rows = more ? allRows.slice(0, limit) : allRows;
  const countRow = { cnt: pageResult.total };
  const stateCounts = ctx.stmtCountIssuesByState.get() as {
    open_cnt: number;
    closed_cnt: number;
    total_cnt: number;
  };

  return {
    at: ctx.getLatestSyncSeq(),
    counts: {
      open: Number(stateCounts.open_cnt),
      closed: Number(stateCounts.closed_cnt),
    },
    rows,
    more,
    offset,
    limit,
    total: Number(countRow.cnt),
  };
}

interface IssueProjectionBase {
  wire: DecodedIssueRecord;
  meta: Record<string, unknown>;
  state: 'open' | 'closed';
  stage: string | null;
  column: 'doing' | 'queued' | 'done';
  assignee: string;
  createdBy: string;
  ownerReplies: number | undefined;
  mark: unknown;
  reason: unknown;
  result: unknown;
  closedBy: unknown;
}

export interface ProjectIssueListItemOptions {
  /** Include full `body` on list items (default false to stay well under response-cache limit). */
  includeBody?: boolean;
}

export type ProjectedIssueListItem = Omit<
  DecodedIssueRecord,
  'body' | 'handle' | 'no' | 'sources' | 'dependsOn' | 'stateAt'
> & {
  body?: string;
  [key: string]: unknown;
};

/**
 * Shared pure base projection for a raw `issues` row used by the list endpoint.
 */
function projectIssueBase(
  row: RawIssueProjectionRow,
  rootId: string,
): IssueProjectionBase {
  const wire = mapRawIssueRow(row);
  const meta = wire.meta ?? {};
  const state: 'open' | 'closed' = isClosedIssueStatus(wire.status) ? 'closed' : 'open';
  const stage = extractIssueStage(meta);
  const column = wire.column ?? (state === 'closed' ? 'done' : 'queued');
  const createdBy = wire.createdBy ?? rootId;
  const ownerReplies =
    typeof meta.ownerReplies === 'number' && Number.isFinite(meta.ownerReplies)
      ? meta.ownerReplies
      : Array.isArray(meta.ownerReplies)
        ? meta.ownerReplies.length
        : undefined;
  const mark = meta.mark !== undefined && meta.mark !== null ? meta.mark : undefined;
  const reason =
    meta.reason ?? meta.closeReason ?? (wire.status === 'cancelled' ? 'not_planned' : undefined);
  const result = meta.result !== undefined && meta.result !== null ? meta.result : undefined;
  const closedBy =
    meta.closedBy !== undefined && meta.closedBy !== null ? meta.closedBy : undefined;

  return {
    wire,
    meta,
    state,
    stage,
    column,
    assignee: wire.assignee_id ?? rootId,
    createdBy,
    ownerReplies,
    mark,
    reason,
    result,
    closedBy,
  };
}

export function projectIssueListItem(
  row: RawIssueProjectionRow,
  rootId: string,
  openIssueIds: ReadonlySet<string>,
  blockedByMap: ReadonlyMap<string, string[]>,
  blocksMap: ReadonlyMap<string, string[]>,
  opts: ProjectIssueListItemOptions = {},
): ProjectedIssueListItem {
  const base = projectIssueBase(row, rootId);
  const { wire, meta } = base;
  const blockedBy = mergeBlockedBy(
    blockedByMap.get(wire.id),
    Array.isArray(meta.blockedBy) ? meta.blockedBy : undefined,
  );
  const openBlocks = (blocksMap.get(wire.id) ?? []).filter((id) => openIssueIds.has(id));
  const {
    body: fullBody,
    handle: _handle,
    no: _no,
    sources: _sources,
    dependsOn: _dependsOn,
    stateAt: _stateAt,
    ...wireWithoutRetiredFields
  } = wire;

  return {
    ...wireWithoutRetiredFields,
    ...(opts.includeBody === true ? { body: fullBody } : {}),
    state: base.state,
    stage: base.stage,
    column: base.column,
    assignee: base.assignee,
    blockedBy,
    blocks: openBlocks,
    ...(base.mark !== undefined ? { mark: base.mark } : {}),
    ...(base.reason !== undefined && base.reason !== null ? { reason: base.reason } : {}),
    ...(base.result !== undefined ? { result: base.result } : {}),
    ...(base.closedBy !== undefined ? { closedBy: base.closedBy } : {}),
    ...(base.ownerReplies !== undefined ? { ownerReplies: base.ownerReplies } : {}),
    createdBy: base.createdBy,
    createdAt: wire.created_at,
    updatedAt: wire.updated_at,
  };
}

export function queryIssueRowByIdOrNum(
  stmtById: StatementSync,
  stmtByNum: StatementSync,
  idOrNum: string,
): RawIssueProjectionRow | null {
  const trimmed = idOrNum.trim();
  if (!trimmed) return null;
  let row = stmtById.get(trimmed) as unknown as RawIssueProjectionRow | undefined;
  if (!row) {
    const numMatch = /^I?(\d+)$/i.exec(trimmed);
    if (numMatch) {
      row = stmtByNum.get(Number.parseInt(numMatch[1]!, 10)) as unknown as RawIssueProjectionRow | undefined;
    }
  }
  return row ?? null;
}

export function isIssueReadyToRun(
  db: DatabaseSync,
  state: 'open' | 'closed',
  blockedBy: readonly string[],
): boolean {
  if (state !== 'open') return false;
  if (blockedBy.length === 0) return true;
  const ph = sqlPlaceholders(blockedBy.length);
  const blockingOpen = db
    .prepare(`SELECT 1 FROM issues WHERE id IN (${ph}) AND status NOT IN ${CLOSED_ISSUE_SQL} LIMIT 1`)
    .get(...blockedBy);
  return !blockingOpen;
}

function histValEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a && b && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

function shouldKeepIssueSyncAction(action: DecodedSyncAction): boolean {
  const p = action.payload && typeof action.payload === 'object' && !Array.isArray(action.payload)
    ? (action.payload as Record<string, unknown>) : {};
  if (action.op === 'touch' || action.op === 'event' || p.touchOnly === true) return false;
  if (
    action.op === 'create' || action.op === 'close' || action.op === 'reopen' ||
    isClosedIssueStatus(typeof p.status === 'string' ? p.status : '') ||
    (action.op !== 'upsert' && action.op !== 'update')
  ) return true;
  return Object.keys(p).some((k) => MEANINGFUL_ISSUE_SYNC_KEYS.has(k) && p[k] !== undefined);
}

function isRedundantUpdatedHistoryEvent(ev: RoIssueEvent, prev: RoIssueEvent): boolean {
  if (ev.touchOnly === true) return true;
  if (ev.type !== 'updated') return false;
  if (ev.startsApprovalRound === true) return false;
  if (EXPLICIT_HISTORY_KEYS.some((k) => ev[k] !== undefined && ev[k] !== null && ev[k] !== '')) return false;
  if (DIFF_HISTORY_KEYS.some((k) => ev[k] !== undefined && !histValEqual(ev[k], prev[k]))) return false;
  return true;
}

function pickStr(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === 'string' && v.trim()) return v.trim();
  return undefined;
}

export interface IssueHistoryCloseEvent {
  id?: number;
  status?: string;
  closedBy?: string;
  inboxSeq?: number | null;
  createdAt?: number;
}

export function buildIssueHistory(
  issue: Pick<DecodedIssueRecord, 'id' | 'num' | 'title' | 'priority' | 'assignee_id' | 'parent_id' | 'created_at'>,
  meta: Record<string, unknown>,
  rawSyncHistory: readonly DecodedSyncAction[],
  opts: {
    rootId: string;
    metaNote: string;
    createdBy: string;
    updatedBy: string;
    defaultStage: string;
    blockedBy: readonly string[];
    closeEvents?: readonly IssueHistoryCloseEvent[];
  },
): RoIssueEvent[] {
  const { rootId, metaNote, createdBy, updatedBy, defaultStage, blockedBy, closeEvents } = opts;

  const closeById = new Map<number, string>();
  const closeByInboxSeq = new Map<number, string>();
  const closeEventsList = closeEvents ? [...closeEvents] : [];
  for (const ce of closeEventsList) {
    const actor = pickStr(ce.closedBy);
    if (!actor) continue;
    if (typeof ce.id === 'number' && Number.isFinite(ce.id)) closeById.set(ce.id, actor);
    if (typeof ce.inboxSeq === 'number' && Number.isFinite(ce.inboxSeq)) closeByInboxSeq.set(ce.inboxSeq, actor);
  }

  const resolveCloseEventActor = (
    p: Record<string, unknown>,
    ts: number,
    payloadStatus: string,
  ): string | undefined => {
    const closeId = typeof p.closeEventId === 'number' && Number.isFinite(p.closeEventId)
      ? p.closeEventId
      : typeof p.close_event_id === 'number' && Number.isFinite(p.close_event_id)
        ? p.close_event_id
        : undefined;
    if (closeId !== undefined && closeById.has(closeId)) return closeById.get(closeId);
    const closeInboxSeq = typeof p.closeInboxSeq === 'number' && Number.isFinite(p.closeInboxSeq)
      ? p.closeInboxSeq
      : typeof p.close_inbox_seq === 'number' && Number.isFinite(p.close_inbox_seq)
        ? p.close_inbox_seq
        : undefined;
    if (closeInboxSeq !== undefined && closeByInboxSeq.has(closeInboxSeq)) return closeByInboxSeq.get(closeInboxSeq);
    if (closeEventsList.length === 0) return undefined;
    const byTsAndStatus = closeEventsList.find(
      (ce) => ce.createdAt === ts && (!payloadStatus || ce.status === payloadStatus) && pickStr(ce.closedBy),
    );
    if (byTsAndStatus) return pickStr(byTsAndStatus.closedBy);
    const byTs = closeEventsList.find((ce) => ce.createdAt === ts && pickStr(ce.closedBy));
    return byTs ? pickStr(byTs.closedBy) : undefined;
  };

  const mapSyncActionToEvent = (
    action: DecodedSyncAction,
    isFirst: boolean,
    prevClosed: boolean,
  ): { event: RoIssueEvent; nextClosed: boolean } => {
    const p = action.payload && typeof action.payload === 'object' && !Array.isArray(action.payload)
      ? (action.payload as Record<string, unknown>) : {};
    const payloadStatus = typeof p.status === 'string' ? p.status.trim() : '';
    const payloadAction = typeof p.action === 'string' ? p.action.trim().toLowerCase() : '';
    const isClosedPayload = isClosedIssueStatus(payloadStatus);
    const explicitType =
      action.op === 'create' || payloadAction === 'create' ? 'created'
        : action.op === 'close' || payloadAction === 'close' ? 'closed'
          : action.op === 'reopen' || payloadAction === 'reopen' ? 'reopened'
            : payloadAction === 'update' ? 'updated'
              : null;
    const eventType =
      explicitType
      ?? (isFirst ? 'created'
        : isClosedPayload ? 'closed'
          : prevClosed && payloadStatus.length > 0 && !isClosedPayload && (action.op === 'upsert' || action.op === 'update')
            ? 'reopened'
            : action.op === 'update' || action.op === 'upsert' ? 'updated'
              : action.op || 'updated');
    const explicitBy = pickStr(p.by, p.actor_id);
    const eventBy =
      explicitBy
      ?? (eventType === 'created'
        ? pickStr(p.createdBy, p.created_by) ?? createdBy
        : eventType === 'closed'
          ? pickStr(p.closedBy, p.closed_by) ?? resolveCloseEventActor(p, action.ts, payloadStatus) ?? updatedBy
          : updatedBy);
    const evNeed = typeof p.need === 'string' ? p.need : isFirst && typeof meta.need === 'string' ? meta.need : undefined;
    const evMinutes = typeof p.minutes === 'number' ? p.minutes : isFirst && typeof meta.minutes === 'number' ? meta.minutes : undefined;
    const evPriorityFloor = p.priorityFloor !== undefined ? p.priorityFloor : isFirst ? meta.priorityFloor : undefined;
    const evBlockedBy = Array.isArray(p.blockedBy) ? p.blockedBy : isFirst && blockedBy.length > 0 ? blockedBy : undefined;
    const evDue = p.due ?? (isFirst ? meta.due : undefined);
    const evParent = pickStr(p.parent_id, p.parent, isFirst ? issue.parent_id : undefined);
    const evPriority = p.priority ?? (isFirst ? issue.priority : undefined);
    const evWhy = pickStr(p.why, p.reason);
    const nextClosed =
      eventType === 'closed' ? true
        : eventType === 'reopened' ? false
          : payloadStatus ? isClosedPayload
            : prevClosed;
    return {
      nextClosed,
      event: {
        type: eventType,
        at: action.ts,
        by: eventBy,
        assignee: pickStr(p.assignee_id, p.assigneeId, p.assignee) ?? issue.assignee_id ?? rootId,
        stage: pickStr(p.stage, p.status) ?? defaultStage,
        title: pickStr(p.title) ?? issue.title,
        no: issue.num,
        note: metaNote,
        ...(evNeed !== undefined ? { need: evNeed } : {}),
        ...(evMinutes !== undefined ? { minutes: evMinutes } : {}),
        ...(evPriorityFloor !== undefined ? { priorityFloor: evPriorityFloor } : {}),
        ...(evBlockedBy !== undefined ? { blockedBy: evBlockedBy } : {}),
        ...(evDue !== undefined && evDue !== null ? { due: evDue } : {}),
        ...(evParent !== undefined ? { parent: evParent } : {}),
        ...(evPriority !== undefined && evPriority !== null ? { priority: evPriority } : {}),
        ...(typeof p.startsApprovalRound === 'boolean' ? { startsApprovalRound: p.startsApprovalRound } : {}),
        ...(p.decision !== undefined ? { decision: p.decision } : {}),
        ...(p.approved !== undefined ? { approved: p.approved } : {}),
        ...(p.rejected !== undefined ? { rejected: p.rejected } : {}),
        ...(p.approval !== undefined ? { approval: p.approval } : {}),
        ...(p.result !== undefined ? { result: p.result } : {}),
        ...(typeof p.reason === 'string' && p.reason.trim() ? { reason: p.reason.trim() } : {}),
        ...(evWhy !== undefined ? { why: evWhy } : {}),
        sources: [],
      },
    };
  };

  if (Array.isArray(meta.history) && meta.history.length > 0) {
    const history: RoIssueEvent[] = [];
    let lastMigratedAt = 0;
    for (const rawEv of meta.history) {
      if (!rawEv || typeof rawEv !== 'object' || Array.isArray(rawEv)) continue;
      const ev = rawEv as Record<string, unknown>;
      const at = typeof ev.at === 'number' && Number.isFinite(ev.at) ? ev.at : issue.created_at;
      if (at > lastMigratedAt) lastMigratedAt = at;
      if (ev.touchOnly === true) continue;
      const item: RoIssueEvent = {
        ...ev,
        type: typeof ev.type === 'string' && ev.type ? ev.type : 'updated',
        at,
        by: typeof ev.by === 'string' && ev.by ? ev.by : createdBy,
        sources: [],
      };
      if (history.length > 0 && isRedundantUpdatedHistoryEvent(item, history[history.length - 1]!)) continue;
      history.push(item);
    }
    const lastMigrated = history[history.length - 1];
    let prevClosed = Boolean(
      lastMigrated && (
        lastMigrated.type === 'closed' ||
        isClosedIssueStatus(typeof lastMigrated.stage === 'string' ? lastMigrated.stage : '')
      ),
    );
    for (const action of rawSyncHistory) {
      if (action.ts > lastMigratedAt && shouldKeepIssueSyncAction(action)) {
        const mapped = mapSyncActionToEvent(action, false, prevClosed);
        prevClosed = mapped.nextClosed;
        history.push(mapped.event);
      }
    }
    return history;
  }

  const keptSync = rawSyncHistory.filter((action) => shouldKeepIssueSyncAction(action));
  if (keptSync.length > 0) {
    const history: RoIssueEvent[] = [];
    let prevClosed = false;
    for (let idx = 0; idx < keptSync.length; idx += 1) {
      const mapped = mapSyncActionToEvent(keptSync[idx]!, idx === 0, prevClosed);
      prevClosed = mapped.nextClosed;
      history.push(mapped.event);
    }
    return history;
  }

  return [
    {
      type: 'created',
      at: issue.created_at,
      by: createdBy,
      assignee: issue.assignee_id ?? rootId,
      stage: defaultStage,
      title: issue.title,
      no: issue.num,
      note: metaNote,
      ...(typeof meta.need === 'string' ? { need: meta.need } : {}),
      ...(typeof meta.minutes === 'number' ? { minutes: meta.minutes } : {}),
      ...(meta.priorityFloor !== undefined ? { priorityFloor: meta.priorityFloor } : {}),
      ...(blockedBy.length > 0 ? { blockedBy: [...blockedBy] } : {}),
      ...(meta.due !== undefined && meta.due !== null ? { due: meta.due } : {}),
      ...(issue.parent_id ? { parent: issue.parent_id } : {}),
      priority: issue.priority,
      ...(typeof meta.startsApprovalRound === 'boolean' ? { startsApprovalRound: meta.startsApprovalRound } : {}),
      ...(typeof meta.why === 'string' && meta.why.trim() ? { why: meta.why.trim() } : {}),
      sources: [],
    },
  ];
}
