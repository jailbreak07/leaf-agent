import type { DatabaseSync } from 'node:sqlite';
import {
  RELEASE_CANARY_ACTOR_ID,
  inboxUploadRefs,
  buildLexicalFtsQuery,
  buildMultiTokenLikeWhere,
} from '../../platform/src/index.ts';
import { hasTable, hasTableColumn, parseJsonObject } from './db.ts';
import { inboxDeliveryReadySql } from './owner-inbox.ts';
import {
  batchLoadLatestCloseEvents,
  deliveredInboxSqlPredicate,
  queryIssueOwnerRequests,
  resolveCanonicalIssueResult,
} from './owner-rail-ro.ts';
import {
  parseParticipants,
  resolveEffectiveOwnerSignal,
} from './issue-status.ts';
import { issueListStatusFilter, LEGACY_CLOSED_SQL } from './issue-list-status.ts';

const ISSUE_LIST_COLS =
  'id, num, title, status, priority, assignee_id, parent_id, created_by, participants, defer_until, updated_at';

const META_DEFERRED_SQL = `
  COALESCE(
    (
      json_valid(i.meta)
      AND (
        COALESCE(json_extract(i.meta, '$.stage'), 'todo') = 'parked'
        OR COALESCE(
          CASE
            WHEN json_type(i.meta, '$.wakeAt.at') IN ('integer', 'real')
              THEN CAST(json_extract(i.meta, '$.wakeAt.at') AS INTEGER)
            WHEN json_type(i.meta, '$.wakeAt') IN ('integer', 'real')
              THEN CAST(json_extract(i.meta, '$.wakeAt') AS INTEGER)
            ELSE NULL
          END > ?,
          0
        )
        OR COALESCE(
          CASE
            WHEN json_type(i.meta, '$.revisitAt.at') IN ('integer', 'real')
              THEN CAST(json_extract(i.meta, '$.revisitAt.at') AS INTEGER)
            WHEN json_type(i.meta, '$.revisitAt') IN ('integer', 'real')
              THEN CAST(json_extract(i.meta, '$.revisitAt') AS INTEGER)
            ELSE NULL
          END > ?,
          0
        )
      )
    ),
    0
  )
`;

export interface QueryRootBacklogOptions {
  rootId?: string | null;
  nowMs?: number | null;
}

export interface RootBacklogState {
  rootId: string;
  nowMs: number;
  busyWorkerIds: Set<string>;
  busyDirectWorkerIds: Set<string>;
  activeWorkerIssueIds: Set<string>;
  busyWorkersByIssue: Map<string, Set<string>>;
  hasIssues: boolean;
  priorityExpr: string;
  numExpr: string;
  assigneeExpr: string;
  notArchivedExpr: string;
  isDeferredExpr: string;
  deferParams: Array<string | number>;
  isReadyExpr: string;
  readyParams: Array<string | number>;
  backlogWhereSql: string;
  backlogWhereParams: Array<string | number>;
}

/**
 * Single Source of Truth for root backlog classification (`ready_todo` + active non-deferred `doing`),
 * shared by `queryRootCapacitySnapshot` (`<world>` `<active_issues>`) and `queryIssueList` (`ctx issue list --backlog`).
 * Strictly read-only and never reads the JS wall clock (`Date.now()` / `new Date()`).
 */
