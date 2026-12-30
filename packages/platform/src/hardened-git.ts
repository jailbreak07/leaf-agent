export {
  HARDENED_GIT_DEFAULT_TIMEOUT_MS,
  HARDENED_GIT_DEFAULT_MAX_BYTES,
  MAX_NEUTRALIZED_GIT_DRIVERS,
  resolveTrustedGitBinary,
  resolveSafeNoopBinary,
  resolveTrustedGitLfsBinary,
  buildTrustedGitLfsConfigArgs,
  repoUsesGitLfsSync,
  collectExactSafeDirectories,
  buildNeutralizedGitDriverConfigArgs,
  buildHardenedGitPrefixArgs,
  HARDENED_GIT_PREFIX_ARGS,
  buildSafeGitEnv,
} from './hardened-git/core.ts';
export type {
  ResolveTrustedGitLfsOptions,
  NeutralizedGitDriverConfigOptions,
} from './hardened-git/core.ts';

export {
  clearHardenedGitCache,
  readFastGitHeadBasisSync,
  collectNeutralizedGitDriverArgs,
} from './hardened-git/cache.ts';
export type { SafeGitRunResult, GitDriverNeutralization } from './hardened-git/runner.ts';
export { runHardenedGitSync, runHardenedGit } from './hardened-git/api.ts';

export { buildCleanGitEnv } from './hardened-git/env.ts';
export type { BuildCleanGitEnvOptions } from './hardened-git/env.ts';

export {
  parseGitStatusPorcelainZ,
  GIT_WORKTREE_LOCK_FILENAME,
  DEFAULT_GIT_WORKTREE_LOCK_TIMEOUT_MS,
  DEFAULT_GIT_WORKTREE_LOCK_STALE_MS,
  DEFAULT_GIT_WORKTREE_LOCK_HEARTBEAT_MS,
  withGitWorktreeLockOnCommonDir,
} from './hardened-git/status.ts';
export type { GitStatusEntry, GitWorktreeCommonDirLockOptions } from './hardened-git/status.ts';
