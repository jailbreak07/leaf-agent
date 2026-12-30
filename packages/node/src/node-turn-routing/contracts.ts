// Routing contracts, default dispatcher timing constants, CLI alias registry,
// and scalar timeout/sandbox/policy helpers shared across node-turn-routing submodules.

import type {
  TurnDispatchStoreBindings,
  TurnDispatchStoreInput,
} from '../../../store/src/index.ts';
import type { RecoverableKernelRestartRemoteAttempt } from '../../../kernel/src/index.ts';
import {
  CONTROL_CHAR_RE,
  MAX_CAPABILITY_LEN,
  findSecretViolation,
  normalizePolicyEffort,
  normalizePolicyRoleName,
  resolveNodeDispatchPolicy,
  type ActorWorkspaceBinding,
  type NodeDispatchCanaryActorKind,
  type NodeDispatchMode,
  type NodeDispatchPolicy,
  type PolicyRoleName,
  type ResolvedNodeDispatchPolicy,
  type TurnExecutionPlan,
} from '../../../platform/src/index.ts';
import type { BridgeTurnAssignInput } from '../kernel-bridge.ts';
import type { LeaseStateMachine, LeaseTransitionEvent, TurnLeaseRecord } from '../lease-state.ts';
import type {
  NodeTransportMode,
  RuntimeCapability,
  TurnEffort,
  TurnSandboxMode,
} from '../protocol.ts';
import type {
  DeliverablesBinding,
  HostUndo,
  RestoreLink,
  WorkspaceBinding,
} from '../remote-cas-workspace.ts';
import type { DispatchTurnResult, RegisteredNodeState } from '../wss-server.ts';

export const VALID_ACTOR_KINDS = new Set<string>(['root', 'worker', 'command']);
export const VALID_SANDBOX_MODES = new Set<TurnSandboxMode>(['read_only', 'workspace_write', 'full_access']);
const SANDBOX_MODE_RANK: Readonly<Record<TurnSandboxMode, number>> = {
  read_only: 0,
  workspace_write: 1,
  full_access: 2,
};
export const MAX_BLOB_REFS = 256;
export const DEFAULT_FALLBACK_CANDIDATES: readonly string[] = ['default', 'agy', 'agy-cli'];
const GEMINI_ALIASES = ['gemini', 'gemini-cli', 'oar-gemini'];
export const AGY_FAMILY_SET = new Set<string>(['agy', 'agy-cli', 'oar-agy']);
export const CLI_FAMILY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  gemini: GEMINI_ALIASES, 'gemini-cli': GEMINI_ALIASES, 'oar-gemini': GEMINI_ALIASES,
  agy: ['agy', 'agy-cli', 'oar-agy'], 'agy-cli': ['agy-cli', 'agy', 'oar-agy'], 'oar-agy': ['oar-agy', 'agy', 'agy-cli'],
  codex: ['codex', 'codex-cli', 'codex-exec', 'oar-codex'], 'codex-cli': ['codex-cli', 'codex', 'codex-exec', 'oar-codex'],
  'codex-exec': ['codex-exec', 'codex', 'codex-cli', 'oar-codex'], 'oar-codex': ['oar-codex', 'codex', 'codex-cli', 'codex-exec'],
  claude: ['claude', 'claude-code', 'claude-cli', 'oar-claude'], 'claude-code': ['claude-code', 'claude', 'claude-cli', 'oar-claude'],
  'claude-cli': ['claude-cli', 'claude', 'claude-code', 'oar-claude'], 'oar-claude': ['oar-claude', 'claude', 'claude-code', 'claude-cli'],
  opencode: ['opencode', 'opencode-acp', 'oar-opencode'], 'opencode-acp': ['opencode-acp', 'opencode', 'oar-opencode'],
  'oar-opencode': ['oar-opencode', 'opencode', 'opencode-acp'],
  devin: ['devin', 'devin-cli', 'devin-acp', 'oar-devin'], 'devin-cli': ['devin-cli', 'devin', 'devin-acp', 'oar-devin'],
  'devin-acp': ['devin-acp', 'devin', 'devin-cli', 'oar-devin'], 'oar-devin': ['oar-devin', 'devin', 'devin-cli', 'devin-acp'],
  kimi: ['kimi', 'kimi-cli', 'kimi-acp', 'oar-kimi'], 'kimi-cli': ['kimi-cli', 'kimi', 'kimi-acp', 'oar-kimi'],
  'kimi-acp': ['kimi-acp', 'kimi', 'kimi-cli', 'oar-kimi'], 'oar-kimi': ['oar-kimi', 'kimi', 'kimi-cli', 'kimi-acp'],
  pi: ['pi', 'pi-cli', 'pi-rpc', 'oar-pi'], 'pi-cli': ['pi-cli', 'pi', 'pi-rpc', 'oar-pi'],
  'pi-rpc': ['pi-rpc', 'pi', 'pi-cli', 'oar-pi'], 'oar-pi': ['oar-pi', 'pi', 'pi-cli', 'pi-rpc'],
};

