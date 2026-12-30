import path from 'node:path';
import { TurnPhaseMetrics } from './turn-phases.ts';
import { performance } from 'node:perf_hooks';
import {
  EventLoopDelayTracker,
  KeyedLatencyTracker,
  PolicyStore,
  resolveModelFromPolicyAndEnv,
  resolvePolicyFilePath,
  type EventLoopDelaySnapshot,
  type KeyedLatencySnapshot,
} from '../../../platform/src/index.ts';
import { ReadOnlyStoreContext, SearchReadOnlyQueries } from '../../../store/src/index.ts';
import { recoverAutopilotInTx } from '../scheduler/autopilot.ts';
import { recoverLocalCommandGroups } from '../scheduler/local-command-groups.ts';
import { NodeCredentialStore } from '../scheduler/node-credentials.ts';
import { DEFAULT_LOCAL_NODE_ID, NodeRegistry } from '../scheduler/node-registry.ts';
import {
  RUNNER_CAPACITY_META_KEY,
  type PersistedRunnerCapacity,
  type PersistedRunnerCapacityEntry,
} from '../scheduler/capacity-snapshot.ts';
import { TimerScheduler, type TimerSchedulerMetrics } from '../scheduler/timers.ts';
import { recoverInterruptedActorsInTx, type TurnRecoveryResult } from '../scheduler/turn-recovery.ts';
import { TurnScheduler, type TurnSchedulerMetrics } from '../scheduler/turn-scheduler.ts';
import { runCasGcAsync, type CasGcStats } from '../store/cas.ts';
import {
  ContextEmbeddingBackgroundIndexer,
  type ContextEmbeddingBackgroundIndexerOptions,
  type ContextEmbeddingBatchIndexResult,
  type ContextEmbeddingIndexerMetrics,
} from '../store/context-embeddings-indexer.ts';
import type { KernelDb } from '../store/db.ts';
import {
  GroupCommitQueue,
  SpendLedgerMap,
  type GroupCommitMetrics,
  type GroupCommitTx,
} from '../store/group-commit.ts';
import { reconcileWorkspaceStaging } from '../store/workspace-staging.ts';
import { WalCheckpointer, type WalCheckpointStats } from '../store/wal-checkpointer.ts';
import {
  BoundaryInflightTracker,
  DISCONNECT_RECOVERY_BASE_RETRY_MS,
  DISCONNECT_RECOVERY_MAX_RETRY_MS,
} from './boundary-inflight-tracker.ts';
import { execActorUpsert, execHoldAffectedAndNotifyMaster } from './handlers/actors.ts';
import { applyWorkerDelivery } from './handlers/context-inbox.ts';
import { execInboxPost } from './handlers/context.ts';
import { DEFAULT_TRACE_RETENTION_MS, type KernelHandlerContext } from './handlers/handler-context.ts';
import { reconcileHistoryDeleteStaging } from './handlers/history.ts';
import { closeSystemDiagnosticsWorkerDb } from './handlers/system-diagnostics.ts';
import { clearStaleUpdateDrainOnStartup } from './handlers/turns.ts';
import {
  dispatchKernelRequest,
  readCommittedSyncActionsSince,
  unregisterWakeupSubscriberConn,
  type KernelSyncActionEvent,
  type RpcDispatcherDeps,
} from './rpc-dispatcher.ts';
import { prepareKernelStatements, type KernelStatements } from './statements.ts';
import { KernelClient, KernelTransport } from './transport.ts';
import type { KernelRequest, LiveEvent, NodeRegistrySummary } from './types.ts';

export { KernelClient, type KernelSyncActionEvent };

export const DEFAULT_CAS_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface CasGcMetrics {
  runs: number;
  errors: number;
  lastRunAt: number | null;
  lastStats: CasGcStats | null;
}

export interface KernelServerOptions {
  socketPath: string;
  socketMode?: number;
  authToken?: string | null;
  tracesDir?: string;
  toolRetentionDays?: number;
  groupCommitMs?: number;
  groupCommitMaxBatch?: number;
  walCheckpointIntervalMs?: number;
  walTruncateThresholdBytes?: number;
  walTruncateThresholdFrames?: number;
  walIdleTicksForTruncate?: number;
  idleSweepIntervalMs?: number;
  disableTimers?: boolean;
  casGcIntervalMs?: number;
  execdSockPath?: string | null;
  execdAuthToken?: string;
  hasActiveBackgroundTasks?: (actorId: string) => Promise<boolean> | boolean;
  execdBgActiveTimeoutMs?: number;
  rootTokenSecret?: string | null;
  policyFilePath?: string;
  policyPath?: string;
  dataDir?: string;
  uploadsDir?: string;
  attachmentsDir?: string;
  env?: NodeJS.ProcessEnv;
  logStream?: { write: (chunk: string) => unknown };
  errorLogStream?: { write: (chunk: string) => unknown };
  nodeReapIntervalMs?: number;
  defaultTurnLeaseTtlMs?: number;
  maxTurnLeaseTtlMs?: number;
  remoteNoProgressLeaseCapMs?: number;
  maxFrameBytes?: number;
  embeddingIndexer?: ContextEmbeddingBackgroundIndexerOptions;
}

export interface KernelServerMetrics {
  turnPhases?: ReturnType<TurnPhaseMetrics['snapshot']>;
  writeLock?: ReturnType<KernelDb['writeLockMetrics']>;
  requestsHandled: number;
  boundaryCommits: number;
  budgetReserves: number;
  budgetReleases: number;
  activeConnections: number;
  activeReservations: number;
  latestSyncSeq: number;
  processCpuMs: number;
  groupCommit: GroupCommitMetrics;
  walCheckpoint: WalCheckpointStats;
  casGc: CasGcMetrics;
  embeddingIndexer: ContextEmbeddingIndexerMetrics;
  scheduler: TurnSchedulerMetrics;
  timers: TimerSchedulerMetrics;
  nodes: NodeRegistrySummary;
  backgroundErrorCounts: Record<string, number>;
  rpcLatency: KeyedLatencySnapshot;
  eventLoopDelay: EventLoopDelaySnapshot;
}