export function buildRootBacklogState(
  db: DatabaseSync,
  opts: QueryRootBacklogOptions = {},
): RootBacklogState {
  const explicitNowMs =
    typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? Math.floor(opts.nowMs) : null;
  const nowMs =
    explicitNowMs !== null
      ? explicitNowMs
      : Number(
          (
            db
              .prepare(`SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms`)
              .get() as { now_ms?: number } | undefined
          )?.now_ms ?? 0,
        );

  const hasActors = hasTable(db, 'actors');
  const explicitRootId =
    typeof opts.rootId === 'string' && opts.rootId.trim() ? opts.rootId.trim() : '';
  let rootId = explicitRootId;
  let hasAnyActors = false;
  if (hasActors) {
    if (!rootId) {
      try {
        const rootRow = db
          .prepare(
            `SELECT id FROM actors
             WHERE kind = 'root' AND status NOT IN ('exited', 'killed', 'closed')
             ORDER BY updated_at DESC, id ASC LIMIT 1`,
          )
          .get() as { id?: string } | undefined;
        if (rootRow?.id) rootId = rootRow.id;
      } catch {
        // Fallback below
      }
    }
    if (!explicitRootId && !rootId) {
      try {
        hasAnyActors = Boolean(db.prepare(`SELECT 1 FROM actors LIMIT 1`).get());
      } catch {
        hasAnyActors = false;
      }
    }
  }
  const allowBootstrapAgent1 = !explicitRootId && !rootId && (!hasActors || !hasAnyActors);
  if (!rootId) rootId = 'root';

  const busyWorkerIds = new Set<string>();
  const busyDirectWorkerIds = new Set<string>();
  const activeWorkerIssueIds = new Set<string>();
  const busyWorkersByIssue = new Map<string, Set<string>>();

  const bindWorkerIssue = (workerId: string, issueId: string | null | undefined) => {
    const trimmed = typeof issueId === 'string' ? issueId.trim() : '';
    if (!trimmed) return;
    activeWorkerIssueIds.add(trimmed);
    let set = busyWorkersByIssue.get(trimmed);
    if (!set) {
      set = new Set<string>();
      busyWorkersByIssue.set(trimmed, set);
    }
    set.add(workerId);
  };

  if (hasActors) {
    const runningAttemptActorIds = new Set<string>();
    if (hasTable(db, 'turn_attempts')) {
      try {
        const rows = db
          .prepare(`SELECT DISTINCT actor_id FROM turn_attempts WHERE status = 'running'`)
          .all() as Array<{ actor_id: string }>;
        for (const r of rows) {
          if (r.actor_id) runningAttemptActorIds.add(r.actor_id);
        }
      } catch {
        // Minimal schema fallback
      }
    }

    const pendingInboxActorIds = new Set<string>();
    if (hasTable(db, 'inbox')) {
      try {
        const hasDeliveredAt = hasTableColumn(db, 'inbox', 'delivered_at');
        const rows = db
          .prepare(
            `SELECT DISTINCT target_actor_id FROM inbox
             WHERE drained_at IS NULL AND target_actor_id != 'user'
               AND target_actor_id IN (SELECT id FROM actors WHERE kind = 'worker' AND status = 'idle')
               AND read_urgency != 'next'
               AND kind != 'discovery_hint'
               AND ${inboxDeliveryReadySql('inbox', hasDeliveredAt)}
               AND (deliver_at <= ? OR deliver_at <= created_at)`,
          )
          .all(nowMs) as Array<{ target_actor_id: string }>;
        for (const r of rows) {
          if (r.target_actor_id) pendingInboxActorIds.add(r.target_actor_id);
        }
      } catch {
        // Minimal schema fallback
      }
    }

    try {
      const hasParentId = hasTableColumn(db, 'actors', 'parent_id');
      const hasIssueId = hasTableColumn(db, 'actors', 'issue_id');
      const workerRows = db
        .prepare(
          `SELECT id, status,
             ${hasParentId ? 'parent_id' : 'NULL AS parent_id'},
             ${hasIssueId ? 'issue_id' : 'NULL AS issue_id'}
           FROM actors
           WHERE kind = 'worker'
             AND id != ?
             AND status NOT IN ('exited', 'killed', 'closed', 'held')`,
        )
        .all(RELEASE_CANARY_ACTOR_ID) as Array<{
        id: string;
        status: string;
        parent_id: string | null;
        issue_id: string | null;
      }>;

      for (const w of workerRows) {
        const isBusy =
          w.status === 'running' ||
          runningAttemptActorIds.has(w.id) ||
          (w.status === 'idle' && pendingInboxActorIds.has(w.id));
        if (!isBusy) continue;
        busyWorkerIds.add(w.id);
        if (w.parent_id === rootId) {
          busyDirectWorkerIds.add(w.id);
        }
        bindWorkerIssue(w.id, w.issue_id);
      }
    } catch {
      // Minimal schema fallback
    }

    if (busyWorkerIds.size > 0) {
      const busyIdsJson = JSON.stringify([...busyWorkerIds]);
      if (hasTable(db, 'actor_issues')) {
        try {
          const rows = db
            .prepare(
              `SELECT actor_id, issue_id FROM actor_issues
               WHERE actor_id IN (SELECT value FROM json_each(?))`,
            )
            .all(busyIdsJson) as Array<{ actor_id: string; issue_id: string | null }>;
          for (const r of rows) {
            bindWorkerIssue(r.actor_id, r.issue_id);
          }
        } catch {
          // Minimal schema fallback
        }
      }
      if (hasTable(db, 'issues') && hasTableColumn(db, 'issues', 'assignee_id')) {
        try {
          const rows = db
            .prepare(
              `SELECT id FROM issues
               WHERE assignee_id IN (SELECT value FROM json_each(?))
                 AND status NOT IN ('done', 'cancelled')`,
            )
            .all(busyIdsJson) as Array<{ id: string | null }>;
          for (const r of rows) {
            if (r.id?.trim()) activeWorkerIssueIds.add(r.id.trim());
          }
        } catch {
          // Minimal schema fallback
        }
      }
    }
  }

  const hasIssues = hasTable(db, 'issues');
  if (!hasIssues) {
    return {
      rootId,
      nowMs,
      busyWorkerIds,
      busyDirectWorkerIds,
      activeWorkerIssueIds,
      busyWorkersByIssue,
      hasIssues: false,
      priorityExpr: '2',
      numExpr: '0',
      assigneeExpr: 'NULL',
      notArchivedExpr: '',
      isDeferredExpr: '0',
      deferParams: [],
      isReadyExpr: '1',
      readyParams: [],
      backlogWhereSql: '1 = 0',
      backlogWhereParams: [],
    };
  }

  const hasMeta = hasTableColumn(db, 'issues', 'meta');
  const hasDeferUntil = hasTableColumn(db, 'issues', 'defer_until');
  const hasOwnerSignal = hasTableColumn(db, 'issues', 'owner_signal');
  const hasAssigneeId = hasTableColumn(db, 'issues', 'assignee_id');
  const hasPriority = hasTableColumn(db, 'issues', 'priority');
  const hasNum = hasTableColumn(db, 'issues', 'num');
  const hasOwnerRequests = hasTable(db, 'owner_requests');
  const hasInbox = hasTable(db, 'inbox');
  const hasIssueDeps = hasTable(db, 'issue_deps');

  const notArchivedExpr = hasMeta
    ? `CASE WHEN json_valid(i.meta) THEN COALESCE(json_extract(i.meta, '$.archived'), 0) ELSE 0 END = 0`
    : '';

  const deferParts: string[] = [];
  const deferParams: Array<string | number> = [];
  if (hasDeferUntil) {
    deferParts.push(`(i.defer_until IS NOT NULL AND (i.defer_until <= 0 OR i.defer_until > ?))`);
    deferParams.push(nowMs);
  }
  if (hasMeta) {
    deferParts.push(META_DEFERRED_SQL);
    deferParams.push(nowMs, nowMs);
  }
  const isDeferredExpr = deferParts.length > 0 ? `(${deferParts.join(' OR ')})` : '0';

  const readyClauses: string[] = [];
  const readyParams: Array<string | number> = [];
  if (hasOwnerSignal) {
    readyClauses.push(`COALESCE(LOWER(TRIM(i.owner_signal)), '') != 'needs_decision'`);
  }
  if (hasOwnerRequests) {
    if (hasInbox) {
      readyClauses.push(
        `NOT EXISTS (
           SELECT 1 FROM owner_requests r
           LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
           WHERE r.issue_id = i.id
             AND r.resolved_at IS NULL
             AND (ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})
         )`,
      );
      readyParams.push(nowMs);
    } else {
      readyClauses.push(
        `NOT EXISTS (SELECT 1 FROM owner_requests r WHERE r.issue_id = i.id AND r.resolved_at IS NULL)`,
      );
    }
  }
  if (hasAssigneeId) {
    if (allowBootstrapAgent1) {
      readyClauses.push(
        `(i.assignee_id IS NULL OR TRIM(i.assignee_id) = '' OR i.assignee_id IN (?, 'agent1'))`,
      );
    } else {
      readyClauses.push(`(i.assignee_id IS NULL OR TRIM(i.assignee_id) = '' OR i.assignee_id = ?)`);
    }
    readyParams.push(rootId);
  }
  if (activeWorkerIssueIds.size > 0) {
    readyClauses.push(`i.id NOT IN (SELECT value FROM json_each(?))`);
    readyParams.push(JSON.stringify([...activeWorkerIssueIds]));
  }
  if (hasIssueDeps) {
    readyClauses.push(
      `NOT EXISTS (
         SELECT 1 FROM issue_deps d
         JOIN issues b ON b.id = d.blocked_by_id
         WHERE d.issue_id = i.id AND b.status NOT IN ('done', 'cancelled')
       )`,
    );
  }
  const isReadyExpr = readyClauses.length > 0 ? `(${readyClauses.join(' AND ')})` : '1';

  const priorityExpr = hasPriority ? 'COALESCE(i.priority, 2)' : '2';
  const numExpr = hasNum ? 'COALESCE(i.num, 0)' : '0';
  const assigneeExpr = hasAssigneeId ? 'i.assignee_id' : 'NULL';

  const backlogParts = [
    ...(notArchivedExpr ? [notArchivedExpr] : []),
    `NOT (${isDeferredExpr})`,
    `(i.status = 'doing' OR (i.status = 'todo' AND ${isReadyExpr}))`,
  ];
  const backlogWhereSql = `(${backlogParts.join(' AND ')})`;
  const backlogWhereParams = [...deferParams, ...readyParams];

  return {
    rootId,
    nowMs,
    busyWorkerIds,
    busyDirectWorkerIds,
    activeWorkerIssueIds,
    busyWorkersByIssue,
    hasIssues: true,
    priorityExpr,
    numExpr,
    assigneeExpr,
    notArchivedExpr,
    isDeferredExpr,
    deferParams,
    isReadyExpr,
    readyParams,
    backlogWhereSql,
    backlogWhereParams,
  };
}

