import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { forEachChunk, getTableIndexes, hasTable, hasTableColumn, sqlPlaceholders } from '../db.ts';
import { isClosedIssueStatus } from '../issue-status.ts';
import { nonCancelledInboxSqlPredicate } from '../owner-inbox.ts';
import { UNREAD_CUTOVER_KEY, normalizeInboxSeq, parseTabSeenJson } from '../watermarks.ts';
import { noteKnownExposedIssueIds } from './freshness.ts';
import { getOrSyncOwnerRailInboxIndex, type OwnerRailInboxIndex } from './inbox-index.ts';
import {
  OWNER_REQUEST_SELECT_COLS,
  batchLoadLatestCloseCreatedAt,
  mapRequestRow,
  type RawOwnerRequestRow,
} from './requests-and-closures.ts';
import {
  DELIVERABLE_CHUNK_SIZE,
  parseClosedUnreadFlags,
  type CachedExposedIssueRow,
  type OwnerRailCloseSummary,
  type OwnerRailItem,
  type OwnerRailProjection,
  type OwnerRailRequestSummary,
} from './types.ts';

export interface CachedOpenRequestEntry {
  summary: OwnerRailRequestSummary;
  ibSeq: number | null;
  ibDeliverAt: number;
  ibCreatedAt: number;
}

export interface CachedOwnerRailProjectionEntry {
  prevTransitionAt: number;
  nextTransitionAt: number;
  projection: OwnerRailProjection;
}

export interface OwnerRailBaseSnapshot {
  railFreshnessToken: string;
  allExposedRows: CachedExposedIssueRow[];
  openRequestsRaw: CachedOpenRequestEntry[];
  latestCloseAtByIssue: Map<string, number>;
  latestCloseEventByIssue: Map<string, OwnerRailCloseSummary | null>;
  latestDeliverableAtByClosedUnreadIssue: Map<string, number>;
  deliverableAtByClosedUnreadIssue: Map<string, Map<string, number>>;
  ownerStateByIssue: Map<
    string,
    { lastReadSeq: number; lastReadAt: number; manualUnread: boolean; starred: boolean; tabSeen: Record<string, number> }
  >;
  inboxIdx: OwnerRailInboxIndex | null;
  projectedByOpts: Map<string, CachedOwnerRailProjectionEntry>;
}

export interface OwnerRailQueryCache {
  sv: number;
  hasExposedCol: boolean;
  hasInbox: boolean;
  hasCloseEvents: boolean;
  hasCloseEventsIndex: boolean;
  hasDeliverables: boolean;
  hasDeliverableRemovedCol: boolean;
  hasDeliverableHumanExposedCol: boolean;
  stmtExposedAll: StatementSync | null;
  stmtIssueById: StatementSync | null;
  stmtOpenRequestsAll: StatementSync | null;
  stmtLatestCloseAtAll: StatementSync | null;
  stmtLatestCloseForIssue: StatementSync | null;
  stmtUnreadCutoverAt: StatementSync | null;
  stmtOwnerIssueStateAll: StatementSync | null;
  snapshot: OwnerRailBaseSnapshot | null;
}

export const ownerRailQueryCacheByDb = new WeakMap<DatabaseSync, OwnerRailQueryCache>();

