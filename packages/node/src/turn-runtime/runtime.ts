import crypto from 'node:crypto';
import {
  DEFAULT_WORKTREE_LEASE_TTL_MS,
  MIN_WORKTREE_LEASE_TTL_MS,
} from '../../../kernel/src/scheduler/node-leases.ts';
import { findRecoverableKernelRestartRemoteAttemptInDb } from '../../../kernel/src/scheduler/turn-attempts/remote-recovery.ts';
import { tryLockHostWriteback } from '../../../kernel/src/store/db.ts';
import type { BoundaryRequest, LiveEvent } from '../../../kernel/src/client.ts';
import { LazyKernelUdsRpcClient, type KernelRpcFn, createDispatchLeaseView } from '../kernel-bridge.ts';
import type { WorkspaceStore } from '../remote-cas-workspace.ts';
import {
  DEFAULT_POLICY_STAT_CACHE_MS, PolicyStore, resolveNodeDispatchPolicy, resolvePolicyFilePath,
  type LeafRuntimePolicy, type NodeDispatchPolicy, type ResolvedNodeDispatchPolicy,
} from '../../../platform/src/index.ts';
import {
  DEFAULT_SOON_WAKEUP_MS, resolveTurnDispatchStore, type DbVersionSnapshot,
  type TurnDispatchBudgetCommands, type TurnDispatchReadRepository, type WorkspaceBudgetBlockDetail,
} from '../../../store/src/index.ts';
import {
  DEFAULT_ACTOR_BACKOFF_BASE_MS, DEFAULT_ACTOR_BACKOFF_MAX_MS, DEFAULT_CROSSING_HB_ACK_MARGIN_MS,
  DEFAULT_CROSSING_HB_UNACKED_MARGIN_MS, DEFAULT_MAX_TRACKED_ACTORS, DEFAULT_NODE_DISPATCH_BATCH_LIMIT,
  DEFAULT_NODE_DISPATCH_CLAIM_GRACE_MS, DEFAULT_NODE_DISPATCH_SYNC_POLL_MS, DEFAULT_NODE_DISPATCH_TICK_MS,
  DEFAULT_NODE_PERSISTENT_TURN_MAX_DURATION_MS, DEFAULT_NODE_NACK_COOLDOWN_MS,
  DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, MAX_REMOTE_NODE_TURN_TIMEOUT_MS, normalizeNodeDispatchPolicyInput,
  type DispatchedActorRecord, type NodeRuntimeCooldown, type NodeTurnDispatchBridge,
  type NodeTurnDispatcherStore, type NodeTurnDispatcherStoreInput, type NodeTurnKernelStoreHooks,
  type NodeTurnResultRecord, type NodeTurnResultStore, type PendingHostUndo,
  type RemoteWorkerSessionState, type RunnableActorCandidate, type RunnableActorCursor,
  type RunnableQueryStmtCache, type SchedulerStateSnapshot,
} from '../node-turn-routing.ts';
import { createTurnSessions } from './sessions.ts';
import { createTurnLeases } from './leases.ts';
import { createTurnReconnect } from './reconnect.ts';
import { createTurnSettlement } from './settlement.ts';
import { createTurnReceipt } from './receipt.ts';
import { createTurnResults } from './results.ts';
import { createTurnBudget } from './budget.ts';
import { createTurnPolling } from './polling.ts';
import { createTurnDispatch } from './dispatch.ts';

export const DEFAULT_NODE_TURN_ACK_TIMEOUT_MS = 30_000;
export const DEFAULT_NODE_TURN_NO_PROGRESS_TIMEOUT_MS = 20 * 60_000;
export const DEFAULT_NODE_TURN_MAX_DURATION_MS = 10_800_000;
export const DEFAULT_CAS_KEEPALIVE_MS = 5 * 60_000;
export const DEFAULT_NODE_DISPATCH_PREPARE_CONCURRENCY = 4;

export interface PendingTurnRelease {
  request: {
    op: 'turn.release';
    actorId: string;
    turnId: string;
    leaseEpoch: number;
    outcome: 'released' | 'failed' | 'interrupted';
    failureReason?: string;
  };
  inFlight: Promise<void> | null;
  failures: number;
  retryAt: number;
}