export interface IssueListFilter {
  backlog?: boolean;
  rootId?: string;
  page?: number;
  status?: string;
  assigneeId?: string;
  participantId?: string;
  parentId?: string;
  grep?: string;
  onlyParked?: boolean;
  limit?: number;
  nowMs?: number;
}

export interface IssueListRow extends Record<string, unknown> {
  participants: string[];
}

const MAX_GREP_ALTERNATION_BRANCHES = 16;

function splitGrepAlternationBranches(q: string): string[] {
  if (!q.includes('|')) return [q];
  const seen = new Set<string>();
  const branches: string[] = [];
  for (const raw of q.split('|')) {
    const part = raw.trim();
    if (!part || seen.has(part)) continue;
    seen.add(part);
    branches.push(part);
    if (branches.length >= MAX_GREP_ALTERNATION_BRANCHES) break;
  }
  return branches.length > 0 ? branches : [q];
}

function buildAlternationLikeWhere(
  columns: readonly string[],
  branches: readonly string[],
): { whereSql: string; params: string[] } {
  if (branches.length === 1) {
    return buildMultiTokenLikeWhere(columns, branches[0]!.split(/\s+/).filter(Boolean));
  }
  const branchClauses: string[] = [];
  const params: string[] = [];
  for (const branch of branches) {
    const tokens = branch.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const sub = buildMultiTokenLikeWhere(columns, tokens);
    if (!sub.whereSql) continue;
    branchClauses.push(`(${sub.whereSql})`);
    params.push(...sub.params);
  }
  return { whereSql: branchClauses.join(' OR '), params };
}

