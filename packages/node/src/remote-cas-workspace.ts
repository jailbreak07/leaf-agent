// Public entry point shared by the dispatcher, workspace manager and remote executors.
export {
  classifyWorkspaceSymlink,
  type DeliverablesBinding,
  type GitWorkspaceFileState,
  isExcludedBuildArtifactPath,
  isExplicitOutputPath,
  packageWorkspaceAsync,
  type PackageWorkspaceOptions,
  type PackageWorkspaceUnreadableEntry,
  type RemoteCasTurnReceipt,
  type WorkspaceBinding,
  type WorkspaceStore,
  type WorkspaceSymlinkInfo,
  type WorkspaceSymlinkKind,
} from './remote-cas/package.ts';
export {
  cleanupDeliverablesBackups,
  cleanupHostUndoBlobs,
  cleanWorktreeHead,
  collectHostUndoBlobIds,
  type HostUndo,
  resolveHostUndoDir,
  type RestoreLink,
  rollbackHostUndo,
  sweepOrphanHostUndoBlobs,
} from './remote-cas/undo.ts';
export {
  computeGitRepoKey,
  hydrateGitSyncWorkspace,
  packageGitWorkspace,
  type PackageGitWorkspaceOptions,
  type PackageGitWorkspaceResult,
  resolveGitCommonDir,
} from './remote-cas/git-sync.ts';
export {
  applyDeliverables,
  applyWorkspaceAsync,
  prepareDeliverablesApply,
  prepareWorkspaceApply,
  type StagedApplyCommitResult,
  type StagedApplyPlan,
} from './remote-cas/apply.ts';
export { extractInputManifestBlobRefs, extractOutputBlobRefs, touchCasBlob } from './remote-cas/refs.ts';
export {
  classifySkippedDeliverablePath,
  collectDeliverables,
  type CollectDeliverablesOptions,
  type CollectedDeliverables,
  type DeliverableArtifact,
  type DeliverableBases,
  deliverablesUnchanged,
  fetchMissingCasBlobsAsync,
  type GitWorkspaceArtifact,
  type GitWorkspaceOmittedUntracked,
  pruneUnlistedWorkspaceFiles,
  type SkippedDeliverableReason,
  type Snapshot,
  SnapshotTooLargeError,
  snapshotWorkspace,
  uploadWorkspaceChanges,
  type UploadWorkspaceChangesOptions,
} from './remote-cas/collect.ts';
export {
  captureGitWorkspaceBefore,
  collectGitWorkspaceChanges,
  type CollectGitWorkspaceChangesOptions,
  type CollectGitWorkspaceChangesResult,
  type GitWorkspaceBeforeState,
  gitWorkspaceMatchesBefore,
} from './remote-cas/git-changes.ts';
