// Pure routing, capability matching, halted-engine checking, and hygienic TurnAssign
// construction helpers for GatewayNodeTurnDispatcher.
// Thin public export layer over cohesive submodules under `./node-turn-routing/`.

export { isValidSha256Hex } from './git-sync.ts';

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
  DEFAULT_NODE_NACK_COOLDOWN_MS,
  DEFAULT_NODE_PERSISTENT_TURN_MAX_DURATION_MS,
  DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS,
  MAX_NODE_TURN_MAX_DURATION_MS,
  MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
  isDispatchRelevantSyncAction,
  isRuntimeHealthy,
  isValidActorKind,
  normalizeNodeDispatchPolicyInput,
  resolveNodeTurnMaxDurationMs,
  resolveRemoteNodeTurnTimeoutMs,
  tightenSandboxMode,
  type ActorTurnTimeoutOptions,
  type ClaimedRemoteBatch,
  type DispatchedActorRecord,
  type DispatchedWorktreeLease,
  type NodePlacement,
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
} from './node-turn-routing/contracts.ts';

export {
  isActorEngineHalted,
  isActorProviderCircuitOpen,
  resolveActorRoutingPlan,
  resolveCandidateAgentTypes,
} from './node-turn-routing/engine-routing.ts';

export {
  buildRemainingConcurrencyMap,
  findMatchingRuntime,
  resolveExpectedRemoteRuntimeId,
  resolveTargetNode,
  selectNodePlacement,
  type ResolvedTargetNodeResult,
} from './node-turn-routing/node-placement.ts';

export {
  buildActorTurnAssignInput,
  createTraceparent,
} from './node-turn-routing/turn-assign-frame.ts';

export { parseRoutingMetaFromInboxPayload } from './node-turn-routing/inbox-payload-routing.ts';

export {
  queryActorPendingRemotePromptFromDb,
  queryActorTurnTimeoutOptionsFromDb,
  queryAdoptedActorInboxSeqsFromDb,
  queryClaimedRemoteBatchFromDb,
  queryRunnableActorsFromDb,
} from './node-turn-routing/runnable-actor-queries.ts';
