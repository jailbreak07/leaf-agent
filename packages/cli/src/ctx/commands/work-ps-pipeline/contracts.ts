import type { RunningRetry } from '../../../../../store/src/index.ts';
import type { PoolCapacityEntry } from '../pool-capacity.ts';

export type { PoolCapacityEntry };

export const PIPELINE_PEAK_WINDOW_MS = 30 * 60_000;
export const PIPELINE_RUNNING_5M_MS = 5 * 60_000;
export const PIPELINE_LONG_RUNNING_10M_MS = 10 * 60_000;
export const DEFAULT_PIPELINE_READY_LIMIT = 20;
export const DEFAULT_PIPELINE_MAX_WORKTREE_PROBES = 48;
export const DEFAULT_PIPELINE_GIT_TIMEOUT_MS = 800;
export const WORKTREE_PROBE_CONCURRENCY = 6;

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

export interface PipelineWorktreeCandidate {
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

export interface RawActorRow {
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

export interface ActiveInterval {
  actorId: string;
  start: number;
  end: number;
}
