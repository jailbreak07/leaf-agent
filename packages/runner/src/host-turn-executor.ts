// Shared single-turn host execution engine for both UDS pull workers (`runner-daemon.ts`)
// and WSS push Execution Nodes (`node-daemon.ts` / `leaf node connect`).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createExecdClient, createSandboxDriver, type ExecdClient, type SandboxDriver,
} from '../../execd/src/index.ts';
import {
  DEFAULT_LOCAL_NODE_ID,
  DEFAULT_WORKTREE_LEASE_TTL_MS,
  resolveActorProviderCircuitKey,
  type WorktreeLeaseAcquireResponse,
  type WorktreeLeaseHeartbeatResponse,
} from '../../kernel/src/index.ts';
import {
  PolicyStore,
  clampSandboxModeWithRolePolicy,
  resolveActorManagedWorktree,
  resolveActorRoleModelPolicy,
  resolvePolicyFilePath,
  shouldRequireSandboxedDelegate,
  type PolicySnapshot,
} from '../../platform/src/index.ts';
import { sweepLiveActorContextTelemetrySidecarsAsync } from './live-context-telemetry.ts';
import { startBundledPiExecd } from './bundled-pi-execd.ts';
import { BoundaryClient } from './boundary-client.ts';
import {
  readRuntimeSettings,
  resolveDelegateExecutionOptions,
  type EngineHaltAlertEvent,
} from './harness-turn-runner.ts';
import {
  bootstrapHostRuntimeAndLifecycle, connectBoundaryWithRetry, createExecutorClosedError,
  createHostInterruptNotifyHandler, createHostPolicyReloader, parseHostSandboxMode,
  type HostPolicyRefreshResult,
} from './host-turn-bootstrap.ts';
import {
  createActorToolExecutor, createEngineHaltAlertHandler, isReadOnlyReleasePath,
  resolveActorWorktreeRoot, resolveModelProviderFromEnv, resolveProviderForActorModel,
  type ActorToolExecutor, type RealProviderKind,
} from './host-turn-env.ts';
import { findOwningCoordinatorWorkDir, provisionActorIssueDeliverablesDirs } from './issue-deliverables.ts';
import { clearEmittedCompactHints } from './pi-core/compact.ts';
import type { ModelProvider, StreamEvent } from './pi-core/provider.ts';
import { statProviderKeysSignature } from './provider-keys-resolver.ts';
import { resolveActorModel, runTurnLoop, type TurnSummary } from './runner-loop.ts';
import {
  DEFAULT_MAX_CONCURRENT_TURN_RELEASES,
  DEFAULT_RELEASE_RECONCILE_INTERVAL_MS,
  DEFAULT_RELEASE_RETRY_BACKOFF_MS,
  TurnReleaseReconciler, type TurnReleaseObligation,
} from './turn-release-reconciler.ts';
import type { RuntimeRegistry, RuntimeRegistryAlert, RuntimeRegistryStateChangeEvent } from './runtime-registry.ts';
import { ReadOnlyLocalStore, type ActorRecord } from './store-ro.ts';
import {
  hasPendingUnconfirmedSpendLedger,
  replayUnconfirmedSpendLedger,
  resolveUnconfirmedSpendLedgerPath,
  type ReplayUnconfirmedSpendResult,
} from './unconfirmed-spend-ledger.ts';
import type { ExplicitCloseReason, PersistentWorkerLifecycleManager } from './worker-lifecycle.ts';
import { isActorOwnedManagedWorktree } from './worktree-gc-coordinator.ts';

export {
  buildRuntimePolicyEnvOverlay, buildToolRuntimeEnv,
  createActorToolExecutor, createEngineHaltAlertHandler, discoverConfiguredRuntimeAgentTypes,
  emitJsonLine, isReadOnlyReleasePath, loadConfiguredLocalRuntimes,
  resolveActorWorktreeRoot, resolveModelProviderFromEnv, resolveProviderForActorModel,
  resolveReadOnlyReleasePaths, runtimeSelectorPolicyKey,
  type ActorToolExecutor, type CreateActorToolExecutorOptions, type LoadedLocalRuntimesResult,
  type ToolRuntimeEnvOptions,
} from './host-turn-env.ts';

export {
  connectBoundaryWithRetry, resolveRunnerMaxAccountsPerProxy, statScheduleFileSignature,
  type HostPolicyRefreshResult,
} from './host-turn-bootstrap.ts';

export interface HostTurnExecutorOptions {
  dbPath: string;
  tracesDir: string;
  socketPath: string;
  workerId: string;
  eventPrefix?: 'runner' | 'node';
  mode?: string;
  policyFilePath?: string;
  provider?: ModelProvider;
  rejectUnconfiguredMockFallback?: boolean;
  runtimeRegistry?: RuntimeRegistry;
  workerLifecycle?: PersistentWorkerLifecycleManager;
  execdClient?: ExecdClient;
  idleSweepIntervalMs?: number;
  releaseRetryBackoffMs?: readonly number[];
  releaseReconcileIntervalMs?: number;
  maxReleaseConcurrency?: number;
  spendReplayIntervalMs?: number;
  worktreeLeaseTtlMs?: number;
  worktreeLeaseHeartbeatMs?: number;
  localNodeId?: string;
  runTurn?: typeof runTurnLoop;
  emit?: (event: Record<string, unknown>) => void;
  onRuntimeStateChange?: (event: RuntimeRegistryStateChangeEvent) => void;
  onSpontaneousEvent?: (actorId: string, record: unknown) => void;
  env?: NodeJS.ProcessEnv;
}

