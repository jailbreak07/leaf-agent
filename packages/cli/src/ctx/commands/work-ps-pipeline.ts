import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { READY_ISSUE_SCHEDULE_AND_DEPS_SQL } from '../../../../kernel/src/index.ts';
import {
  RELEASE_CANARY_ACTOR_ID,
  parseActorWorkspaceBindingJson,
  parseGitStatusPorcelainZ as parseGitStatusPorcelainZEntries,
} from '../../../../platform/src/index.ts';
import { inboxDeliveryReadySql, deliveredInboxSqlPredicate, hasTableColumn, queryRunningRetries, type RunningRetry } from '../../../../store/src/index.ts';
import { errorMessage, parseJsonSafe } from '../../cli-output.ts';
import { canonicalizePathBestEffort, hasTableSafe as hasTable, withReadOnlyDb, type CtxEnv } from '../env.ts';
import {
  formatPoolCapacityLine,
  queryPoolCapacitySnapshot,
  type PoolCapacityEntry,
} from './pool-capacity.ts';

export type { PoolCapacityEntry };

const execFileAsync = promisify(execFile);

const PIPELINE_PEAK_WINDOW_MS = 30 * 60_000;
const PIPELINE_RUNNING_5M_MS = 5 * 60_000;
const PIPELINE_LONG_RUNNING_10M_MS = 10 * 60_000;
const DEFAULT_PIPELINE_READY_LIMIT = 20;
export const DEFAULT_PIPELINE_MAX_WORKTREE_PROBES = 48;
const DEFAULT_PIPELINE_GIT_TIMEOUT_MS = 800;
const WORKTREE_PROBE_CONCURRENCY = 6;

export type WorktreeDirtyProbeStatus = 'ok' | 'missing' | 'not_git' | 'degraded';

export interface WorktreeDirtyProbeResult {
  probeStatus: WorktreeDirtyProbeStatus;
  dirtyFiles: string[];
  error?: string;
}

export interface PipelineActiveWorker {
  actorId: string;
  name: string;
  parentId: string | null;
  issueId: string | null;
  isDirect: boolean;
  startedAt: number;
  runningMs: number;
  retry?: RunningRetry;
  workspaceKind: 'worktree' | 'dir' | 'none';
  branch: string | null;
  worktreeRoot: string | null;
  writeScope: string[];
}

export interface PipelineReadyIssue {
  id: string;
  priority: number;
  title: string;
  assigneeId: string | null;
  createdAt: number;
}

interface PipelineWorktreeCandidate {
  actorId: string;
  name: string;
  status: string;
  parentId: string | null;
  issueId: string | null;
  repo: string;
  root: string;
  branch: string;
  writeScope: string[];
}

export interface PipelineWorktreeEntry extends PipelineWorktreeCandidate {
  probeStatus: WorktreeDirtyProbeStatus;
  dirtyFiles: string[];
  error?: string;
}

export interface PipelineConflictActorRef {
  actorId: string;
  name: string;
  status: string;
  branch: string;
  issueId: string | null;
}

export interface PipelineDirtyFileConflict {
  path: string;
  repo: string;
  actors: PipelineConflictActorRef[];
}

export interface PipelineScoreboard {
  generatedAt: number;
  poolCapacity: PoolCapacityEntry[];
  concurrency: {
    directRunningWorkers: number;
    totalRunningWorkers: number;
    peakActive30m: number;
    running5mCount: number;
    longRunning10m: Array<{ actorId: string; name: string; issueId: string | null; runningMs: number }>;
    activeWorkers: PipelineActiveWorker[];
  };
  readyIssues: PipelineReadyIssue[];
  worktrees: PipelineWorktreeEntry[];
  dirtyFileConflicts: PipelineDirtyFileConflict[];
  degradedWorktreeProbes: number;
}

export interface PipelineQueryOptions {
  nowMs?: number;
  readyLimit?: number;
  parentFilter?: string;
  maxWorktreeProbes?: number;
  gitTimeoutMs?: number;
  probeWorktreeDirtyFiles?: (root: string, opts: { timeoutMs: number }) => Promise<WorktreeDirtyProbeResult>;
}

interface RawActorRow {
  id: string;
  kind: string;
  name: string;
  parent_id: string | null;
  status: string;
  issue_id: string | null;
  work_dir: string | null;
  workspace_json: string | null;
  updated_at: number;
}

