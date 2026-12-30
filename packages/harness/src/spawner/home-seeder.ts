// Unified vendor-neutral HOME seeder supporting inherit, persistent, and ephemeral modes.

export * from './agy-home-policy.ts';
export {
  DEFAULT_MAX_LEASE_AGE_MS,
  DEFAULT_PERSISTENT_DELEGATE_HOME_MAX_BYTES,
  DEFAULT_PERSISTENT_DELEGATE_HOME_TTL_MS,
  GC_QUARANTINE_PREFIX,
  PERSISTENT_HOME_LOCK_FILE_NAME,
  PERSISTENT_HOME_MARKER_DIRS,
  PERSISTENT_LEASES_ROOT_DIR_NAME,
  acquirePersistentHomeLease,
  cleanupActorLeaseDir,
  cleanupOrphanQuarantines,
  evictActorPersistentHomes,
  hasLiveActiveLease,
  isOwnedProcessAlive,
  isStrictlyInsideRoot,
  makeQuarantinePath,
  markQuarantineInFlight,
  releasePersistentHomeLease,
  removeQuarantinedPath,
  resolvePersistentDelegateHomeRoot,
  resolvePersistentDelegateHomeMaxBytes,
  resolvePersistentDelegateHomeTtlMs,
  resolvePersistentHomePath,
  sanitizePersistentHomeSegment,
  sweepStalePersistentHomes,
  withPersistentHomeRootLock,
  type EvictActorPersistentHomesOptions,
  type EvictActorPersistentHomesReport,
  type PersistentHomePathInfo,
  type PersistentHomeLeaseRecord,
  type SweepStalePersistentHomesOptions,
  type SweepStalePersistentHomesReport,
} from './persistent-home-gc.ts';
export {
  buildIsolatedHomeEnv,
  ensureProviderConfigDirBestEffort,
  purgeDisposableHomeCaches,
  resolveEphemeralHomeRoot,
  sanitizeHomeSegment,
  sweepStaleEphemeralHomes,
  type ResolveEphemeralHomeRootOptions,
  type SweepStaleEphemeralHomesOptions,
  type SweepStaleEphemeralHomesReport,
} from './home-seeder/directories.ts';
export {
  ensureIsolatedHomeGitConfig,
  mergeIsolatedGitConfigContent,
  type EnsureIsolatedHomeGitConfigOptions,
  type EnsureIsolatedHomeGitConfigResult,
  type IsolatedHomeGitConfigSkippedReason,
} from './home-seeder/git-config.ts';
export {
  DEFAULT_SEED_REFRESH_CONFIG_PATTERNS,
  DEFAULT_SEED_REFRESH_CREDENTIAL_PATTERNS,
  DEFAULT_SEED_SKIP_DIRS,
  DEFAULT_SEED_SKIP_FILE_PATTERNS,
  SeedHomeError,
  seedHomeDirectory,
  type SeedDirectoryOptions,
  type SeedHomeDiagnostic,
  type SeedHomeFailureKind,
  type SeedHomeFsOps,
} from './home-seeder/seed-directory.ts';
export type { HomeCleanupProcessTarget } from './home-seeder/process-cleanup.ts';
export { prepareSeededHome, type HomeSeedOptions, type SeededHomeHandle } from './home-seeder/prepare.ts';
