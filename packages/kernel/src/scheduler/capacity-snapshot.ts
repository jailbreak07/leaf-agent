import type { DatabaseSync } from 'node:sqlite';
import {
  buildRootBacklogState,
  hasTableColumn,
} from '../../../store/src/index.ts';
import { hasTable } from '../store/schema.ts';

export const RUNNER_CAPACITY_META_KEY = 'runner_capacity';
export const DEFAULT_WORLD_READY_TODO_LIMIT = 10;

export interface PersistedRunnerCapacityEntry {
  runnerId: string;
  maxConcurrency: number;
  updatedAt: number;
}

export interface PersistedRunnerCapacity {
  totalMaxConcurrency: number;
  runnerCount: number;
  runners: PersistedRunnerCapacityEntry[];
}

export interface ReadyTodoSnapshotItem {
  id: string;
  priority: number;
  title: string;
}

export interface DoingIssueSnapshotItem {
  id: string;
  priority: number;
  title: string;
  assigneeId: string | null;
  leadActorId?: string | null;
  workers: string;
}

export interface EffectiveCapacitySnapshot {
  runnerSlots: number | null;
  nodePoolSlots: number | null;
  effectiveCapacity: number | null;
}

export interface RootCapacitySnapshot extends EffectiveCapacitySnapshot {
  rootId: string;
  activeSlots: number;
  readyTodoCount: number;
  blockedTodoCount: number;
  doingCount: number;
  deferredCount: number;
  readyTodos: ReadyTodoSnapshotItem[];
  doingIssues: DoingIssueSnapshotItem[];
  busyWorkerIds: Set<string>;
  busyDirectWorkerIds: Set<string>;
}

export interface QueryRootCapacityOptions {
  rootId?: string | null;
  nowMs?: number | null;
  readyTodoLimit?: number;
  doingLimit?: number;
}

/**
 * Reads live registered Runner slot capacity (`kernel_meta['runner_capacity']`)
 * and online Node runtime pool capacity (`nodes.runtimes_json`) without reading
 * the JS wall clock.
 *
 * `effectiveCapacity = min(runnerSlots, nodePoolSlots)` when both are registered,
 * whichever side is registered when only one exists, or `null` when neither is registered.
 */
export function readEffectiveCapacityFromDb(db: DatabaseSync): EffectiveCapacitySnapshot {
  let runnerSlots: number | null = null;
  if (hasTable(db, 'kernel_meta')) {
    try {
      const row = db
        .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
        .get(RUNNER_CAPACITY_META_KEY) as { val?: string | null } | undefined;
      if (typeof row?.val === 'string' && row.val.trim().length > 0) {
        const parsed = JSON.parse(row.val) as Partial<PersistedRunnerCapacity> | null;
        if (
          parsed &&
          typeof parsed === 'object' &&
          typeof parsed.totalMaxConcurrency === 'number' &&
          Number.isFinite(parsed.totalMaxConcurrency)
        ) {
          runnerSlots = Math.max(0, Math.floor(parsed.totalMaxConcurrency));
        }
      }
    } catch {
      runnerSlots = null;
    }
  }

  let nodePoolSlots: number | null = null;
  if (hasTable(db, 'nodes') && hasTableColumn(db, 'nodes', 'runtimes_json')) {
    try {
      const rows = db
        .prepare(`SELECT runtimes_json FROM nodes WHERE status = 'online'`)
        .all() as Array<{ runtimes_json: string | null }>;
      let sawConfiguredRuntime = false;
      let sum = 0;
      for (const r of rows) {
        if (typeof r.runtimes_json !== 'string' || r.runtimes_json.trim().length === 0) continue;
        let runtimes: unknown;
        try {
          runtimes = JSON.parse(r.runtimes_json);
        } catch {
          continue;
        }
        if (!Array.isArray(runtimes)) continue;
        for (const rt of runtimes) {
          if (!rt || typeof rt !== 'object') continue;
          const entry = rt as { maxConcurrency?: unknown; health?: unknown };
          const max = Number(entry.maxConcurrency ?? 0);
          if (!Number.isFinite(max) || max <= 0) continue;
          sawConfiguredRuntime = true;
          const health =
            typeof entry.health === 'string' ? entry.health.trim().toLowerCase() : 'healthy';
          if (health !== 'unavailable') {
            sum += Math.floor(max);
          }
        }
      }
      if (sawConfiguredRuntime) {
        nodePoolSlots = sum;
      }
    } catch {
      nodePoolSlots = null;
    }
  }

  const effectiveCapacity =
    runnerSlots !== null && nodePoolSlots !== null
      ? Math.min(runnerSlots, nodePoolSlots)
      : runnerSlots !== null
        ? runnerSlots
        : nodePoolSlots;

  return { runnerSlots, nodePoolSlots, effectiveCapacity };
}

/**
 * Queries root concurrency slots, effective runner/node capacity, ready-to-dispatch
 * `todo` items, and active `doing` bindings in a strictly read-only, zero-JS-wall-clock
 * SQLite snapshot (`Date.now()` / `new Date()` are never invoked).
 */
