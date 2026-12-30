// Shared multi-runner-safe `agy-homes` garbage collector & periodic coordinator.

export {
  canOpenStateDbReadOnly, isOneShotHomeSegment, SANITIZED_RELEASE_CANARY_HOME_SEG,
  type AgyHomeArtifactCandidate, type AgyHomeCandidate,
} from './agy-homes-gc-artifacts.ts';
export {
  DEFAULT_CONVERSATION_SUMMARIES_MAX_BYTES, DEFAULT_INACTIVE_CONVERSATION_MIN_AGE_MS,
  DEFAULT_ORPHAN_MIN_AGE_MS, resolveDefaultAgyHomesDir,
  type AgyHomesGcOptions, type AgyHomesGcReport,
} from './agy-homes-gc/gc-inputs.ts';
export { runAgyHomesGc } from './agy-homes-gc/run-gc.ts';
export {
  DEFAULT_ONESHOT_EPHEMERAL_MIN_AGE_MS, ONESHOT_EPHEMERAL_OWNER_FILE, sweepStaleRunnerOneShotHomes,
  type SweepStaleRunnerOneShotHomesOptions, type SweepStaleRunnerOneShotHomesReport,
} from './agy-homes-gc/oneshot-sweeper.ts';
export {
  DEFAULT_AGY_HOMES_GC_INITIAL_MAX_DELAY_MS, DEFAULT_AGY_HOMES_GC_INITIAL_MIN_DELAY_MS,
  DEFAULT_AGY_HOMES_GC_INTERVAL_MS, isAgyHomesGcDryRun, resolveAgyHomesGcInitialDelayMs,
  resolveAgyHomesGcIntervalMs, shouldNodeOwnAgyHomesGc, shouldRunnerOwnAgyHomesGc,
  startAgyHomesGcCoordinator, type AgyHomesGcCoordinatorHandle, type AgyHomesGcCoordinatorOptions,
} from './agy-homes-gc/coordinator.ts';
