import fs from 'node:fs';
import path from 'node:path';
import {
  assertRuntimeResource,
  isMainModuleUrl,
  isWindowsNamedPipe,
  installGracefulShutdownListener,
  normalizeWindowsNamedPipe,
  probeUnixSocket,
  type SocketInodeMismatchInfo,
} from '../../platform/src/index.ts';
import {
  ensureBootstrapRootActor,
  parseBootstrapRootActorEnv,
} from './bootstrap-root.ts';
import { loadKernelConfig, type KernelConfig } from './config.ts';
import { acquireKernelWriterLock, openKernelDb, KernelDb } from './store/db.ts';
import { KernelServer } from './protocol/server.ts';
import { registerKernelSocketWatchdog } from './protocol/transport.ts';

export {
  ensureBootstrapRootActor,
  parseBootstrapRootActorEnv,
  readConfiguredSettingsWorkspaceDir,
  resolveBootstrapDataDir,
  resolveDefaultRootWorkDir,
  type BootstrapRootActorResult,
} from './bootstrap-root.ts';
export { stageWorkspaceBackup, type WorkspaceRestore } from './store/workspace-backup.ts';
export { restoreWorkspaceOffline } from './store/workspace-restore.ts';
export { loadKernelConfig, parseKernelSocketMode, type KernelConfig } from './config.ts';
export {
  UNREAD_CUTOVER_KEY,
  isOwnerInboxMessage,
  isReservedOwnerInboxKind,
  isTrustedOwnerSenderId,
  ownerInboxSqlPredicate,
} from '../../store/src/index.ts';
export {
  FTS5_LEXICAL_V2_DDL,
  INBOX_FTS_EXCLUDED_KINDS,
  INBOX_FTS_MAX_CHARS,
  ISSUE_CORE_COLUMNS,
  MESSAGES_META_FTS_CONTENT_MAX_CHARS,
  MESSAGES_META_FTS_EXCLUDED_KINDS,
  MESSAGES_META_FTS_MAX_CHARS,
  MESSAGES_META_FTS_SUMMARY_MAX_CHARS,
  RELEASE_TURN_OUTCOMES_DDL,
  SCHEMA_DDL,
  SCHEMA_VERSION,
} from './store/schema.ts';
export {
  FTS5_LEXICAL_V2_SENTINEL,
  INBOX_FTS_V2_DELEGATE_GOAL_BACKFILL_SENTINEL,
  INBOX_FTS_V2_ISSUE_REVISIT_BACKFILL_SENTINEL,
} from './store/migrations.ts';
export {
  ContextEmbeddingBackgroundIndexer,
  buildCodeFileEmbeddingDoc,
  deleteContextEmbeddingInTx,
  fetchGeminiBatchEmbeddings,
  fetchOpenAiBatchEmbeddings,
  indexContextEmbeddingsBatch,
  upsertContextEmbeddingInTx,
  type BatchEmbedderFn,
  type ContextEmbeddingBackgroundIndexerOptions,
  type ContextEmbeddingBatchIndexOptions,
  type ContextEmbeddingBatchIndexResult,
  type ContextEmbeddingDocInput,
  type ContextEmbeddingIndexerMetrics,
} from './store/context-embeddings-indexer.ts';
export { CONTEXT_EMBEDDINGS_DDL, SEARCH_GRAPH_DDL } from './store/schema.ts';
export {
  deleteInboxFtsInTx,
  extractInboxIndexText,
  extractMessageMetaIndexText,
  flushPendingDeliverableBodies,
  indexDeliverableInTx,
  indexInboxInTx,
  indexIssueByIdInTx,
  indexIssueInTx,
  indexMessageMetaInTx,
  reindexCliHistoryInTx,
  preExtractDeliverableBodyFromDisk,
  readBoundedUtf8File,
  rebuildAllSearchIndexesInTx,
  rebuildSearchGraphInTx,
  syncIssueGraphAndTemporalByIdInTx,
  type DeliverableIndexInput,
  type InboxIndexInput,
  type IssueIndexInput,
  type MessageMetaIndexInput,
  type PreExtractDeliverableOptions,
  type PreExtractedDeliverableBody,
  type RebuildSearchGraphCounts,
  type RebuildSearchIndexCounts,
} from './store/search-index-writer.ts';
export {
  CANONICAL_ISSUE_STATUSES,
  CANONICAL_ISSUE_STATUS_SET,
  CLOSED_ISSUE_STATUSES,
  CLOSED_ISSUE_STATUS_SET,
  OWNER_SIGNALS,
  OWNER_SIGNAL_SET,
  isCanonicalIssueStatus,
  isClosedIssueStatus,
  isIssueDeferred,
  normalizeDeferUntil,
  normalizeIssueId,
  normalizeIssueStatus,
  normalizeOwnerSignal,
  parseParticipants,
  resolveEffectiveOwnerSignal,
  type CanonicalIssueStatus,
  type OwnerSignal,
  type OwnerSignalIssueInput,
} from '../../store/src/index.ts';
export {
  buildActorScopes,
  collectActorAncestors,
  deriveNoteTopic,
  estimateNoteTokens,
  isActorAuthorizedForAllPinnedAudit,
  isPinnedScopeVisibleToWorkers,
  listAllPinnedNotes,
  listPinnedNotesByScopes,
  listPinnedNotesForActor,
  matchesPinnedScopes,
  parseAndNormalizePinScope,
  PinScopeValidationError,
  type AllPinnedNoteRecord,
  type ParsedPinScope,
  type PinnedNoteRecord,
  type PinnedNoteVisibility,
  type PinnedScopeFilterOptions,
  type PinScopeRuleItem,
  type PinScopeRuleObject,
  type ScopeActorDescriptor,
} from '../../store/src/index.ts';
export {
  reconcileHistoryDeleteStaging,
  type HistoryDeleteReconcileResult,
} from './protocol/handlers/history.ts';
export {
  DEFAULT_DREAM_EVERY_COMPACTS,
  DREAM_CLEAN_SKIP_REASON,
  evaluateDreamHygieneGate,
  hasDreamConservationViolations,
  hasDreamFrictionDigestSignals,
  resolveDreamEveryCompacts,
  type DreamHygieneGateResult,
  type DreamHygieneGateScope,
} from './protocol/handlers/dream.ts';
export {
  KernelDb,
  openKernelDb,
  tryLockHostWriteback,
  canonicalHostRoot,
  openReadOnlyDb,
  type OpenDbOptions,
  type SyncEntityType,
  type SyncOp,
} from './store/db.ts';
export {
  CAS_CODEC,
  DEFAULT_CAS_GC_INDEX_BATCH_LIMIT,
  DEFAULT_UNREFERENCED_BLOB_GRACE_MS,
  EXPIRED_TOOL_PLACEHOLDER,
  SWEEP_EXPIRED_TRACE_INDEX_SQL,
  getTraceBlobPath,
  putTrace,
  readTrace,
  readTraceText,
  runCasGcAsync,
  writeTraceBlobAtomic,
  writeTraceBlobAtomicAsync,
  type CasGcOptions,
  type CasGcStats,
  type WrittenTraceBlob,
  type PutTraceOptions,
  type PutTraceResult,
  type ReadTraceResult,
  type TraceIndexRow,
} from './store/cas.ts';
export {
  GroupCommitQueue,
  SpendLedgerMap,
  type ActorLedger,
  type GroupCommitMetrics,
  type GroupCommitOptions,
  type GroupCommitTx,
  type ReleaseResult,
  type ReservationRecord,
  type ReserveResult,
} from './store/group-commit.ts';
export {
  WalCheckpointer,
  type WalCheckpointStats,
} from './store/wal-checkpointer.ts';
export {
  DEFAULT_CONSUMED_INBOX_BATCH_LIMIT,
  DEFAULT_CONSUMED_INBOX_RETENTION_MS,
  DEFAULT_IDLE_WORKER_TTL_MS,
  DEFAULT_RELEASED_TURN_ATTEMPTS_RETENTION_MS,
  DEFAULT_RETENTION_GC_INTERVAL_MS,
  DEFAULT_STATE_DB_MAX_BYTES,
  DEFAULT_STATE_DB_TARGET_WATERMARK_RATIO,
  DEFAULT_SYNC_ACTIONS_BATCH_LIMIT,
  DEFAULT_SYNC_ACTIONS_MAX_ROWS,
  DEFAULT_SYNC_ACTIONS_RETENTION_MS,
  DEFAULT_TERMINAL_WORKER_TTL_MS,
  DEFAULT_WORKER_REAP_BATCH_LIMIT,
  HELD_WORKER_SCAN_CURSOR_KEY,
  MIN_RETAINED_SYNC_SEQ_KEY,
  RetentionGc,
  getMinRetainedSyncSeq,
  measureStateDbUsage,
  probeWorkDir,
  resolveRetentionGcOptions,
  type ConsumedInboxPruneResult,
  type ResolvedRetentionGcOptions,
  type RetentionGcOptions,
  type RetentionGcRunResult,
  type SyncActionsPruneResult,
  type WorkDirProbeResult,
  type StateDbUsage,
  type WorkerReapResult,
} from './store/retention-gc.ts';
export {
  DEFAULT_PROVIDER_CIRCUIT_KEY,
  EngineHealthStore,
  actorEngineCandidates,
  classifyFaultDomain,
  isLocalNonProviderFailureReason,
  isProviderCircuitBreakerReason,
  normalizeEngineId,
  normalizeProviderCircuitKey,
  resolveActorEngine,
  resolveActorProviderCircuitKey,
  resolveProviderCircuitKey,
  type EngineHaltInput,
  type EngineHaltResult,
  type EngineHealthRecord,
  type EngineHealthState,
  type EngineResetResult,
  type FaultDomain,
} from './scheduler/engine-health.ts';
export {
  DEFAULT_PROVIDER_CB_MAX_PAUSE_MS,
  DEFAULT_PROVIDER_CB_PAUSE_MS,
  DEFAULT_PROVIDER_CB_THRESHOLD,
  DEFAULT_PROVIDER_CB_WINDOW_MS,
  ProviderCircuitBreaker,
  type ProviderCircuitAccessDecision,
  type ProviderCircuitBreakerOptions,
  type ProviderCircuitFailureOutcome,
  type ProviderCircuitFailurePreview,
  type ProviderCircuitProbeIdentity,
  type ProviderCircuitRecoveryNotification,
  type ProviderCircuitSnapshot,
  type ProviderCircuitState,
} from './scheduler/provider-circuit-breaker.ts';
export {
  DEFAULT_LOCAL_NODE_ID,
  DEFAULT_NODE_REAP_INTERVAL_MS,
  DEFAULT_NODE_STALE_MS,
  DEFAULT_WAITING_NODE_GRACE_MS,
  DEFAULT_WORKTREE_LEASE_TTL_MS,
  MAX_WORKTREE_LEASE_TTL_MS,
  MIN_WORKTREE_LEASE_TTL_MS,
  NodeRegistry,
  assertNoForbiddenControlPlaneFields,
  normalizeWorktreePath,
  type NodeRegistryOptions,
} from './scheduler/node-registry.ts';
export {
  DEFAULT_PAIRING_TTL_MS,
  MAX_PAIRING_TTL_MS,
  NodeCredentialStore,
  SAFE_PAIR_NODE_ID_RE,
  hashPairingCodeSha256,
  isValidNodeIdSyntax,
  validateEd25519PublicKeyPem,
  type CreatePairingTokenInput,
  type ExchangePairingTokenInput,
} from './scheduler/node-credentials.ts';
export {
  DEFAULT_DRAINING_TTL_MS,
  DEFAULT_TURN_LEASE_TTL_MS,
  MAX_DRAINING_TTL_MS,
  MAX_TURN_LEASE_TTL_MS,
  TurnScheduler,
  type AcquireTurnOptions,
  type AcquireTurnResult,
  type ActiveTurn,
  type ActiveTurnMetricsDetail,
  type DisconnectCleanupResult,
  type HeartbeatTurnOptions,
  type HeartbeatTurnResult,
  type ReleaseTurnResult,
  type SetDrainingOptions,
  type SetDrainingResult,
  type TurnSchedulerMetrics,
  type WakeupEvent,
  type WakeupListener,
  type WakeupReason,
} from './scheduler/turn-scheduler.ts';
export {
  recoverInterruptedActorsInTx,
  type InterruptedActorRecoveryInput,
  type TurnRecoveryResult,
  type TurnRecoverySource,
} from './scheduler/turn-recovery.ts';
export {
  DEFAULT_TURN_ATTEMPT_INBOX_BATCH_LIMIT,
  DEFAULT_TURN_ATTEMPT_MAX_ATTEMPTS,
  assertRunningTurnAttemptInTx,
  claimTurnAttemptInTx,
  findPriorAttemptsBySeqInDb,
  findRecoverableKernelRestartRemoteAttemptInDb,
  getRunningTurnAttemptInDb,
  isShutdownInterruption,
  recordTurnAttemptBoundaryProgressInTx,
  settleRunningTurnAttemptOnReleaseInTx,
  type ClaimTurnAttemptInput,
  type ClaimTurnAttemptResult,
  type RecoverableKernelRestartRemoteAttempt,
  type KernelPriorTurnRetry,
  type KernelSeqPriorRetry,
  type PerSeqSettlementErrorMeta,
  type TurnAttemptRecord,
  type TurnAttemptSettlementInput,
  type TurnAttemptStatus,
} from './scheduler/turn-attempts.ts';
export {
  createLocalCommandExecutor,
  type CommandExecOutcome,
  type CommandExecRequest,
  type CommandExecutor,
  type CommandStreamExit,
  type CommandStreamRequest,
  type LocalCommandExecutorOptions,
  type CommandSandboxMode,
} from './scheduler/command-executors.ts';
export { DEFAULT_STREAM_KILL_ESCALATION_MS } from './scheduler/command-executors.ts';
export {
  READY_ISSUE_SCHEDULE_AND_DEPS_SQL,
} from './scheduler/idle-sweep-sql.ts';
export {
  DEFAULT_WORLD_READY_TODO_LIMIT,
  RUNNER_CAPACITY_META_KEY,
  queryRootCapacitySnapshot,
  readEffectiveCapacityFromDb,
  type DoingIssueSnapshotItem,
  type EffectiveCapacitySnapshot,
  type PersistedRunnerCapacity,
  type PersistedRunnerCapacityEntry,
  type QueryRootCapacityOptions,
  type ReadyTodoSnapshotItem,
  type RootCapacitySnapshot,
} from './scheduler/capacity-snapshot.ts';
export {
  buildDiscoveryHint,
  DEFAULT_DISCOVERY_DISPATCH_WINDOW_MS,
  DEFAULT_DISCOVERY_PEAK_WINDOW_MS,
  DEFAULT_DISCOVERY_RUNNING_DURATION_MS,
  DEFAULT_DISCOVERY_SHADOW_EVAL_THROTTLE_MS,
  DISCOVERY_HINT_INBOX_KIND,
  DISCOVERY_HINT_STATE_META_KEY,
  DISCOVERY_TRIGGER_SHADOW_META_KEY,
  type BuildDiscoveryHintOptions,
  type DiscoveryHintPayload,
  type DiscoveryShadowEvent,
  type DiscoveryShadowRule,
} from './scheduler/idle-sweep.ts';
export {
  DEFAULT_EXECD_BG_ACTIVE_TIMEOUT_MS,
  queryExecdActorHasActiveBgTasks,
} from './scheduler/command-executors.ts';
export {
  MAX_CONDITION_CLAUSES,
  computeFailureSignature,
  isValidConditionSchedule,
  parseDurationMs,
  parseWaitSpec,
  validateWaitTargetId,
  parseWhenSchedule,
  parseWhenTime,
  stepConditionCheck,
  validateConditionSchedule,
  type ParsedConditionSchedule,
  type ParsedWaitSpec,
  type ParsedWhenSchedule,
} from './scheduler/time-parser.ts';
export {
  TimerScheduler,
  type TimerSchedulerCallbacks,
  type TimerSchedulerMetrics,
  type TimerSchedulerOptions,
} from './scheduler/timers.ts';
export {
  DEFAULT_ROOT_TOKEN_TTL_MS,
  mintRootToken,
  verifyRootToken,
  type MintRootTokenOptions,
  type VerifyRootTokenResult,
} from './protocol/root-policy.ts';
export { KernelClient } from './protocol/transport.ts';
export {
  DEFAULT_CAS_GC_INTERVAL_MS,
  KernelServer,
  type CasGcMetrics,
  type KernelServerMetrics,
  type KernelServerOptions,
  type KernelSyncActionEvent,
} from './protocol/server.ts';
export type {
  ActiveWorktreeLeaseToken,
  ActorListFilter,
  ActorPatchInput,
  ActorRecord,
  ActorUpsertInput,
  BoundaryMessageInput,
  BoundaryQuarantineInput,
  BoundaryRequest,
  BoundarySpendAccountingItem,
  BoundaryTraceInput,
  BoundaryViewEntryInput,
  CompactCommitInput,
  CompactNoteInput,
  InboxPostInput,
  SkippedWorkerIssueBinding,
  WorkerIssueBindSkipReason,
  WorkerIssueBindingReceipt,
  IssueCloseInput,
  IssueCreateInput,
  IssueMutationInput,
  HistoryDeletion,
  WorkspaceReset,
  IssueOwnerStateInput,
  IssueOwnerStateResult,
  IssueRequestResolveInput,
  IssueUpdateInput,
  OwnerRequestRecord,
  OwnerRequestResolveBinding,
  OwnerRequestResolveReason,
  KernelNotify,
  PendingChatScope,
  KernelRequest,
  KernelResponse,
  LiveEvent,
  LiveEventKind,
  NodeControlRequest,
  NodeCredentialGetRequest,
  NodeCredentialGetResponse,
  NodeCredentialListRequest,
  NodeCredentialListResponse,
  NodeCredentialRecord,
  NodeCredentialRevokeRequest,
  NodeCredentialRevokeResponse,
  NodeCredentialStatus,
  NodeCredentialTouchRequest,
  NodeCredentialTouchResponse,
  NodeDeleteFailureReason,
  NodeDeleteRequest,
  NodeDeleteResponse,
  NodeDisconnectRequest,
  NodeDisconnectResponse,
  NodeHeartbeatRequest,
  NodeHeartbeatResponse,
  NodeListRequest,
  NodeListResponse,
  NodePairCreateRequest,
  NodePairCreateResponse,
  NodePairExchangeErrorReason,
  NodePairExchangeRequest,
  NodePairExchangeResponse,
  NodeRecord,
  NodeRegisterRequest,
  NodeRegisterResponse,
  NodeRegistrySummary,
  NodeRuntimeCapability,
  NodeRuntimeHealth,
  NodeStatus,
  NoteCreateInput,
  NotePinInput,
  NoteUnpinInput,
  ReleaseTurnOutcomeClass,
  ReleaseTurnOutcomeInput,
  ReleaseTurnOutcomeQuery,
  ReleaseTurnOutcomeQueryResult,
  ReleaseTurnOutcomeRecord,
  ReleaseTurnOutcomeSummary,
  WaitKind,
  WaitRegisterInput,
  WorktreeLeaseAcquireRequest,
  WorktreeLeaseAcquireResponse,
  WorktreeLeaseHeartbeatRequest,
  WorktreeLeaseHeartbeatResponse,
  WorktreeLeaseListRequest,
  WorktreeLeaseListResponse,
  WorktreeLeaseMarkWaitingNodeRequest,
  WorktreeLeaseMarkWaitingNodeResponse,
  WorktreeLeaseReconcileDirective,
  WorktreeLeaseReconcileNodeRequest,
  WorktreeLeaseReconcileNodeResponse,
  WorktreeLeaseRecord,
  WorktreeLeaseReleaseRequest,
  WorktreeLeaseReleaseResponse,
  WorktreeLeaseStatus,
  CliHistorySegmentInput,
  CliHistoryImportInput,
  CliHistoryDeleteInput,
} from './protocol/types.ts';