export class KernelServer {
  readonly db: KernelDb;
  readonly ledger: SpendLedgerMap;
  readonly nodeRegistry: NodeRegistry;
  readonly nodeCredentials: NodeCredentialStore;
  readonly scheduler: TurnScheduler;
  readonly timers: TimerScheduler;
  readonly policyStore: PolicyStore;
  readonly queue: GroupCommitQueue;
  readonly checkpointer: WalCheckpointer;
  readonly embeddingIndexer: ContextEmbeddingBackgroundIndexer;
  readonly rpcLatency = new KeyedLatencyTracker();
  readonly eventLoopDelay = new EventLoopDelayTracker();
  readonly socketPath: string;
  readonly socketMode: number;
  readonly tracesDir: string | null;

  private readonly stmts: KernelStatements;
  private readonly transport: KernelTransport;
  private readonly ctx: KernelHandlerContext;
  private readonly inflightTracker: BoundaryInflightTracker;
  private readonly rpcDeps: RpcDispatcherDeps;
  private readonly execdSockPath: string | null;
  private readonly execdAuthToken: string | undefined;
  private readonly casGcIntervalMs: number;
  private readonly disableTimers: boolean;
  private readonly explicitEmbeddingTimer: boolean;
  private casGcTimer: NodeJS.Timeout | null = null;
  private casGcInFlight = false;
  private casGcPromise: Promise<void> | null = null;
  private casGcRuns = 0;
  private casGcErrors = 0;
  private casGcLastRunAt: number | null = null;
  private casGcLastStats: CasGcStats | null = null;

  private started = false;
  private closed = false;
  private startPromise: Promise<void> | null = null;
  private startupGate: Promise<void> | null = null;
  private boundaryCommits = 0;
  private budgetReserves = 0;
  private budgetReleases = 0;
  private readonly errorLogStream: { write: (chunk: string) => unknown };
  private readonly backgroundErrorCounts = new Map<string, number>();
  private readonly syncActionListeners = new Set<(actions: readonly KernelSyncActionEvent[]) => void>();
  private readonly inflightDreamPrecomputes = new Set<Promise<void>>();
  private readonly runnerConnections = new Map<string, PersistedRunnerCapacityEntry>();
  // Tracks active local-node worktree leases owned by each UDS connection (`conn:...`) so
  // disconnecting/crashing local Runners release their leases immediately instead of waiting for TTL.
  private readonly localWorktreeLeasesByConn = new Map<string, Map<string, number>>();
  private readonly localWorktreeLeaseOwner = new Map<string, { connId: string; leaseEpoch: number }>();
  private readonly pendingDisconnectedRunnerConns = new Set<string>();
  private runnerDisconnectRetryTimer: NodeJS.Timeout | null = null;
  private runnerDisconnectCleanupInFlight = false;
  private runnerDisconnectRetryAttempt = 0;
  private lastNotifiedSyncSeq = 0;