interface ActiveInterval {
  actorId: string;
  start: number;
  end: number;
}

function normalizeRepoRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

/**
 * Parses `git status --porcelain -z -uall` NUL-delimited output into a sorted,
 * deduplicated list of repo-relative modified/untracked/renamed file paths.
 */
export function parseGitStatusPorcelainZ(stdout: string): string[] {
  const files = new Set<string>();
  for (const entry of parseGitStatusPorcelainZEntries(stdout)) {
    const filePath = normalizeRepoRelPath(entry.path);
    if (filePath) files.add(filePath);
    if (entry.origPath) {
      const origPath = normalizeRepoRelPath(entry.origPath);
      if (origPath) files.add(origPath);
    }
  }
  return [...files].sort((a, b) => a.localeCompare(b));
}

/**
 * Runs a strictly read-only, short-timeout `git status --porcelain -z -uall`
 * probe on a single worktree directory. Never throws; degrades safely on timeout,
 * missing directory, non-git path, or git error.
 */
export async function probeWorktreeDirtyFiles(
  root: string,
  opts: { timeoutMs?: number } = {},
): Promise<WorktreeDirtyProbeResult> {
  const trimmed = typeof root === 'string' ? root.trim() : '';
  if (!trimmed) return { probeStatus: 'missing', dirtyFiles: [] };
  const absRoot = path.resolve(trimmed);
  try {
    if (!fs.statSync(absRoot).isDirectory()) return { probeStatus: 'missing', dirtyFiles: [] };
  } catch {
    return { probeStatus: 'missing', dirtyFiles: [] };
  }
  try {
    const st = fs.lstatSync(path.join(absRoot, '.git'));
    if (!st.isDirectory() && !st.isFile()) return { probeStatus: 'not_git', dirtyFiles: [] };
  } catch {
    return { probeStatus: 'not_git', dirtyFiles: [] };
  }

  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.floor(opts.timeoutMs)
      : DEFAULT_PIPELINE_GIT_TIMEOUT_MS;

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', absRoot, 'status', '--porcelain', '-z', '-uall'],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
    );
    return { probeStatus: 'ok', dirtyFiles: parseGitStatusPorcelainZ(stdout) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    const reason =
      e?.killed || e?.signal === 'SIGTERM' || e?.code === 'ETIMEDOUT'
        ? `timeout(${timeoutMs}ms)`
        : e?.code || errorMessage(err);
    return { probeStatus: 'degraded', dirtyFiles: [], error: reason };
  }
}