export interface StartKernelOptions extends Partial<KernelConfig> {
  socketWatchdogIntervalMs?: number;
  onSocketInodeMismatch?: (info: SocketInodeMismatchInfo) => void;
  disableTimers?: boolean;
  /** Idempotently bootstrap a default `root` actor on cold start and reconcile `settings.json` `workspaceDir`. */
  bootstrapRootActor?: boolean;
  /** Optional explicit dataDir/settingsPath used when `bootstrapRootActor` is enabled. */
  bootstrapDataDir?: string;
  bootstrapSettingsPath?: string;
}

export interface RunningKernel {
  config: KernelConfig;
  db: KernelDb;
  server: KernelServer;
  stop: () => Promise<void>;
}

function resolveKernelDataDir(config: KernelConfig, overrides: StartKernelOptions): string | undefined {
  const bootstrapDataDir = overrides.bootstrapDataDir?.trim();
  if (bootstrapDataDir) return path.resolve(bootstrapDataDir);
  const dbPath = config.stateDbPath.trim();
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file:')) return undefined;
  return path.dirname(path.resolve(dbPath));
}

function resolveKernelStorageDir(
  name: 'uploads' | 'attachments',
  config: KernelConfig,
  dataDir: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (!dataDir) return undefined;
  const configured = env[name === 'uploads' ? 'LEAF_UPLOADS_DIR' : 'LEAF_ATTACHMENTS_DIR']?.trim();
  const ambientStateDb = env.LEAF_STATE_DB?.trim();
  const ambientDataDir = env.LEAF_DATA_DIR?.trim();
  const ownDbPath = path.resolve(config.stateDbPath);
  const ownDataDir = path.resolve(dataDir);
  const ambientMismatch =
    (ambientStateDb !== undefined && ambientStateDb !== '' && path.resolve(ambientStateDb) !== ownDbPath) ||
    (ambientDataDir !== undefined && ambientDataDir !== '' && path.resolve(ambientDataDir) !== ownDataDir);
  // Keep a configured custom store when it belongs to this instance. If the
  // process inherited another instance's state/data roots, derive the store
  // beside this Kernel's own database/bootstrap directory instead.
  if (configured && !ambientMismatch) return path.resolve(configured);
  return path.join(ownDataDir, name);
}