  constructor(db: KernelDb, opts: KernelServerOptions) {
    this.db = db;
    this.socketPath = opts.socketPath;
    this.socketMode = opts.socketMode ?? 0o660;
    this.tracesDir = opts.tracesDir ?? null;
    this.casGcIntervalMs = opts.casGcIntervalMs ?? DEFAULT_CAS_GC_INTERVAL_MS;
    const runtimeEnv = opts.env ?? process.env;
    const rawExecdSock = opts.execdSockPath !== undefined ? opts.execdSockPath : runtimeEnv.LEAF_EXECD_SOCK;
    this.execdSockPath =
      typeof rawExecdSock === 'string' && rawExecdSock.trim().length > 0 ? rawExecdSock.trim() : null;
    this.execdAuthToken = (opts.execdAuthToken ?? runtimeEnv.LEAF_EXECD_AUTH_TOKEN)?.trim() || undefined;
    const logStream = opts.logStream ?? process.stdout;
    this.errorLogStream = opts.errorLogStream ?? process.stderr;
    const rootTokenSecret =
      opts.rootTokenSecret !== undefined
        ? opts.rootTokenSecret
        : (runtimeEnv.LEAF_ROOT_TOKEN_SECRET?.trim() || null);

    this.stmts = prepareKernelStatements(db);
    this.ledger = new SpendLedgerMap();
    this.ledger.hydrateFromDb(db);
    this.queue = new GroupCommitQueue(db, {
      windowMs: opts.groupCommitMs ?? 2,
      maxBatchSize: opts.groupCommitMaxBatch ?? 32,
    });
    this.nodeRegistry = new NodeRegistry(db, {
      ...(opts.nodeReapIntervalMs !== undefined ? { reapIntervalMs: opts.nodeReapIntervalMs } : {}),
      enqueueWrite: (fn) => this.queue.enqueue(() => fn()),
      onReapError: (source, err) => this.recordBackgroundError(source, err),
    });
    this.nodeCredentials = new NodeCredentialStore(db);
    const policyFilePath = resolvePolicyFilePath({
      policyFilePath: opts.policyFilePath ?? opts.policyPath,
      dataDir: opts.dataDir,
      dbPath: db.dbPath,
      env: runtimeEnv,
    });
    this.policyStore = new PolicyStore({ policyFilePath, env: runtimeEnv });
    this.disableTimers = opts.disableTimers === true;
    this.explicitEmbeddingTimer =
      opts.embeddingIndexer?.intervalMs !== undefined && opts.embeddingIndexer.intervalMs > 0;
    this.embeddingIndexer = new ContextEmbeddingBackgroundIndexer({
      dbPath: db.dbPath,
      writerDb: db.raw,
      enqueueWrite: (fn) => this.queue.enqueue((kdb) => fn(kdb.raw)),
      onError: (err) => this.recordBackgroundError('context_embedding_indexer', err),
      options: {
        ...opts.embeddingIndexer,
        env: opts.embeddingIndexer?.env ?? runtimeEnv,
      },
    });
    const dataDir = opts.dataDir
      ? path.resolve(opts.dataDir)
      : db.dbPath && !db.dbPath.startsWith(':') && !db.dbPath.startsWith('file:')
        ? path.dirname(path.resolve(db.dbPath))
        : null;

    this.scheduler = new TurnScheduler(db, this.ledger, {
      env: runtimeEnv,
      logStream,
      ...(opts.defaultTurnLeaseTtlMs !== undefined ? { defaultTurnLeaseTtlMs: opts.defaultTurnLeaseTtlMs } : {}),
      ...(opts.maxTurnLeaseTtlMs !== undefined ? { maxTurnLeaseTtlMs: opts.maxTurnLeaseTtlMs } : {}),
      ...(opts.remoteNoProgressLeaseCapMs !== undefined ? { remoteNoProgressLeaseCapMs: opts.remoteNoProgressLeaseCapMs } : {}),
      onTurnLeaseExpired: (expiredTurns, now) => {
        if (this.closed || !this.inflightTracker) return;
        this.inflightTracker.handleExpiredTurnLeases(expiredTurns, now);
      },
      resolveModel: (rawModel) =>
        resolveModelFromPolicyAndEnv(rawModel, this.policyStore.getSnapshot().policy, runtimeEnv) || null,
      getPolicy: () => this.policyStore.getSnapshot().policy,
      onProviderCircuitRecovered: (event) => {
        if (this.closed) return;
        void this.queue
          .enqueue((_db, tx) => {
            execHoldAffectedAndNotifyMaster(
              this.ctx,
              {
                affectedActorIds: event.affectedActors,
                rootActorId: event.rootActorId,
                ...(event.provider && event.provider !== 'default'
                  ? { dedupSuffix: event.provider, provider: event.provider }
                  : {}),
                circuitState: event.circuitState,
                reason: event.reason,
                recoveryGen: event.recoveryGen,
              },
              event.recoveredAt,
              tx,
            );
          })
          .catch((err) =>
            this.recordBackgroundError('provider_circuit_recovered', err, {
              provider: event.provider,
              reason: event.reason,
            }),
          );
      },
    });

    const parseOptionalNonNegInt = (raw: string | undefined): number | undefined => {
      if (raw === undefined || raw.trim() === '') return undefined;
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
    };
    const resolvedRetentionDays =
      opts.toolRetentionDays ?? parseOptionalNonNegInt(runtimeEnv.LEAF_TOOL_RETENTION_DAYS);
    const traceRetentionMs =
      resolvedRetentionDays !== undefined && Number.isFinite(resolvedRetentionDays) && resolvedRetentionDays >= 0
        ? resolvedRetentionDays * 24 * 60 * 60 * 1000
        : DEFAULT_TRACE_RETENTION_MS;

    this.checkpointer = new WalCheckpointer(db.dbPath, {
      intervalMs: opts.walCheckpointIntervalMs ?? 1000,
      truncateThresholdBytes:
        opts.walTruncateThresholdBytes ?? parseOptionalNonNegInt(runtimeEnv.LEAF_WAL_TRUNCATE_BYTES),
      truncateThresholdFrames:
        opts.walTruncateThresholdFrames ?? parseOptionalNonNegInt(runtimeEnv.LEAF_WAL_TRUNCATE_FRAMES),
      idleTicksForTruncate:
        opts.walIdleTicksForTruncate ?? parseOptionalNonNegInt(runtimeEnv.LEAF_WAL_IDLE_TICKS),
      onError: (err) => this.recordBackgroundError('wal_checkpointer', err),
    });

    const rawAuthToken = opts.authToken !== undefined ? opts.authToken : runtimeEnv.LEAF_KERNEL_AUTH_TOKEN;
    const kernelAuthToken =
      typeof rawAuthToken === 'string' && rawAuthToken.trim().length > 0 ? rawAuthToken.trim() : undefined;
    const transportOptions =
      opts.maxFrameBytes !== undefined || kernelAuthToken !== undefined
        ? {
            ...(opts.maxFrameBytes !== undefined ? { maxFrameBytes: opts.maxFrameBytes } : {}),
            ...(kernelAuthToken !== undefined ? { authToken: kernelAuthToken } : {}),
          }
        : undefined;
    this.transport = new KernelTransport(
      this.socketPath,
      this.socketMode,
      {
        handleRequest: (req, connId) => this.handleRequest(req, connId),
        onConnectionClosed: (connId) => {
          unregisterWakeupSubscriberConn(this.scheduler, connId);
          this.markConnForRunnerDisconnectCleanup(connId);
          this.inflightTracker.handleConnectionClosed(connId);
          this.handleRunnerConnectionClosed(connId);
        },
      },
      runtimeEnv.LEAF_MODE === 'local' ? 'local' : 'server',
      transportOptions,
    );

    this.timers = new TimerScheduler(
      db,
      this.scheduler,
      {
        enqueueWrite: (fn) => this.queue.enqueue((_db, tx) => fn(tx)),
        onWorkerDelivery: (...args) => applyWorkerDelivery(this.ctx, ...args),
        postInboxInTx: (msg, now, tx, reason) => execInboxPost(this.ctx, msg, now, tx, reason),
      },
      {
        idleSweepIntervalMs: opts.idleSweepIntervalMs,
        tracesDir: this.tracesDir,
        traceRetentionMs,
        execdSockPath: this.execdSockPath,
        execdAuthToken: this.execdAuthToken,
        ...(opts.hasActiveBackgroundTasks ? { hasActiveBackgroundTasks: opts.hasActiveBackgroundTasks } : {}),
        ...(opts.execdBgActiveTimeoutMs !== undefined
          ? { execdBgActiveTimeoutMs: opts.execdBgActiveTimeoutMs }
          : {}),
        env: opts.env,
        logStream,
        errorLogStream: this.errorLogStream,
        onBackgroundError: (source) => {
          this.backgroundErrorCounts.set(source, (this.backgroundErrorCounts.get(source) ?? 0) + 1);
        },
      },
    );

    const readOnlyStore = new ReadOnlyStoreContext({
      dbPath: db.dbPath,
      tracesDir: this.tracesDir ?? path.join(path.dirname(db.dbPath), 'traces'),
      db: db.raw,
    });
    this.ctx = {
      turnPhases: new TurnPhaseMetrics(id => this.stmts.stmtSelectActorById.get(id)?.model),
      db: this.db, stmts: this.stmts, ledger: this.ledger, scheduler: this.scheduler,
      nodeRegistry: this.nodeRegistry, nodeCredentials: this.nodeCredentials, timers: this.timers,
      policyStore: this.policyStore, dataDir, tracesDir: this.tracesDir, vaultDir: null, traceRetentionMs,
      uploadsDir: opts.uploadsDir ?? runtimeEnv.LEAF_UPLOADS_DIR,
      attachmentsDir: opts.attachmentsDir ?? runtimeEnv.LEAF_ATTACHMENTS_DIR,
      rootTokenSecret, runtimeEnv, logStream,
      readOnlyStore,
      searchQueries: new SearchReadOnlyQueries(readOnlyStore),
      sendNotifyToConn: (connId, notify) => this.transport.sendNotifyToConn(connId, notify),
      broadcastLive: (event) => this.transport.broadcastLive(event),
    };

    this.inflightTracker = new BoundaryInflightTracker({
      ctx: this.ctx, stmts: this.stmts, queue: this.queue, ledger: this.ledger,
      scheduler: this.scheduler, transport: this.transport, isClosed: () => this.closed,
      onBoundaryCommitEnqueued: () => { this.boundaryCommits += 1; },
      onBackgroundError: (source, err, extra) => this.recordBackgroundError(source, err, extra),
      reconcileDisconnectedConnInTx: (connId, now, tx) => {
        this.reconcileDisconnectedRunnersInTx(now, tx, connId);
      },
    });

    this.rpcDeps = {
      db: this.db, ctx: this.ctx, queue: this.queue, ledger: this.ledger, scheduler: this.scheduler,
      timers: this.timers, nodeRegistry: this.nodeRegistry, transport: this.transport,
      rpcLatency: this.rpcLatency, eventLoopDelay: this.eventLoopDelay,
      execdSockPath: this.execdSockPath, execdAuthToken: this.execdAuthToken,
      getMetrics: () => this.getMetrics(),
      getBackgroundErrorCounts: () => this.getBackgroundErrorCounts(),
      syncActorRunningStatus: (actorId, next, now, tx) => this.syncActorRunningStatus(actorId, next, now, tx),
      enqueueBoundaryCommit: (boundary, connId) => this.inflightTracker.enqueueBoundaryCommit(boundary, connId),
      hasPendingBoundaryCommitForActor: (connId, actorId) =>
        this.inflightTracker.hasPendingCommitForActor(connId, actorId),
      getPendingCommitReservationIds: () => this.inflightTracker.getPendingCommitReservationIds(),
      onBudgetReserve: () => { this.budgetReserves += 1; },
      onBudgetRelease: () => { this.budgetReleases += 1; },
      registerRunnerHello: (connId, runnerId, maxConcurrency) =>
        this.registerRunnerHello(connId, runnerId, maxConcurrency),
      isClosed: () => this.closed,
      trackDreamPrecompute: <T>(promise: Promise<T>): Promise<T> => {
        const settled = promise.then(
          () => undefined,
          () => undefined,
        );
        this.inflightDreamPrecomputes.add(settled);
        void settled.finally(() => {
          this.inflightDreamPrecomputes.delete(settled);
        });
        return promise;
      },
    };
  }