export function computePeakConcurrencyFromIntervals(
  intervals: ReadonlyArray<ActiveInterval>,
  windowStart: number,
  windowEnd: number,
): number {
  if (intervals.length === 0 || windowEnd < windowStart) return 0;
  const byActor = new Map<string, Array<{ start: number; end: number }>>();
  for (const iv of intervals) {
    const start = Math.max(iv.start, windowStart);
    const end = Math.min(iv.end, windowEnd);
    if (end < start) continue;
    let list = byActor.get(iv.actorId);
    if (!list) {
      list = [];
      byActor.set(iv.actorId, list);
    }
    list.push({ start, end });
  }
  const events: Array<{ ts: number; delta: number }> = [];
  for (const list of byActor.values()) {
    list.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: Array<{ start: number; end: number }> = [];
    for (const seg of list) {
      const prev = merged[merged.length - 1];
      if (!prev || seg.start > prev.end) merged.push({ start: seg.start, end: seg.end });
      else if (seg.end > prev.end) prev.end = seg.end;
    }
    for (const seg of merged) {
      events.push({ ts: seg.start, delta: 1 });
      events.push({ ts: seg.end === seg.start ? seg.start + 1 : seg.end, delta: -1 });
    }
  }
  events.sort((a, b) => a.ts - b.ts || a.delta - b.delta);
  let cur = 0;
  let peak = 0;
  for (const ev of events) {
    cur += ev.delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

function queryTurnAttemptPeak30m(
  db: DatabaseSync,
  directParentIds: readonly string[],
  windowStart: number,
  nowMs: number,
): number {
  if (directParentIds.length === 0 || !hasTable(db, 'turn_attempts')) return 0;
  try {
    const rows = db
      .prepare(
        `SELECT ta.actor_id, ta.started_at, COALESCE(ta.settled_at, ?) AS ended_at
         FROM turn_attempts ta
         JOIN actors a ON a.id = ta.actor_id
         WHERE a.kind = 'worker' AND a.id != ?
           AND a.parent_id IN (SELECT value FROM json_each(?))
           AND ta.started_at <= ? AND COALESCE(ta.settled_at, ?) >= ?`,
      )
      .all(nowMs, RELEASE_CANARY_ACTOR_ID, JSON.stringify(directParentIds), nowMs, nowMs, windowStart) as Array<{
      actor_id: string;
      started_at: number;
      ended_at: number;
    }>;
    return computePeakConcurrencyFromIntervals(
      rows.map((r) => ({ actorId: r.actor_id, start: Number(r.started_at), end: Number(r.ended_at) })),
      windowStart,
      nowMs,
    );
  } catch {
    return 0;
  }
}

function querySyncActionsPeak30m(
  db: DatabaseSync,
  directParentIds: readonly string[],
  runningStartedAtByDirectId: ReadonlyMap<string, number>,
  windowStart: number,
  nowMs: number,
): number {
  if (directParentIds.length === 0 || !hasTable(db, 'sync_actions')) return 0;
  try {
    const directWorkerRows = db
      .prepare(
        `SELECT id FROM actors
         WHERE kind = 'worker' AND id != ?
           AND parent_id IN (SELECT value FROM json_each(?))`,
      )
      .all(RELEASE_CANARY_ACTOR_ID, JSON.stringify(directParentIds)) as Array<{ id: string }>;
    const directWorkerIds = new Set(directWorkerRows.map((r) => r.id));
    if (directWorkerIds.size === 0) return 0;

    const actions = db
      .prepare(
        `SELECT entity_id, ts, payload FROM sync_actions
         WHERE entity_type = 'actor' AND ts >= ? AND ts <= ?
         ORDER BY ts ASC, seq ASC LIMIT 4000`,
      )
      .all(windowStart, nowMs) as Array<{ entity_id: string; ts: number; payload: string }>;

    const stmtPrev = db.prepare(
      `SELECT payload FROM sync_actions
       WHERE entity_type = 'actor' AND entity_id = ? AND ts < ?
       ORDER BY ts DESC, seq DESC LIMIT 1`,
    );

    const openStartByActor = new Map<string, number>();
    const checkedPrior = new Set<string>();
    const intervals: ActiveInterval[] = [];
    for (const act of actions) {
      if (!directWorkerIds.has(act.entity_id)) continue;
      const parsed = parseJsonSafe<{ status?: unknown }>(act.payload);
      const status = typeof parsed?.status === 'string' ? parsed.status : null;
      if (!status) continue;
      const ts = Number(act.ts);
      if (status === 'running') {
        if (!openStartByActor.has(act.entity_id)) openStartByActor.set(act.entity_id, ts);
      } else {
        const started = openStartByActor.get(act.entity_id);
        if (started !== undefined) {
          intervals.push({ actorId: act.entity_id, start: started, end: ts });
          openStartByActor.delete(act.entity_id);
        } else if (!checkedPrior.has(act.entity_id)) {
          checkedPrior.add(act.entity_id);
          const prev = stmtPrev.get(act.entity_id, windowStart) as { payload?: string } | undefined;
          if (parseJsonSafe<{ status?: unknown }>(prev?.payload)?.status === 'running') {
            intervals.push({ actorId: act.entity_id, start: windowStart, end: ts });
          }
        }
      }
    }
    for (const [actorId, start] of openStartByActor.entries()) {
      intervals.push({ actorId, start, end: nowMs });
    }
    for (const [actorId, startedAt] of runningStartedAtByDirectId.entries()) {
      if (!openStartByActor.has(actorId)) {
        intervals.push({ actorId, start: Math.max(windowStart, startedAt), end: nowMs });
      }
    }
    return computePeakConcurrencyFromIntervals(intervals, windowStart, nowMs);
  } catch {
    return 0;
  }
}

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

export async function buildPipelineScoreboard(
  ctxEnv: CtxEnv,
  opts: PipelineQueryOptions = {},
): Promise<PipelineScoreboard> {
  // Hold the read-only SQLite handle strictly for synchronous queries, then close it
  // before spawning any read-only `git status --porcelain` child processes.
  const dbSnap = withReadOnlyDb(ctxEnv, (db) => queryPipelineDbSnapshot(db, opts));
  const probeFn = opts.probeWorktreeDirtyFiles ?? probeWorktreeDirtyFiles;
  const gitTimeoutMs = opts.gitTimeoutMs ?? DEFAULT_PIPELINE_GIT_TIMEOUT_MS;

  const worktrees: PipelineWorktreeEntry[] = new Array(dbSnap.worktreeCandidates.length);
  const probeCache = new Map<string, Promise<WorktreeDirtyProbeResult>>();

  let cursor = 0;
  const workerCount = Math.min(WORKTREE_PROBE_CONCURRENCY, dbSnap.worktreeCandidates.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= dbSnap.worktreeCandidates.length) return;
        const cand = dbSnap.worktreeCandidates[idx]!;
        const cacheKey = path.resolve(cand.root);
        let probePromise = probeCache.get(cacheKey);
        if (!probePromise) {
          probePromise = probeFn(cand.root, { timeoutMs: gitTimeoutMs }).catch((err) => ({
            probeStatus: 'degraded' as const,
            dirtyFiles: [],
            error: errorMessage(err),
          }));
          probeCache.set(cacheKey, probePromise);
        }
        const probe = await probePromise;
        worktrees[idx] = {
          ...cand,
          probeStatus: probe.probeStatus,
          dirtyFiles: probe.dirtyFiles,
          ...(probe.error ? { error: probe.error } : {}),
        };
      }
    }),
  );

  // Detect dirty-file intersections across >=2 distinct active worktrees in the same repo.
  const byRepoAndPath = new Map<string, { path: string; repo: string; actorsById: Map<string, PipelineConflictActorRef> }>();
  let degradedWorktreeProbes = 0;
  for (const wt of worktrees) {
    if (wt.probeStatus === 'degraded') degradedWorktreeProbes += 1;
    if (wt.probeStatus !== 'ok' || wt.dirtyFiles.length === 0) continue;
    const canonRepo = canonicalizePathBestEffort(wt.repo);
    for (const filePath of wt.dirtyFiles) {
      const key = `${canonRepo}\0${filePath}`;
      let bucket = byRepoAndPath.get(key);
      if (!bucket) {
        bucket = { path: filePath, repo: wt.repo, actorsById: new Map() };
        byRepoAndPath.set(key, bucket);
      }
      if (!bucket.actorsById.has(wt.actorId)) {
        bucket.actorsById.set(wt.actorId, {
          actorId: wt.actorId,
          name: wt.name,
          status: wt.status,
          branch: wt.branch,
          issueId: wt.issueId,
        });
      }
    }
  }

  const dirtyFileConflicts: PipelineDirtyFileConflict[] = [];
  for (const bucket of byRepoAndPath.values()) {
    if (bucket.actorsById.size >= 2) {
      dirtyFileConflicts.push({
        path: bucket.path,
        repo: bucket.repo,
        actors: [...bucket.actorsById.values()].sort((a, b) => a.actorId.localeCompare(b.actorId)),
      });
    }
  }
  dirtyFileConflicts.sort((a, b) => b.actors.length - a.actors.length || a.path.localeCompare(b.path));

  return {
    generatedAt: dbSnap.nowMs,
    poolCapacity: dbSnap.poolCapacity,
    concurrency: dbSnap.concurrency,
    readyIssues: dbSnap.readyIssues,
    worktrees,
    dirtyFileConflicts,
    degradedWorktreeProbes,
  };
}