export interface GatewayNodeTurnDispatcherOptions {
  readonly workspaceStore?: WorkspaceStore;
  readonly putInputManifest?: (data: Buffer) => string | Promise<string>;
  readonly nodeBridge: NodeTurnDispatchBridge; readonly store?: NodeTurnDispatcherStoreInput;
  readonly findRecoverableKernelRestartAttempt?: NodeTurnKernelStoreHooks['findRecoverableKernelRestartAttempt'];
  readonly tryLockHostWriteback?: NodeTurnKernelStoreHooks['tryLockHostWriteback'];
  readonly kernelSocketPath?: string; readonly kernelRequest?: KernelRpcFn;
  readonly commitBoundary?: (boundary: BoundaryRequest) => Promise<unknown>;
  readonly drainInbox?: (seqs: number[], ownerActorId: string) => Promise<unknown>;
  readonly getSchedulerState?: () => Promise<SchedulerStateSnapshot> | SchedulerStateSnapshot;
  readonly listRunnable?: (input: { now: number; limit: number; soonWakeupMs: number }) => Promise<readonly RunnableActorCandidate[]> | readonly RunnableActorCandidate[];
  readonly policyStore?: PolicyStore; readonly policyFilePath?: string;
  readonly getNodeDispatchPolicy?: () => ResolvedNodeDispatchPolicy | NodeDispatchPolicy | null | undefined;
  readonly getPolicyDocument?: () => LeafRuntimePolicy | null | undefined;
  readonly getSettings?: () => Record<string, unknown> | null | undefined;
  readonly policyStatCacheMs?: number; readonly tickMs?: number; readonly syncPollMs?: number;
  readonly claimGraceMs?: number; readonly baseBackoffMs?: number; readonly maxBackoffMs?: number;
  readonly nackCooldownMs?: number; readonly crossingHeartbeatAckMarginMs?: number;
  readonly crossingHeartbeatUnackedMarginMs?: number; readonly soonWakeupMs?: number;
  readonly batchLimit?: number; readonly maxTrackedActors?: number; readonly now?: () => number;
  readonly dispatchPrepareConcurrency?: number;
  readonly worktreeLeaseTtlMs?: number; readonly worktreeLeaseHeartbeatMs?: number;
  readonly casKeepaliveMs?: number;
  readonly ackTimeoutMs?: number; readonly maxTurnDurationMs?: number;
  readonly remoteNoProgressTimeoutMs?: number;
  readonly persistentMaxTurnDurationMs?: number;
  readonly remoteTurnTimeoutMs?: number;
  readonly turnResultStore?: NodeTurnResultStore;
  readonly maxStoredTurnResults?: number;
  readonly onTurnResult?: (result: NodeTurnResultRecord) => void;
  readonly onLiveEvent?: (event: LiveEvent) => void;
  readonly generateTurnId?: (actorId: string) => string; readonly log?: (entry: Record<string, unknown>) => void;
  readonly env?: NodeJS.ProcessEnv;
}

const MAX_WORKTREE_LEASE_HEARTBEAT_MS = 30_000;

interface ActorBackoffState { readonly attempts: number; readonly cooldownUntil: number; readonly lastOldestInboxSeq: number | null; }
interface PendingWorkspaceCleanup {
  readonly actorId: string;
  readonly issueId?: string;
  readonly reason: string;
  readonly queuedAt: number;
}

const defaultLog = (entry: Record<string, unknown>): void => {
  try { process.stderr.write(`${JSON.stringify(entry)}\n`); } catch { /* ignore stderr errors */ }
};
const parsePositiveInt = (raw: string | undefined, fallback: number, min: number): number => {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
};

/** One mutable state per dispatcher. The services below close over this
 * instance and never own a second timer, lease table or retry queue. */
