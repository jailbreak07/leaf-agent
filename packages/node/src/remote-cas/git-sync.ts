export { computeGitRepoKey, resolveGitCommonDir } from './git-sync/bundle.ts';
export {
  assertSafeGitDirSync,
  assertSafeTargetInsideWorkspace,
  hydrateGitSyncWorkspace,
} from './git-sync/hydrate-workspace.ts';
export {
  packageGitWorkspace,
  type PackageGitWorkspaceOptions,
  type PackageGitWorkspaceResult,
} from './git-sync/package-workspace.ts';
