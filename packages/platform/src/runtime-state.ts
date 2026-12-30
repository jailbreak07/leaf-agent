// Single Source of Truth (SSoT) for model-family normalization and read-only inspection
// of Runner's persisted runtime state (`<dataDir>/runtime-state.json` and
// `<dataDir>/locks/runtime-halted-*.json`).
//
// Zero writes, zero file locks, zero SQLite mutations — safe for Gateway, Kernel,
// diagnostics worker threads, and Runner.

export {
  normalizeModelFamily,
  resolveActorRuntimeTarget,
  resolveRuntimeModelFamily,
  type ActorRuntimeTarget,
  type KnownModelFamily,
} from './runtime-state/model-family.ts';
export {
  DEFAULT_RUNTIME_STATE_SIG_TTL_MS,
  RUNTIME_HALT_SENTINEL_PREFIX,
  RUNTIME_LOCKS_DIR_NAME,
  RUNTIME_STATE_FILE_NAME,
  getRuntimeStateFileSignature,
  invalidateRuntimeStateFileSignatureCache,
  resolveDataDirFromSqliteDb,
} from './runtime-state/signature.ts';
export type {
  ReadOnlyFamilyCooldownState,
  ReadOnlyRuntimeEntryState,
  ReadOnlyRuntimeStateSnapshot,
} from './runtime-state/snapshot-parser.ts';
export {
  DEFAULT_MAX_RUNTIME_AUTH_HORIZON_MS,
  DEFAULT_MAX_RUNTIME_COOLDOWN_HORIZON_MS,
  readRuntimeStateSnapshot,
  readRuntimeStateSnapshotSync,
  type ReadRuntimeStateOptions,
} from './runtime-state/snapshot-reader.ts';
export {
  evaluateActorRuntimePoolCooldown,
  getEarliestRuntimePoolRetryAt,
  type RuntimePoolCooldownProjection,
} from './runtime-state/cooldown-projection.ts';