  onLocalLive(listener: (event: LiveEvent) => void): () => void {
    return this.transport.onLocalLive(listener);
  }

  onSyncActions(listener: (actions: readonly KernelSyncActionEvent[]) => void): () => void {
    if (this.closed) return () => {};
    if (this.syncActionListeners.size === 0) this.lastNotifiedSyncSeq = this.db.getLatestSyncSeq();
    this.syncActionListeners.add(listener);
    return () => { this.syncActionListeners.delete(listener); };
  }

  private flushSyncActionNotifications(): void {
    if (this.closed || this.syncActionListeners.size === 0) return;
    try {
      const latestSeq = this.db.getLatestSyncSeq();
      if (latestSeq <= this.lastNotifiedSyncSeq) return;
      const events = readCommittedSyncActionsSince(this.db, this.lastNotifiedSyncSeq, latestSeq);
      this.lastNotifiedSyncSeq = latestSeq;
      if (events.length === 0) return;
      for (const listener of this.syncActionListeners) {
        try { listener(events); } catch { /* Never crash kernel on listener callback error */ }
      }
    } catch { /* Ignore notification read error if DB is closing */ }
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.closed) {
      const err = new Error('Kernel server is closed') as Error & { code: string };
      err.code = 'KERNEL_CLOSED';
      throw err;
    }
    let releaseStartupGate!: () => void;
    this.startupGate = new Promise<void>((resolve) => {
      releaseStartupGate = resolve;
    });
    let startTask: Promise<void> | undefined;
    startTask = (async () => {
      let transportStarted = false;
      try {
        // Acquire exclusive UDS bind BEFORE touching state.db:
        // a competing KernelServer hitting EADDRINUSE must exit with zero writes to the live DB.
        // Note: `openKernelDb()` itself still opens/migrates schema prior to `KernelServer.start()`;
        // exclusive UDS ownership protects active turns/actors from startup recovery corruption.
        // Any incoming RPCs arriving while startup recovery runs wait on `this.startupGate`.
        await this.transport.start();
        transportStarted = true;
        if (!this.closed) await recoverLocalCommandGroups(this.db);
        if (this.closed) {
          const err = new Error('Kernel server closed during start') as Error & { code: string };
          err.code = 'KERNEL_CLOSED';
          throw err;
        }

        // Reconcile any orphaned history.delete `.delete-*` staging directories
        // against committed SQLite state before serving RPCs.
        try {
          const historyReconcile = reconcileHistoryDeleteStaging(this.db, {
            uploadsDir: this.ctx.uploadsDir,
            attachmentsDir: this.ctx.attachmentsDir,
          });
          for (const errMsg of historyReconcile.errors) {
            this.recordBackgroundError('history_delete_staging_reconcile', new Error(errMsg));
          }
        } catch (err) {
          this.recordBackgroundError('history_delete_staging_reconcile', err);
        }

        try {
          for (const message of reconcileWorkspaceStaging(this.db, 'restore')) {
            this.recordBackgroundError('workspace_restore_reconcile', new Error(message));
          }
        } catch (err) {
          this.recordBackgroundError('workspace_restore_reconcile', err);
        }

        const now = Date.now();
        const staleRunning = this.db.raw
          .prepare(
            `SELECT id, name, kind, parent_id AS parentId
             FROM actors
             WHERE kind IN ('root', 'worker')
               AND (
                 status = 'running'
                 OR id IN (SELECT DISTINCT actor_id FROM turn_attempts WHERE status = 'running')
               )`,
          )
          .all() as Array<{ id: string; name: string; kind: string; parentId: string | null }>;
        let startupRecovery: TurnRecoveryResult = { resumedActorIds: [], exhaustedActorIds: [] };
        const startupCommitHooks: Array<() => void> = [];
        const startupTx: GroupCommitTx = {
          onCommit: (hook) => { startupCommitHooks.push(hook); },
        };
        this.clearRunnerDisconnectRetryTimer();
        this.runnerDisconnectRetryAttempt = 0;
        this.pendingDisconnectedRunnerConns.clear();
        this.runnerConnections.clear();
        this.localWorktreeLeasesByConn.clear();
        this.localWorktreeLeaseOwner.clear();
        this.db.inTransaction(() => {
          // updateDraining is owned by the updater process. No updater survives
          // a fresh Kernel lifecycle, so clear an orphaned durable latch while
          // preserving independent panic/node-paused holds.
          clearStaleUpdateDrainOnStartup(this.db, now);
          this.db.raw
            .prepare(`DELETE FROM kernel_meta WHERE key = ?`)
            .run(RUNNER_CAPACITY_META_KEY);
          // No local runner connection survives a restart. Clear its leases before
          // recovered workers compete for the same paths, even before turn.acquire.
          const local = this.nodeRegistry.listWorktreeLeases({ nodeId: DEFAULT_LOCAL_NODE_ID, activeOnly: true });
          this.releaseLocalWorktreeLeasesInTx(local.leases, now, startupTx);
          // Upgrades and offline expiry must not replay old automatic nudges
          // when the timer scheduler rehydrates the undrained inbox.
          recoverAutopilotInTx(this.db.raw, now);
          if (staleRunning.length > 0) {
            startupRecovery = recoverInterruptedActorsInTx(this.ctx, staleRunning, 'kernel_restart', now, startupTx);
          }
          // Sweep any remaining orphaned running attempts (e.g. for deleted or command actors)
          // so zero orphaned 'running' rows ever survive kernel startup.
          this.db.raw
            .prepare(
              `UPDATE turn_attempts
               SET status = 'interrupted',
                   failure_reason = COALESCE(failure_reason, 'kernel_restart_orphan_sweep'),
                   recovery_source = COALESCE(recovery_source, 'kernel_restart'),
                   settled_at = ?,
                   updated_at = ?
               WHERE status = 'running'`,
            )
            .run(now, now);
          this.db.raw
            .prepare(
              `UPDATE turn_attempt_inbox
               SET status = 'interrupted', updated_at = ?
               WHERE status = 'running'`,
            )
            .run(now);
        });

        if (this.closed) {
          const err = new Error('Kernel server closed during start') as Error & { code: string };
          err.code = 'KERNEL_CLOSED';
          throw err;
        }

        this.started = true;
        this.closed = false;
        this.checkpointer.start();
        this.nodeRegistry.start();
        if (!this.disableTimers) {
          this.timers.start();
        }
        this.eventLoopDelay.start();
        this.startCasGcTimer();
        if (!this.disableTimers || this.explicitEmbeddingTimer) {
          this.embeddingIndexer.start();
        }
        for (const hook of startupCommitHooks) {
          try {
            hook();
          } catch (err) {
            this.recordBackgroundError('startup_recovery_hook', err);
          }
        }
        for (const actorId of startupRecovery.resumedActorIds) {
          this.scheduler.notifyExternalWakeup(actorId, {
            reason: 'disconnect_recovery',
            now,
            requirePendingInbox: true,
          });
        }
      } catch (err) {
        if (transportStarted) {
          await this.transport.closeServer().catch(() => {});
        }
        throw err;
      } finally {
        if (this.startPromise === startTask) {
          this.startPromise = null;
        }
        this.startupGate = null;
        releaseStartupGate();
      }
    })();

