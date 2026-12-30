// Shared Linux bubblewrap (`bwrap`) worktree scanning, glob mask compilation,
// host runtime secret/DB/homes denyRead mask collection, and empty RO mask file helpers.
// Single source of truth consumed by both @leaf/execd and @leaf/harness (OAR standalone bwrap).

export {
  LEAF_MOUNT_PIN_DIRNAME,
  SYSTEM_PROTECTED_ROOTS,
  containsGlobChars,
  expandTildeWithHome,
  getEmptyReadOnlyMaskFile,
  hasOnlyOwnGitRefEntries,
  isExemptEnvTemplateFileName,
  isPosixSubpath,
  isUnderDevShm,
  parseSandboxDenyReadEnv,
  safeLstat,
  safeRealpathStrict,
  safeStat,
} from './sandbox-bwrap-masks/fs-helpers.ts';

export {
  HOST_DEFAULT_IM_STATE_DB_PATHS,
  HOST_DEFAULT_STATE_DB_PATHS,
  HOST_DEFAULT_TRACES_DIR_PATHS,
  HOST_HOME_CLI_CREDENTIAL_PATHS,
  collectHostRuntimeDenyReadMasks,
  createExplicitDenyReadMatcher,
  type CollectHostRuntimeDenyReadOptions,
  type ExplicitDenyReadMatcher,
} from './sandbox-bwrap-masks/host-deny-masks.ts';

export {
  SKIP_SCAN_DIRS,
  scanWorktreeEntries,
  type WorktreeScanItem,
  type WorktreeScanOptions,
  type WorktreeScanResult,
} from './sandbox-bwrap-masks/worktree-scan.ts';

export { collapseTruncatedDirs } from './sandbox-bwrap-masks/truncate-collapse.ts';

export {
  collectResolvedMasks,
  getCompiledGlobCacheSizeForTest,
  type MaskTarget,
} from './sandbox-bwrap-masks/mask-resolution.ts';