async function assertIpcEndpointAvailableBeforeDbOpen(socketPath: string): Promise<void> {
  assertRuntimeResource(socketPath, 'socket', 'server');
  if (isWindowsNamedPipe(socketPath)) {
    const pipeAddr = normalizeWindowsNamedPipe(socketPath);
    const outcome = await probeUnixSocket(pipeAddr);
    if (outcome === 'connected') {
      const err = new Error(`IPC endpoint already in use by a live server: ${pipeAddr}`) as NodeJS.ErrnoException;
      err.code = 'EADDRINUSE';
      throw err;
    }
    return;
  }

  let existingStat: fs.Stats | null = null;
  try {
    existingStat = fs.lstatSync(socketPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return;
    }
    throw err;
  }

  if (!existingStat.isSocket()) {
    throw new Error(`Refusing to unlink non-socket path: ${socketPath}`);
  }

  const outcome = await probeUnixSocket(socketPath);
  if (outcome === 'connected') {
    const err = new Error(`IPC endpoint already in use by a live server: ${socketPath}`) as NodeJS.ErrnoException;
    err.code = 'EADDRINUSE';
    throw err;
  }
  if (outcome === 'inconclusive') {
    throw new Error(`IPC liveness probe inconclusive for ${socketPath}; refusing unsafe overwrite`);
  }
}