export function queryRootCapacitySnapshot(
  db: DatabaseSync,
  opts: QueryRootCapacityOptions = {},
): RootCapacitySnapshot {
  const readyTodoLimit =
    typeof opts.readyTodoLimit === 'number' && Number.isFinite(opts.readyTodoLimit)
      ? Math.max(0, Math.floor(opts.readyTodoLimit))
      : DEFAULT_WORLD_READY_TODO_LIMIT;
  const doingLimit =
    typeof opts.doingLimit === 'number' && Number.isFinite(opts.doingLimit)
      ? Math.max(0, Math.floor(opts.doingLimit))
      : 0;

  const capacity = readEffectiveCapacityFromDb(db);
  const backlog = buildRootBacklogState(db, {
    rootId: opts.rootId,
    nowMs: opts.nowMs,
  });
  const {
    rootId,
    busyWorkerIds,
    busyDirectWorkerIds,
    busyWorkersByIssue,
  } = backlog;

  let readyTodoCount = 0;
  let blockedTodoCount = 0;
  let doingCount = 0;
  let deferredCount = 0;
  const readyTodos: ReadyTodoSnapshotItem[] = [];
  const doingIssues: DoingIssueSnapshotItem[] = [];

  if (backlog.hasIssues) {
    const leadColumn = hasTableColumn(db, 'issues', 'lead_actor_id') ? 'i.lead_actor_id' : 'NULL AS lead_actor_id';
    const archivedClause = backlog.notArchivedExpr ? `AND ${backlog.notArchivedExpr}` : '';
    const classifiedCte = `
      WITH classified AS (
        SELECT
          i.id,
          ${backlog.numExpr} AS num,
          i.title,
          ${backlog.priorityExpr} AS priority,
          ${backlog.assigneeExpr} AS assignee_id,
          ${leadColumn},
          i.status,
          CASE WHEN ${backlog.isDeferredExpr} THEN 1 ELSE 0 END AS is_deferred,
          CASE WHEN i.status = 'todo' AND NOT (${backlog.isDeferredExpr}) AND ${backlog.isReadyExpr} THEN 1 ELSE 0 END AS is_ready_todo,
          CASE WHEN i.status = 'doing' AND NOT (${backlog.isDeferredExpr}) THEN 1 ELSE 0 END AS is_doing
        FROM issues i
        WHERE i.status IN ('todo', 'doing')
          ${archivedClause}
      ), ranked AS (
        SELECT
          classified.*,
          COALESCE(SUM(CASE WHEN is_deferred = 1 THEN 1 ELSE 0 END) OVER (), 0) AS deferred_count,
          COALESCE(SUM(CASE WHEN is_deferred = 0 AND status = 'doing' THEN 1 ELSE 0 END) OVER (), 0) AS doing_count,
          COALESCE(SUM(CASE WHEN is_ready_todo = 1 THEN 1 ELSE 0 END) OVER (), 0) AS ready_todo_count,
          COALESCE(SUM(CASE WHEN is_deferred = 0 AND status = 'todo' AND is_ready_todo = 0 THEN 1 ELSE 0 END) OVER (), 0) AS blocked_todo_count,
          ROW_NUMBER() OVER (PARTITION BY is_ready_todo ORDER BY priority ASC, num ASC, id ASC) AS ready_rank,
          ROW_NUMBER() OVER (PARTITION BY is_doing ORDER BY priority ASC, num ASC, id ASC) AS doing_rank
        FROM classified
      )
    `;
    const cteParams = [
      ...backlog.deferParams,
      ...backlog.deferParams,
      ...backlog.readyParams,
      ...backlog.deferParams,
    ];
    const rows = db
      .prepare(
        `${classifiedCte}
         SELECT id, title, priority, assignee_id, lead_actor_id,
                is_ready_todo, is_doing,
                ready_rank, doing_rank,
                deferred_count, doing_count, ready_todo_count, blocked_todo_count
         FROM ranked`,
      )
      .all(...cteParams) as Array<{
      id: string;
      title: string;
      priority: number;
      assignee_id: string | null;
      lead_actor_id: string | null;
      is_ready_todo: number;
      is_doing: number;
      ready_rank: number;
      doing_rank: number;
      deferred_count: number;
      doing_count: number;
      ready_todo_count: number;
      blocked_todo_count: number;
    }>;

    const countsRow = rows[0];
    deferredCount = Number(countsRow?.deferred_count ?? 0);
    doingCount = Number(countsRow?.doing_count ?? 0);
    readyTodoCount = Number(countsRow?.ready_todo_count ?? 0);
    blockedTodoCount = Number(countsRow?.blocked_todo_count ?? 0);

    const readyTodoRows: Array<{ rank: number; item: ReadyTodoSnapshotItem }> = [];
    const doingIssueRows: Array<{ rank: number; item: DoingIssueSnapshotItem }> = [];
    for (const r of rows) {
      if (r.is_ready_todo === 1 && Number(r.ready_rank) <= readyTodoLimit) {
        readyTodoRows.push({
          rank: Number(r.ready_rank),
          item: {
            id: r.id,
            priority: Number(r.priority),
            title: String(r.title ?? ''),
          },
        });
      }
      if (r.is_doing === 1 && (Number(r.doing_rank) <= doingLimit || (doingLimit > 0 && r.lead_actor_id))) {
        const boundSet = busyWorkersByIssue.get(r.id);
        const workers = boundSet ? [...boundSet].sort().join(',') : '';
        doingIssueRows.push({
          rank: Number(r.doing_rank),
          item: {
            id: r.id,
            priority: Number(r.priority),
            title: String(r.title ?? ''),
            assigneeId: r.assignee_id,
            leadActorId: r.lead_actor_id,
            workers,
          },
        });
      }
    }

    readyTodoRows.sort((a, b) => a.rank - b.rank);
    doingIssueRows.sort((a, b) => a.rank - b.rank);
    readyTodos.push(...readyTodoRows.map((r) => r.item));
    doingIssues.push(...doingIssueRows.map((r) => r.item));
  }

  return {
    rootId,
    activeSlots: busyDirectWorkerIds.size,
    ...capacity,
    readyTodoCount,
    blockedTodoCount,
    doingCount,
    deferredCount,
    readyTodos,
    doingIssues,
    busyWorkerIds,
    busyDirectWorkerIds,
  };
}