export interface HostExecuteTurnInput {
  actorId: string;
  sessionId: string;
  turnId?: string;
  worktreePath?: string;
  /** True when the caller (e.g. LocalFsTurnTransportAdapter / Gateway) already manages the worktree_lease. */
  worktreeLeaseManaged?: boolean;
  model?: string;
  assignedCapabilities?: readonly string[];
  sandboxMode?: 'read_only' | 'workspace_write' | 'full_access';
  timeoutMs?: number;
  externalSignal?: AbortSignal;
  onEvent?: (event: StreamEvent) => void;
  wrapProvider?: (
    effectiveProvider: ModelProvider | undefined,
    ctx: { actorId: string; actorRow: ActorRecord | null; effectiveModel: string; provider: string },
  ) => ModelProvider | undefined;
  onPhaseChange?: (phase: 'running' | 'settling') => void;
}

export interface HostExecuteTurnResult {
  readonly summary: TurnSummary;
  readonly actorRow: ActorRecord | null;
  readonly effectiveModel: string;
  readonly provider: string;
  readonly worktreeRoot: string;
  readonly durationMs: number;
}

/** Shared single-turn host execution environment reused by both `runner-daemon.ts` and `node-daemon.ts`. */
export class HostTurnExecutor {
  readonly dbPath: string;
  readonly tracesDir: string;
  readonly socketPath: string;
  readonly workerId: string;
  readonly mode: string;
  readonly dataDir: string;
  readonly policyFilePath: string;
  readonly policyStore: PolicyStore;
  readonly store: ReadOnlyLocalStore;
  readonly client: BoundaryClient;
  readonly sandbox: SandboxDriver;
  readonly execdClient: ExecdClient | undefined;
  readonly runtimeRegistry: RuntimeRegistry | undefined;
  readonly workerLifecycle: PersistentWorkerLifecycleManager;
  readonly defaultWorktreeRoot: string;
  readonly unconfirmedSpendLedgerPath: string;
  readonly unconfirmedSpendLedgerTarget: {
    readonly dbPath: string;
    readonly socketPath: string;
    readonly env: NodeJS.ProcessEnv;
  };

  private readonly env: NodeJS.ProcessEnv;
  private readonly explicitEnvProvided: boolean;
  private readonly eventPrefix: 'runner' | 'node';
  private readonly emit: (event: Record<string, unknown>) => void;
  private readonly explicitProvider: ModelProvider | undefined;
  private readonly rejectUnconfiguredMockFallback: boolean;
  private defaultProvider: ModelProvider | undefined;
  private _providerKind: RealProviderKind | 'mock' | string = 'mock';
  private lastProviderKeysSignature: string | null = null;
  private readonly providerCache = new Map<string, ModelProvider>();
  private readonly executeTurnFn: typeof runTurnLoop;
  private readonly onEngineHaltAlert: (alert: EngineHaltAlertEvent) => void;
  private readonly refreshPolicyFn: () => Promise<HostPolicyRefreshResult>;
  private unsubscribeRuntimeStateChange: (() => void) | undefined;
  private unsubscribeClientNotify: (() => void) | undefined;
  private unsubscribeClientDisconnect: (() => void) | undefined;
  private readonly releaseReconciler: TurnReleaseReconciler;
  private static readonly SPEND_REPLAY_INTERVAL_MS = 5_000;
  private static readonly DEFAULT_WORKTREE_LEASE_HEARTBEAT_MS = 30_000;
  private readonly spendReplayIntervalMs: number;
  private readonly worktreeLeaseTtlMs: number;
  private readonly worktreeLeaseHeartbeatMs: number;
  private readonly localNodeId: string;
  private spendReplayTimer: ReturnType<typeof setTimeout> | null = null;
  private spendReplayInFlight = false;
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;
  private idleSweepInFlight = false;
  private readonly activeToolExecutors = new Set<ActorToolExecutor>();
  private readonly closeAbort = new AbortController();
  private closed = false;
  private piExecd?: ReturnType<typeof startBundledPiExecd>;

  private async getBundledPiExecutor() {
    if (this.closed) throw createExecutorClosedError();
    this.piExecd ??= startBundledPiExecd({
      dataDir: this.dataDir, dbPath: this.dbPath, socketPath: this.socketPath, env: this.env,
    }).catch(err => {
      this.piExecd = undefined;
      throw err;
    });
    return (await this.piExecd).client;
  }

