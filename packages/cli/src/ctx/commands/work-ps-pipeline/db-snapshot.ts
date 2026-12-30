import type { DatabaseSync } from 'node:sqlite';
import { READY_ISSUE_SCHEDULE_AND_DEPS_SQL } from '../../../../../kernel/src/index.ts';
import {
  RELEASE_CANARY_ACTOR_ID,
  parseActorWorkspaceBindingJson,
} from '../../../../../platform/src/index.ts';
import {
  deliveredInboxSqlPredicate,
  hasTableColumn,
  inboxDeliveryReadySql,
  queryRunningRetries,
} from '../../../../../store/src/index.ts';
import { hasTableSafe as hasTable } from '../../env.ts';
import { queryPoolCapacitySnapshot, type PoolCapacityEntry } from '../pool-capacity.ts';
import { querySyncActionsPeak30m, queryTurnAttemptPeak30m } from './concurrency.ts';
import {
  DEFAULT_PIPELINE_MAX_WORKTREE_PROBES,
  DEFAULT_PIPELINE_READY_LIMIT,
  PIPELINE_LONG_RUNNING_10M_MS,
  PIPELINE_PEAK_WINDOW_MS,
  PIPELINE_RUNNING_5M_MS,
  type PipelineActiveWorker,
  type PipelineQueryOptions,
  type PipelineReadyIssue,
  type PipelineScoreboard,
  type PipelineWorktreeCandidate,
  type RawActorRow,
} from './contracts.ts';