export interface NodeTurnDispatchBridge {
  connectedNodeIds(): string[]; listNodes(): RegisteredNodeState[];
  getNode?(nodeId: string): RegisteredNodeState | null;
  getTurnLease(turnId: string): TurnLeaseRecord | null;
  listActiveTurnLeases?(nodeId?: string): TurnLeaseRecord[];
  dispatchTurn(nodeId: string, assignFrame: BridgeTurnAssignInput): DispatchTurnResult;
  cancelTurn?(nodeId: string, turnId: string, reason?: string, expectedEpoch?: number): unknown;
  cleanupWorkspace?(nodeId: string, req: { actorId: string; issueId?: string; reason?: string }): boolean;
  readonly wssServer?: {
    readonly leaseMachine?: Pick<LeaseStateMachine, 'onTransition'> & Partial<Pick<LeaseStateMachine, 'listActiveLeases' | 'graceDisconnectMs'>>;
    onReopenedLeaseTransition?(listener: (event: LeaseTransitionEvent) => void): () => void;
    listReopenedActiveLeases?(nodeId?: string): TurnLeaseRecord[];
    resetLeaseState?(reason?: string): void;
  };
}
export interface NodeTurnHostWritebackLockInput {
  readonly actorId: string;
  readonly workspaceRoot: string | null;
  readonly issueId: string | null;
  readonly mode: 'grant' | 'publish';
  readonly deliverablesDir?: string;
}

export interface NodeTurnKernelStoreHooks {
  findRecoverableKernelRestartAttempt?(
    query: { turnId: string; remoteNodeId: string; actorId?: string },
    now: number,
  ): RecoverableKernelRestartRemoteAttempt | null;
  tryLockHostWriteback?(input: NodeTurnHostWritebackLockInput): (() => void) | null;
}