function formatDurationShort(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
}

export function formatRunningRetry(retry: RunningRetry, nowMs: number): string {
  return `retry=${retry.attempt}/${retry.maxAttempts} last_err=${retry.lastError} elapsed=${formatDurationShort(nowMs - retry.startedAt)}`;
}

function normalizeScopeBucket(rawPattern: string): string | null {
  const trimmed = rawPattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!trimmed || trimmed === '.' || trimmed === '*' || trimmed === '**') return null;
  const cleaned = trimmed
    .replace(/\/\*\*$/, '')
    .replace(/\/\*$/, '')
    .replace(/\/+$/, '');
  return cleaned || null;
}

function formatWorktreeScopeSummary(worktrees: readonly PipelineWorktreeEntry[]): string | null {
  if (worktrees.length === 0) return null;
  const scopeCounts = new Map<string, number>();
  let unscopedCount = 0;
  for (const wt of worktrees) {
    if (wt.writeScope.length === 0) {
      unscopedCount += 1;
      continue;
    }
    const buckets = new Set<string>();
    let isUnscoped = false;
    for (const raw of wt.writeScope) {
      const bucket = normalizeScopeBucket(raw);
      if (bucket === null) {
        isUnscoped = true;
        break;
      }
      buckets.add(bucket);
    }
    if (isUnscoped || buckets.size === 0) {
      unscopedCount += 1;
    } else {
      for (const bucket of buckets) {
        scopeCounts.set(bucket, (scopeCounts.get(bucket) ?? 0) + 1);
      }
    }
  }
  const parts = [...scopeCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([scope, count]) => `${scope}(${count})`);
  if (unscopedCount > 0) {
    parts.push(`unscoped=.(${unscopedCount})`);
  }
  return parts.length > 0 ? `  scopes: ${parts.join(', ')}` : null;
}