export function queryPipelineDbSnapshot(
  db: DatabaseSync,
  opts: Pick<PipelineQueryOptions, 'nowMs' | 'readyLimit' | 'parentFilter' | 'maxWorktreeProbes'> = {},
): {
  nowMs: number;
  poolCapacity: PoolCapacityEntry[];
  concurrency: PipelineScoreboard['concurrency'];
  readyIssues: PipelineReadyIssue[];
  worktreeCandidates: PipelineWorktreeCandidate[];
} {
  const nowMs = opts.nowMs ?? Date.now();
  const poolCapacity = queryPoolCapacitySnapshot(db);
  const readyLimit = opts.readyLimit ?? DEFAULT_PIPELINE_READY_LIMIT;
  const maxWorktreeProbes = opts.maxWorktreeProbes ?? DEFAULT_PIPELINE_MAX_WORKTREE_PROBES;
  const parentFilter = opts.parentFilter?.trim() || undefined;

  const wsSelect = hasTableColumn(db, 'actors', 'workspace_json') ? 'workspace_json' : 'NULL AS workspace_json';
  const liveActors = db
    .prepare(
      `SELECT id, kind, name, parent_id, status, issue_id, work_dir, ${wsSelect}, updated_at
       FROM actors
       WHERE status NOT IN ('exited', 'killed', 'closed') AND id != ?
       ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, updated_at DESC, id ASC`,
    )
    .all(RELEASE_CANARY_ACTOR_ID) as unknown as RawActorRow[];

  const liveRootIds = liveActors.filter((a) => a.kind === 'root').map((a) => a.id);
  const directParentIds = parentFilter ? [parentFilter] : liveRootIds;
  const directParentSet = new Set(directParentIds);

  const runningAttemptStartByActor = new Map<string, number>();
  if (hasTable(db, 'turn_attempts')) {
    try {
      const rows = db
        .prepare(`SELECT actor_id, MIN(started_at) AS started_at FROM turn_attempts WHERE status = 'running' GROUP BY actor_id`)
        .all() as Array<{ actor_id: string; started_at: number }>;
      for (const r of rows) {
        if (Number.isFinite(Number(r.started_at))) runningAttemptStartByActor.set(r.actor_id, Number(r.started_at));
      }
    } catch { /* ignore on minimal schemas */ }
  }

  const retries = queryRunningRetries(db, [...runningAttemptStartByActor.keys()]);
  const pendingInboxActorIds = new Set<string>();
  if (hasTable(db, 'inbox')) {
    try {
      const rows = db
        .prepare(
          `SELECT DISTINCT target_actor_id FROM inbox
           WHERE drained_at IS NULL AND read_urgency != 'next' AND kind != 'discovery_hint' AND ${inboxDeliveryReadySql()} AND (deliver_at <= ? OR deliver_at <= created_at)`,
        )
        .all(nowMs) as Array<{ target_actor_id: string }>;
      for (const r of rows) pendingInboxActorIds.add(r.target_actor_id);
    } catch { /* ignore on minimal schemas */ }
  }

  const activeWorkers: PipelineActiveWorker[] = [];
  const busyWorkerIds = new Set<string>();
  const activeWorkerIssueIds = new Set<string>();
  const runningStartedAtByDirectId = new Map<string, number>();
  const worktreeCandidates: PipelineWorktreeCandidate[] = [];

  for (const a of liveActors) {
    const ws = parseActorWorkspaceBindingJson(a.workspace_json);
    const isDirect = a.kind === 'worker' && a.parent_id !== null && directParentSet.has(a.parent_id);
    const isRunning = a.status === 'running' || runningAttemptStartByActor.has(a.id);
    const isBusyWorker = a.kind === 'worker' && (isRunning || (a.status === 'idle' && pendingInboxActorIds.has(a.id)));

    if (isBusyWorker) busyWorkerIds.add(a.id);
    if (isBusyWorker && a.issue_id?.trim()) activeWorkerIssueIds.add(a.issue_id.trim());

    if (a.kind === 'worker' && isRunning && (!parentFilter || isDirect)) {
      const retry = retries.get(a.id);
      const startedAtRaw =
        runningAttemptStartByActor.get(a.id) ??
        (Number(a.updated_at) > 0 && Number(a.updated_at) <= nowMs ? Number(a.updated_at) : nowMs);
      const startedAt = Math.min(retry?.startedAt ?? startedAtRaw, nowMs);
      const runningMs = Math.max(0, nowMs - startedAt);
      if (isDirect) runningStartedAtByDirectId.set(a.id, Math.min(startedAtRaw, nowMs));
      activeWorkers.push({
        actorId: a.id,
        name: a.name,
        parentId: a.parent_id,
        issueId: a.issue_id,
        isDirect,
        startedAt,
        runningMs,
        ...(retry ? { retry } : {}),
        workspaceKind: ws ? ws.kind : a.work_dir ? 'dir' : 'none',
        branch: ws?.kind === 'worktree' ? ws.branch : null,
        worktreeRoot: ws?.kind === 'worktree' ? ws.root : null,
        writeScope:
          ws?.kind === 'worktree'
            ? [...ws.writeScope]
            : ws?.kind === 'dir' && ws.writeScope
              ? [...ws.writeScope]
              : [],
      });
    }

    if (
      ws?.kind === 'worktree' &&
      (!parentFilter || a.parent_id === parentFilter || a.id === parentFilter) &&
      worktreeCandidates.length < maxWorktreeProbes
    ) {
      worktreeCandidates.push({
        actorId: a.id,
        name: a.name,
        status: isRunning ? 'running' : a.status,
        parentId: a.parent_id,
        issueId: a.issue_id,
        repo: ws.repo,
        root: ws.root,
        branch: ws.branch,
        writeScope: [...ws.writeScope],
      });
    }
  }

  const directRunningWorkers = activeWorkers.filter((w) => w.isDirect).length;
  const totalRunningWorkers = activeWorkers.length;
  const running5mCount = activeWorkers.filter((w) => w.isDirect && w.runningMs >= PIPELINE_RUNNING_5M_MS).length;
  const longRunning10m = activeWorkers
    .filter((w) => w.runningMs >= PIPELINE_LONG_RUNNING_10M_MS)
    .sort((a, b) => b.runningMs - a.runningMs || a.actorId.localeCompare(b.actorId))
    .map((w) => ({ actorId: w.actorId, name: w.name, issueId: w.issueId, runningMs: w.runningMs }));

  const windowStart = nowMs - PIPELINE_PEAK_WINDOW_MS;
  const peakActive30m = Math.max(
    directRunningWorkers,
    queryTurnAttemptPeak30m(db, directParentIds, windowStart, nowMs),
    querySyncActionsPeak30m(db, directParentIds, runningStartedAtByDirectId, windowStart, nowMs),
  );

  if (busyWorkerIds.size && hasTable(db, 'actor_issues')) {
    const bindings = db.prepare('SELECT issue_id FROM actor_issues WHERE actor_id IN (SELECT value FROM json_each(?))');
    for (const row of bindings.all(JSON.stringify([...busyWorkerIds]))) activeWorkerIssueIds.add(String(row.issue_id));
  }

  let readyIssues: PipelineReadyIssue[] = [];
  if (hasTable(db, 'issues')) {
    try {
      const hasOwnerSignal = hasTableColumn(db, 'issues', 'owner_signal');
      const hasOwnerRequests = hasTable(db, 'owner_requests');
      const hasInbox = hasTable(db, 'inbox');
      const ownerSignalClause = hasOwnerSignal
        ? `AND COALESCE(LOWER(TRIM(i.owner_signal)), '') != 'needs_decision'`
        : '';
      const ownerRequestsClause = hasOwnerRequests
        ? hasInbox
          ? `AND NOT EXISTS (
               SELECT 1 FROM owner_requests r
               LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
               WHERE r.issue_id = i.id
                 AND r.resolved_at IS NULL
                 AND (ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})
             )`
          : `AND NOT EXISTS (
               SELECT 1 FROM owner_requests r
               WHERE r.issue_id = i.id
                 AND r.resolved_at IS NULL
             )`
        : '';
      const scheduleAndDepsClause = hasTable(db, 'issue_deps')
        ? READY_ISSUE_SCHEDULE_AND_DEPS_SQL
        : `AND (i.defer_until IS NULL OR (i.defer_until > 0 AND i.defer_until <= ?)) AND (? >= 0) AND (? >= 0)`;

      const queryParams: Array<string | number> = [];
      if (hasOwnerRequests && hasInbox) {
        queryParams.push(nowMs);
      }
      queryParams.push(
        JSON.stringify(directParentIds),
        JSON.stringify([...activeWorkerIssueIds]),
        nowMs,
        nowMs,
        nowMs,
        readyLimit,
      );

      const rows = db
        .prepare(
          `SELECT i.id, i.priority, i.title, i.assignee_id, i.created_at
           FROM issues i
           WHERE i.status = 'todo'
             ${ownerSignalClause}
             ${ownerRequestsClause}
             AND (
               i.assignee_id IS NULL OR TRIM(i.assignee_id) = ''
               OR i.assignee_id IN (SELECT value FROM json_each(?))
             )
             AND i.id NOT IN (SELECT value FROM json_each(?))
             ${scheduleAndDepsClause}
           ORDER BY i.priority ASC, i.created_at ASC
           LIMIT ?`,
        )
        .all(...queryParams) as Array<{ id: string; priority: number; title: string; assignee_id: string | null; created_at: number }>;
      readyIssues = rows.map((r) => ({
        id: r.id,
        priority: Number(r.priority),
        title: r.title,
        assigneeId: r.assignee_id ?? null,
        createdAt: Number(r.created_at),
      }));
    } catch {
      readyIssues = [];
    }
  }

  return {
    nowMs,
    poolCapacity,
    concurrency: { directRunningWorkers, totalRunningWorkers, peakActive30m, running5mCount, longRunning10m, activeWorkers },
    readyIssues,
    worktreeCandidates,
  };
}
