// Unified 3-axis objective worker/actor observation state:
// Cleanly separates (1) process/session liveness, (2) context watermark (used/cap + context_generation),
// and (3) authoritative workspace state (worktree/branch/dirty/clean + active lease) for `ctx ps` / `ctx show`.

export {
  queryActorObservationsBatch,
  queryActorObservationsBatchAsync,
} from './actor-observation/batch-query.ts';
export {
  queryActorObservation,
  queryActorObservationAsync,
} from './actor-observation/observation-query.ts';
export type {
  ActorContextObservation,
  ActorLivenessObservation,
  ActorProcessLivenessState,
  ActorThreeAxisObservation,
  ActorWorkspaceGitStatus,
  ActorWorkspaceLeaseSummary,
  ActorWorkspaceObservation,
  QueryActorObservationOptions,
  QueryActorObservationsBatchOptions,
  WorkspaceGitProbeResult,
} from './actor-observation/types.ts';
export {
  formatWorkspaceCompactTag,
  probeWorkspaceGitState,
  probeWorkspaceGitStateAsync,
} from './actor-observation/workspace-git.ts';
