// Shared single-turn host execution engine for both UDS pull workers (`runner-daemon.ts`)
// and WSS push Execution Nodes (`node-daemon.ts` / `leaf node connect`).

import fs from 'node:fs';
import path from 'node:path';
import {
  createExecdClient, createSandboxDriver, type ExecdClient, type SandboxDriver,
} from '../../execd/src/index.ts';
import { DEFAULT_LOCAL_NODE_ID, DEFAULT_WORKTREE_LEASE_TTL_MS } from '../../kernel/src/scheduler/node-leases.ts';
import { PolicyStore, resolvePolicyFilePath, type PolicySnapshot } from '../../platform/src/index.ts';
import { startBundledPiExecd } from './bundled-pi-execd.ts';
import type { BoundaryClient } from './boundary-client.ts';
import type { EngineHaltAlertEvent } from './harness-turn-runner.ts';
import {
  bootstrapHostRuntimeAndLifecycle, connectBoundaryWithRetry, createExecutorClosedError,
  createHostInterruptNotifyHandler, createHostPolicyReloader, parseHostSandboxMode,
  type HostPolicyRefreshResult,
} from './host-turn-bootstrap.ts';
import {
  createEngineHaltAlertHandler, resolveActorWorktreeRoot,
  type ActorToolExecutor, type RealProviderKind,
} from './host-turn-env.ts';
import { clearEmittedCompactHints } from './pi-core/compact.ts';
import type { ModelProvider } from './pi-core/provider.ts';
import { runTurnLoop } from './runner-loop.ts';
import type { TurnReleaseObligation, TurnReleaseReconciler } from './turn-release-reconciler.ts';
import type { RuntimeRegistry, RuntimeRegistryAlert } from './runtime-registry.ts';
import { ReadOnlyLocalStore } from './store-ro.ts';
import {
  hasPendingUnconfirmedSpendLedger, resolveUnconfirmedSpendLedgerPath,
  type ReplayUnconfirmedSpendResult,
} from './unconfirmed-spend-ledger.ts';
import type { ExplicitCloseReason, PersistentWorkerLifecycleManager } from './worker-lifecycle.ts';
import {
  executeHostTurn, type HostExecuteTurnInput, type HostExecuteTurnResult,
} from './host-turn-executor/execute-turn.ts';
import {
  closeHostExecutorResources, closeHostWorker, createHostBoundaryClient,
  createHostProviderResolver, createHostReleaseReconciler, createSpendReplayController,
  runHostPeriodicWorkerSweep,
  type HostProviderResolver, type HostTurnExecutorOptions, type SpendReplayController,
} from './host-turn-executor/lifecycle-and-spend.ts';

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