export function formatPipelineScoreboardText(board: PipelineScoreboard): string {
  const lines: string[] = [];
  const { poolCapacity, concurrency, readyIssues, worktrees, dirtyFileConflicts, degradedWorktreeProbes } = board;

  const poolLine = formatPoolCapacityLine(poolCapacity);
  if (poolLine) {
    lines.push(poolLine);
  }
  lines.push(
    `concurrency: direct_running=${concurrency.directRunningWorkers}  total_running=${concurrency.totalRunningWorkers}  peak_30m=${concurrency.peakActive30m}  running_>=5m=${concurrency.running5mCount}`,
  );
  for (const w of concurrency.activeWorkers) {
    if (w.retry) lines.push(`  ${w.actorId} ${formatRunningRetry(w.retry, board.generatedAt)}`);
  }
  if (concurrency.longRunning10m.length > 0) {
    const slowSummary = concurrency.longRunning10m
      .map((w) => `${w.actorId}${w.issueId ? `(${w.issueId})` : ''}=${formatDurationShort(w.runningMs)}`)
      .join(', ');
    lines.push(`slow_workers (>=10m): ${slowSummary}`);
  }

  lines.push(`ready_todo (${readyIssues.length}):`);
  if (readyIssues.length === 0) {
    lines.push('  (none)');
  } else {
    for (const issue of readyIssues) {
      const assigneeTag = issue.assigneeId ? `  @${issue.assigneeId}` : '';
      lines.push(`  ${issue.id}\tP${issue.priority}\t${issue.title}${assigneeTag}`);
    }
  }

  const degradedTag = degradedWorktreeProbes > 0 ? `, ${degradedWorktreeProbes} degraded` : '';
  lines.push(
    `worktrees (${worktrees.length} active, ${dirtyFileConflicts.length} dirty conflict${dirtyFileConflicts.length === 1 ? '' : 's'}${degradedTag}):`,
  );
  const scopeSummaryLine = formatWorktreeScopeSummary(worktrees);
  if (scopeSummaryLine) {
    lines.push(scopeSummaryLine);
  }
  for (const conflict of dirtyFileConflicts) {
    const actorTags = conflict.actors
      .map((a) => `${a.actorId}(${a.status}${a.issueId ? `,${a.issueId}` : ''})`)
      .join(', ');
    lines.push(`  [CONFLICT] ${conflict.path} <- ${actorTags}`);
  }
  if (worktrees.length === 0) {
    lines.push('  (none)');
  } else {
    for (const wt of worktrees) {
      const dirtyTag =
        wt.probeStatus === 'ok'
          ? `dirty=${wt.dirtyFiles.length}`
          : wt.probeStatus === 'degraded'
            ? `dirty=unknown(${wt.error ?? 'degraded'})`
            : `dirty=${wt.probeStatus}`;
      const issueTag = wt.issueId ? `\tissue=${wt.issueId}` : '';
      const scopeTag = wt.writeScope.length > 0 ? wt.writeScope.join(',') : '-';
      lines.push(`  ${wt.actorId}\t${wt.status}\tbranch=${wt.branch}\t${dirtyTag}\tscope=${scopeTag}${issueTag}`);
    }
  }

  return lines.join('\n');
}