export class TurnRuntime {
  readonly nodeBridge: NodeTurnDispatchBridge;
  readonly store?: NodeTurnDispatcherStore;
  readonly customGetSchedulerState?: () => Promise<SchedulerStateSnapshot> | SchedulerStateSnapshot;
  readonly workspaceStore?: WorkspaceStore;
  readonly putInputManifest?: GatewayNodeTurnDispatcherOptions['putInputManifest'];
  readonly customListRunnable?: GatewayNodeTurnDispatcherOptions['listRunnable'];
  readonly rpcFn: KernelRpcFn | null;
  readonly ownedRpcClient: LazyKernelUdsRpcClient | null;
  readonly commitBoundary?: (boundary: BoundaryRequest) => Promise<unknown>;
  readonly customDrainInbox?: (seqs: number[], ownerActorId: string) => Promise<unknown>;
  readonly policyStore: PolicyStore;
  readonly env: NodeJS.ProcessEnv;
  readonly hasExplicitPolicySource: boolean;
  readonly getNodeDispatchPolicy?: GatewayNodeTurnDispatcherOptions['getNodeDispatchPolicy'];
  readonly getPolicyDocument?: GatewayNodeTurnDispatcherOptions['getPolicyDocument'];
  readonly getSettings: NonNullable<GatewayNodeTurnDispatcherOptions['getSettings']>;
  readonly tickMs: number;
  readonly syncPollMs: number;
  readonly claimGraceMs: number;
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly nackCooldownMs: number;
  readonly crossingHbAckMarginMs: number;
  readonly crossingHbUnackedMarginMs: number;
  readonly soonWakeupMs: number;
  readonly batchLimit: number;
  readonly maxTrackedActors: number;
  readonly dispatchPrepareConcurrency: number;
  readonly worktreeLeaseTtlMs: number;
  readonly worktreeLeaseHeartbeatMs: number;
  readonly casKeepaliveMs: number;
  readonly ackTimeoutMs: number;
  readonly maxTurnDurationMs: number;
  readonly remoteNoProgressTimeoutMs: number;
  readonly persistentMaxTurnDurationMs: number;
  readonly remoteTurnTimeoutMs: number;
  readonly hasCustomNow: boolean;
  readonly now: () => number;
  readonly generateTurnId: (actorId: string) => string;
  readonly log: (entry: Record<string, unknown>) => void;
  readonly turnResultStore?: NodeTurnResultStore;
  readonly onTurnResult?: (result: NodeTurnResultRecord) => void;
  readonly onLiveEvent?: (event: LiveEvent) => void;
  readonly maxStoredTurnResults: number;
  readonly stmtCache: RunnableQueryStmtCache = { initialized: false };
  readonly runnableCursor: RunnableActorCursor = {};
  readonly placementGrace = new Map<string, { seq: number; since: number }>();
  readonly revokedNodes = new Set<string>();
  offlineCheck: ReturnType<typeof setTimeout> | null = null;
  readonly dispatchReads?: TurnDispatchReadRepository;
  readonly budgetCommands?: TurnDispatchBudgetCommands;
  readonly findRecoverableKernelRestartAttempt?: NodeTurnKernelStoreHooks['findRecoverableKernelRestartAttempt'];
  readonly tryLockHostWriteback?: NodeTurnKernelStoreHooks['tryLockHostWriteback'];
  readonly dispatchedByActor = new Map<string, DispatchedActorRecord>();
  // Generic remote-cas runtimes advertise agentType="default". Keep the
  // resolved CLI separately so cliMaxConcurrent still accounts for them after
  // a later cleanup/reconciliation pass.
  readonly resolvedCliIdByActor = new Map<string, string | null>();
  readonly skipBackoffCancelTurns = new Set<string>();
  readonly kernelTurnLeases = new Map<string, { actorId: string; leaseEpoch: number; receiptEpoch?: number }>();
  readonly turnResultsById = new Map<string, NodeTurnResultRecord>();
  readonly settledTurnIds = new Map<string, number>();
  readonly reopenedCancelledTurnIds = new Set<string>();
  readonly terminalDiskFullTurns = new Set<string>();
  readonly drainingActors = new Set<string>();
  readonly inFlightDrains = new Set<Promise<void>>();
  readonly inFlightLeaseOps = new Set<Promise<void>>();
  readonly pendingTurnReleases = new Map<string, PendingTurnRelease>();
  readonly pendingWorktreeReleases = new Map<string, Set<Promise<void>>>();
  readonly adoptingNodePromises = new Map<string, Promise<void>>();
  readonly adoptingNodeTurnIds = new Map<string, Set<string>>();
  readonly adoptingNodeRecheck = new Set<string>();
  readonly adoptionRetries = new Map<string, NodeJS.Timeout>();
  readonly leaseHeartbeatTimers = new Map<string, ReturnType<typeof setInterval>>();
  readonly leaseHeartbeatInFlight = new Set<string>();
  readonly blockedActorsByWorktree = new Map<string, Set<string>>();
  readonly actorByTurnId = new Map<string, string>();
  readonly stickyNodeByActor = new Map<string, string>();
  readonly remoteSessions = new Map<string, RemoteWorkerSessionState>();
  readonly remoteSessionKeysByActor = new Map<string, Set<string>>();
  /** Cross-session verified commits per `(nodeId, gitCommonDir)` (newest-first, bounded LRU). */
  readonly nodeRepoSyncedCommits = new Map<string, string[]>();
  readonly gitCommonDirByTurnId = new Map<string, string>();
  readonly gitCommonDirByRoot = new Map<string, string>();
  readonly pendingWorkspaceCleanups = new Map<string, Map<string, PendingWorkspaceCleanup>>();
  readonly actorBackoff = new Map<string, ActorBackoffState>();
  readonly busyUntil = new Map<string, number>();
  readonly lastOkSeqByActor = new Map<string, number>();
  readonly budgetBlockedNotified = new Map<string, string>();
  // Only pending dispatches need explicit cancellation. A bound reservation
  // belongs to the Kernel turn lease, even if this Gateway disconnects.
  readonly pendingBudgetTurns = new Map<string, string>();
  budgetExhaustedCache: {
    readonly detail: WorkspaceBudgetBlockDetail;
    readonly dailyBudgetCents: number | null;
    readonly monthlyBudgetCents: number | null;
    readonly inFlightCents: number;
    readonly checkedAt: number;
    readonly expiresAt: number;
    readonly dbVersion: DbVersionSnapshot | null;
  } | null = null;
  budgetExhaustedIdleBackoff: {
    readonly dailyBudgetCents: number | null;
    readonly monthlyBudgetCents: number | null;
    readonly inFlightCents: number;
    readonly dbVersion: DbVersionSnapshot;
    readonly connectedNodesKey: string;
    readonly policyMode: string;
    readonly policyDoc: LeafRuntimePolicy | null;
    readonly resetAt: number;
    readonly until: number;
    readonly streak: number;
  } | null = null;
  readonly nodeRuntimeNackCooldown = new Map<string, NodeRuntimeCooldown>();
  readonly delayedWakeTimers = new Set<ReturnType<typeof setTimeout>>();
  timer: ReturnType<typeof setInterval> | null = null;
  syncTimer: ReturnType<typeof setInterval> | null = null;
  casKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  lastCasKeepaliveAt = -Infinity;
  readonly casManifestRefsCache = new Map<string, readonly string[]>();
  readonly casOutputRefsCache = new Map<string, readonly string[]>();
  syncCursor = 0;
  lastSyncDv = -1;
  lastDbEpoch: string | null = null;
  unsubscribeLease: (() => void) | null = null;
  lastLiveWallClockAt: number | null = null;
  lastLiveMonotonicNs: bigint | null = null;
  wakeGraceUntil = 0;
  wakeEpoch = 0;
  readonly reconciledNodeWakeEpoch = new Map<string, number>();
  running = false;
  stopping = false;
  tickInFlight = false;
  reschedulePending = false;
  inFlightTickPromise: Promise<number> | null = null;
  dispatchedCount = 0;
  skippedCount = 0;
  failedDispatchCount = 0;
  lastDispatchedAt: number | null = null;
  lastError: string | null = null;
  readonly pendingUndo = new Map<string, PendingHostUndo>();
  readonly pendingDrains = new Map<string, NodeTurnResultRecord>();
  readonly preAcquireFailureBaselineEpoch = new Map<string, number>();
  readonly leaseView: ReturnType<typeof createDispatchLeaseView>;

