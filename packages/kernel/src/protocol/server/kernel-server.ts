import { performance } from 'node:perf_hooks';
import {
  EventLoopDelayTracker,
  KeyedLatencyTracker,
  PolicyStore,
  resolveModelFromPolicyAndEnv,
} from '../../../../platform/src/index.ts';
import { NodeCredentialStore } from '../../scheduler/node-credentials.ts';
import { NodeRegistry } from '../../scheduler/node-registry.ts';
import { TimerScheduler } from '../../scheduler/timers.ts';
import { TurnScheduler } from '../../scheduler/turn-scheduler.ts';
import {
  ContextEmbeddingBackgroundIndexer,
  type ContextEmbeddingBatchIndexResult,
} from '../../store/context-embeddings-indexer.ts';
import type { KernelDb } from '../../store/db.ts';
import { GroupCommitQueue, SpendLedgerMap } from '../../store/group-commit.ts';
import { WalCheckpointer } from '../../store/wal-checkpointer.ts';
import { BoundaryInflightTracker } from '../boundary-inflight-tracker.ts';
import { applyWorkerDelivery } from '../handlers/context-inbox.ts';
import { execInboxPost } from '../handlers/context.ts';
import type { KernelHandlerContext } from '../handlers/handler-context.ts';
import { closeSystemDiagnosticsWorkerDb } from '../handlers/system-diagnostics.ts';
import {
  dispatchKernelRequest,
  unregisterWakeupSubscriberConn,
  type KernelSyncActionEvent,
  type RpcDispatcherDeps,
} from '../rpc-dispatcher.ts';
import { prepareKernelStatements, type KernelStatements } from '../statements.ts';
import { KernelTransport } from '../transport.ts';
import type { KernelRequest, LiveEvent } from '../types.ts';
import {
  BackgroundErrorTracker,
  CasGcScheduler,
  SyncActionBroadcaster,
} from './background-maintenance.ts';
import {
  buildKernelServerMetrics,
  createKernelHandlerContext,
  resolveKernelServerConfig,
  type KernelServerMetrics,
  type KernelServerOptions,
} from './config-and-types.ts';
import { RunnerConnectionCoordinator } from './runner-connections.ts';
import {
  finalizeStartupRecovery,
  runStartupRecovery,
  scheduleProviderCircuitRecovery,
  syncActorRunningStatus,
} from './startup-recovery.ts';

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
  private readonly disableTimers: boolean;
  private readonly explicitEmbeddingTimer: boolean;
  private readonly backgroundErrors: BackgroundErrorTracker;
  private readonly syncActions: SyncActionBroadcaster;
  private readonly casGc: CasGcScheduler;
  private readonly runnerConnections: RunnerConnectionCoordinator;

  private started = false;
  private closed = false;
  private startPromise: Promise<void> | null = null;
  private startupGate: Promise<void> | null = null;
  private boundaryCommits = 0;
  private budgetReserves = 0;
  private budgetReleases = 0;

  constructor(db: KernelDb, opts: KernelServerOptions) {
    this.db = db;
    const cfg = resolveKernelServerConfig(db, opts);
    this.socketMode = cfg.socketMode;
    this.tracesDir = cfg.tracesDir;
    this.execdSockPath = cfg.execdSockPath;
    this.execdAuthToken = cfg.execdAuthToken;
    this.disableTimers = cfg.disableTimers;
    this.explicitEmbeddingTimer = cfg.explicitEmbeddingTimer;

    this.backgroundErrors = new BackgroundErrorTracker(cfg.errorLogStream);
    this.syncActions = new SyncActionBroadcaster({ db, isClosed: () => this.closed });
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
    this.policyStore = new PolicyStore({ policyFilePath: cfg.policyFilePath, env: cfg.runtimeEnv });
    this.embeddingIndexer = new ContextEmbeddingBackgroundIndexer({
      dbPath: db.dbPath,
      writerDb: db.raw,
      enqueueWrite: (fn) => this.queue.enqueue((kdb) => fn(kdb.raw)),
      onError: (err) => this.recordBackgroundError('context_embedding_indexer', err),
      options: {
        ...opts.embeddingIndexer,
        env: opts.embeddingIndexer?.env ?? cfg.runtimeEnv,
      },
    });

    this.scheduler = new TurnScheduler(db, this.ledger, {
      env: cfg.runtimeEnv,
      logStream: cfg.logStream,
      soonWakeupMs: opts.soonWakeupMs,
      ...(opts.defaultTurnLeaseTtlMs !== undefined ? { defaultTurnLeaseTtlMs: opts.defaultTurnLeaseTtlMs } : {}),
      ...(opts.maxTurnLeaseTtlMs !== undefined ? { maxTurnLeaseTtlMs: opts.maxTurnLeaseTtlMs } : {}),
      ...(opts.remoteNoProgressLeaseCapMs !== undefined
        ? { remoteNoProgressLeaseCapMs: opts.remoteNoProgressLeaseCapMs }
        : {}),
      onTurnLeaseExpired: (expiredTurns, now) => {
        if (this.closed || !this.inflightTracker) return;
        this.inflightTracker.handleExpiredTurnLeases(expiredTurns, now);
      },
      resolveModel: (rawModel) =>
        resolveModelFromPolicyAndEnv(rawModel, this.policyStore.getSnapshot().policy, cfg.runtimeEnv) || null,
      getPolicy: () => this.policyStore.getSnapshot().policy,
      onProviderCircuitRecovered: (event) => {
        scheduleProviderCircuitRecovery(
          {
            queue: this.queue,
            getCtx: () => this.ctx,
            isClosed: () => this.closed,
            recordBackgroundError: (source, err, extra) => this.recordBackgroundError(source, err, extra),
          },
          event,
        );
      },
    });

    this.checkpointer = new WalCheckpointer(db.dbPath, {
      intervalMs: cfg.walCheckpointIntervalMs,
      truncateThresholdBytes: cfg.walTruncateThresholdBytes,
      truncateThresholdFrames: cfg.walTruncateThresholdFrames,
      idleTicksForTruncate: cfg.walIdleTicksForTruncate,
      onError: (err) => this.recordBackgroundError('wal_checkpointer', err),
    });

    this.transport = new KernelTransport(
      opts.socketPath,
      this.socketMode,
      {
        handleRequest: (req, connId) => this.handleRequest(req, connId),
        onConnectionClosed: (connId) => {
          unregisterWakeupSubscriberConn(this.scheduler, connId);
          this.runnerConnections.markConnForRunnerDisconnectCleanup(connId);
          this.inflightTracker.handleConnectionClosed(connId);
          this.runnerConnections.handleRunnerConnectionClosed(connId);
        },
      },
      cfg.transportMode,
      cfg.transportOptions,
    );
    this.socketPath = this.transport.socketPath;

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
        soonWakeupDelayMs: opts.soonWakeupDelayMs,
        tracesDir: this.tracesDir,
        traceRetentionMs: cfg.traceRetentionMs,
        execdSockPath: this.execdSockPath,
        execdAuthToken: this.execdAuthToken,
        ...(opts.hasActiveBackgroundTasks ? { hasActiveBackgroundTasks: opts.hasActiveBackgroundTasks } : {}),
        ...(opts.execdBgActiveTimeoutMs !== undefined
          ? { execdBgActiveTimeoutMs: opts.execdBgActiveTimeoutMs }
          : {}),
        env: opts.env,
        logStream: cfg.logStream,
        errorLogStream: cfg.errorLogStream,
        onBackgroundError: (source) => {
          this.backgroundErrors.increment(source);
        },
      },
    );

    this.ctx = createKernelHandlerContext({
      db: this.db,
      stmts: this.stmts,
      ledger: this.ledger,
      scheduler: this.scheduler,
      nodeRegistry: this.nodeRegistry,
      nodeCredentials: this.nodeCredentials,
      timers: this.timers,
      policyStore: this.policyStore,
      transport: this.transport,
      config: cfg,
    });

    this.casGc = new CasGcScheduler({
      db: this.db,
      queue: this.queue,
      tracesDir: this.tracesDir,
      intervalMs: cfg.casGcIntervalMs,
      logStream: this.ctx.logStream,
      isStarted: () => this.started,
    });

    this.runnerConnections = new RunnerConnectionCoordinator({
      db: this.db,
      queue: this.queue,
      policyStore: this.policyStore,
      scheduler: this.scheduler,
      nodeRegistry: this.nodeRegistry,
      transport: this.transport,
      isClosed: () => this.closed,
      flushSyncActionNotifications: () => this.syncActions.flush(),
      recordBackgroundError: (source, err, extra) => this.recordBackgroundError(source, err, extra),
    });

    this.inflightTracker = new BoundaryInflightTracker({
      ctx: this.ctx, stmts: this.stmts, queue: this.queue, ledger: this.ledger,
      scheduler: this.scheduler, transport: this.transport, isClosed: () => this.closed,
      onBoundaryCommitEnqueued: () => { this.boundaryCommits += 1; },
      onBackgroundError: (source, err, extra) => this.recordBackgroundError(source, err, extra),
      reconcileDisconnectedConnInTx: (connId, now, tx) => {
        this.runnerConnections.reconcileDisconnectedRunnersInTx(now, tx, connId);
      },
    });

    this.rpcDeps = {
      db: this.db, ctx: this.ctx, queue: this.queue, ledger: this.ledger, scheduler: this.scheduler,
      timers: this.timers, nodeRegistry: this.nodeRegistry, transport: this.transport,
      rpcLatency: this.rpcLatency, eventLoopDelay: this.eventLoopDelay,
      execdSockPath: this.execdSockPath, execdAuthToken: this.execdAuthToken,
      getMetrics: () => this.getMetrics(),
      getBackgroundErrorCounts: () => this.backgroundErrors.getCounts(),
      syncActorRunningStatus: (actorId, next, now, tx) =>
        syncActorRunningStatus(
          { db: this.db, stmts: this.stmts, scheduler: this.scheduler, timers: this.timers },
          actorId, next, now, tx,
        ),
      enqueueBoundaryCommit: (boundary, connId) => this.inflightTracker.enqueueBoundaryCommit(boundary, connId),
      hasPendingBoundaryCommitForActor: (connId, actorId) =>
        this.inflightTracker.hasPendingCommitForActor(connId, actorId),
      getPendingCommitReservationIds: () => this.inflightTracker.getPendingCommitReservationIds(),
      onBudgetReserve: () => { this.budgetReserves += 1; },
      onBudgetRelease: () => { this.budgetReleases += 1; },
      registerRunnerHello: (connId, runnerId, maxConcurrency) =>
        this.runnerConnections.registerRunnerHello(connId, runnerId, maxConcurrency),
      isClosed: () => this.closed,
    };
  }

  get authRequired(): boolean {
    return this.transport.authRequired;
  }

  onLocalLive(listener: (event: LiveEvent) => void): () => void {
    return this.transport.onLocalLive(listener);
  }

  onSyncActions(listener: (actions: readonly KernelSyncActionEvent[]) => void): () => void {
    return this.syncActions.subscribe(listener);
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
        const recovery = await runStartupRecovery({
          db: this.db,
          ctx: this.ctx,
          nodeRegistry: this.nodeRegistry,
          scheduler: this.scheduler,
          isClosed: () => this.closed,
          resetRunnerConnections: () => this.runnerConnections.reset(),
          releaseLocalWorktreeLeasesInTx: (leases, now, tx) =>
            this.runnerConnections.releaseLocalWorktreeLeasesInTx(leases, now, tx),
          recordBackgroundError: (source, err, extra) => this.recordBackgroundError(source, err, extra),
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
        this.casGc.start();
        if (!this.disableTimers || this.explicitEmbeddingTimer) {
          this.embeddingIndexer.start();
        }
        finalizeStartupRecovery(
          {
            scheduler: this.scheduler,
            recordBackgroundError: (source, err, extra) => this.recordBackgroundError(source, err, extra),
          },
          recovery,
        );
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
    this.runnerConnections.reset();
    await this.transport.closeServer();
    if (this.startPromise) {
      await this.startPromise.catch(() => {});
    }
    this.inflightTracker.close();
    this.syncActions.clear();
    this.eventLoopDelay.stop();
    await this.casGc.close();
    await this.embeddingIndexer.close();
    this.timers.close();
    this.nodeRegistry.close();
    await this.queue.close();
    await closeSystemDiagnosticsWorkerDb(this.db.dbPath).catch(() => {});
    await this.checkpointer.stop();
    this.scheduler.close();
    this.transport.unlinkSocket();
  }

  triggerEmbeddingIndex(): Promise<ContextEmbeddingBatchIndexResult | null> {
    if (this.closed) return Promise.resolve(null);
    return this.embeddingIndexer.trigger();
  }

  getBackgroundErrorCounts(): Record<string, number> {
    return this.backgroundErrors.getCounts();
  }

  private recordBackgroundError(source: string, err: unknown, extra?: Record<string, unknown>): void {
    this.backgroundErrors.record(source, err, extra);
  }

  getMetrics(): KernelServerMetrics {
    return buildKernelServerMetrics({
      db: this.db,
      ctx: this.ctx,
      transport: this.transport,
      ledger: this.ledger,
      queue: this.queue,
      checkpointer: this.checkpointer,
      casGc: this.casGc,
      embeddingIndexer: this.embeddingIndexer,
      scheduler: this.scheduler,
      timers: this.timers,
      nodeRegistry: this.nodeRegistry,
      backgroundErrors: this.backgroundErrors,
      rpcLatency: this.rpcLatency,
      eventLoopDelay: this.eventLoopDelay,
      boundaryCommits: this.boundaryCommits,
      budgetReserves: this.budgetReserves,
      budgetReleases: this.budgetReleases,
    });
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
    this.timers.checkSoonAfterClockChange(t0);
    let skipLatency = false;
    try {
      this.runnerConnections.maybeScheduleDisconnectCleanupForRequest(req, connId);
      const res = await dispatchKernelRequest(this.rpcDeps, req, connId);
      this.runnerConnections.trackWorktreeLeaseRpcResult(req, res, connId);
      this.syncActions.flush();
      return res;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Unknown op:')) skipLatency = true;
      throw err;
    } finally {
      if (!skipLatency) this.rpcLatency.record(req.op, performance.now() - t0);
    }
  }
}
