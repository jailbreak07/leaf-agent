// @leaf/node — Execution Node Protocol, Lease State Machine, Action Scope, CAS BlobStore, WSS Transport.

export {
  readTurnUsage,
  CHUNK_TRANSFER_TTL_MS,
  DELIVERABLE_CHUNK_BYTES,
  DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
  DELIVERABLE_MAX_CHUNKS,
  DELIVERABLE_MAX_FILE_BYTES,
  DELIVERABLE_MAX_TOTAL_BYTES,
  GIT_SYNC_FEATURE,
  MAX_CAPABILITY_MANIFEST_BYTES,
  MAX_CONCURRENT_CHUNK_TRANSFERS,
  MAX_TOTAL_BUFFERED_CHUNK_BYTES,
  PROTOCOL_VERSION,
  REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS,
  TURN_BUSY_FEATURE,
  TURN_BUSY_REASON,
  ProtocolValidationError,
  assertProtocolHygiene,
  decodeFrame,
  deliverableInputBlobRefs,
  encodeFrame,
  ignoreWorkspaceEntry,
  isValidTraceparent,
  validateFrame,
} from './protocol.ts';
export type {
  ActiveLeaseToken, ControlHelloAckFrame, GitSyncManifest, GitSyncOutputMeta, GitSyncUntrackedFile,
  LeaseReconcileDirective, NodeHeartbeatFrame,
  NodeHelloFrame, NodePlacement, NodeProtocolFrame, NodeRuntimeCapability, NodeStatus,
  NodeTransportMode, ProtocolErrorCode, RemoteDeliverableArtifact, RuntimeCapability, TurnAckFrame, TurnAssignFrame, WorkspaceCleanupFrame, WorkspaceTruncation,
  TurnCompleteAckFrame, TurnCompleteFrame, TurnEffort, TurnProgressFrame, TurnSandboxMode, TurnTelemetry, TurnUsage,
} from './protocol.ts';
export {
  DEFAULT_GIT_SYNC_TIMEOUT_MS,
  GIT_SYNC_BUNDLE_CHUNK_BYTES,
  GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
  GIT_SYNC_MAX_BUNDLE_BYTES,
  GIT_SYNC_MAX_BUNDLE_CHUNKS,
  GIT_SYNC_MAX_PATCH_BYTES,
  GIT_SYNC_MAX_UNTRACKED_BYTES,
  GIT_SYNC_MAX_UNTRACKED_FILES,
  assertNotSymlinkChainSync,
  assertSafeGitPatch,
  assertSafeGitRelPath,
  buildNeutralizedGitDriverConfigArgs,
  createShallowGitBundleAsync,
  execGitAsync,
  execGitBufferAsync,
  isValidGitCommitSha,
  isValidSha256Hex,
  parseGitStatusPorcelainZ,
  parseGitSyncManifest,
  readGitCheckoutEol,
  rollbackGitCheckout,
  writeAllToHandleAsync,
} from './git-sync.ts';
export type { CreateShallowGitBundleOptions, ExecGitAsyncOptions, GitStatusEntry } from './git-sync.ts';
export {
  SnapshotTooLargeError,
  applyDeliverables,
  applyWorkspaceAsync,
  captureGitWorkspaceBefore,
  classifySkippedDeliverablePath,
  classifyWorkspaceSymlink,
  cleanWorktreeHead,
  cleanupDeliverablesBackups,
  cleanupHostUndoBlobs,
  collectDeliverables,
  collectGitWorkspaceChanges,
  collectHostUndoBlobIds,
  deliverablesUnchanged,
  extractInputManifestBlobRefs,
  extractOutputBlobRefs,
  fetchMissingCasBlobsAsync,
  gitWorkspaceMatchesBefore,
  hydrateGitSyncWorkspace,
  isExcludedBuildArtifactPath,
  isExplicitOutputPath,
  packageGitWorkspace,
  packageWorkspaceAsync,
  prepareDeliverablesApply,
  prepareWorkspaceApply,
  pruneUnlistedWorkspaceFiles,
  resolveHostUndoDir,
  rollbackHostUndo,
  snapshotWorkspace,
  sweepOrphanHostUndoBlobs,
  touchCasBlob,
  uploadWorkspaceChanges,
  type CollectDeliverablesOptions,
  type CollectedDeliverables,
  type DeliverableArtifact,
  type DeliverableBases,
  type DeliverablesBinding,
  type GitWorkspaceArtifact,
  type GitWorkspaceBeforeState,
  type GitWorkspaceFileState,
  type HostUndo,
  type PackageGitWorkspaceOptions,
  type PackageGitWorkspaceResult,
  type PackageWorkspaceOptions,
  type PackageWorkspaceUnreadableEntry,
  type RemoteCasTurnReceipt,
  type RestoreLink,
  type SkippedDeliverableReason,
  type Snapshot,
  type StagedApplyCommitResult,
  type StagedApplyPlan,
  type UploadWorkspaceChangesOptions,
  type WorkspaceBinding,
  type WorkspaceStore,
  type WorkspaceSymlinkInfo,
  type WorkspaceSymlinkKind,
} from './remote-cas-workspace.ts';

