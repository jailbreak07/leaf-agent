import type { ResolveCompactAtTokensOptions } from '../../../platform/src/index.ts';
import type { ActorContextWatermark } from '../actor-watermark.ts';

export type ActorProcessLivenessState = 'running' | 'idle' | 'held' | 'closed';

export interface ActorLivenessObservation {
  status: string;
  processState: ActorProcessLivenessState;
  activeTurnId: string | null;
  activeTurnStartedAt: number | null;
  lastTurnActivityAt: number | null;
  sessionId: string | null;
  sessionResumable: boolean;
  pendingWaits: number;
  activeLeaseCount: number;
}

export interface ActorContextObservation {
  used: number | null;
  cap: number;
  ctx: string;
  remaining: number | null;
  utilizationPct: number | null;
  contextGeneration: number;
  compactCount: number;
  isFreshPostCompactSession: boolean;
}

export type ActorWorkspaceGitStatus = 'clean' | 'dirty' | 'missing' | 'not_git' | 'unknown';

export interface ActorWorkspaceLeaseSummary {
  leaseId: string;
  nodeId: string;
  status: string;
  leaseEpoch: number;
  turnId: string | null;
  branch: string | null;
  expiresAt: number;
}

export interface ActorWorkspaceObservation {
  kind: 'worktree' | 'dir' | 'none';
  root: string | null;
  exists: boolean;
  branch: string | null;
  repo: string | null;
  writeScope: string[];
  gitStatus: ActorWorkspaceGitStatus;
  dirtyFiles: number | null;
  activeLease: ActorWorkspaceLeaseSummary | null;
}

export interface ActorThreeAxisObservation {
  liveness: ActorLivenessObservation;
  context: ActorContextObservation;
  workspaceState: ActorWorkspaceObservation;
}

export interface WorkspaceGitProbeResult {
  exists: boolean;
  gitStatus: ActorWorkspaceGitStatus;
  dirtyFiles: number | null;
  branch: string | null;
}

export interface QueryActorObservationOptions {
  nowMs?: number;
  compactAtOpts?: number | ResolveCompactAtTokensOptions;
  precomputedWatermark?: ActorContextWatermark;
  probeGitStatus?: boolean;
  gitProbeCache?: Map<string, WorkspaceGitProbeResult>;
}

export interface QueryActorObservationsBatchOptions {
  nowMs?: number;
  compactAtOpts?: number | ResolveCompactAtTokensOptions;
  probeGitStatus?: boolean;
  maxGitStatusProbes?: number;
  gitProbeCache?: Map<string, WorkspaceGitProbeResult>;
}

export const TERMINAL_STATUS_SET = new Set(['closed', 'killed', 'exited']);
export const DEFAULT_MAX_BATCH_GIT_PROBES = 8;
export const SQL_IN_CHUNK_SIZE = 400;
export const SQL_VALUES_CHUNK_SIZE = 100;
export const MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS = 20;
export const POST_COMPACT_EXCLUDED_KINDS_SQL = `'compact', 'note', 'note-files', 'tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'turn_interrupted', 'error'`;

export interface BatchedLatestCompactBoundary {
  id: string;
  seq: number;
  created_at: number;
  active_view_pos: number | null;
  token_count: number;
}

export interface RawPostCompactCandidateRow {
  actor_id: string;
  id: string;
  seq: number;
  turn_id: string | null;
  created_at: number;
  kind: string;
  meta: string | null;
}

export interface ParsedPostCompactCandidate {
  id: string;
  turnId: string | null;
  createdAt: number;
  ctxTokens: number | null;
  modelWindowTokens: number | null;
  sid: string | null;
}

export interface ViewEntryProbePair {
  actorId: string;
  entryId: string;
}

export interface ExactViewEntryProbe {
  actorId: string;
  entryId: string;
  position: number | null;
  tokenCount: number | null;
}

export interface RunningTurnObservation {
  turnId: string | null;
  startedAt: number | null;
  lastActivityAt: number | null;
}

export type RunningTurnRow = { turn_id?: string | null; started_at?: number; updated_at?: number };

export interface RawWorktreeLeaseRow {
  actor_id?: string;
  lease_id: string;
  node_id: string;
  status: string;
  lease_epoch: number;
  turn_id: string | null;
  branch: string | null;
  expires_at: number;
}
