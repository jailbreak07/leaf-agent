import path from 'node:path';
import {
  resolvePolicyFilePath,
  type EventLoopDelaySnapshot,
  type EventLoopDelayTracker,
  type KeyedLatencySnapshot,
  type KeyedLatencyTracker,
  type PolicyStore,
} from '../../../../platform/src/index.ts';
import { ReadOnlyStoreContext, SearchReadOnlyQueries } from '../../../../store/src/index.ts';
import type { NodeCredentialStore } from '../../scheduler/node-credentials.ts';
import type { NodeRegistry } from '../../scheduler/node-registry.ts';
import type { TimerScheduler, TimerSchedulerMetrics } from '../../scheduler/timers.ts';
import type { TurnScheduler, TurnSchedulerMetrics } from '../../scheduler/turn-scheduler.ts';
import type {
  ContextEmbeddingBackgroundIndexer,
  ContextEmbeddingBackgroundIndexerOptions,
  ContextEmbeddingIndexerMetrics,
} from '../../store/context-embeddings-indexer.ts';
import type { KernelDb } from '../../store/db.ts';
import type { GroupCommitMetrics, GroupCommitQueue, SpendLedgerMap } from '../../store/group-commit.ts';
import type { WalCheckpointer, WalCheckpointStats } from '../../store/wal-checkpointer.ts';
import { DEFAULT_TRACE_RETENTION_MS, type KernelHandlerContext } from '../handlers/handler-context.ts';
import type { KernelStatements } from '../statements.ts';
import type { KernelTransport } from '../transport.ts';
import { TurnPhaseMetrics } from '../turn-phases.ts';
import type { NodeRegistrySummary } from '../types.ts';
import {
  DEFAULT_CAS_GC_INTERVAL_MS,
  type BackgroundErrorTracker,
  type CasGcMetrics,
  type CasGcScheduler,
} from './background-maintenance.ts';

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
  soonWakeupDelayMs?: number;
  soonWakeupMs?: number;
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

export interface ResolvedKernelServerConfig {
  readonly socketMode: number;
  readonly tracesDir: string | null;
  readonly runtimeEnv: NodeJS.ProcessEnv;
  readonly execdSockPath: string | null;
  readonly execdAuthToken: string | undefined;
  readonly logStream: { write: (chunk: string) => unknown };
  readonly errorLogStream: { write: (chunk: string) => unknown };
  readonly rootTokenSecret: string | null;
  readonly policyFilePath: string;
  readonly disableTimers: boolean;
  readonly explicitEmbeddingTimer: boolean;
  readonly dataDir: string | null;
  readonly traceRetentionMs: number;
  readonly casGcIntervalMs: number;
  readonly walCheckpointIntervalMs: number;
  readonly walTruncateThresholdBytes: number | undefined;
  readonly walTruncateThresholdFrames: number | undefined;
  readonly walIdleTicksForTruncate: number | undefined;
  readonly transportMode: 'local' | 'server';
  readonly transportOptions: { maxFrameBytes?: number; authToken?: string; tmpDir?: string };
  readonly uploadsDir: string | undefined;
  readonly attachmentsDir: string | undefined;
}

function parseOptionalNonNegInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function resolveKernelServerConfig(
  db: KernelDb,
  opts: KernelServerOptions,
): ResolvedKernelServerConfig {
  const runtimeEnv = opts.env ?? process.env;
  const rawExecdSock = opts.execdSockPath !== undefined ? opts.execdSockPath : runtimeEnv.LEAF_EXECD_SOCK;
  const execdSockPath =
    typeof rawExecdSock === 'string' && rawExecdSock.trim().length > 0 ? rawExecdSock.trim() : null;
  const execdAuthToken = (opts.execdAuthToken ?? runtimeEnv.LEAF_EXECD_AUTH_TOKEN)?.trim() || undefined;
  const rootTokenSecret =
    opts.rootTokenSecret !== undefined
      ? opts.rootTokenSecret
      : (runtimeEnv.LEAF_ROOT_TOKEN_SECRET?.trim() || null);
  const policyFilePath = resolvePolicyFilePath({
    policyFilePath: opts.policyFilePath ?? opts.policyPath,
    dataDir: opts.dataDir,
    dbPath: db.dbPath,
    env: runtimeEnv,
  });
  const dataDir = opts.dataDir
    ? path.resolve(opts.dataDir)
    : db.dbPath && !db.dbPath.startsWith(':') && !db.dbPath.startsWith('file:')
      ? path.dirname(path.resolve(db.dbPath))
      : null;

  const resolvedRetentionDays =
    opts.toolRetentionDays ?? parseOptionalNonNegInt(runtimeEnv.LEAF_TOOL_RETENTION_DAYS);
  const traceRetentionMs =
    resolvedRetentionDays !== undefined && Number.isFinite(resolvedRetentionDays) && resolvedRetentionDays >= 0
      ? resolvedRetentionDays * 24 * 60 * 60 * 1000
      : DEFAULT_TRACE_RETENTION_MS;

  const rawAuthToken = opts.authToken !== undefined ? opts.authToken : runtimeEnv.LEAF_KERNEL_AUTH_TOKEN;
  const kernelAuthToken =
    typeof rawAuthToken === 'string' && rawAuthToken.trim().length > 0 ? rawAuthToken.trim() : undefined;
  const baseTransportOptions =
    opts.maxFrameBytes !== undefined || kernelAuthToken !== undefined
      ? {
          ...(opts.maxFrameBytes !== undefined ? { maxFrameBytes: opts.maxFrameBytes } : {}),
          ...(kernelAuthToken !== undefined ? { authToken: kernelAuthToken } : {}),
        }
      : undefined;

  return {
    socketMode: opts.socketMode ?? 0o660,
    tracesDir: opts.tracesDir ?? null,
    runtimeEnv,
    execdSockPath,
    execdAuthToken,
    logStream: opts.logStream ?? process.stdout,
    errorLogStream: opts.errorLogStream ?? process.stderr,
    rootTokenSecret,
    policyFilePath,
    disableTimers: opts.disableTimers === true,
    explicitEmbeddingTimer:
      opts.embeddingIndexer?.intervalMs !== undefined && opts.embeddingIndexer.intervalMs > 0,
    dataDir,
    traceRetentionMs,
    casGcIntervalMs: opts.casGcIntervalMs ?? DEFAULT_CAS_GC_INTERVAL_MS,
    walCheckpointIntervalMs: opts.walCheckpointIntervalMs ?? 1000,
    walTruncateThresholdBytes:
      opts.walTruncateThresholdBytes ?? parseOptionalNonNegInt(runtimeEnv.LEAF_WAL_TRUNCATE_BYTES),
    walTruncateThresholdFrames:
      opts.walTruncateThresholdFrames ?? parseOptionalNonNegInt(runtimeEnv.LEAF_WAL_TRUNCATE_FRAMES),
    walIdleTicksForTruncate:
      opts.walIdleTicksForTruncate ?? parseOptionalNonNegInt(runtimeEnv.LEAF_WAL_IDLE_TICKS),
    transportMode: runtimeEnv.LEAF_MODE === 'local' ? 'local' : 'server',
    transportOptions: { ...baseTransportOptions, tmpDir: runtimeEnv.TMPDIR },
    uploadsDir: opts.uploadsDir ?? runtimeEnv.LEAF_UPLOADS_DIR,
    attachmentsDir: opts.attachmentsDir ?? runtimeEnv.LEAF_ATTACHMENTS_DIR,
  };
}

export interface KernelHandlerContextAssemblyDeps {
  readonly db: KernelDb;
  readonly stmts: KernelStatements;
  readonly ledger: SpendLedgerMap;
  readonly scheduler: TurnScheduler;
  readonly nodeRegistry: NodeRegistry;
  readonly nodeCredentials: NodeCredentialStore;
  readonly timers: TimerScheduler;
  readonly policyStore: PolicyStore;
  readonly transport: KernelTransport;
  readonly config: ResolvedKernelServerConfig;
}

