// Command compatibility facade. Implementations live in cohesive submodules.
export {
  DEFAULT_PIPELINE_MAX_WORKTREE_PROBES,
  type PipelineActiveWorker,
  type PipelineConflictActorRef,
  type PipelineDirtyFileConflict,
  type PipelineQueryOptions,
  type PipelineReadyIssue,
  type PipelineScoreboard,
  type PipelineWorktreeEntry,
  type PoolCapacityEntry,
  type WorktreeDirtyProbeResult,
  type WorktreeDirtyProbeStatus,
} from './work-ps-pipeline/contracts.ts';
export { computePeakConcurrencyFromIntervals } from './work-ps-pipeline/concurrency.ts';
export { queryPipelineDbSnapshot } from './work-ps-pipeline/db-snapshot.ts';
export {
  buildPipelineScoreboard,
  parseGitStatusPorcelainZ,
  probeWorktreeDirtyFiles,
} from './work-ps-pipeline/worktree-probes.ts';
export { formatPipelineScoreboardText, formatRunningRetry } from './work-ps-pipeline/format.ts';