    this.startPromise = startTask;
    return startTask;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.started = false;
    this.clearRunnerDisconnectRetryTimer();
    this.runnerDisconnectRetryAttempt = 0;
    this.pendingDisconnectedRunnerConns.clear();
    this.runnerConnections.clear();
    this.localWorktreeLeasesByConn.clear();
    this.localWorktreeLeaseOwner.clear();
    await this.transport.closeServer();
    if (this.startPromise) {
      await this.startPromise.catch(() => {});
    }
    this.inflightTracker.close();
    this.syncActionListeners.clear();
    this.eventLoopDelay.stop();
    this.stopCasGcTimer();
    if (this.casGcPromise) await this.casGcPromise;
    await this.embeddingIndexer.close();
    this.timers.close();
    this.nodeRegistry.close();
    await this.queue.close();
    await closeSystemDiagnosticsWorkerDb(this.db.dbPath).catch(() => {});
    if (this.inflightDreamPrecomputes.size > 0) {
      await Promise.allSettled([...this.inflightDreamPrecomputes]);
    }
    await this.checkpointer.stop();
    this.scheduler.close();
    this.transport.unlinkSocket();
  }

  triggerEmbeddingIndex(): Promise<ContextEmbeddingBatchIndexResult | null> {
    if (this.closed) return Promise.resolve(null);
    return this.embeddingIndexer.trigger();
  }

  // Hello and disconnect can share a batch. Make their changes visible to later
  // operations, but undo them in reverse order before group-commit replays the batch.
  private pruneRunnerConnectionsInTx(connId: string, tx: GroupCommitTx, runnerId?: string): boolean {
    const before = this.runnerConnections.size;
    for (const [id, entry] of this.runnerConnections) {
      const stale =
        this.pendingDisconnectedRunnerConns.has(id) ||
        (id.startsWith('conn:') && !this.transport.hasConnection(id));
      if (id === connId || entry.runnerId === runnerId || stale) {
        this.runnerConnections.delete(id);
        tx.onRollback?.(() => { this.runnerConnections.set(id, entry); });
      }
    }
    return this.runnerConnections.size !== before;
  }

  private persistRunnerCapacityInTx(now: number): PersistedRunnerCapacity {
    const runners = [...this.runnerConnections.values()].sort((a, b) => a.runnerId.localeCompare(b.runnerId));
    // `runnerMaxConcurrency` is a workspace-wide limit.  Each leaf-runner
    // advertises the same policy value, so summing the registrations would
    // multiply the configured capacity by the number of runner processes.
    // Prefer the live policy value. When no workspace policy exists yet, keep
    // the legacy aggregate advertisement for compatibility with standalone
    // Kernel users that deliberately provision independent runner capacity.
    const policyLimit = this.policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency;
    // TurnScheduler resolves the same workspace cap with settings.json as a
    // fallback. Use that value for runner.hello too, otherwise a settings-only
    // maxConcurrent would be replaced by the sum of every runner registration.
    const workspaceLimit = this.scheduler.getWorkspaceMaxConcurrency();
    const registeredLimit = runners.reduce((sum, runner) => sum + runner.maxConcurrency, 0);
    const totalMaxConcurrency =
      typeof policyLimit === 'number' && Number.isFinite(policyLimit) && policyLimit > 0
        ? Math.floor(policyLimit)
        : workspaceLimit !== null
          ? workspaceLimit
        : registeredLimit;
    const payload: PersistedRunnerCapacity = {
      totalMaxConcurrency,
      runnerCount: runners.length,
      runners,
    };
    this.db.raw
      .prepare(
        `INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
      )
      .run(RUNNER_CAPACITY_META_KEY, JSON.stringify(payload), now);
    return payload;
  }

  private registerRunnerHello(
    connId: string,
    runnerId: string,
    maxConcurrency: number,
  ): Promise<{ ok: boolean; reason?: string; totalMaxConcurrency?: number; runnerCount?: number }> {
    this.scheduler.refreshRuntimeSettingsCache();
    return this.queue.enqueue((_db, tx) => {
      if (connId.startsWith('conn:') && !this.transport.hasConnection(connId)) {
        return { ok: false, reason: 'connection_closed' };
      }
      const now = Date.now();
      if (this.pendingDisconnectedRunnerConns.delete(connId)) {
        tx.onRollback?.(() => { this.pendingDisconnectedRunnerConns.add(connId); });
      }
      this.pruneRunnerConnectionsInTx(connId, tx, runnerId);
      this.runnerConnections.set(connId, { runnerId, maxConcurrency, updatedAt: now });
      tx.onRollback?.(() => { this.runnerConnections.delete(connId); });
      const snap = this.persistRunnerCapacityInTx(now);
      return {
        ok: true,
        totalMaxConcurrency: snap.totalMaxConcurrency,
        runnerCount: snap.runnerCount,
      };
    });
  }

  private trackLocalWorktreeLease(connId: string, leaseId: string, leaseEpoch: number): void {
    const prev = this.localWorktreeLeaseOwner.get(leaseId);
    if (prev && prev.connId !== connId) {
      const prevLeases = this.localWorktreeLeasesByConn.get(prev.connId);
      if (prevLeases) {
        prevLeases.delete(leaseId);
        if (prevLeases.size === 0) this.localWorktreeLeasesByConn.delete(prev.connId);
      }
    }
    this.localWorktreeLeaseOwner.set(leaseId, { connId, leaseEpoch });
    let connLeases = this.localWorktreeLeasesByConn.get(connId);
    if (!connLeases) {
      connLeases = new Map<string, number>();
      this.localWorktreeLeasesByConn.set(connId, connLeases);
    }
    connLeases.set(leaseId, leaseEpoch);
  }

  private untrackLocalWorktreeLease(leaseId: string, leaseEpoch?: number, expectedConnId?: string): boolean {
    const prev = this.localWorktreeLeaseOwner.get(leaseId);
    if (!prev) return false;
    if (expectedConnId !== undefined && prev.connId !== expectedConnId) return false;
    if (leaseEpoch !== undefined && prev.leaseEpoch !== leaseEpoch) return false;
    this.localWorktreeLeaseOwner.delete(leaseId);
    const connLeases = this.localWorktreeLeasesByConn.get(prev.connId);
    if (connLeases) {
      connLeases.delete(leaseId);
      if (connLeases.size === 0) this.localWorktreeLeasesByConn.delete(prev.connId);
    }
    return true;
  }

  private releaseLocalWorktreeLeasesInTx(
    leases: readonly { leaseId: string; leaseEpoch: number }[],
    now: number,
    tx?: GroupCommitTx,
  ): string[] {
    let anyReleased = false;
    const releasedActorIds = new Set<string>();
    for (const { leaseId, leaseEpoch } of leases) {
      const res = this.nodeRegistry.releaseWorktreeLease({ leaseId, leaseEpoch }, now, tx);
      if (res.ok && res.released) {
        anyReleased = true;
        if (res.lease?.actorId) releasedActorIds.add(res.lease.actorId);
      }
    }
    if (anyReleased) {
      if (tx) {
        tx.onCommit(() => this.flushSyncActionNotifications());
      } else {
        this.flushSyncActionNotifications();
      }
    }
    return [...releasedActorIds];
  }

  get authRequired(): boolean {
    return this.transport.authRequired;
  }

  private clearRunnerDisconnectRetryTimer(): void {
    if (this.runnerDisconnectRetryTimer) {
      clearTimeout(this.runnerDisconnectRetryTimer);
      this.runnerDisconnectRetryTimer = null;
    }
  }

  private hasPendingRunnerDisconnectCleanup(): boolean {
    if (this.pendingDisconnectedRunnerConns.size > 0) return true;
    for (const id of this.runnerConnections.keys()) {
      if (id.startsWith('conn:') && !this.transport.hasConnection(id)) return true;
    }
    for (const id of this.localWorktreeLeasesByConn.keys()) {
      if (id.startsWith('conn:') && !this.transport.hasConnection(id)) return true;
    }
    return false;
  }

  private markConnForRunnerDisconnectCleanup(connId: string): boolean {
    if (!this.closed && (this.runnerConnections.has(connId) || this.localWorktreeLeasesByConn.has(connId))) {
      this.pendingDisconnectedRunnerConns.add(connId);
    }
    return this.hasPendingRunnerDisconnectCleanup();
  }

  private reconcileDisconnectedRunnersInTx(now: number, tx: GroupCommitTx, targetConnId?: string): void {
    const disconnectedIds = new Set<string>(this.pendingDisconnectedRunnerConns);
    if (targetConnId && (!targetConnId.startsWith('conn:') || !this.transport.hasConnection(targetConnId))) {
      disconnectedIds.add(targetConnId);
    }
    for (const id of [...this.pendingDisconnectedRunnerConns]) {
      this.pendingDisconnectedRunnerConns.delete(id);
      tx.onRollback?.(() => {
        this.pendingDisconnectedRunnerConns.add(id);
      });
    }

    let prunedCapacity = false;
    for (const [id, entry] of [...this.runnerConnections]) {
      const stale = disconnectedIds.has(id) || (id.startsWith('conn:') && !this.transport.hasConnection(id));
      if (stale) {
        this.runnerConnections.delete(id);
        tx.onRollback?.(() => {
          this.runnerConnections.set(id, entry);
        });
        prunedCapacity = true;
      }
    }
    if (prunedCapacity) {
      this.persistRunnerCapacityInTx(now);
    }

    const leasesToRelease: Array<{ leaseId: string; leaseEpoch: number }> = [];
    for (const [id, leases] of [...this.localWorktreeLeasesByConn]) {
      const stale = disconnectedIds.has(id) || (id.startsWith('conn:') && !this.transport.hasConnection(id));
      if (!stale) continue;
      for (const [leaseId, leaseEpoch] of [...leases]) {
        if (this.untrackLocalWorktreeLease(leaseId, leaseEpoch, id)) {
          tx.onRollback?.(() => {
            if (!this.localWorktreeLeaseOwner.has(leaseId)) {
              this.trackLocalWorktreeLease(id, leaseId, leaseEpoch);
            }
          });
        }
        leasesToRelease.push({ leaseId, leaseEpoch });
      }
    }

    const releasedActorIds =
      leasesToRelease.length > 0 ? this.releaseLocalWorktreeLeasesInTx(leasesToRelease, now, tx) : [];

    tx.onCommit(() => {
      if (!this.hasPendingRunnerDisconnectCleanup()) {
        this.runnerDisconnectRetryAttempt = 0;
        this.clearRunnerDisconnectRetryTimer();
      }
      for (const actorId of releasedActorIds) {
        try {
          this.scheduler.notifyExternalWakeup(actorId, {
            reason: 'disconnect_recovery',
            now,
            requirePendingInbox: true,
          });
        } catch (err) {
          this.recordBackgroundError('runner_disconnect_lease_wakeup_notify', err, {
            actorId,
          });
        }
      }
    });
  }

  private trackWorktreeLeaseRpcResult(req: KernelRequest, res: unknown, connId: string): void {
    if (req.op === 'worktree_lease.acquire') {
      const acq = res as {
        ok?: boolean;
        lease?: { leaseId?: string; leaseEpoch?: number; nodeId?: string };
      } | null;
      if (
        !this.closed &&
        acq?.ok === true &&
        acq.lease &&
        typeof acq.lease.leaseId === 'string' &&
        typeof acq.lease.leaseEpoch === 'number' &&
        acq.lease.nodeId === DEFAULT_LOCAL_NODE_ID &&
        connId.startsWith('conn:')
      ) {
        this.trackLocalWorktreeLease(connId, acq.lease.leaseId, acq.lease.leaseEpoch);
        if (!this.transport.hasConnection(connId)) {
          this.handleRunnerConnectionClosed(connId);
        }
      }
      return;
    }
    if (req.op === 'worktree_lease.release') {
      const rel = res as { ok?: boolean } | null;
      if (rel?.ok === true && typeof req.leaseId === 'string') {
        this.untrackLocalWorktreeLease(
          req.leaseId,
          typeof req.leaseEpoch === 'number' ? req.leaseEpoch : undefined,
        );
      }
      return;
    }
    if (req.op === 'worktree_lease.heartbeat') {
      const hb = res as { ok?: boolean; reason?: string } | null;
      if (
        hb?.ok === false &&
        (hb.reason === 'lease_not_found' || hb.reason === 'lease_not_active') &&
        typeof req.leaseId === 'string'
      ) {
        this.untrackLocalWorktreeLease(req.leaseId);
      }
    }
  }

  private handleRunnerConnectionClosed(connId: string): void {
    if (this.closed) return;
    if (!this.markConnForRunnerDisconnectCleanup(connId)) return;
    this.scheduleRunnerDisconnectCleanup(connId, this.runnerDisconnectRetryAttempt);
  }

  private scheduleRunnerDisconnectCleanup(connId: string, attempt: number): void {
    if (this.closed || !this.hasPendingRunnerDisconnectCleanup()) {
      this.clearRunnerDisconnectRetryTimer();
      return;
    }
    if (this.runnerDisconnectCleanupInFlight) {
      return;
    }
    this.clearRunnerDisconnectRetryTimer();
    this.runnerDisconnectCleanupInFlight = true;
    this.scheduler.refreshRuntimeSettingsCache();
    void this.queue
      .enqueue((_db, tx) => {
        if (this.closed) return;
        this.reconcileDisconnectedRunnersInTx(Date.now(), tx, connId);
      })
      .then(
        () => {
          this.runnerDisconnectCleanupInFlight = false;
          if (!this.closed && this.hasPendingRunnerDisconnectCleanup() && !this.runnerDisconnectRetryTimer) {
            this.scheduleRunnerDisconnectCleanup(connId, 0);
          }
        },
        (err) => {
          this.runnerDisconnectCleanupInFlight = false;
          if (this.closed) return;
          const nextAttempt = attempt + 1;
          this.runnerDisconnectRetryAttempt = nextAttempt;
          this.recordBackgroundError('runner_disconnect_cleanup', err, {
            connId,
            attempt: nextAttempt,
          });
          if (!this.hasPendingRunnerDisconnectCleanup()) return;
          const delayMs = Math.min(
            DISCONNECT_RECOVERY_MAX_RETRY_MS,
            DISCONNECT_RECOVERY_BASE_RETRY_MS * Math.pow(2, Math.min(attempt, 6)),
          );
          this.clearRunnerDisconnectRetryTimer();
          const timer = setTimeout(() => {
            this.runnerDisconnectRetryTimer = null;
            this.scheduleRunnerDisconnectCleanup(connId, nextAttempt);
          }, delayMs);
          timer.unref?.();
          this.runnerDisconnectRetryTimer = timer;
        },
      );
  }

  private startCasGcTimer(): void {
    if (this.casGcTimer || !this.tracesDir || this.casGcIntervalMs <= 0) return;
    const timer = setInterval(() => this.runCasGcTick(), this.casGcIntervalMs);
    timer.unref();
    this.casGcTimer = timer;
  }

  private stopCasGcTimer(): void {
    if (!this.casGcTimer) return;
    clearInterval(this.casGcTimer);
    this.casGcTimer = null;
  }

  private runCasGcTick(): void {
    if (!this.started || !this.tracesDir || this.casGcInFlight) return;
    this.casGcInFlight = true;
    const now = Date.now();
    const tracesDir = this.tracesDir;
    this.casGcPromise = runCasGcAsync(this.db, tracesDir, {
      now,
      enqueueWrite: (fn) => this.queue.enqueue((_db, tx) => fn(tx)),
    })
      .then((stats) => {
        this.casGcRuns += 1;
        this.casGcLastRunAt = now;
        this.casGcLastStats = stats;
      })
      .catch((err: unknown) => {
        this.casGcErrors += 1;
        const message = err instanceof Error ? err.message : String(err);
        try {
          this.ctx.logStream.write(
            `${JSON.stringify({ event: 'kernel.cas_gc.error', ts: now, message })}\n`,
          );
        } catch {
          // Never crash kernel on log write error
        }
      })
      .finally(() => {
        this.casGcInFlight = false;
        this.casGcPromise = null;
      });
  }

  private recordBackgroundError(source: string, err: unknown, extra?: Record<string, unknown>): void {
    this.backgroundErrorCounts.set(source, (this.backgroundErrorCounts.get(source) ?? 0) + 1);
    const message = err instanceof Error ? err.message : String(err);
    try {
      this.errorLogStream.write(
        `${JSON.stringify({ event: 'kernel.background_error', source, ts: Date.now(), message, ...(extra ?? {}) })}\n`,
      );
    } catch {
      // Never crash kernel on stderr write error
    }
  }

  private getBackgroundErrorCounts(): Record<string, number> {
    return Object.fromEntries(this.backgroundErrorCounts);
  }

  getMetrics(): KernelServerMetrics {
    const cpu = process.cpuUsage();
    return {
      turnPhases: this.ctx.turnPhases?.snapshot(),
      writeLock: this.db.writeLockMetrics(),
      requestsHandled: this.transport.requestsHandled,
      boundaryCommits: this.boundaryCommits,
      budgetReserves: this.budgetReserves,
      budgetReleases: this.budgetReleases,
      activeConnections: this.transport.activeConnections,
      activeReservations: this.ledger.activeReservationCount,
      latestSyncSeq: this.db.getLatestSyncSeq(),
      processCpuMs: (cpu.user + cpu.system) / 1000,
      groupCommit: this.queue.getMetrics(),
      walCheckpoint: this.checkpointer.getStats(),
      casGc: {
        runs: this.casGcRuns,
        errors: this.casGcErrors,
        lastRunAt: this.casGcLastRunAt,
        lastStats: this.casGcLastStats ? { ...this.casGcLastStats } : null,
      },
      embeddingIndexer: this.embeddingIndexer.getMetrics(),
      scheduler: this.scheduler.getMetrics(),
      timers: this.timers.getMetrics(),
      nodes: this.nodeRegistry.getSummary(),
      backgroundErrorCounts: this.getBackgroundErrorCounts(),
      rpcLatency: this.rpcLatency.snapshot(),
      eventLoopDelay: this.eventLoopDelay.snapshot(),
    };
  }

  private syncActorRunningStatus(
    actorId: string,
    next: 'running' | 'idle',
    now: number,
    tx?: GroupCommitTx,
  ): void {
    const hasActiveTurn = Boolean(this.scheduler.getActiveTurn(actorId));
    if (next === 'idle' && hasActiveTurn) return;
    if (next === 'running' && !hasActiveTurn) return;
    const row = this.stmts.stmtSelectActorStatus.get(actorId) as
      | { status: string; kind: string }
      | undefined;
    if (!row || (next === 'running' ? row.status !== 'idle' : row.status !== 'running')) {
      return;
    }
    this.stmts.stmtUpdateActorStatus.run(next, now, actorId);
    let clearedTransientStatusLine = false;
    if (next === 'running') {
      const lineRow = this.stmts.stmtSelectActorStatusLine.get(actorId) as { status_line: string | null } | undefined;
      if (lineRow?.status_line && /^\s*\[(?:cooldown|at_capacity|retrying)\b/i.test(lineRow.status_line)) {
        this.stmts.stmtClearActorStatusLine.run(now, actorId);
        clearedTransientStatusLine = true;
      }
    }
    this.db.appendSyncAction(
      'actor',
      actorId,
      'upsert',
      { id: actorId, status: next, ...(clearedTransientStatusLine ? { statusLine: null } : {}) },
      now,
    );
    if (next === 'running' && row.kind === 'worker') {
      if (tx) {
        tx.onCommit(() => {
          this.timers.onWorkerActivated(now);
        });
      } else {
        this.timers.onWorkerActivated(now);
      }
    }
    if (next === 'idle' && tx) this.timers.onActorExited(actorId, 'idle', now, tx);
  }

  async handleRequest(req: KernelRequest, connId = 'local'): Promise<unknown> {
    if (this.startupGate) {
      await this.startupGate;
      if (connId !== 'local' && (this.closed || !this.started)) {
        const err = new Error('Kernel server failed to finish startup') as Error & { code: string };
        err.code = 'KERNEL_NOT_READY';
        throw err;
      }
    }
    const t0 = performance.now();
    let skipLatency = false;
    try {
      if (
        !this.closed &&
        (req.op === 'worktree_lease.acquire' || req.op === 'turn.acquire' || req.op === 'runner.hello') &&
        this.hasPendingRunnerDisconnectCleanup() &&
        !this.runnerDisconnectCleanupInFlight
      ) {
        this.scheduleRunnerDisconnectCleanup(connId, this.runnerDisconnectRetryAttempt);
      }
      const res = await dispatchKernelRequest(this.rpcDeps, req, connId);
      this.trackWorktreeLeaseRpcResult(req, res, connId);
      this.flushSyncActionNotifications();
      return res;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Unknown op:')) skipLatency = true;
      throw err;
    } finally {
      if (!skipLatency) this.rpcLatency.record(req.op, performance.now() - t0);
    }
  }
}