export function createKernelHandlerContext(deps: KernelHandlerContextAssemblyDeps): KernelHandlerContext {
  const { db, stmts, config } = deps;
  const readOnlyStore = new ReadOnlyStoreContext({
    dbPath: db.dbPath,
    tracesDir: config.tracesDir ?? path.join(path.dirname(db.dbPath), 'traces'),
    db: db.raw,
  });
  return {
    turnPhases: new TurnPhaseMetrics((id) => stmts.stmtSelectActorById.get(id)?.model),
    db,
    stmts,
    ledger: deps.ledger,
    scheduler: deps.scheduler,
    nodeRegistry: deps.nodeRegistry,
    nodeCredentials: deps.nodeCredentials,
    timers: deps.timers,
    policyStore: deps.policyStore,
    dataDir: config.dataDir,
    tracesDir: config.tracesDir,
    vaultDir: null,
    traceRetentionMs: config.traceRetentionMs,
    uploadsDir: config.uploadsDir,
    attachmentsDir: config.attachmentsDir,
    rootTokenSecret: config.rootTokenSecret,
    runtimeEnv: config.runtimeEnv,
    logStream: config.logStream,
    readOnlyStore,
    searchQueries: new SearchReadOnlyQueries(readOnlyStore),
    sendNotifyToConn: (connId, notify) => deps.transport.sendNotifyToConn(connId, notify),
    broadcastLive: (event) => deps.transport.broadcastLive(event),
  };
}

export interface KernelServerMetricsSnapshotDeps {
  readonly db: KernelDb;
  readonly ctx: KernelHandlerContext;
  readonly transport: KernelTransport;
  readonly ledger: SpendLedgerMap;
  readonly queue: GroupCommitQueue;
  readonly checkpointer: WalCheckpointer;
  readonly casGc: CasGcScheduler;
  readonly embeddingIndexer: ContextEmbeddingBackgroundIndexer;
  readonly scheduler: TurnScheduler;
  readonly timers: TimerScheduler;
  readonly nodeRegistry: NodeRegistry;
  readonly backgroundErrors: BackgroundErrorTracker;
  readonly rpcLatency: KeyedLatencyTracker;
  readonly eventLoopDelay: EventLoopDelayTracker;
  readonly boundaryCommits: number;
  readonly budgetReserves: number;
  readonly budgetReleases: number;
}

export function buildKernelServerMetrics(deps: KernelServerMetricsSnapshotDeps): KernelServerMetrics {
  const cpu = process.cpuUsage();
  return {
    turnPhases: deps.ctx.turnPhases?.snapshot(),
    writeLock: deps.db.writeLockMetrics(),
    requestsHandled: deps.transport.requestsHandled,
    boundaryCommits: deps.boundaryCommits,
    budgetReserves: deps.budgetReserves,
    budgetReleases: deps.budgetReleases,
    activeConnections: deps.transport.activeConnections,
    activeReservations: deps.ledger.activeReservationCount,
    latestSyncSeq: deps.db.getLatestSyncSeq(),
    processCpuMs: (cpu.user + cpu.system) / 1000,
    groupCommit: deps.queue.getMetrics(),
    walCheckpoint: deps.checkpointer.getStats(),
    casGc: deps.casGc.getMetrics(),
    embeddingIndexer: deps.embeddingIndexer.getMetrics(),
    scheduler: deps.scheduler.getMetrics(),
    timers: deps.timers.getMetrics(),
    nodes: deps.nodeRegistry.getSummary(),
    backgroundErrorCounts: deps.backgroundErrors.getCounts(),
    rpcLatency: deps.rpcLatency.snapshot(),
    eventLoopDelay: deps.eventLoopDelay.snapshot(),
  };
}