export type { HostExecuteTurnInput, HostExecuteTurnResult, HostTurnExecutorOptions };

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
  private readonly eventPrefix: 'runner' | 'node';
  private readonly emit: (event: Record<string, unknown>) => void;
  private readonly rejectUnconfiguredMockFallback: boolean;
  private readonly providerResolver: HostProviderResolver;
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
  private readonly spendReplay: SpendReplayController;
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
    this.dbPath = opts.dbPath;
    this.tracesDir = opts.tracesDir;
    this.socketPath = opts.socketPath;
    this.workerId = opts.workerId;
    this.mode = mode;
    this.env = env;
    this.dataDir = dataDir;
    this.eventPrefix = opts.eventPrefix ?? 'runner';
    this.emit = emit;
    this.policyFilePath = policyFilePath;
    this.policyStore = policyStore;
    this.runtimeRegistry = init.runtimeRegistry;
    this.workerLifecycle = init.workerLifecycle;
    this.unsubscribeRuntimeStateChange = init.unsubscribeRuntimeStateChange;
    this.executeTurnFn = opts.runTurn ?? runTurnLoop;
    this.spendReplayIntervalMs = Math.max(10, Math.floor(opts.spendReplayIntervalMs ?? HostTurnExecutor.SPEND_REPLAY_INTERVAL_MS));
    this.worktreeLeaseTtlMs = Math.max(1_000, Math.floor(opts.worktreeLeaseTtlMs ?? DEFAULT_WORKTREE_LEASE_TTL_MS));
    this.worktreeLeaseHeartbeatMs = Math.max(
      100,
      Math.min(
        Math.floor(opts.worktreeLeaseHeartbeatMs ?? HostTurnExecutor.DEFAULT_WORKTREE_LEASE_HEARTBEAT_MS),
        Math.max(100, Math.floor(this.worktreeLeaseTtlMs / 2)),
      ),
    );
    this.localNodeId = opts.localNodeId?.trim() || DEFAULT_LOCAL_NODE_ID;
    this.unconfirmedSpendLedgerTarget = { dbPath: opts.dbPath, socketPath: opts.socketPath, env };
    this.unconfirmedSpendLedgerPath = resolveUnconfirmedSpendLedgerPath(this.unconfirmedSpendLedgerTarget);

    this.refreshPolicyFn = createHostPolicyReloader({
      env, eventPrefix: opts.eventPrefix ?? 'runner', workerId: opts.workerId, policyStore, initialSnap,
      runtimeRegistry: init.runtimeRegistry, workerLifecycle: init.workerLifecycle,
      lastRuntimePolicyReloadFailed: init.lastRuntimePolicyReloadFailed, emit, onRuntimeAlert,
    });

    this.store = new ReadOnlyLocalStore({ dbPath: opts.dbPath, tracesDir: opts.tracesDir });
    this.client = createHostBoundaryClient(opts.socketPath, env);
    this.releaseReconciler = createHostReleaseReconciler({
      client: this.client, isClosed: () => this.closed,
      releaseRetryBackoffMs: opts.releaseRetryBackoffMs,
      releaseReconcileIntervalMs: opts.releaseReconcileIntervalMs,
      maxReleaseConcurrency: opts.maxReleaseConcurrency,
      eventPrefix: this.eventPrefix, workerId: this.workerId, emit: this.emit,
    });
    this.spendReplay = createSpendReplayController({
      client: this.client, isClosed: () => this.closed, target: this.unconfirmedSpendLedgerTarget,
      spendReplayIntervalMs: this.spendReplayIntervalMs, workerId: this.workerId, emit: this.emit,
    });
    this.execdClient = init.execdClient;
    this.unsubscribeClientNotify = this.client.onNotify(createHostInterruptNotifyHandler({
      isClosed: () => this.closed, workerLifecycle: this.workerLifecycle, store: this.store,
      execdClient: this.execdClient, env: this.env, closeWorker: (actorId, reason) => this.closeWorker(actorId, reason),
    }));
    this.unsubscribeClientDisconnect = this.client.onDisconnect(() => {
      // Kernel disconnect recovery already reclaims all turns owned by the dropped connection.
      this.clearPendingReleaseRetries();
      this.spendReplay.clearTimer();
    });

    this.rejectUnconfiguredMockFallback = opts.rejectUnconfiguredMockFallback === true;
    this.providerResolver = createHostProviderResolver({
      explicitProvider: opts.provider, dbPath: this.dbPath, env, explicitEnvProvided,
    });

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
    return this.providerResolver.providerKind;
  }

  resolveProvider(effectiveModel: string, settings?: Record<string, unknown>): ModelProvider | undefined {
    return this.providerResolver.resolveProvider(effectiveModel, settings);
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
      this.spendReplay.scheduleSpendReplayIfNeeded(0);
    }
  }

  /**
   * Replays any pending durable unconfirmed-spend ledger entries against Kernel and atomically
   * compacts settled entries. Schedules a `.unref()` periodic retry if entries still remain.
   */
  async replayPendingUnconfirmedSpend(): Promise<ReplayUnconfirmedSpendResult | null> {
    return this.spendReplay.replayPendingUnconfirmedSpend();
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
    return closeHostWorker(
      {
        isClosed: () => this.closed, workerLifecycle: this.workerLifecycle, store: this.store,
        execdClient: this.execdClient, env: this.env,
        cancelDelegate: (id, r, o) => this.cancelDelegate(id, r, o),
      },
      actorId,
      reason,
    );
  }

  private async runPeriodicWorkerSweep(): Promise<void> {
    if (this.closed || this.idleSweepInFlight) return;
    this.idleSweepInFlight = true;
    try {
      await runHostPeriodicWorkerSweep({
        workerLifecycle: this.workerLifecycle, store: this.store, env: this.env,
        closeWorker: (actorId, reason) => this.closeWorker(actorId, reason),
        evictExitedWorker: (actorId) => this.evictExitedWorker(actorId),
      });
    } finally {
      this.idleSweepInFlight = false;
    }
  }

  async executeTurn(req: HostExecuteTurnInput): Promise<HostExecuteTurnResult> {
    return executeHostTurn(
      {
        dbPath: this.dbPath, tracesDir: this.tracesDir, socketPath: this.socketPath,
        workerId: this.workerId, mode: this.mode, policyFilePath: this.policyFilePath,
        policyStore: this.policyStore, store: this.store, client: this.client,
        sandbox: this.sandbox, execdClient: this.execdClient, runtimeRegistry: this.runtimeRegistry,
        workerLifecycle: this.workerLifecycle, env: this.env, eventPrefix: this.eventPrefix,
        rejectUnconfiguredMockFallback: this.rejectUnconfiguredMockFallback,
        executeTurnFn: this.executeTurnFn, onEngineHaltAlert: this.onEngineHaltAlert,
        spendReplayIntervalMs: this.spendReplayIntervalMs, worktreeLeaseTtlMs: this.worktreeLeaseTtlMs,
        worktreeLeaseHeartbeatMs: this.worktreeLeaseHeartbeatMs, localNodeId: this.localNodeId,
        unconfirmedSpendLedgerTarget: this.unconfirmedSpendLedgerTarget,
        activeToolExecutors: this.activeToolExecutors, emit: this.emit,
        isClosed: () => this.closed, ensureConnected: () => this.ensureConnected(),
        resolveProvider: (effectiveModel, settings) => this.resolveProvider(effectiveModel, settings),
        getBundledPiExecutor: () => this.getBundledPiExecutor(),
        closeWorker: (actorId, reason) => this.closeWorker(actorId, reason),
        evictExitedWorker: (actorId) => this.evictExitedWorker(actorId),
        cancelDelegate: (actorId, reason, opts) => this.cancelDelegate(actorId, reason, opts),
        enqueueUnconfirmedTurnRelease: (info) => this.enqueueUnconfirmedTurnRelease(info),
        scheduleSpendReplayIfNeeded: (delayMs) => this.spendReplay.scheduleSpendReplayIfNeeded(delayMs),
      },
      req,
    );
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

  async close(shutdownDeadline?: number): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeAbort.abort(createExecutorClosedError());
    this.clearPendingReleaseRetries();
    this.spendReplay.clearTimer();
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    this.unsubscribeRuntimeStateChange?.();
    this.unsubscribeRuntimeStateChange = undefined;
    this.unsubscribeClientNotify?.();
    this.unsubscribeClientNotify = undefined;
    this.unsubscribeClientDisconnect?.();
    this.unsubscribeClientDisconnect = undefined;
    await closeHostExecutorResources({
      workerLifecycle: this.workerLifecycle, activeToolExecutors: this.activeToolExecutors, shutdownDeadline,
      execdClient: this.execdClient, piExecd: this.piExecd, client: this.client, store: this.store,
    });
  }
}

export function createHostTurnExecutor(opts: HostTurnExecutorOptions): Promise<HostTurnExecutor> {
  return HostTurnExecutor.create(opts);
}