export interface NodeTurnDispatcherStore extends TurnDispatchStoreBindings, NodeTurnKernelStoreHooks {}
export type NodeTurnDispatcherStoreInput = TurnDispatchStoreInput<NodeTurnKernelStoreHooks>;
export interface NodeTurnDispatcherMetrics {
  readonly running: boolean; readonly mode: NodeDispatchMode; readonly dispatchedCount: number;
  readonly skippedCount: number; readonly failedDispatchCount: number; readonly inFlightGuardedActors: number;
  readonly stickyActors: number; readonly backedOffActors: number; readonly nackCooledRuntimes: number;
  readonly lastDispatchedAt: number | null; readonly lastError: string | null;
}
export interface NodeTurnResultRecord {
  /** Execution fence, independent of the node/worktree lease epoch. */
  readonly kernelTurnLeaseEpoch?: number;
  readonly workspaceTruncation?: WorkspaceBinding['workspaceTruncation'];
  readonly workspaceBinding?: WorkspaceBinding;
  readonly deliverablesBinding?: DeliverablesBinding;
  readonly transportMode?: NodeTransportMode;
  readonly turnId: string;
  readonly actorId?: string;
  readonly issueId?: string;
  readonly nodeId?: string;
  readonly pinnedNodeId?: string;
  readonly leaseEpoch?: number;
  readonly outcome: 'ok' | 'error' | 'cancelled';
  readonly outputSha256?: string;
  readonly sessionId?: string;
  readonly error?: string;
  readonly diagnostics?: string;
  readonly completedAt: number;
  readonly inboxSeqs?: readonly number[];
}
export interface NodeTurnCompleteMeta {
  readonly outputSha256?: string;
  readonly sessionId?: string;
  readonly error?: string;
  readonly diagnostics?: string;
  readonly nodeId?: string;
  readonly leaseEpoch?: number;
  readonly completedAt?: number;
  readonly actorId?: string;
}
export interface RemoteTurnHistoryEntry {
  readonly turnId: string;
  readonly issueId?: string;
  readonly prompt: string;
  readonly response?: string;
  readonly outcome: 'ok' | 'error' | 'cancelled';
  readonly completedAt: number;
}
export interface RemoteWorkerSessionState {
  readonly actorId: string;
  readonly issueId?: string;
  readonly nodeId: string;
  readonly pinnedNodeId?: string;
  readonly runtimeId?: string;
  readonly driverSessionId?: string;
  readonly supportsNativeResume?: boolean;
  readonly requiredCapabilities?: readonly string[];
  readonly sandboxMode?: TurnSandboxMode;
  readonly lastSyncedCommit?: string;
  readonly lastSyncedRepoRoot?: string;
  readonly turns: readonly RemoteTurnHistoryEntry[];
  readonly updatedAt: number;
}
export interface PersistedDispatchedTurnMeta {
  readonly workspaceBinding?: WorkspaceBinding;
  readonly deliverablesBinding?: DeliverablesBinding;
  readonly inputManifestSha256?: string;
  readonly blobRefs?: readonly string[];
  readonly turnId: string;
  readonly actorId: string;
  readonly issueId?: string;
  readonly nodeId?: string;
  readonly pinnedNodeId?: string;
  readonly leaseEpoch?: number;
  readonly kernelTurnLeaseEpoch?: number;
  readonly transportMode?: NodeTransportMode;
  /** Canonical CLI family resolved before dispatch. Generic remote-cas nodes advertise `default`. */
  readonly cliId?: string;
  readonly oldestInboxSeq: number | null;
  readonly inboxSeqs?: readonly number[];
  readonly remotePrompt?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly sandboxMode?: TurnSandboxMode;
  readonly dispatchedAt: number;
}
export interface PendingHostUndo<Data = Buffer> {
  // Pre-journal releases wrote undo only after an ambiguous RPC (published).
  phase?: 'publishing' | 'published' | 'rollback';
  readonly actorId: string;
  readonly epoch: number;
  workspace?: HostUndo<Data>;
  deliverables?: HostUndo<Data>;
}
export interface NodeTurnResultStore {
  saveHostUndo?(turnId: string, undo: PendingHostUndo | null,
    restore?: { target: 'workspace' | 'deliverables'; link: RestoreLink }): void;
  getHostUndo?(turnId: string): PendingHostUndo | null;
  listReferencedHostUndoBlobs?(): Set<string>;
  queueFailure?(record: NodeTurnResultRecord): void;
  pendingDrains?(): NodeTurnResultRecord[];
  quarantineDrain?(record: NodeTurnResultRecord, preserveUndo?: boolean): void;
  finishDrain?(turnId: string): void;
  get(turnId: string): NodeTurnResultRecord | null;
  set(turnId: string, record: NodeTurnResultRecord): void;
  list?(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[];
  saveDispatchedTurn?(meta: PersistedDispatchedTurnMeta): void;
  getDispatchedTurn?(turnId: string): PersistedDispatchedTurnMeta | null;
  deleteDispatchedTurn?(turnId: string): void;
  saveRemoteSession?(state: RemoteWorkerSessionState): void;
  getRemoteSession?(actorId: string, issueId?: string): RemoteWorkerSessionState | null;
  listRemoteSessions?(actorId: string): RemoteWorkerSessionState[];
  deleteRemoteSession?(actorId: string, issueId?: string): void;
}
export interface RemoteMessageContext {
  readonly systemPrompt?: string;
  readonly images?: unknown[];
  readonly files?: unknown[];
  readonly attachments?: unknown[];
}
export interface RunnableActorCandidate extends RemoteMessageContext {
  readonly projectId?: string;
  readonly actorId: string; readonly kind: string; readonly model?: string | null;
  readonly issueId?: string | null;
  readonly workDir?: string | null; readonly worktreePath?: string | null;
  readonly workspace?: ActorWorkspaceBinding | null;
  readonly remotePrompt?: string;
  readonly sandboxMode?: TurnSandboxMode | null; readonly requiredCapabilities?: readonly string[];
  readonly blobRefs?: readonly string[]; readonly inputManifestSha256?: string | null;
  readonly sessionId?: string | null;
  readonly preferredNodeId?: string | null;
  readonly strictNodePin?: boolean;
  readonly preferRemoteCas?: boolean;
  readonly branch?: string | null; readonly oldestInboxSeq?: number;
  readonly inboxSeqs?: readonly number[];
  readonly timeoutMs?: number;
  readonly effort?: TurnEffort; readonly subagents?: boolean; readonly role?: PolicyRoleName;
  /** Existing W3C context to forward across a node hop. */
  readonly traceparent?: string;
}
export interface RunnableQueryStmtCache {
  tracesDir?: string;
  // Existing callers can still pass the original empty cache. The Store now
  // owns prepared statements for the lifetime of the connection.
  runnableStmt?: null;
  inboxMetaStmt?: null;
  initialized: boolean;
}
export interface SchedulerStateSnapshot {
  readonly draining: boolean; readonly activeTurnActors?: readonly string[];
  readonly activeTurnDetails?: readonly { readonly actorId: string; readonly turnId: string; readonly isRoot?: boolean }[];
  readonly providerCircuitOpen?: boolean; readonly openProviderCircuits?: readonly string[];
  readonly haltedEngines?: readonly string[];
  readonly quarantinedActors?: number; readonly quarantinedActorIds?: readonly string[];
}
export interface DispatchedWorktreeLease {
  readonly leaseId: string;
  readonly leaseEpoch: number;
  readonly worktreePath: string;
  readonly ttlMs: number;
}
export interface DispatchedActorRecord {
  /** Epoch on the node connection, independent of the Kernel execution epoch. */
  readonly leaseEpoch?: number;
  readonly isRoot?: boolean;
  readonly workspaceBinding?: WorkspaceBinding;
  readonly deliverablesBinding?: DeliverablesBinding;
  readonly inputManifestSha256?: string;
  readonly blobRefs?: readonly string[];
  readonly turnId: string; readonly nodeId: string; readonly agentType: string;
  readonly pinnedNodeId?: string;
  readonly issueId?: string;
  readonly remotePrompt?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly sandboxMode?: TurnSandboxMode;
  readonly dispatchedAt: number; readonly nodeLastSeenAt: number;
  readonly oldestInboxSeq: number | null; ackedAt: number | null;
  lastProgressAt?: number;
  lastKernelHeartbeatAt?: number;
  observedKernelActive?: boolean;
  readonly transportMode?: NodeTransportMode;
  readonly dispatchedInboxSeqs?: readonly number[];
  readonly worktreeLease?: DispatchedWorktreeLease;
  readonly kernelTurnLeaseEpoch?: number;
  readonly maxDurationMs?: number;
  readonly effort?: TurnEffort;
  progressTail?: string[];
  progressTailBytes?: number;
}
export interface NodeRuntimeCooldown { readonly cooldownUntil: number; readonly nackedAtNodeLastSeenAt: number; }
export interface RuntimeChoice { readonly runtime: RuntimeCapability; readonly remaining: number; readonly matchRank: number; }
export interface NodePlacement { readonly node: RegisteredNodeState; readonly choice: RuntimeChoice; }
export interface ResolvedActorRoutingPlan {
  readonly effectiveModel: string; readonly executionPlan: TurnExecutionPlan;
  readonly candidates: readonly string[]; readonly explicit: boolean;
  readonly familySet: ReadonlySet<string>; readonly engineCandidates: readonly string[];
  readonly providerKey: string;
}

export const DEFAULT_NODE_DISPATCH_TICK_MS = 250;
export const DEFAULT_NODE_DISPATCH_SYNC_POLL_MS = 50;
export const DEFAULT_NODE_DISPATCH_CLAIM_GRACE_MS = 1_500;
export const DEFAULT_NODE_DISPATCH_BATCH_LIMIT = 64;
export const DEFAULT_ACTOR_BACKOFF_BASE_MS = 250;
export const DEFAULT_ACTOR_BACKOFF_MAX_MS = 5_000;
export const DEFAULT_NODE_NACK_COOLDOWN_MS = 1_000;
export const DEFAULT_CROSSING_HB_ACK_MARGIN_MS = 20;
export const DEFAULT_CROSSING_HB_UNACKED_MARGIN_MS = 50;
export const DEFAULT_MAX_TRACKED_ACTORS = 4096;
export const DEFAULT_NODE_PERSISTENT_TURN_MAX_DURATION_MS = 14_400_000;
export const MAX_NODE_TURN_MAX_DURATION_MS = 86_400_000;
export const DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS = 1_800_000;
export const MAX_REMOTE_NODE_TURN_TIMEOUT_MS = 3_600_000;

export interface ActorTurnTimeoutOptions {
  readonly effort?: TurnEffort;
  readonly subagents?: boolean;
  readonly role?: PolicyRoleName;
  readonly timeoutMs?: number;
  readonly preferredNodeId?: string;
  readonly requiredCapabilities?: readonly string[];
}

export interface RunnableActorCursor {
  afterSeq?: number;
  throughSeq?: number;
}

export interface ClaimedRemoteBatch {
  readonly prompt?: string;
  readonly context?: RemoteMessageContext;
  readonly seq: number;
  readonly inboxSeqs: readonly number[];
  readonly issueId?: string;
  readonly preferredNodeId?: string;
  readonly requiredCapabilities: readonly string[];
  readonly blobRefs: readonly string[];
  readonly inputManifestSha256?: string;
  readonly sandboxMode?: TurnSandboxMode;
  readonly effort?: TurnEffort;
  readonly subagents?: boolean;
  readonly timeoutMs?: number;
}

export function extractValidPreferredNodeId(obj: Record<string, unknown>): string | undefined {
  const rawPreferred = obj.preferredNodeId ?? obj.preferred_node_id;
  if (typeof rawPreferred !== 'string') return undefined;
  const cleanNode = rawPreferred.trim();
  if (
    cleanNode.length > 0 &&
    cleanNode.length <= MAX_CAPABILITY_LEN &&
    !CONTROL_CHAR_RE.test(cleanNode) &&
    !/\s/.test(cleanNode) &&
    !findSecretViolation(cleanNode)
  ) {
    return cleanNode;
  }
  return undefined;
}

export function parsePositiveTimeoutMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) return undefined;
  return Math.min(MAX_NODE_TURN_MAX_DURATION_MS, Math.floor(raw));
}