export { DEFAULT_GRACE_DISCONNECT_MS, LeaseStateMachine, isActiveLeaseState } from './lease-state.ts';
export type { CompleteTurnMeta, LeaseTransitionEvent, TurnLeaseRecord, TurnLeaseState } from './lease-state.ts';

export { ActionScopeError, MAX_ACTION_SCOPE_TOKENS, estimateActionScopeTokens, validateActionScopeText } from './action-scope.ts';

export { ActiveTurnBlobPins } from './active-turn-blob-pins.ts';
export {
  BlobIntegrityError,
  DEFAULT_CAS_BLOB_MAX_BYTES,
  DEFAULT_CAS_BLOB_MIN_AGE_MS,
  DEFAULT_CAS_BLOB_TTL_MS,
  DEFAULT_CAS_PUSH_CONCURRENCY,
  DEFAULT_CAS_STALE_TMP_GRACE_MS,
  LocalCasBlobStore,
  computeSha256,
  computeSha256Async,
  sleepWithAbort,
} from './blob-store.ts';
export type {
  BlobStore,
  HydrateBlobResult,
  LocalCasGcOptions,
  LocalCasGcStats,
  RemoteBlobSyncAdapter,
  RemotePullToFileOptions,
  RemotePullToFileResult,
  RemoteSyncManyOptions,
  RemoteSyncOptions,
} from './blob-store.ts';

export {
  CasHttpBlobSyncAdapter, CasHttpError, DEFAULT_CAS_HTTP_MAX_BLOB_BYTES, DEFAULT_CAS_HTTP_PUSH_CONCURRENCY,
  DEFAULT_CAS_HTTP_TIMEOUT_MS, formatCasUploadFailureReason, formatRemoteCasUploadError,
  isLocalDiskFullError, isRetryableCasPushError,
} from './cas-http-client.ts';
export type { CasHttpClientOptions } from './cas-http-client.ts';

export {
  DEFAULT_LEAF_SIG_MAX_SKEW_MS, DEFAULT_NONCE_CACHE_MAX_ENTRIES, DEFAULT_NONCE_CACHE_MAX_PER_NODE,
  EMPTY_BODY_SHA256_HEX, LEAF_SIG_SCHEME, LEAF_SIG_VERSION, LeafSigNonceCache, NONCE_EXPIRY_GRACE_MS,
  SAFE_LEAF_NODE_ID_RE, buildLeafSigSigningString, completeLeafSigVerification, computeBodySha256Hex,
  generateNodeEd25519Keypair, isLeafSigAuthorizationHeader, isValidLeafNodeId, mergeAdvertisedCapabilities,
  normalizeLeafSigPath, parseLeafSigHeader, preVerifyLeafSigRequest, sanitizeNodeIdCandidate,
  signLeafSigRequest, verifyLeafSigRequest, verifyMatchingEd25519Keypair,
} from './leaf-sig.ts';
export type {
  LeafSigCredentialLookupResult, LeafSigNonceCacheOptions, LeafSigVerifyFailureReason,
  NodeEd25519Keypair, NonceRecordResult, ParsedLeafSigHeader, PreVerifiedLeafSigRequest,
  PreVerifyLeafSigResult, SanitizeNodeIdCandidateOptions, SignLeafSigRequestInput,
  SignedLeafSigRequest, VerifyLeafSigRequestInput, VerifyLeafSigResult,
} from './leaf-sig.ts';