export async function startKernel(
  overrides: StartKernelOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunningKernel> {
  const config = loadKernelConfig(overrides, env);
  assertRuntimeResource(config.stateDbPath, 'db', 'server');
  assertRuntimeResource(config.tracesDir, 'data_dir', 'server');
  // Preflight IPC liveness check BEFORE opening or migrating state.db:
  // if another live instance (e.g. an older leaf runtime) already owns the IPC socket,
  // fail fast with EADDRINUSE (`ipc_in_use`) without touching or migrating the live DB.
  await assertIpcEndpointAvailableBeforeDbOpen(config.socketPath);
  const lock = acquireKernelWriterLock(config.stateDbPath);
  let db: KernelDb | undefined;
  try {
    db = openKernelDb(config.stateDbPath, {
      busyTimeoutMs: config.busyTimeoutMs,
      walAutoCheckpoint: config.walAutoCheckpoint,
      cacheSizeKb: config.sqliteCacheSizeKb,
      env,
    });
    return await startLockedKernel(config, db, overrides, env, lock);
  } catch (err) {
    db?.close();
    lock?.close();
    throw err;
  }
}

async function startLockedKernel(
  config: KernelConfig,
  db: KernelDb,
  overrides: StartKernelOptions,
  env: NodeJS.ProcessEnv,
  lock: ReturnType<typeof acquireKernelWriterLock>,
): Promise<RunningKernel> {
  const dataDir = resolveKernelDataDir(config, overrides);
  const uploadsDir = resolveKernelStorageDir('uploads', config, dataDir, env);
  const attachmentsDir = resolveKernelStorageDir('attachments', config, dataDir, env);
  const server = new KernelServer(db, {
    ...(dataDir ? { dataDir } : {}),
    ...(uploadsDir ? { uploadsDir } : {}),
    ...(attachmentsDir ? { attachmentsDir } : {}),
    socketPath: config.socketPath,
    socketMode: config.socketMode,
    authToken: config.authToken,
    tracesDir: config.tracesDir,
    toolRetentionDays: config.toolRetentionDays,
    groupCommitMs: config.groupCommitMs,
    groupCommitMaxBatch: config.groupCommitMaxBatch,
    walCheckpointIntervalMs: config.walCheckpointIntervalMs,
    idleSweepIntervalMs: config.idleSweepIntervalMs,
    disableTimers: overrides.disableTimers,
    casGcIntervalMs: config.casGcIntervalMs,
    execdSockPath: config.execdSockPath,
    rootTokenSecret: config.rootTokenSecret,
    env,
  });
  const unregisterWatchdog =
    overrides.socketWatchdogIntervalMs !== undefined ||
    overrides.onSocketInodeMismatch !== undefined
      ? registerKernelSocketWatchdog(config.socketPath, {
          socketWatchdogIntervalMs: overrides.socketWatchdogIntervalMs,
          onSocketInodeMismatch: overrides.onSocketInodeMismatch,
        })
      : null;
  try {
    await server.start();
    const shouldBootstrapRoot =
      overrides.bootstrapRootActor !== undefined
        ? overrides.bootstrapRootActor
        : parseBootstrapRootActorEnv(env, false);
    if (shouldBootstrapRoot) {
      await ensureBootstrapRootActor(
        { db, server, config },
        {
          env,
          ...(overrides.bootstrapDataDir ? { dataDir: overrides.bootstrapDataDir } : {}),
          ...(overrides.bootstrapSettingsPath ? { settingsPath: overrides.bootstrapSettingsPath } : {}),
        },
      );
    }
  } catch (err) {
    unregisterWatchdog?.();
    await server.close().catch(() => {});
    throw err;
  }

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      unregisterWatchdog?.();
      await server.close();
      db.close();
      lock?.close();
    })();
    return stopPromise;
  };

  return { config, db, server, stop };
}