function buildAlternationFtsQuery(
  branches: readonly string[],
  builder: (term: string) => string | null,
): string | null {
  if (branches.length === 1) {
    return builder(branches[0]!);
  }
  const parts: string[] = [];
  for (const branch of branches) {
    const built = builder(branch);
    // If any alternation branch cannot be represented by this FTS index (e.g. <3-char trigram),
    // fall back rather than silently dropping matches from that branch.
    if (!built) return null;
    parts.push(`(${built})`);
  }
  return parts.length > 0 ? parts.join(' OR ') : null;
}

export function queryIssueList(db: DatabaseSync, filter: IssueListFilter = {}): IssueListRow[] {
  const statusRaw = (filter.status ?? 'active').trim().toLowerCase();
  const { assigneeId, participantId, parentId, grep, onlyParked = false } = filter;
  const limit = filter.limit ?? 50;
  const offset = ((filter.page ?? 1) - 1) * limit;
  const now = filter.nowMs ?? Date.now();

  const clauses: string[] = [];
  const params: Array<string | number> = [];

  const status = issueListStatusFilter(statusRaw, { includeLegacyClosed: true, onUnknown: 'throw' });
  if (status.sql) clauses.push(status.sql);
  params.push(...status.params);
  if (filter.backlog) {
    const backlog = buildRootBacklogState(db, { rootId: filter.rootId, nowMs: now });
    clauses.push(backlog.backlogWhereSql);
    params.push(...backlog.backlogWhereParams);
  }
  if (assigneeId === 'none') {
    clauses.push('i.assignee_id IS NULL');
  } else if (assigneeId) {
    clauses.push('i.assignee_id = ?');
    params.push(assigneeId);
  }
  if (parentId) {
    clauses.push('i.parent_id = ?');
    params.push(parentId);
  }
  if (onlyParked) {
    clauses.push('(i.defer_until = -1 OR i.defer_until > ?)');
    params.push(now);
  }
  if (participantId) {
    clauses.push(
      'json_valid(i.participants) AND EXISTS (SELECT 1 FROM json_each(i.participants) WHERE value = ?)',
    );
    params.push(participantId);
  }

  const hasSignalCols = hasTableColumn(db, 'issues', 'owner_signal') && hasTableColumn(db, 'issues', 'notify_at');
  const listCols = hasSignalCols ? `${ISSUE_LIST_COLS}, owner_signal, notify_at` : ISSUE_LIST_COLS;
  const aliasedCols = listCols.split(', ')
    .map((c) => `i.${c}`)
    .join(', ');

  let fetched: Array<Record<string, unknown>> | null = null;
  const q = grep?.trim();
  if (q) {
    const branches = splitGrepAlternationBranches(q);
    const hasMetaCol = hasTableColumn(db, 'issues', 'meta');
    const hasCloseEvents = hasTable(db, 'issue_close_events');
    // Mirror resolveCanonicalIssueResult. An empty latest summary supersedes meta.result.
    const legacy = hasMetaCol
      ? `CASE WHEN json_valid(i.meta) THEN
           CASE WHEN json_type(i.meta, '$.result') = 'text' THEN json_extract(i.meta, '$.result') END
         END`
      : 'NULL';
    const latestCloseSummaryExpr = `(SELECT summary FROM issue_close_events WHERE issue_id = i.id
                   ORDER BY created_at DESC, id DESC LIMIT 1)`;
    const result = hasCloseEvents
      ? `COALESCE(${latestCloseSummaryExpr}, ${legacy})`
      : legacy;
    const currentResult = `(CASE WHEN i.status IN ${LEGACY_CLOSED_SQL} THEN ${result} END)`;
    const ftsMatch = buildAlternationFtsQuery(branches, buildLexicalFtsQuery);
    if (ftsMatch && hasTable(db, 'issues_fts_v2')) {
      const canMatchClosed =
        status.sql === '' ||
        status.sql.includes(`i.status IN ${LEGACY_CLOSED_SQL}`) ||
        status.params.some(
          (p) => p === 'done' || p === 'cancelled' || p === 'closed' || p === 'not_planned',
        );
      try {
        if (!canMatchClosed) {
          const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
          fetched = db.prepare(
            `WITH hits AS MATERIALIZED (
               SELECT rowid, bm25(issues_fts_v2, 10.0, 5.0, 1.0) AS score
               FROM issues_fts_v2
               WHERE issues_fts_v2 MATCH ?
             )
             SELECT ${aliasedCols}
             FROM hits
             JOIN issues i ON i.rowid = hits.rowid
             ${where}
             ORDER BY hits.score, i.updated_at DESC, i.num ASC
             LIMIT ? OFFSET ?`,
          ).all(ftsMatch, ...params, limit, offset) as Array<Record<string, unknown>>;
        } else {
          const unionParts: string[] = ['SELECT rowid, score FROM fts_hits'];
          const unionParams: Array<string | number> = [ftsMatch];
          if (hasCloseEvents) {
            const summaryLike = buildAlternationLikeWhere(['summary'], branches);
            const latestSummaryLike = buildAlternationLikeWhere([latestCloseSummaryExpr], branches);
            unionParts.push(
              `SELECT i.rowid, 0.0 AS score
               FROM (
                 SELECT DISTINCT issue_id FROM issue_close_events WHERE (${summaryLike.whereSql})
               ) ce
               JOIN issues i ON i.id = ce.issue_id
               WHERE i.status IN ${LEGACY_CLOSED_SQL}
                 AND (${latestSummaryLike.whereSql})`,
            );
            unionParams.push(...summaryLike.params, ...latestSummaryLike.params);
          }
          if (hasMetaCol) {
            const legacyLike = buildAlternationLikeWhere([legacy], branches);
            const noCloseEventsSql = hasCloseEvents
              ? 'AND NOT EXISTS (SELECT 1 FROM issue_close_events ce WHERE ce.issue_id = i.id)'
              : '';
            unionParts.push(
              `SELECT i.rowid, 0.0 AS score
               FROM issues i
               WHERE i.status IN ${LEGACY_CLOSED_SQL}
                 AND i.meta IS NOT NULL
                 AND (instr(i.meta, 'result') > 0 OR instr(i.meta, '\\u') > 0)
                 ${noCloseEventsSql}
                 AND (${legacyLike.whereSql})`,
            );
            unionParams.push(...legacyLike.params);
          }
          const outerWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
          fetched = db.prepare(
            `WITH fts_hits AS MATERIALIZED (
               SELECT rowid, bm25(issues_fts_v2, 10.0, 5.0, 1.0) AS score
               FROM issues_fts_v2
               WHERE issues_fts_v2 MATCH ?
             ),
             ranked AS (
               SELECT rowid, MIN(score) AS score
               FROM (${unionParts.join(' UNION ALL ')})
               GROUP BY rowid
             )
             SELECT ${aliasedCols}
             FROM ranked
             JOIN issues i ON i.rowid = ranked.rowid
             ${outerWhere}
             ORDER BY ranked.score, i.updated_at DESC, i.num ASC
             LIMIT ? OFFSET ?`,
          ).all(...unionParams, ...params, limit, offset) as Array<Record<string, unknown>>;
        }
      } catch {
        // Fall back to the unindexed LIKE scan.
      }
    }
    if (fetched === null) {
      const like = buildAlternationLikeWhere(['i.id', 'i.title', 'i.body', currentResult], branches);
      const where = [...clauses, `(${like.whereSql})`];
      fetched = db.prepare(
        `SELECT ${aliasedCols} FROM issues i WHERE ${where.join(' AND ')} ORDER BY i.updated_at DESC, i.num ASC LIMIT ? OFFSET ?`,
      ).all(...params, ...like.params, limit, offset);
    }
  } else {
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderBySql = filter.backlog
      ? "CASE WHEN i.status = 'todo' THEN 0 ELSE 1 END ASC, COALESCE(i.priority, 2) ASC, COALESCE(i.num, 0) ASC, i.id ASC"
      : 'i.priority ASC, i.updated_at DESC, i.num ASC';
    fetched = db
      .prepare(
        `SELECT ${aliasedCols} FROM issues i ${whereSql} ORDER BY ${orderBySql} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;
  }

  return fetched.map((r) => ({
    ...r,
    participants: parseParticipants(r.participants),
    owner_signal: resolveEffectiveOwnerSignal({
      status: typeof r.status === 'string' ? r.status : null,
      owner_signal: typeof r.owner_signal === 'string' ? r.owner_signal : null,
      assignee_id: typeof r.assignee_id === 'string' ? r.assignee_id : null,
    }),
    notify_at: typeof r.notify_at === 'number' && Number.isFinite(r.notify_at) ? r.notify_at : 0,
  }));
}

export interface IssueDetailReply {
  seq: number;
  from: string;
  to: string;
  kind: string;
  text: string;
  uploadRefs?: ReturnType<typeof inboxUploadRefs>;
  created_at: number;
}

export interface IssueDetailResult extends Record<string, unknown> {
  participants: string[];
  meta: Record<string, unknown>;
  blockers: Array<Record<string, unknown>>;
  dependents: Array<Record<string, unknown>>;
  children: Array<Record<string, unknown>>;
  replies: IssueDetailReply[];
  replies_total: number;
}

export function queryIssueDetail(
  db: DatabaseSync,
  id: string,
  commentsLimit = 10,
): IssueDetailResult | null {
  const hasSignalCols = hasTableColumn(db, 'issues', 'owner_signal') && hasTableColumn(db, 'issues', 'notify_at');
  const hasExposedCol = hasTableColumn(db, 'issues', 'owner_exposed_at');
  const baseDetailCols = hasSignalCols
    ? 'id, num, title, body, status, priority, assignee_id, parent_id, created_by, participants, defer_until, created_at, updated_at, meta, owner_signal, notify_at'
    : 'id, num, title, body, status, priority, assignee_id, parent_id, created_by, participants, defer_until, created_at, updated_at, meta';
  const detailCols = hasExposedCol ? `${baseDetailCols}, owner_exposed_at` : baseDetailCols;
  const issue = db
    .prepare(
      `SELECT ${detailCols}
       FROM issues WHERE id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!issue) return null;

  const blockers = db
    .prepare(
      `SELECT b.id, b.title, b.status FROM issue_deps d JOIN issues b ON b.id = d.blocked_by_id WHERE d.issue_id = ?`,
    )
    .all(id) as Array<Record<string, unknown>>;
  const dependents = db
    .prepare(
      `SELECT i.id, i.title, i.status FROM issue_deps d JOIN issues i ON i.id = d.issue_id WHERE d.blocked_by_id = ?`,
    )
    .all(id) as Array<Record<string, unknown>>;
  const children = db
    .prepare(`SELECT id, title, status, priority FROM issues WHERE parent_id = ? ORDER BY num ASC`)
    .all(id) as Array<Record<string, unknown>>;
  const nowMs = Date.now();
  const repliesWhereSql = `ref_id = ?
         AND kind IN ('issue_say', 'issue.approved', 'issue.rejected', 'issue.closed')
         AND (NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1)
         AND ${deliveredInboxSqlPredicate('')}`;
  const replyRows = db
    .prepare(
      `SELECT seq, sender_id, target_actor_id, kind, payload, created_at,
              COUNT(*) OVER() AS _replies_total
       FROM inbox
       WHERE ${repliesWhereSql}
       ORDER BY seq DESC LIMIT ?`,
    )
    .all(id, nowMs, Math.max(0, commentsLimit))
    .reverse()
  const repliesTotal = replyRows.length > 0
    ? Number((replyRows[0] as { _replies_total?: number })._replies_total ?? 0)
    : commentsLimit > 0
      ? 0
      : Number(
          (db.prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE ${repliesWhereSql}`).get(id, nowMs) as { cnt?: number } | undefined)
            ?.cnt ?? 0,
        );
  const replies = replyRows.map((r) => {
      const row = r as {
        seq: number;
        sender_id: string;
        target_actor_id: string;
        kind: string;
        payload: string;
        created_at: number;
      };
      const p = parseJsonObject(row.payload);
      const uploadRefs = inboxUploadRefs(p);
      const text = String(p.text ?? p.summary ?? p.note ?? p.body ?? '');
      return {
        seq: row.seq,
        from: row.sender_id,
        to: row.target_actor_id,
        kind: row.kind,
        text,
        ...(Object.keys(uploadRefs).length ? { uploadRefs } : {}),
        created_at: row.created_at,
      };
    });

  const parsedMeta = parseJsonObject(typeof issue.meta === 'string' ? issue.meta : undefined);
  const latestClose = batchLoadLatestCloseEvents(db, [id]).get(id) ?? null;
  const projectedResult = resolveCanonicalIssueResult(latestClose, parsedMeta);
  const projectedMeta =
    latestClose !== null
      ? projectedResult !== null
        ? { ...parsedMeta, result: projectedResult }
        : (() => {
            const copy = { ...parsedMeta };
            delete copy.result;
            return copy;
          })()
      : parsedMeta;
  const openRequests = queryIssueOwnerRequests(db, id, { openOnly: true });
  return {
    ...issue,
    participants: parseParticipants(issue.participants),
    owner_signal: resolveEffectiveOwnerSignal({
      status: typeof issue.status === 'string' ? issue.status : null,
      owner_signal: typeof issue.owner_signal === 'string' ? issue.owner_signal : null,
      assignee_id: typeof issue.assignee_id === 'string' ? issue.assignee_id : null,
      meta: projectedMeta,
    }),
    notify_at: typeof issue.notify_at === 'number' && Number.isFinite(issue.notify_at) ? issue.notify_at : 0,
    owner_exposed_at:
      typeof issue.owner_exposed_at === 'number' && Number.isFinite(issue.owner_exposed_at)
        ? issue.owner_exposed_at
        : null,
    result: projectedResult,
    open_requests: openRequests,
    meta: projectedMeta,
    blockers,
    dependents,
    children,
    replies,
    replies_total: repliesTotal,
  };
}
