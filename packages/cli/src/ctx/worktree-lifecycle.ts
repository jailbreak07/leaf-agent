export {
  MANAGED_BRANCH_PREFIX,
  buildActorWorkspaceBinding,
  buildPendingWorktreeCleanupRecord,
  isActorNotFoundLookupError,
  isManagedWorktreeBranch,
  lookupActorWorktreeMeta,
  lookupPendingWorktreeCleanup,
  type ActorWorktreeMeta,
  type PendingActorWorktreeCleanup,
  type WorktreeLeaseRef,
} from './worktree-lifecycle/bindings.ts';
export {
  expandBraceGlob,
  parseWorktreeScopeValues,
  readWorktreeScopeMultiFlag,
  splitBraceAwareCsv,
} from './worktree-lifecycle/scope.ts';
export {
  provisionActorWorktree,
  withProvisionedWorktree,
  type ProvisionWorktreeInput,
} from './worktree-lifecycle/provision.ts';
export {
  checkManagedBranchMergedIntoHead,
  cleanupActorWorktree,
  listActorWorktreeLeases,
  releaseWorktreeLeases,
} from './worktree-lifecycle/cleanup.ts';