  private constructor(init: {
    opts: HostTurnExecutorOptions; env: NodeJS.ProcessEnv; explicitEnvProvided: boolean; mode: string; dataDir: string;
    policyFilePath: string; policyStore: PolicyStore; initialSnap: PolicySnapshot;
    runtimeRegistry: RuntimeRegistry | undefined; workerLifecycle: PersistentWorkerLifecycleManager;
    execdClient: ExecdClient | undefined; unsubscribeRuntimeStateChange: (() => void) | undefined;
    lastRuntimePolicyReloadFailed: boolean; emit: (event: Record<string, unknown>) => void;
    onRuntimeAlert: (alert: RuntimeRegistryAlert) => void;
  }) {
    const { opts, env, explicitEnvProvided, mode, dataDir, policyFilePath, policyStore, initialSnap, emit, onRuntimeAlert } = init;
    this.dbPath = opts.dbPath; this.tracesDir = opts.tracesDir; this.socketPath = opts.socketPath;
    this.workerId = opts.workerId; this.mode = mode; this.env = env; this.explicitEnvProvided = explicitEnvProvided; this.dataDir = dataDir;
    this.eventPrefix = opts.eventPrefix ?? 'runner';
    this.emit = emit;
    this.policyFilePath = policyFilePath; this.policyStore = policyStore;
    this.runtimeRegistry = init.runtimeRegistry; this.workerLifecycle = init.workerLifecycle;
    this.unsubscribeRuntimeStateChange = init.unsubscribeRuntimeStateChange;
    this.executeTurnFn = opts.runTurn ?? runTurnLoop;
    this.spendReplayIntervalMs = Math.max(
      10,
      Math.floor(opts.spendReplayIntervalMs ?? HostTurnExecutor.SPEND_REPLAY_INTERVAL_MS),
    );
    this.worktreeLeaseTtlMs = Math.max(
      1_000,
      Math.floor(opts.worktreeLeaseTtlMs ?? DEFAULT_WORKTREE_LEASE_TTL_MS),
    );
    this.worktreeLeaseHeartbeatMs = Math.max(
      100,
      Math.min(
        Math.floor(opts.worktreeLeaseHeartbeatMs ?? HostTurnExecutor.DEFAULT_WORKTREE_LEASE_HEARTBEAT_MS),
        Math.max(100, Math.floor(this.worktreeLeaseTtlMs / 2)),
      ),
    );
    this.localNodeId = opts.localNodeId?.trim() || DEFAULT_LOCAL_NODE_ID;
    this.unconfirmedSpendLedgerTarget = { dbPath: opts.dbPath, socketPath: opts.socketPath, env };
    this.unconfirmedSpendLedgerPath = resolveUnconfirmedSpendLedgerPath({
      dbPath: opts.dbPath,
      socketPath: opts.socketPath,
      env,
    });

    this.refreshPolicyFn = createHostPolicyReloader({
      env, eventPrefix: opts.eventPrefix ?? 'runner', workerId: opts.workerId, policyStore, initialSnap,
      runtimeRegistry: init.runtimeRegistry, workerLifecycle: init.workerLifecycle,
      lastRuntimePolicyReloadFailed: init.lastRuntimePolicyReloadFailed, emit, onRuntimeAlert,
    });

    this.store = new ReadOnlyLocalStore({ dbPath: opts.dbPath, tracesDir: opts.tracesDir });
    const parsePositiveTimeoutEnv = (raw: string | undefined): number | undefined => {
      const trimmed = raw?.trim();
      if (!trimmed) return undefined;
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.floor(parsed)) : undefined;
    };
    const defaultTimeoutMs = parsePositiveTimeoutEnv(env.LEAF_BOUNDARY_RPC_TIMEOUT_MS);
    const acquireTurnTimeoutMs = parsePositiveTimeoutEnv(env.LEAF_ACQUIRE_TURN_TIMEOUT_MS);
    this.client = new BoundaryClient(opts.socketPath, {
      ...(defaultTimeoutMs !== undefined ? { defaultTimeoutMs } : {}),
      ...(acquireTurnTimeoutMs !== undefined ? { acquireTurnTimeoutMs } : {}),
      env,
    });
    this.releaseReconciler = new TurnReleaseReconciler({
      client: this.client,
      isClosed: () => this.closed,
      backoffMs:
        opts.releaseRetryBackoffMs && opts.releaseRetryBackoffMs.length > 0
          ? opts.releaseRetryBackoffMs
          : DEFAULT_RELEASE_RETRY_BACKOFF_MS,
      reconcileIntervalMs: opts.releaseReconcileIntervalMs ?? DEFAULT_RELEASE_RECONCILE_INTERVAL_MS,
      maxConcurrency: opts.maxReleaseConcurrency ?? DEFAULT_MAX_CONCURRENT_TURN_RELEASES,
      onSlowReconcile: (info) => {
        this.emit({
          event: `${this.eventPrefix}.turn_release_slow_reconcile`,
          workerId: this.workerId,
          actorId: info.actorId,
          turnId: info.turnId,
          ...(info.leaseEpoch !== undefined ? { leaseEpoch: info.leaseEpoch } : {}),
          attempts: info.attempts,
          reconcileIntervalMs: info.reconcileIntervalMs,
        });
      },
      onRecovered: (info) => {
        this.emit({
          event: `${this.eventPrefix}.turn_release_recovered`,
          workerId: this.workerId,
          actorId: info.actorId,
          turnId: info.turnId,
          ...(info.leaseEpoch !== undefined ? { leaseEpoch: info.leaseEpoch } : {}),
          released: info.released,
          attempts: info.attempts,
        });
      },
    });
    this.execdClient = init.execdClient;
    this.unsubscribeClientNotify = this.client.onNotify(createHostInterruptNotifyHandler({
      isClosed: () => this.closed, workerLifecycle: this.workerLifecycle, store: this.store,
      execdClient: this.execdClient, env: this.env, closeWorker: (actorId, reason) => this.closeWorker(actorId, reason),
    }));
    this.unsubscribeClientDisconnect = this.client.onDisconnect(() => {
      // Kernel disconnect recovery already reclaims all turns owned by the dropped connection.
      this.clearPendingReleaseRetries();
      if (this.spendReplayTimer) {
        clearTimeout(this.spendReplayTimer);
        this.spendReplayTimer = null;
      }
    });

    this.explicitProvider = opts.provider;
    this.rejectUnconfiguredMockFallback = opts.rejectUnconfiguredMockFallback === true;
    if (opts.provider) {
      this.defaultProvider = opts.provider;
      this._providerKind = opts.provider.kind;
      this.providerCache.set(opts.provider.kind, opts.provider);
    } else {
      this.refreshDefaultProviderIfNeeded(readRuntimeSettings({ env, dbPath: this.dbPath }));
    }

    this.sandbox = createSandboxDriver({
      env: { ...env, LEAF_SANDBOX_MODE: parseHostSandboxMode(env.LEAF_SANDBOX_MODE, mode === 'local' ? 'local' : 'lightweight') },
    });
    this.defaultWorktreeRoot = resolveActorWorktreeRoot(null, env);
    try { fs.mkdirSync(this.defaultWorktreeRoot, { recursive: true }); } catch { /* Best-effort fallback root */ }
    this.onEngineHaltAlert = createEngineHaltAlertHandler(opts.workerId, emit);