export function createOwnerRailQueryCache(db: DatabaseSync, sv: number): OwnerRailQueryCache {
  const hasExposedCol = hasTableColumn(db, 'issues', 'owner_exposed_at');
  if (!hasExposedCol) {
    return {
      sv,
      hasExposedCol: false,
      hasInbox: false,
      hasCloseEvents: false,
      hasCloseEventsIndex: false,
      hasDeliverables: false,
      hasDeliverableRemovedCol: false,
      hasDeliverableHumanExposedCol: false,
      stmtExposedAll: null,
      stmtIssueById: null,
      stmtOpenRequestsAll: null,
      stmtLatestCloseAtAll: null,
      stmtLatestCloseForIssue: null,
      stmtUnreadCutoverAt: null,
      stmtOwnerIssueStateAll: null,
      snapshot: null,
    };
  }

  const hasIssueMeta = hasTableColumn(db, 'issues', 'meta');
  const metaSelect = hasIssueMeta ? 'meta' : 'NULL AS meta';
  const hasInbox = hasTable(db, 'inbox');
  const hasOwnerRequests = hasTable(db, 'owner_requests');
  const hasCloseEvents = hasTable(db, 'issue_close_events');
  const closeIndexes = hasCloseEvents ? getTableIndexes(db, 'issue_close_events') : new Set<string>();
  const hasCloseEventsIndex = closeIndexes.has('idx_issue_close_events_issue');

  const hasOwnerIssueState = hasTable(db, 'owner_issue_state');
  const hasStarred = hasOwnerIssueState && hasTableColumn(db, 'owner_issue_state', 'starred');
  const starCol = hasStarred ? 'starred' : '0 AS starred';

  const hasDeliverables = hasTable(db, 'deliverables');
  const hasDeliverableRemovedCol =
    hasDeliverables && hasTableColumn(db, 'deliverables', 'removed_from_source');
  const hasDeliverableHumanExposedCol =
    hasDeliverables && hasTableColumn(db, 'deliverables', 'human_exposed_at');

  const hadRequest = hasOwnerRequests
    ? 'EXISTS (SELECT 1 FROM owner_requests r WHERE r.issue_id = issues.id)'
    : '0';
  const hasDeliverable = hasDeliverables
    ? `EXISTS (SELECT 1 FROM deliverables d WHERE d.source_kind = 'issue' AND d.source_id = issues.id${hasDeliverableRemovedCol ? ' AND d.removed_from_source = 0' : ''}${hasDeliverableHumanExposedCol ? " AND (d.human_exposed_at IS NOT NULL OR d.message_id NOT LIKE 'inbox:%')" : ''})`
    : '0';
  const stmtExposedAll = db.prepare(
    `SELECT id, num, title, status, priority, assignee_id, defer_until, created_by, created_at, updated_at, owner_exposed_at, ${metaSelect}, ${hadRequest} AS had_request, ${hasDeliverable} AS has_deliverable
     FROM issues
     WHERE owner_exposed_at IS NOT NULL`,
  );

  const stmtIssueById = db.prepare(
    `SELECT id, num, title, status, priority, assignee_id, defer_until, created_by, created_at, updated_at, owner_exposed_at, ${metaSelect}
     FROM issues
     WHERE id = ?
     LIMIT 1`,
  );

  const stmtOpenRequestsAll = hasOwnerRequests
    ? db.prepare(
        hasInbox
          ? `SELECT ${OWNER_REQUEST_SELECT_COLS},
                    ib.seq AS ib_seq,
                    ib.deliver_at AS ib_deliver_at,
                    ib.created_at AS ib_created_at
             FROM owner_requests r
             LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
             WHERE r.resolved_at IS NULL
               AND (ib.seq IS NULL OR ${nonCancelledInboxSqlPredicate('ib')})
             ORDER BY r.created_at DESC, r.inbox_seq DESC`
          : `SELECT ${OWNER_REQUEST_SELECT_COLS},
                    NULL AS ib_seq,
                    0 AS ib_deliver_at,
                    0 AS ib_created_at
             FROM owner_requests r
             WHERE r.resolved_at IS NULL
             ORDER BY r.created_at DESC, r.inbox_seq DESC`,
      )
    : null;

  const stmtLatestCloseAtAll =
    hasCloseEvents && hasCloseEventsIndex
      ? db.prepare(
          `SELECT issue_id, MAX(created_at) AS max_at
           FROM issue_close_events
           GROUP BY issue_id`,
        )
      : null;

  const stmtLatestCloseForIssue = hasCloseEvents
    ? db.prepare(
        `SELECT id, issue_id, status, summary, closed_by, inbox_seq, created_at
         FROM issue_close_events
         WHERE issue_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
    : null;

  const hasKernelMeta = hasTable(db, 'kernel_meta');

  const stmtUnreadCutoverAt = hasKernelMeta
    ? db.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
    : null;

  const stmtOwnerIssueStateAll = hasOwnerIssueState
    ? db.prepare(
        `SELECT issue_id, last_read_seq, last_read_at, manual_unread, ${starCol}, tab_seen_json
         FROM owner_issue_state`,
      )
    : null;

  return {
    sv,
    hasExposedCol: true,
    hasInbox,
    hasCloseEvents,
    hasCloseEventsIndex,
    hasDeliverables,
    hasDeliverableRemovedCol,
    hasDeliverableHumanExposedCol,
    stmtExposedAll,
    stmtIssueById,
    stmtOpenRequestsAll,
    stmtLatestCloseAtAll,
    stmtLatestCloseForIssue,
    stmtUnreadCutoverAt,
    stmtOwnerIssueStateAll,
    snapshot: null,
  };
}

export function loadOwnerRailBaseSnapshot(
  db: DatabaseSync,
  cache: OwnerRailQueryCache,
  nowMs: number,
  railFreshnessToken: string,
): OwnerRailBaseSnapshot {
  const allExposedRows = (cache.stmtExposedAll?.all() ?? []) as unknown as CachedExposedIssueRow[];
  const exposedIdSet = new Set<string>();
  const allIds: string[] = [];
  for (const r of allExposedRows) {
    exposedIdSet.add(r.id);
    allIds.push(r.id);
  }

  const ownerStateByIssue = new Map<
    string,
    { lastReadSeq: number; lastReadAt: number; manualUnread: boolean; starred: boolean; tabSeen: Record<string, number> }
  >();
  if (cache.stmtOwnerIssueStateAll) {
    const stateRows = cache.stmtOwnerIssueStateAll.all() as unknown as Array<{
      issue_id: string;
      last_read_seq: number;
      last_read_at: number;
      manual_unread: number;
      starred: number;
      tab_seen_json?: string;
    }>;
    for (const r of stateRows) {
      const starred = Number(r.starred ?? 0) === 1;
      ownerStateByIssue.set(r.issue_id, {
        lastReadSeq: normalizeInboxSeq(Number(r.last_read_seq ?? 0)),
        lastReadAt: Number(r.last_read_at ?? 0),
        manualUnread: Number(r.manual_unread ?? 0) === 1,
        starred,
        tabSeen: parseTabSeenJson(r.tab_seen_json),
      });
      if (starred && !exposedIdSet.has(r.issue_id) && cache.stmtIssueById) {
        const extra = cache.stmtIssueById.get(r.issue_id) as unknown as
          | CachedExposedIssueRow
          | undefined;
        if (extra) {
          allExposedRows.push(extra);
          exposedIdSet.add(extra.id);
          allIds.push(extra.id);
        }
      }
    }
  }

  if (allIds.length > 0) {
    noteKnownExposedIssueIds(db, allIds);
  }

  const openRequestsRaw: CachedOpenRequestEntry[] = [];
  if (allExposedRows.length > 0 && cache.stmtOpenRequestsAll) {
    const reqRows = cache.stmtOpenRequestsAll.all() as unknown as Array<
      RawOwnerRequestRow & {
        ib_seq: number | null;
        ib_deliver_at: number | null;
        ib_created_at: number | null;
      }
    >;
    for (const r of reqRows) {
      openRequestsRaw.push({
        summary: mapRequestRow(r),
        ibSeq: r.ib_seq !== null && r.ib_seq !== undefined ? Number(r.ib_seq) : null,
        ibDeliverAt: Number(r.ib_deliver_at ?? 0),
        ibCreatedAt: Number(r.ib_created_at ?? 0),
      });
    }
  }

  let latestCloseAtByIssue = new Map<string, number>();
  if (allExposedRows.length > 0 && cache.hasCloseEvents) {
    if (cache.stmtLatestCloseAtAll) {
      const closeRows = cache.stmtLatestCloseAtAll.all() as unknown as Array<{
        issue_id: string;
        max_at: number | null;
      }>;
      for (const r of closeRows) {
        if (r.max_at !== null && r.max_at !== undefined) {
          latestCloseAtByIssue.set(r.issue_id, Number(r.max_at));
        }
      }
    } else {
      latestCloseAtByIssue = batchLoadLatestCloseCreatedAt(db, allIds);
    }
  }

  const latestDeliverableAtByClosedUnreadIssue = new Map<string, number>();
  const deliverableAtByClosedUnreadIssue = new Map<string, Map<string, number>>();
  if (allExposedRows.length > 0 && cache.hasDeliverables) {
    const closedUnreadIds: string[] = [];
    for (const r of allExposedRows) {
      if (
        r.owner_exposed_at === null ||
        r.owner_exposed_at === undefined ||
        !isClosedIssueStatus(r.status)
      ) {
        continue;
      }
      if (parseClosedUnreadFlags(r).closedUnread) {
        closedUnreadIds.push(r.id);
      }
    }
    if (closedUnreadIds.length > 0) {
      let unreadCutoverAt = 0;
      if (cache.stmtUnreadCutoverAt) {
        const cutRow = cache.stmtUnreadCutoverAt.get(UNREAD_CUTOVER_KEY) as
          | { val?: string }
          | undefined;
        const parsedCut = Number(cutRow?.val ?? 0);
        if (Number.isFinite(parsedCut) && parsedCut > 0) unreadCutoverAt = Math.trunc(parsedCut);
      }
      const removedClause = cache.hasDeliverableRemovedCol ? 'AND removed_from_source = 0' : '';
      const exposedClause = cache.hasDeliverableHumanExposedCol
        ? "AND (human_exposed_at IS NOT NULL OR message_id NOT LIKE 'inbox:%')"
        : '';
      forEachChunk(closedUnreadIds, DELIVERABLE_CHUNK_SIZE, (chunk) => {
        const ph = sqlPlaceholders(chunk.length);
        const rows = db
          .prepare(
            `SELECT source_id, file_path, MAX(at) AS max_at
             FROM deliverables
             WHERE source_kind = 'issue'
               AND source_id IN (${ph})
               ${removedClause}
               ${exposedClause}
             GROUP BY source_id, file_path`,
          )
          .all(...chunk) as unknown as Array<{ source_id: string; file_path: string; max_at: number | null }>;
        for (const row of rows) {
          const maxAt = Math.trunc(Number(row.max_at ?? 0));
          if (Number.isFinite(maxAt) && maxAt > 0 && (unreadCutoverAt === 0 || maxAt >= unreadCutoverAt)) {
            latestDeliverableAtByClosedUnreadIssue.set(row.source_id, Math.max(latestDeliverableAtByClosedUnreadIssue.get(row.source_id) ?? 0, maxAt));
            let byPath = deliverableAtByClosedUnreadIssue.get(row.source_id);
            if (!byPath) { byPath = new Map(); deliverableAtByClosedUnreadIssue.set(row.source_id, byPath); }
            byPath.set(row.file_path, maxAt);
          }
        }
      });
    }
  }

  const inboxIdx =
    allExposedRows.length > 0 && cache.hasInbox ? getOrSyncOwnerRailInboxIndex(db, nowMs) : null;

  return {
    railFreshnessToken,
    allExposedRows,
    openRequestsRaw,
    latestCloseAtByIssue,
    latestCloseEventByIssue: new Map(),
    latestDeliverableAtByClosedUnreadIssue,
    deliverableAtByClosedUnreadIssue,
    ownerStateByIssue,
    inboxIdx,
    projectedByOpts: new Map(),
  };
}

export function cloneOwnerRailItem(item: OwnerRailItem): OwnerRailItem {
  return {
    ...item,
    openRequests: item.openRequests.length > 0 ? item.openRequests.map((r) => ({ ...r })) : [],
    latestClose: item.latestClose ? { ...item.latestClose } : null,
  };
}

export function cloneOwnerRailProjection(src: OwnerRailProjection): OwnerRailProjection {
  return {
    pending: src.pending.map(cloneOwnerRailItem),
    recent: src.recent.map(cloneOwnerRailItem),
    counts: { ...src.counts },
    ...(src.hasMoreRecent ? { hasMoreRecent: true } : {}),
  };
}

export function computeOwnerRailTransitionBounds(
  snap: OwnerRailBaseSnapshot,
  nowMs: number,
): { prevTransitionAt: number; nextTransitionAt: number } {
  let prevTransitionAt = Number.NEGATIVE_INFINITY;
  let nextTransitionAt = Number.POSITIVE_INFINITY;
  for (const entry of snap.openRequestsRaw) {
    if (entry.ibSeq !== null && entry.ibDeliverAt > entry.ibCreatedAt) {
      if (entry.ibDeliverAt <= nowMs) {
        if (entry.ibDeliverAt > prevTransitionAt) prevTransitionAt = entry.ibDeliverAt;
      } else if (entry.ibDeliverAt < nextTransitionAt) {
        nextTransitionAt = entry.ibDeliverAt;
      }
    }
  }
  if (snap.inboxIdx && snap.inboxIdx.delayedBySeq.size > 0) {
    for (const d of snap.inboxIdx.delayedBySeq.values()) {
      if (d.deliverAt <= nowMs) {
        if (d.deliverAt > prevTransitionAt) prevTransitionAt = d.deliverAt;
      } else if (d.deliverAt < nextTransitionAt) {
        nextTransitionAt = d.deliverAt;
      }
    }
  }
  return { prevTransitionAt, nextTransitionAt };
}
