import type { DatabaseSync } from 'node:sqlite';
import { forEachChunk, sqlPlaceholders } from '../db.ts';
import { CLOSED_ISSUE_SQL, isClosedIssueStatus } from '../issue-status.ts';
import {
  extractIssueStage,
  mapRawIssueRow,
  mergeBlockedBy,
  type DecodedIssueRecord,
  type RawIssueProjectionRow,
} from '../record-helpers.ts';

const ID_CHUNK_SIZE = 500;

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