export {
  RECOVERABLE_AUTH_FAILURE_REASONS, Rfc6455ServerConnection, TRANSIENT_AUTH_FAILURE_REASONS,
  classifyAuthFailure, createTokenAuthenticator, isRecoverableAuthFailureReason,
  isTransientAuthFailureReason, parseClosePayload, upgradeHttpToWebSocket, verifyBearerToken,
} from './rfc6455.ts';
export type { AuthFailureHttpResponse, AuthResult, TransportConnection } from './rfc6455.ts';

export {
  ControlPlaneWssServer,
  DEFAULT_HELLO_TIMEOUT_MS,
  DEFAULT_MAX_INBOUND_QUEUE_BYTES,
  DEFAULT_MAX_INBOUND_QUEUE_FRAMES,
} from './wss-server.ts';
export type { ConnectionAuthScope, ControlPlaneWssServerOptions, DispatchTurnRequest, DispatchTurnResult, RegisteredNodeState } from './wss-server.ts';

export { LeafNodeClient, LeafNodeClient as NodeWssClient } from './wss-client.ts';
export { resolveNodeBuildIdentity } from './wss-client-protocol.ts';
export type {
  CompletionUploadOptions, FlushHeartbeatOptions, LeafNodeClientOptions, TurnExecutionOutcome,
} from './wss-client.ts';

export { createCombinedNodeAuthenticator, loadNodeTokensFromEnv, parseNodeTokensInput } from './token-auth.ts';
export type { CombinedNodeAuthenticatorOptions, NodeHttpAuthenticator, NodeTokenEntry, NodeTokenInput, NormalizedNodeToken, PreAuthRequestResult } from './token-auth.ts';

export { DEFAULT_MAX_UDS_BUFFER_BYTES, GatewayNodeWssBridge, LazyKernelUdsRpcClient, createGatewayNodeWssBridge } from './kernel-bridge.ts';
export type { BridgeTurnAssignInput, GatewayNodeWssBridgeOptions, KernelRpcFn } from './kernel-bridge.ts';

export { IdentityFileWatcher, identityFingerprint } from './identity-file-watcher.ts';
export { readTokenFileStrict, runNodeCli } from './cli.ts';
export type { NodeCliConnectParams, NodeCliMode, RunNodeCliOptions } from './cli.ts';

export {
  DEFAULT_PAIRING_TIMEOUT_MS,
  MAX_REMOTE_IDENTITY_FILE_BYTES,
  REMOTE_NODE_IDENTITY_FILENAME,
  REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
  createNodePairingCode,
  formatNodePairingCodeHuman,
  loadRemoteNodeIdentity,
  normalizeControlPlaneEndpoints,
  normalizeRemoteCandidateNodeId,
  pairRemoteNode,
  NodeAdminAuthError,
  requestNodeAdmin,
  resolveRemoteNodeIdentityPath,
  sanitizeUrlForError,
} from './remote-pairing.ts';
export type {
  ControlPlaneEndpoints,
  CreateNodePairingCodeOptions,
  CreateNodePairingCodeResult,
  LoadRemoteNodeIdentityOptions,
  PairRemoteNodeOptions,
  PairRemoteNodeResult,
  PersistedRemoteNodeIdentity,
} from './remote-pairing.ts';

export * from './scan/index.ts';
// Keep the legacy public name used by the desktop package while the live
// config-store constant remains the single source of the default value.
export { DEFAULT_DESKTOP_MAX_CONCURRENCY as DESKTOP_DEFAULT_MAX_CONCURRENCY } from './scan/config-store.ts';
export { cliDispatchBlockCode, cliDispatchBlockReason, parseCliDispatchBlockCode, readCliDispatchBlockReason, type CliDispatchBlock } from './cli-dispatch.ts';
export * from './setup/index.ts';
export * from './platform-tags.ts';
export * from './guardrails/index.ts';
export {
  DEFAULT_DESKTOP_BUILD_CHUNK_BYTES,
  DEFAULT_MAX_TAR_ENTRIES,
  DesktopBuildGuardrailError,
  MAX_UNCOMPRESSED_TAR_BYTES,
  assertSafeTarArchiveSync,
  reassembleBase64Chunks,
} from './tar-archive-validator.ts';
export { buildTarCommand, normalizeExtractedTreePermissionsSync } from './tar-command.ts';
export type {
  AssertSafeTarArchiveOptions,
  DesktopBuildGuardrailErrorCode,
  ValidatedTarArchiveInfo,
} from './tar-archive-validator.ts';

