// Local worktree discovery and pruning facade. Domain implementations live in ./local-worktree-gc/.
import { WORKTREE_ARCHIVE_REF_PREFIX, buildForbiddenWorktreeContainerDirs, isSafeWorktreeContainerDir, safeRealpathOrResolve } from './local-worktree-gc/common.ts';
import { inspectWorktreeChanges, runCleanGit } from './local-worktree-gc/inspect.ts';
import { listRepoArchiveRefs, listRepoManagedBranches } from './local-worktree-gc/metadata.ts';
import { scanLocalWorktreeLandscape } from './local-worktree-gc/scan.ts';
import { createLocalWorktreePruner } from './local-worktree-gc/pruner.ts';
import { isManagedWorktreeBranch } from '../../execd/src/index.ts';

export {
  isManagedWorktreeBranch,
  WORKTREE_ARCHIVE_REF_PREFIX,
  buildForbiddenWorktreeContainerDirs as buildForbiddenContainerDirs,
  isSafeWorktreeContainerDir,
  safeRealpathOrResolve,
  inspectWorktreeChanges,
  runCleanGit,
  listRepoManagedBranches,
  listRepoArchiveRefs,
  scanLocalWorktreeLandscape,
  createLocalWorktreePruner,
};

export type {
  WorktreeChangeInspection,
  ScannedWorktreeEntry,
  LocalWorktreeLandscape,
  DiscoverLocalWorktreeOptions,
  LocalWorktreePrunerOptions,
} from './local-worktree-gc/inspect.ts';
export type { ArchiveRefInfo, ManagedBranchInfo } from '../../../platform/src/index.ts';
