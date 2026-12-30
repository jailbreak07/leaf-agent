// Public entry point for Remote CAS workspace snapshot, change upload, and deliverable collection.
// Thin re-export facade over cohesive submodules under `./collect/`.

export {
  classifySkippedDeliverablePath,
  formatUntrackedOmissionWarning,
  SnapshotTooLargeError,
  type CollectDeliverablesOptions,
  type CollectedDeliverables,
  type DeliverableArtifact,
  type DeliverableBases,
  type GitWorkspaceArtifact,
  type GitWorkspaceOmittedUntracked,
  type SkippedDeliverableReason,
  type Snapshot,
  type UploadWorkspaceChangesOptions,
} from './collect/contracts.ts';

export {
  fetchMissingCasBlobsAsync,
  pruneUnlistedWorkspaceFiles,
  snapshotWorkspace,
  syncArtifactBlobsToRemote,
  uploadWorkspaceChanges,
} from './collect/workspace-snapshot.ts';

export {
  collectDeliverables,
  deliverablesUnchanged,
} from './collect/deliverables.ts';