export function extractTimeoutOptionsFromObject(obj: Record<string, unknown>): ActorTurnTimeoutOptions {
  const effort = normalizePolicyEffort(obj.effort);
  const subagents = typeof obj.subagents === 'boolean' ? obj.subagents : undefined;
  const role = normalizePolicyRoleName(obj.role);
  const timeoutMs = parsePositiveTimeoutMs(obj.timeoutMs ?? obj.timeout_ms);
  return {
    ...(effort !== undefined ? { effort } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/**
 * Resolves the effective Gateway turn max-duration ceiling for a single dispatched turn,
 * mirroring `@leaf/runner`'s `resolveTurnTimeoutPolicy` precedence:
 * explicit `timeoutMs` > `effort === 'persistent'` (4h default) > base `maxTurnDurationMs` (3h default).
 */
export function resolveNodeTurnMaxDurationMs(opts: {
  readonly baseMaxDurationMs: number;
  readonly persistentMaxDurationMs: number;
  readonly effort?: TurnEffort;
  readonly timeoutMs?: number;
  readonly ceilingMs?: number;
}): number {
  const baseMax = Math.max(0, Math.floor(opts.baseMaxDurationMs));
  const persistentMax = Math.max(baseMax, Math.floor(opts.persistentMaxDurationMs));
  const ceiling = Math.max(opts.ceilingMs ?? MAX_NODE_TURN_MAX_DURATION_MS, baseMax, persistentMax);
  if (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 1) {
    return Math.min(ceiling, Math.floor(opts.timeoutMs));
  }
  if (baseMax === 0) return 0;
  if (opts.effort === 'persistent') return persistentMax;
  return baseMax;
}

/**
 * Resolves the effective `timeoutMs` forwarded by Gateway when dispatching a `remote-cas` turn.
 * Prevents remote executors from falling back to their 5-minute (`300_000`ms) standalone default:
 * - explicit `timeoutMs` (clamped to `[1, maxTimeoutMs]`)
 * - `effort: 'persistent'` -> `maxTimeoutMs` (default `3_600_000`ms = 1h), bounded by `turnMaxDurationMs` when > 0
 * - normal turn -> `defaultTimeoutMs` (default `1_800_000`ms = 30m), bounded by `turnMaxDurationMs` when > 0 and `maxTimeoutMs`
 */
export function resolveRemoteNodeTurnTimeoutMs(opts: {
  readonly defaultTimeoutMs: number;
  readonly maxTimeoutMs?: number;
  readonly turnMaxDurationMs?: number;
  readonly effort?: TurnEffort;
  readonly timeoutMs?: number;
}): number {
  const ceiling = Math.max(1, Math.floor(opts.maxTimeoutMs ?? MAX_REMOTE_NODE_TURN_TIMEOUT_MS));
  const fallback = Math.max(1, Math.min(ceiling, Math.floor(opts.defaultTimeoutMs)));
  const boundByTurnMax = (ms: number): number =>
    typeof opts.turnMaxDurationMs === 'number' && Number.isFinite(opts.turnMaxDurationMs) && opts.turnMaxDurationMs >= 1
      ? Math.max(1, Math.min(ms, Math.floor(opts.turnMaxDurationMs)))
      : ms;
  if (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 1) {
    return Math.max(1, Math.min(ceiling, Math.floor(opts.timeoutMs)));
  }
  if (opts.effort === 'persistent') {
    return boundByTurnMax(ceiling);
  }
  return boundByTurnMax(fallback);
}

export const isRuntimeHealthy = (rt: RuntimeCapability): boolean => {
  const h = String(rt.health).toLowerCase();
  return h !== 'unavailable' && h !== 'unhealthy';
};

export const isValidActorKind = (kind: string): boolean => VALID_ACTOR_KINDS.has(kind);

export function tightenSandboxMode(
  current: TurnSandboxMode | undefined,
  requested: TurnSandboxMode | undefined,
): TurnSandboxMode | undefined {
  if (!requested) return current;
  if (!current) return requested;
  return SANDBOX_MODE_RANK[requested] < SANDBOX_MODE_RANK[current] ? requested : current;
}

export function isDispatchRelevantSyncAction(action: { entity_type?: unknown; entityType?: unknown; op?: unknown; payload?: unknown }): boolean {
  const entity = typeof action.entity_type === 'string' ? action.entity_type : typeof action.entityType === 'string' ? action.entityType : '';
  if (entity === 'worktree_lease') {
    const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
    const payload = action.payload && typeof action.payload === 'object' ? (action.payload as { status?: unknown }) : null;
    const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
    return op === 'delete' || status === 'expired' || status === 'released';
  }
  if (entity !== 'inbox' && entity !== 'actor') return false;
  if (entity === 'inbox' && action.payload && typeof action.payload === 'object') {
    const p = action.payload as { target_actor_id?: unknown; targetActorId?: unknown };
    if ((p.target_actor_id ?? p.targetActorId) === 'user') return false;
  }
  return true;
}

export function normalizeNodeDispatchPolicyInput(
  raw: ResolvedNodeDispatchPolicy | NodeDispatchPolicy | null | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedNodeDispatchPolicy {
  if (!raw) return resolveNodeDispatchPolicy(null, { env });
  const normalized: NodeDispatchPolicy = {
    ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
    ...(raw.fallbackDelayMs !== undefined ? { fallbackDelayMs: raw.fallbackDelayMs } : {}),
    ...(raw.canaryActorKinds !== undefined ? { canaryActorKinds: [...raw.canaryActorKinds] as NodeDispatchCanaryActorKind[] } : {}),
  };
  return resolveNodeDispatchPolicy({ schemaVersion: 1, runtimePolicy: { nodeDispatch: normalized } }, { env });
}