    const sweepIntervalMs =
      opts.idleSweepIntervalMs !== undefined
        ? Math.max(0, Math.floor(opts.idleSweepIntervalMs))
        : Math.min(60_000, Math.max(1_000, Math.floor(this.workerLifecycle.idleHibernationMs / 4)));
    if (sweepIntervalMs > 0) {
      this.idleSweepTimer = setInterval(() => { void this.runPeriodicWorkerSweep(); }, sweepIntervalMs);
      this.idleSweepTimer.unref?.();
    }
  }

  static async create(opts: HostTurnExecutorOptions): Promise<HostTurnExecutor> {
    const explicitEnvProvided = opts.env !== undefined;
    const env = opts.env ?? process.env;
    const mode = opts.mode || env.LEAF_MODE || 'local';
    const eventPrefix = opts.eventPrefix ?? 'runner';
    const dataDir = env.LEAF_DATA_DIR?.trim() || path.dirname(path.resolve(opts.dbPath));
    const policyFilePath = resolvePolicyFilePath({ policyFilePath: opts.policyFilePath, dbPath: opts.dbPath, env });
    const policyStore = new PolicyStore({ policyFilePath, env });
    const initialSnap = policyStore.getSnapshot();
    const emit = opts.emit ?? (() => {});
    const execdSock = env.LEAF_EXECD_SOCK?.trim();
    const execdClient =
      opts.execdClient ??
      (execdSock ? createExecdClient({ socketPath: execdSock, authToken: env.LEAF_EXECD_AUTH_TOKEN }) : undefined);

    let hostRef: HostTurnExecutor | undefined;
    const boot = await bootstrapHostRuntimeAndLifecycle({
      env, dataDir, workerId: opts.workerId, eventPrefix, initialPolicy: initialSnap.policy, execdClient,
      explicitWorkerLifecycle: opts.workerLifecycle, explicitRuntimeRegistry: opts.runtimeRegistry,
      emit, onSpontaneousEvent: opts.onSpontaneousEvent,
      getHostState: () => (hostRef ? { closed: hostRef.closed, store: hostRef.store } : undefined),
    });
    const unsubscribeRuntimeStateChange =
      boot.runtimeRegistry && opts.onRuntimeStateChange
        ? boot.runtimeRegistry.onStateChange(opts.onRuntimeStateChange)
        : undefined;

    return (hostRef = new HostTurnExecutor({
      opts, env, explicitEnvProvided, mode, dataDir, policyFilePath, policyStore, initialSnap, execdClient,
      unsubscribeRuntimeStateChange, emit, ...boot,
    }));
  }

  get providerKind(): RealProviderKind | 'mock' | string {
    return this._providerKind;
  }

  private refreshDefaultProviderIfNeeded(settings: Record<string, unknown>): void {
    if (this.explicitProvider) return;
    const active = typeof settings.activeProviderKind === 'string' ? settings.activeProviderKind : '';
    const sig = JSON.stringify([active, statProviderKeysSignature(this.env, this.explicitEnvProvided)]);
    const sigChanged = sig !== this.lastProviderKeysSignature;
    if (this.defaultProvider && !sigChanged) return;
    if (sigChanged) this.providerCache.clear();
    const resolved = resolveModelProviderFromEnv(this.env, {
      settings,
      explicitEnvProvided: this.explicitEnvProvided,
    });
    this.defaultProvider = resolved.provider;
    this._providerKind = resolved.providerKind;
    this.lastProviderKeysSignature = sig;
    if (this.defaultProvider) {
      this.providerCache.set(this.defaultProvider.kind, this.defaultProvider);
    }
  }

  resolveProvider(effectiveModel: string, settings = readRuntimeSettings({ env: this.env, dbPath: this.dbPath })): ModelProvider | undefined {
    if (this.explicitProvider) return this.explicitProvider;
    this.refreshDefaultProviderIfNeeded(settings);
    return resolveProviderForActorModel(effectiveModel, this.defaultProvider, this.providerCache, this.env, {
      settings, explicitEnvProvided: this.explicitEnvProvided,
    });
  }

  async connect(maxAttempts = 50, retryMs = 50): Promise<void> {
    if (this.closed) throw createExecutorClosedError();
    await connectBoundaryWithRetry(this.client, maxAttempts, retryMs, {
      isClosed: () => this.closed,
      signal: this.closeAbort.signal,
    });
    await this.replayPendingUnconfirmedSpend().catch(() => null);
  }

  async ensureConnected(): Promise<void> {
    const wasConnected = this.client.isConnected();
    if (!wasConnected) {
      await this.client.ensureConnected();
    }
    if ((!wasConnected || hasPendingUnconfirmedSpendLedger(this.unconfirmedSpendLedgerTarget)) && !this.closed) {
      this.scheduleSpendReplayIfNeeded(0);
    }
  }

  /**
   * Replays any pending durable unconfirmed-spend ledger entries against Kernel and atomically
   * compacts settled entries. Schedules a `.unref()` periodic retry if entries still remain.
   */
  async replayPendingUnconfirmedSpend(): Promise<ReplayUnconfirmedSpendResult | null> {
    if (this.closed || !this.client.isConnected()) return null;
    if (this.spendReplayInFlight) return null;
    if (!hasPendingUnconfirmedSpendLedger(this.unconfirmedSpendLedgerTarget)) return null;
    this.spendReplayInFlight = true;
    try {
      const res = await replayUnconfirmedSpendLedger(this.client, this.unconfirmedSpendLedgerTarget, {
        emit: (ev) => this.emit({ ...ev, workerId: this.workerId }),
      });
      if ((res.remaining > 0 || res.errors.length > 0) && !this.closed && this.client.isConnected()) {
        this.scheduleSpendReplayIfNeeded(this.spendReplayIntervalMs);
      }
      return res;
    } catch {
      if (!this.closed && this.client.isConnected() && hasPendingUnconfirmedSpendLedger(this.unconfirmedSpendLedgerTarget)) {
        this.scheduleSpendReplayIfNeeded(this.spendReplayIntervalMs);
      }
      return null;
    } finally {
      this.spendReplayInFlight = false;
    }
  }

  private scheduleSpendReplayIfNeeded(delayMs = this.spendReplayIntervalMs): void {
    if (this.closed || !this.client.isConnected()) return;
    if (this.spendReplayTimer) return;
    if (!hasPendingUnconfirmedSpendLedger(this.unconfirmedSpendLedgerTarget)) return;
    const timer = setTimeout(() => {
      if (this.spendReplayTimer === timer) this.spendReplayTimer = null;
      void this.replayPendingUnconfirmedSpend();
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.spendReplayTimer = timer;
  }

  async refreshPolicy(): Promise<HostPolicyRefreshResult> {
    return this.refreshPolicyFn();
  }

  get retainedProxyCount(): number {
    let total = 0;
    for (const ex of this.activeToolExecutors) total += ex.retainedProxyCount ?? 0;
    return total;
  }

  get pendingReleaseRetryCount(): number {
    return this.releaseReconciler.size;
  }

  private clearPendingReleaseRetries(): void {
    this.releaseReconciler.clear();
  }

  private enqueueUnconfirmedTurnRelease(info: TurnReleaseObligation): void {
    this.releaseReconciler.enqueue(info);
  }

  async cancelDelegate(actorId: string, reason: string, opts?: { terminal?: boolean }): Promise<void> {
    const client = this.execdClient ?? (await this.piExecd?.catch(() => undefined))?.client;
    await client?.cancelDelegate({
        actorId,
        reason,
        ...(opts?.terminal ? { terminal: true } : {}),
      })
      .catch(() => {});
  }

  /** Evicts persistent CLI session & execd warm-pool slot for a terminal `'exited'` worker (`ctx post --end`) while strictly preserving its git worktree for parent merge. */
  async evictExitedWorker(actorId: string): Promise<void> {
    clearEmittedCompactHints(actorId);
    await Promise.all([
      this.cancelDelegate(actorId, 'actor_exited', { terminal: false }),
      this.workerLifecycle.evictExitedWorker(actorId).catch(() => false),
    ]);
  }

  /** Stage 4 explicit close/cancel/merge entrypoint: tears down persistent worker process + delegate + worktree archive. */
  async closeWorker(actorId: string, reason: ExplicitCloseReason = 'actor_closed'): Promise<void> {
    clearEmittedCompactHints(actorId);
    await this.cancelDelegate(actorId, reason, { terminal: true });
    let rec = this.workerLifecycle.get(actorId);
    if (!rec && !this.execdClient && this.workerLifecycle.hasWorktreeArchiveHandler() && !this.closed) {
      let actor: ActorRecord | undefined;
      try { actor = this.store.actors.get(actorId); } catch { actor = undefined; }
      const actorWorktreePath = actor?.workspace?.kind === 'worktree' ? actor.workspace.root : (actor?.workDir ?? null);
      if (actor?.kind === 'worker' && actorWorktreePath && isActorOwnedManagedWorktree(actorId, actorWorktreePath, { env: this.env })) {
        this.workerLifecycle.seedWorktreeForClose(
          actorId,
          actorWorktreePath,
          actor.workspace?.kind === 'worktree' ? actor.workspace.branch : null,
        );
        rec = this.workerLifecycle.get(actorId);
      }
    }
    let archivedViaLifecycle = false;
    if (rec) {
      const res = await this.workerLifecycle.closeWorker(actorId, { reason, skipOnWorkerClosed: true }).catch(() => null);
      archivedViaLifecycle = Boolean(res?.worktreeArchived);
    }
    if ((!rec || !rec.worktreeRoot) && !archivedViaLifecycle && this.execdClient && !this.closed) {
      let actor: ActorRecord | undefined;
      try { actor = this.store.actors.get(actorId); } catch { return; }
      const workDir =
        rec?.worktreeRoot ??
        (actor?.workspace?.kind === 'worktree' ? actor.workspace.root : (actor?.workDir ?? null));
      if (actor?.kind === 'worker' && workDir && isActorOwnedManagedWorktree(actorId, workDir, { env: this.env })) {
        await this.execdClient.archiveAndRemoveWorktree({ actorId, worktreePath: workDir, reason }).catch(() => {});
      }
    }
  }

  private async runPeriodicWorkerSweep(): Promise<void> {
    if (this.closed || this.idleSweepInFlight) return;
    this.idleSweepInFlight = true;
    try {
      for (const rec of this.workerLifecycle.list()) {
        if (rec.state === 'closed') continue;
        const actor = this.store.actors.get(rec.actorId);
        if (actor?.status === 'closed' && this.store.actors.isIdleArchive(rec.actorId)) continue;
        if (!actor || actor.status === 'closed' || actor.status === 'killed') {
          await this.closeWorker(rec.actorId, !actor || actor.status === 'killed' ? 'actor_cancelled' : 'actor_closed').catch(() => {});
        } else if (actor.status === 'exited') {
          await this.evictExitedWorker(rec.actorId).catch(() => {});
        }
      }
      await this.workerLifecycle.sweepIdleWorkers().catch(() => {});
      await sweepLiveActorContextTelemetrySidecarsAsync(this.store.dbPath, { env: this.env }).catch(() => {});
    } finally {
      this.idleSweepInFlight = false;
    }
  }

  async executeTurn(req: HostExecuteTurnInput): Promise<HostExecuteTurnResult> {
    const startedAt = Date.now();
    const actorRow = this.store.actors.get(req.actorId) ?? null;
    if (actorRow && ((actorRow.status === 'closed' && !this.store.actors.isIdleArchive(req.actorId)) || actorRow.status === 'killed')) {
      await this.closeWorker(req.actorId, actorRow.status === 'killed' ? 'actor_cancelled' : 'actor_closed');
    } else if (actorRow?.kind === 'worker' && actorRow.status === 'exited') {
      await this.evictExitedWorker(req.actorId);
    }
    const requestedWorktreeRaw = req.worktreePath?.trim() || undefined;
    const requestedWorktreeOverride =
      requestedWorktreeRaw && !isReadOnlyReleasePath(requestedWorktreeRaw, this.env)
        ? path.resolve(requestedWorktreeRaw)
        : undefined;
    const requestedWorkDir = requestedWorktreeOverride ?? actorRow?.workDir ?? null;
    const requestedWorktreeRoot =
      requestedWorktreeOverride ??
      (actorRow?.workspace?.kind === 'worktree' ? actorRow.workspace.root : null) ??
      requestedWorkDir;
    const worktreeRoot = resolveActorWorktreeRoot(requestedWorktreeRoot, this.env);

    const pendingForActor = actorRow?.kind === 'worker' ? this.store.inbox.peek(req.actorId, 20) : undefined;
    const runtimePolicy = this.policyStore.getSnapshot().policy;
    const delegateExecOpts = actorRow?.kind === 'worker'
      ? resolveDelegateExecutionOptions(actorRow, pendingForActor ?? [], this.store)
      : {};
    const rolePolicy = actorRow
      ? resolveActorRoleModelPolicy(runtimePolicy, actorRow, delegateExecOpts.role)
      : undefined;
    const effectiveSandboxMode = clampSandboxModeWithRolePolicy(
      clampSandboxModeWithRolePolicy(req.sandboxMode, delegateExecOpts.sandboxMode),
      rolePolicy?.sandboxMode,
    );
    const deliverablesDirs =
      effectiveSandboxMode === 'read_only' || !actorRow
        ? []
        : provisionActorIssueDeliverablesDirs({
            actor: actorRow,
            store: this.store,
            env: this.env,
          });
    const deliverablesDir = deliverablesDirs[0] ?? null;
    const settingsPath = this.env.LEAF_SETTINGS_PATH ? path.resolve(this.env.LEAF_SETTINGS_PATH) : undefined;
    const requestedModel = req.model?.trim() || undefined;
    const effectiveModel =
      requestedModel ||
      resolveActorModel(actorRow?.model, this.env, {
        dbPath: this.dbPath,
        policyFilePath: this.policyFilePath,
        settingsPath,
        actor: actorRow,
        role: delegateExecOpts.role,
        policy: runtimePolicy,
      });
    const runtimeSettings = readRuntimeSettings({
      ...(settingsPath ? { settingsPath } : {}),
      dbPath: this.dbPath,
      env: this.env,
    });
    const providerKey = resolveActorProviderCircuitKey(
      { id: req.actorId, kind: actorRow?.kind ?? 'worker', model: requestedModel ?? actorRow?.model ?? null },
      { resolvedModel: effectiveModel, settings: runtimeSettings, env: this.env },
    );
    const baseProvider = this.resolveProvider(effectiveModel, runtimeSettings);
    const provider = req.wrapProvider
      ? req.wrapProvider(baseProvider, { actorId: req.actorId, actorRow, effectiveModel, provider: providerKey })
      : baseProvider;

    const effectiveWorkspace =
      requestedWorktreeOverride && actorRow?.workspace && (actorRow.workspace.kind === 'worktree' || actorRow.workspace.kind === 'dir')
        ? { ...actorRow.workspace, root: requestedWorktreeOverride }
        : actorRow?.workspace;
    const managedWorktree = !req.worktreeLeaseManaged
      ? resolveActorManagedWorktree(
          {
            workspace: effectiveWorkspace,
            worktreePath: requestedWorktreeOverride,
            workDir: actorRow?.workDir,
          },
          this.env,
        )
      : null;

    let acquiredWorktreeLease: { leaseId: string; leaseEpoch: number; worktreePath: string } | undefined;
    if (managedWorktree) {
      const leaseBusy = (reason: string, prefix: string): HostExecuteTurnResult => {
        const summary: TurnSummary = {
          status: 'busy',
          reason,
          actorId: req.actorId,
          sessionId: req.sessionId,
          turnId: req.turnId ?? `${prefix}-${crypto.randomUUID()}`,
          stepsCompleted: 0,
          drainedInboxSeqs: [],
          readTraceBodies: {},
          sealedCalls: 0,
          storeStats: this.store.stats(),
          ipcSent: Object.fromEntries(this.client.sent),
          committedSeq: 0,
        };
        return { summary, actorRow, effectiveModel, provider: providerKey, worktreeRoot, durationMs: Math.max(0, Date.now() - startedAt) };
      };
      let acqRes: WorktreeLeaseAcquireResponse;
      try {
        if (!this.client.isConnected()) {
          await this.ensureConnected();
        }
        acqRes = await this.client.request<WorktreeLeaseAcquireResponse>({
          op: 'worktree_lease.acquire',
          leaseId: `wl-${crypto.randomUUID()}`,
          nodeId: this.localNodeId,
          actorId: req.actorId,
          ...(req.turnId ? { turnId: req.turnId } : {}),
          worktreePath: managedWorktree.worktreePath,
          ...(managedWorktree.branch ? { branch: managedWorktree.branch } : {}),
          ttlMs: this.worktreeLeaseTtlMs,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.emit({
          event: `${this.eventPrefix}.worktree_lease_error`,
          ts: Date.now(),
          workerId: this.workerId,
          actorId: req.actorId,
          worktreePath: managedWorktree.worktreePath,
          error: errMsg,
        });
        return leaseBusy('worktree_lease_error', 'wt-lease-err');
      }

      if (!acqRes || acqRes.ok !== true || !acqRes.lease) {
        const lock = acqRes?.ok === false && acqRes.reason === 'worktree_locked' ? acqRes : null;
        const reason = lock
          ? `worktree_locked:${lock.holderNodeId}`
          : `worktree_lease_denied:${acqRes && 'reason' in acqRes ? acqRes.reason : 'unknown'}`;
        this.emit({
          event: `${this.eventPrefix}.worktree_lease_denied`,
          ts: Date.now(),
          workerId: this.workerId,
          actorId: req.actorId,
          worktreePath: managedWorktree.worktreePath,
          reason,
          ...(lock ? { holderLeaseId: lock.holderLeaseId, holderNodeId: lock.holderNodeId } : {}),
        });
        return leaseBusy(reason, 'wt-lease-denied');
      }

      acquiredWorktreeLease = {
        leaseId: acqRes.lease.leaseId,
        leaseEpoch: acqRes.lease.leaseEpoch,
        worktreePath: acqRes.lease.worktreePath,
      };
    }

    const leaseTurnAbort = acquiredWorktreeLease ? new AbortController() : undefined;
    const effectiveExternalSignal = leaseTurnAbort ? leaseTurnAbort.signal : req.externalSignal;
    let leaseHbTimer: ReturnType<typeof setInterval> | null = null;
    let leaseHbInFlight = false;
    const stopLeaseHeartbeat = () => {
      if (leaseHbTimer) {
        clearInterval(leaseHbTimer);
        leaseHbTimer = null;
      }
      leaseHbInFlight = false;
    };
    const onForwardExternalAbort = () => {
      if (leaseTurnAbort && !leaseTurnAbort.signal.aborted) {
        leaseTurnAbort.abort(req.externalSignal?.reason ?? 'turn_cancelled');
      }
    };
    if (leaseTurnAbort && req.externalSignal) {
      if (req.externalSignal.aborted) onForwardExternalAbort();
      else req.externalSignal.addEventListener('abort', onForwardExternalAbort, { once: true });
    }
    if (acquiredWorktreeLease && leaseTurnAbort) {
      const leased = acquiredWorktreeLease;
      leaseHbTimer = setInterval(() => {
        if (leaseTurnAbort.signal.aborted || leaseHbInFlight || this.closed || !this.client.isConnected()) return;
        leaseHbInFlight = true;
        void this.client
          .request<WorktreeLeaseHeartbeatResponse>({
            op: 'worktree_lease.heartbeat',
            leaseId: leased.leaseId,
            leaseEpoch: leased.leaseEpoch,
            ttlMs: this.worktreeLeaseTtlMs,
          })
          .then((hbRes) => {
            if (hbRes && hbRes.ok === false) {
              stopLeaseHeartbeat();
              if (!leaseTurnAbort.signal.aborted) {
                leaseTurnAbort.abort(`worktree_lease_${hbRes.reason}`);
              }
            }
          })
          .catch(() => {})
          .finally(() => {
            leaseHbInFlight = false;
          });
      }, this.worktreeLeaseHeartbeatMs);
      leaseHbTimer.unref?.();
    }

    let toolExecutor: ActorToolExecutor | undefined;
    const createToolExecutor = (taskCwd?: string) => {
      toolExecutor = createActorToolExecutor({
        dbPath: this.dbPath, tracesDir: this.tracesDir, socketPath: this.socketPath,
        actorId: req.actorId, actorKind: actorRow?.kind ?? null,
        parentId: actorRow?.parentId ?? null, projectId: actorRow?.projectId ?? null,
        coordinatorWorkDir: actorRow && findOwningCoordinatorWorkDir(actorRow, this.store, this.env),
        actorWorkDir: taskCwd ?? requestedWorkDir,
        actorWorktreeRoot: taskCwd ?? requestedWorktreeRoot,
        ...(actorRow?.workspace?.kind === 'worktree' && (!requestedWorktreeOverride || requestedWorktreeOverride === actorRow.workspace.root)
          ? { writeScope: [...actorRow.workspace.writeScope] }
          : {}),
        deliverablesDir,
        ...(deliverablesDirs.length > 0 ? { deliverablesDirs } : {}),
        sandboxMode: effectiveSandboxMode, sandbox: this.sandbox,
        execdClient: this.execdClient, mode: this.mode, runnerId: this.workerId, env: this.env,
      });
      this.activeToolExecutors.add(toolExecutor);
      return toolExecutor;
    };

    const onAbort = () => {
      const reason = typeof effectiveExternalSignal?.reason === 'string' ? effectiveExternalSignal.reason : 'turn_cancelled';
      void this.cancelDelegate(req.actorId, reason);
    };
    if (effectiveExternalSignal) {
      if (effectiveExternalSignal.aborted) onAbort();
      else effectiveExternalSignal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      req.onPhaseChange?.('running');
      const summary = await this.executeTurnFn({
        dbPath: this.dbPath, tracesDir: this.tracesDir, socketPath: this.socketPath,
        actorId: req.actorId, sessionId: req.sessionId,
        ...(req.turnId ? { turnId: req.turnId } : {}),
        ...(requestedModel ? { model: requestedModel } : {}),
        ...(requestedWorktreeOverride ? { worktreePath: requestedWorktreeOverride } : {}),
        ...(effectiveSandboxMode ? { sandboxMode: effectiveSandboxMode } : {}),
        ...(req.assignedCapabilities ? { assignedCapabilities: req.assignedCapabilities } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        policyFilePath: this.policyFilePath, provider, createToolExecutor,
        ...(this.rejectUnconfiguredMockFallback ? { rejectUnconfiguredMockFallback: true } : {}),
        ...(settingsPath ? { settingsPath } : {}),
        ...(this.execdClient ? { delegateExecutor: this.execdClient, execdClient: this.execdClient }
          : { getBundledPiExecutor: () => this.getBundledPiExecutor() }),
        requireSandboxedDelegate: shouldRequireSandboxedDelegate({
          sandboxMode: this.sandbox.mode,
          env: this.env,
        }),
        onEngineHaltAlert: this.onEngineHaltAlert,
        ...(this.runtimeRegistry ? { runtimeRegistry: this.runtimeRegistry } : {}),
        workerLifecycle: this.workerLifecycle, existingStore: this.store, existingClient: this.client,
        onUnconfirmedTurnRelease: (info) => this.enqueueUnconfirmedTurnRelease(info),
        externalSignal: effectiveExternalSignal, env: this.env, ...(req.onEvent ? { onEvent: req.onEvent } : {}),
      });
      req.onPhaseChange?.('settling');
      const settledActor = this.store.actors.get(req.actorId);
      if (settledActor?.kind === 'worker') {
        if (
          ((settledActor.status === 'closed' && !this.store.actors.isIdleArchive(req.actorId)) || settledActor.status === 'killed') &&
          this.workerLifecycle.get(req.actorId)?.state !== 'closed'
        ) {
          await this.closeWorker(req.actorId, settledActor.status === 'killed' ? 'actor_cancelled' : 'actor_closed').catch(() => {});
        } else if (settledActor.status === 'exited') {
          await this.evictExitedWorker(req.actorId).catch(() => {});
        }
      }
      return { summary, actorRow, effectiveModel, provider: providerKey, worktreeRoot, durationMs: Math.max(0, Date.now() - startedAt) };
    } finally {
      stopLeaseHeartbeat();
      if (leaseTurnAbort && req.externalSignal) {
        req.externalSignal.removeEventListener('abort', onForwardExternalAbort);
      }
      if (acquiredWorktreeLease && this.client.isConnected()) {
        await this.client
          .request({
            op: 'worktree_lease.release',
            leaseId: acquiredWorktreeLease.leaseId,
            leaseEpoch: acquiredWorktreeLease.leaseEpoch,
          })
          .catch(() => {});
      }
      if (!this.closed && this.client.isConnected() && hasPendingUnconfirmedSpendLedger(this.unconfirmedSpendLedgerTarget)) {
        this.scheduleSpendReplayIfNeeded(this.spendReplayIntervalMs);
      }
      effectiveExternalSignal?.removeEventListener('abort', onAbort);
      const executor = toolExecutor;
      if (executor) {
        if (this.closed) {
          this.activeToolExecutors.delete(executor);
          await (executor.forceClose ? executor.forceClose() : executor.close?.())?.catch(() => {});
        } else if (typeof executor.closeTurnIfIdle === 'function') {
          const idle = await executor.closeTurnIfIdle(() => { this.activeToolExecutors.delete(executor); }).catch(() => true);
          if (idle) this.activeToolExecutors.delete(executor);
        } else {
          this.activeToolExecutors.delete(executor);
          await executor.close?.().catch(() => {});
        }
      }
    }
  }

  // Announce on the same socket that owns the leases before aborting slots.
  // A slow provider may still be unwinding when close() drops that socket.
  async beginDrain(): Promise<void> {
    if (this.closed || !this.client.isConnected()) return;
    try {
      await this.client.request({ op: 'runner.drain' }, { timeoutMs: 1000 });
    } catch (err) {
      // Keep shutdown bounded against an older or already stopping kernel.
      this.emit({ event: `${this.eventPrefix}.drain_notice_failed`, ts: Date.now(), code: (err as NodeJS.ErrnoException)?.code });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeAbort.abort(createExecutorClosedError());
    this.clearPendingReleaseRetries();
    if (this.spendReplayTimer) { clearTimeout(this.spendReplayTimer); this.spendReplayTimer = null; }
    if (this.idleSweepTimer) { clearInterval(this.idleSweepTimer); this.idleSweepTimer = null; }
    this.unsubscribeRuntimeStateChange?.(); this.unsubscribeRuntimeStateChange = undefined;
    this.unsubscribeClientNotify?.(); this.unsubscribeClientNotify = undefined;
    this.unsubscribeClientDisconnect?.(); this.unsubscribeClientDisconnect = undefined;
    await this.workerLifecycle.shutdown().catch(() => {});
    const trackedExecutors = [...this.activeToolExecutors];
    this.activeToolExecutors.clear();
    await Promise.allSettled(
      trackedExecutors.map((ex) => (ex.forceClose ? ex.forceClose() : (ex.close?.() ?? Promise.resolve()))),
    );
    await this.execdClient?.close().catch(() => {});
    await this.piExecd?.then(server => server.close()).catch(() => {});
    await this.client.close().catch(() => {});
    this.store.close();
  }
}

export function createHostTurnExecutor(opts: HostTurnExecutorOptions): Promise<HostTurnExecutor> {
  return HostTurnExecutor.create(opts);
}