export { isStaleRemoteSessionError, parseRemoteModel, remoteRuntimeId } from './setup/drivers.ts';

export {
  DEFAULT_CAS_KEEPALIVE_MS,
  DEFAULT_NODE_DISPATCH_PREPARE_CONCURRENCY,
  DEFAULT_NODE_TURN_ACK_TIMEOUT_MS,
  DEFAULT_NODE_TURN_MAX_DURATION_MS,
  GatewayNodeTurnDispatcher,
  type GatewayNodeTurnDispatcherOptions,
} from './node-turn-dispatcher.ts';
export {
  DEFAULT_ACTOR_BACKOFF_BASE_MS,
  DEFAULT_ACTOR_BACKOFF_MAX_MS,
  DEFAULT_CROSSING_HB_ACK_MARGIN_MS,
  DEFAULT_CROSSING_HB_UNACKED_MARGIN_MS,
  DEFAULT_MAX_TRACKED_ACTORS,
  DEFAULT_NODE_DISPATCH_BATCH_LIMIT,
  DEFAULT_NODE_DISPATCH_CLAIM_GRACE_MS,
  DEFAULT_NODE_DISPATCH_SYNC_POLL_MS,
  DEFAULT_NODE_DISPATCH_TICK_MS,
  DEFAULT_NODE_PERSISTENT_TURN_MAX_DURATION_MS,
  DEFAULT_NODE_NACK_COOLDOWN_MS,
  DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS,
  MAX_NODE_TURN_MAX_DURATION_MS,
  MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
  buildActorTurnAssignInput,
  buildRemainingConcurrencyMap,
  findMatchingRuntime,
  isActorEngineHalted,
  isActorProviderCircuitOpen,
  isDispatchRelevantSyncAction,
  isRuntimeHealthy,
  isValidActorKind,
  normalizeNodeDispatchPolicyInput,
  parseRoutingMetaFromInboxPayload,
  queryActorPendingRemotePromptFromDb,
  queryActorTurnTimeoutOptionsFromDb,
  queryAdoptedActorInboxSeqsFromDb,
  queryClaimedRemoteBatchFromDb,
  queryRunnableActorsFromDb,
  resolveActorRoutingPlan,
  resolveCandidateAgentTypes,
  resolveExpectedRemoteRuntimeId,
  resolveNodeTurnMaxDurationMs,
  resolveRemoteNodeTurnTimeoutMs,
  resolveTargetNode,
  selectNodePlacement,
  tightenSandboxMode,
  type ActorTurnTimeoutOptions,
  type ClaimedRemoteBatch,
  type DispatchedActorRecord,
  type DispatchedWorktreeLease,
  type NodePlacement as SelectedNodePlacement,
  type NodeRuntimeCooldown,
  type NodeTurnCompleteMeta,
  type NodeTurnDispatchBridge,
  type NodeTurnDispatcherMetrics,
  type NodeTurnDispatcherStore,
  type NodeTurnDispatcherStoreInput,
  type NodeTurnHostWritebackLockInput,
  type NodeTurnKernelStoreHooks,
  type NodeTurnResultRecord,
  type NodeTurnResultStore,
  type PendingHostUndo,
  type PersistedDispatchedTurnMeta,
  type RemoteMessageContext,
  type RemoteTurnHistoryEntry,
  type RemoteWorkerSessionState,
  type ResolvedActorRoutingPlan,
  type RunnableActorCandidate,
  type RunnableActorCursor,
  type RunnableQueryStmtCache,
  type RuntimeChoice,
  type SchedulerStateSnapshot,
} from './node-turn-routing.ts';
export {
  DEFAULT_INLINE_UNDO_MAX_BYTES,
  DEFAULT_NODE_TURN_WAL_CHECKPOINT_INTERVAL_MS,
  DEFAULT_NODE_TURN_WAL_TRUNCATE_THRESHOLD_BYTES,
  NodeTurnResultStoreDb,
  resolveNodeTurnResultsDbPath,
  resolveNodeTurnUndoBlobsDir,
  type NodeTurnResultStoreOptions,
  type NodeTurnWalCheckpointResult,
} from './node-turn-result-store.ts';
export { NodeCasPolicy, readManifestRefs } from './node-cas-policy.ts';
export { remoteContextAsync } from './remote-cas-context.ts';