async function runDirectEntry(): Promise<void> {
  let kernelRef: RunningKernel | null = null;
  let exitingOnMismatch = false;
  const kernel = await startKernel({
    bootstrapRootActor: parseBootstrapRootActorEnv(process.env, true),
    onSocketInodeMismatch: (info) => {
      if (exitingOnMismatch) return;
      exitingOnMismatch = true;
      process.stderr.write(
        `${JSON.stringify({
          event: 'kernel.fatal.socket_inode_mismatch',
          ts: Date.now(),
          socketPath: info.socketPath,
          reason: info.reason,
          expectedInode: info.expectedInode,
          observedInode: info.observedInode,
          error: info.error?.message ?? null,
        })}\n`,
      );
      const exitNow = () => process.exit(2);
      const forceTimer = setTimeout(exitNow, 1500);
      forceTimer.unref?.();
      void (kernelRef ? kernelRef.stop() : Promise.resolve())
        .catch(() => {})
        .finally(exitNow);
    },
  });
  kernelRef = kernel;
  process.stdout.write(
    `${JSON.stringify({
      event: 'kernel.started',
      ts: Date.now(),
      stateDbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
      socketPath: kernel.config.socketPath,
      socketMode: `0${kernel.config.socketMode.toString(8)}`,
      groupCommitMs: kernel.config.groupCommitMs,
    })}\n`,
  );

  installGracefulShutdownListener(async (sig) => {
    process.stdout.write(`${JSON.stringify({ event: 'kernel.stopping', signal: sig, ts: Date.now() })}\n`);
    await kernel.stop();
    process.exit(0);
  });
}

if (isMainModuleUrl(import.meta.url)) {
  runDirectEntry().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}

export {
  CONTEXT_READ_OPS,
  EXISTING_CONTEXT_READ_OPS,
  isContextRead,
  type ContextReadRequest,
} from './protocol/context-read.ts';
