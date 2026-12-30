import type { DatabaseSync } from 'node:sqlite';
import { RELEASE_CANARY_ACTOR_ID } from '@leaf/platform/turn-target/model-specs';
import { hasTable, hasTableColumn } from '../db.ts';
import { inboxDeliveryReadySql } from '../owner-inbox.ts';
import { deliveredInboxSqlPredicate } from '../owner-rail-ro.ts';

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