  readonly sessions = createTurnSessions(this);
  readonly leases = createTurnLeases(this);
  readonly reconnect = createTurnReconnect(this);
  readonly settlement = createTurnSettlement(this);
  readonly receipt = createTurnReceipt(this);
  readonly results = createTurnResults(this);
  readonly budget = createTurnBudget(this);
  readonly polling = createTurnPolling(this);
  readonly dispatch = createTurnDispatch(this);

  constructor(opts: GatewayNodeTurnDispatcherOptions) {
    this.workspaceStore = opts.workspaceStore;
    this.putInputManifest = opts.putInputManifest;
    this.nodeBridge = opts.nodeBridge;
    this.leaseView = createDispatchLeaseView(opts.nodeBridge);
    const resolvedStore = resolveTurnDispatchStore<NodeTurnKernelStoreHooks>(opts.store, (db) => ({
      findRecoverableKernelRestartAttempt: (query, now) =>
        findRecoverableKernelRestartRemoteAttemptInDb(db, query, now),
      tryLockHostWriteback: (input) =>
        tryLockHostWriteback(db, input.actorId, input.workspaceRoot, input.issueId, input.mode, input.deliverablesDir),
    }));
    this.store = resolvedStore;
    this.dispatchReads = resolvedStore?.reads;
    this.budgetCommands = resolvedStore?.budgetCommands;
    this.findRecoverableKernelRestartAttempt =
      opts.findRecoverableKernelRestartAttempt ?? resolvedStore?.findRecoverableKernelRestartAttempt;
    this.tryLockHostWriteback =
      opts.tryLockHostWriteback ?? resolvedStore?.tryLockHostWriteback;
    this.stmtCache.tracesDir = resolvedStore?.tracesDir;
    this.customGetSchedulerState = opts.getSchedulerState; this.customListRunnable = opts.listRunnable;
    this.env = opts.env ?? process.env; this.getNodeDispatchPolicy = opts.getNodeDispatchPolicy;
    this.getPolicyDocument = opts.getPolicyDocument;
    this.getSettings = opts.getSettings ?? (() => this.store?.getSettings?.());
    this.hasCustomNow = typeof opts.now === 'function';
    this.now = opts.now ?? (() => Date.now());
    this.commitBoundary = opts.commitBoundary;
    this.customDrainInbox = opts.drainInbox;
    this.tickMs = Math.max(20, Math.floor(opts.tickMs ?? DEFAULT_NODE_DISPATCH_TICK_MS));
    this.syncPollMs = Math.max(15, Math.floor(opts.syncPollMs ?? DEFAULT_NODE_DISPATCH_SYNC_POLL_MS));
    this.claimGraceMs = Math.max(0, Math.floor(opts.claimGraceMs ?? DEFAULT_NODE_DISPATCH_CLAIM_GRACE_MS));
    this.baseBackoffMs = Math.max(10, Math.floor(opts.baseBackoffMs ?? DEFAULT_ACTOR_BACKOFF_BASE_MS));
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Math.floor(opts.maxBackoffMs ?? DEFAULT_ACTOR_BACKOFF_MAX_MS));
    this.nackCooldownMs = Math.max(10, Math.floor(opts.nackCooldownMs ?? DEFAULT_NODE_NACK_COOLDOWN_MS));
    this.crossingHbAckMarginMs = Math.max(0, Math.floor(opts.crossingHeartbeatAckMarginMs ?? DEFAULT_CROSSING_HB_ACK_MARGIN_MS));
    this.crossingHbUnackedMarginMs = Math.max(0, Math.floor(opts.crossingHeartbeatUnackedMarginMs ?? DEFAULT_CROSSING_HB_UNACKED_MARGIN_MS));
    this.soonWakeupMs = Math.max(0, Math.floor(opts.soonWakeupMs ?? parsePositiveInt(this.env.LEAF_SOON_WAKEUP_MS, DEFAULT_SOON_WAKEUP_MS, 1)));
    this.batchLimit = Math.max(1, Math.min(256, Math.floor(opts.batchLimit ?? DEFAULT_NODE_DISPATCH_BATCH_LIMIT)));
    this.maxTrackedActors = Math.max(1, Math.floor(opts.maxTrackedActors ?? DEFAULT_MAX_TRACKED_ACTORS));
    this.dispatchPrepareConcurrency = Math.max(
      1,
      Math.min(
        16,
        Math.floor(
          opts.dispatchPrepareConcurrency ??
            parsePositiveInt(
              this.env.LEAF_NODE_DISPATCH_PREPARE_CONCURRENCY,
              DEFAULT_NODE_DISPATCH_PREPARE_CONCURRENCY,
              1,
            ),
        ),
      ),
    );
    this.worktreeLeaseTtlMs = Math.max(
      MIN_WORKTREE_LEASE_TTL_MS,
      Math.floor(opts.worktreeLeaseTtlMs ?? DEFAULT_WORKTREE_LEASE_TTL_MS),
    );
    const defaultHbMs = Math.max(50, Math.min(Math.floor(this.worktreeLeaseTtlMs / 3), MAX_WORKTREE_LEASE_HEARTBEAT_MS));
    this.worktreeLeaseHeartbeatMs = Math.max(25, Math.floor(opts.worktreeLeaseHeartbeatMs ?? defaultHbMs));
    this.casKeepaliveMs = Math.max(
      25,
      Math.floor(opts.casKeepaliveMs ?? parsePositiveInt(this.env.LEAF_NODE_CAS_KEEPALIVE_MS, DEFAULT_CAS_KEEPALIVE_MS, 25)),
    );
    this.ackTimeoutMs = Math.max(
      0,
      Math.floor(opts.ackTimeoutMs ?? parsePositiveInt(this.env.LEAF_NODE_TURN_ACK_TIMEOUT_MS, DEFAULT_NODE_TURN_ACK_TIMEOUT_MS, 0)),
    );
    this.maxTurnDurationMs = Math.max(
      0,
      Math.floor(opts.maxTurnDurationMs ?? parsePositiveInt(this.env.LEAF_NODE_TURN_MAX_DURATION_MS, DEFAULT_NODE_TURN_MAX_DURATION_MS, 0)),
    );
    this.remoteNoProgressTimeoutMs = Math.max(
      0,
      Math.floor(
        opts.remoteNoProgressTimeoutMs ??
          parsePositiveInt(this.env.LEAF_REMOTE_TURN_NO_PROGRESS_TIMEOUT_MS, DEFAULT_NODE_TURN_NO_PROGRESS_TIMEOUT_MS, 0),
      ),
    );
    this.persistentMaxTurnDurationMs = Math.max(
      this.maxTurnDurationMs,
      Math.floor(opts.persistentMaxTurnDurationMs ?? DEFAULT_NODE_PERSISTENT_TURN_MAX_DURATION_MS),
    );
    const envRemoteTurnTimeoutMs = parsePositiveInt(
      this.env.LEAF_NODE_REMOTE_TURN_TIMEOUT_MS,
      DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS,
      1,
    );
    this.remoteTurnTimeoutMs = Math.max(
      1,
      Math.min(
        MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
        Math.floor(opts.remoteTurnTimeoutMs ?? envRemoteTurnTimeoutMs),
      ),
    );
    this.generateTurnId = opts.generateTurnId ?? (() => `gw-turn-${crypto.randomUUID()}`);
    this.log = opts.log ?? defaultLog;
    this.turnResultStore = opts.turnResultStore;
    this.onTurnResult = opts.onTurnResult;
    this.onLiveEvent = opts.onLiveEvent;
    this.maxStoredTurnResults = Math.max(1, Math.floor(opts.maxStoredTurnResults ?? this.maxTrackedActors));
    this.hasExplicitPolicySource = Boolean(
      opts.policyStore ||
      opts.policyFilePath?.trim() ||
      opts.env?.LEAF_POLICY_FILE?.trim() ||
      opts.env?.LEAF_DATA_DIR?.trim() ||
      opts.env?.LEAF_STATE_DB?.trim(),
    );
    this.policyStore = opts.policyStore ?? new PolicyStore({
      policyFilePath: resolvePolicyFilePath({ policyFilePath: opts.policyFilePath, env: this.env }),
      env: this.env, statCacheTtlMs: opts.policyStatCacheMs ?? DEFAULT_POLICY_STAT_CACHE_MS, now: this.now,
    });
    if (opts.kernelRequest) { this.rpcFn = opts.kernelRequest; this.ownedRpcClient = null; }
    else if (opts.kernelSocketPath?.trim()) {
      this.ownedRpcClient = new LazyKernelUdsRpcClient(opts.kernelSocketPath.trim(), undefined, undefined, { env: this.env });
      this.rpcFn = this.ownedRpcClient.request.bind(this.ownedRpcClient);
    } else { this.rpcFn = null; this.ownedRpcClient = null; }
  }

  resolveCurrentPolicyDoc(): LeafRuntimePolicy | null {
    if (this.getPolicyDocument) return this.getPolicyDocument() ?? null;
    if (this.getNodeDispatchPolicy && !this.hasExplicitPolicySource) return null;
    return this.policyStore.getSnapshot().policy;
  }

  resolvePolicy(): ResolvedNodeDispatchPolicy {
    if (this.getNodeDispatchPolicy) return normalizeNodeDispatchPolicyInput(this.getNodeDispatchPolicy(), this.env);
    return resolveNodeDispatchPolicy(this.policyStore.getSnapshot().policy, { env: this.env });
  }
}
