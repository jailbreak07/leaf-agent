// Shared diagnostics and local-runtime observability snapshot contracts.

import type { EventLoopDelaySnapshot, KeyedLatencySnapshot } from '../latency-metrics.ts';
import type { SlowRequestEntry } from '../observability-http.ts';

export interface ActorModelAggregateRow {
  model: string;
  provider: string;
  actors: number;
  spentCents: number;
}

export interface ActorAggregateSummary {
  total: number;
  running: number;
  idle: number;
  exited: number;
  byStatus: Record<string, number>;
  byRole: Record<string, number>;
  byEngine: Record<string, number>;
  models: ActorModelAggregateRow[];
}

export interface PaginatedActorItem {
  id: string;
  kind: string;
  name: string;
  parent_id: string | null;
  project_id: string | null;
  status: string;
  model: string | null;
  work_dir: string | null;
  budget_cents: number;
  spent_cents: number;
  updated_at: number;
}

export interface CursorActorPage {
  items: PaginatedActorItem[];
  total: number;
  limit: number;
  more: boolean;
  nextCursor: string | null;
}

export interface SyncResponseCacheStats {
  entries: number;
  syncFrameEntries: number;
  syncSubscribers: number;
  feedSubscribers: number;
}

export interface DaemonMemorySnapshot {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes?: number;
}

export interface ExecdActiveBackgroundTasksSnapshot {
  active: number;
  max: number;
}

export interface ExecdPingSnapshot {
  ok: boolean;
  pid?: number;
  uid?: number;
  gid?: number;
  uptimeMs?: number;
  admissionErrorTotal?: number;
  admissionErrorCounts?: Record<string, number>;
  memory?: DaemonMemorySnapshot;
  eventLoopDelay?: EventLoopDelaySnapshot;
  activeBackgroundTasks?: ExecdActiveBackgroundTasksSnapshot;
  activeSandboxCount?: number;
}

export interface RunnerProcessDiagnosticsSnapshot {
  runnerId: string;
  pid: number;
  ownerStartTime?: string;
  updatedAt: number;
  memory: DaemonMemorySnapshot;
  eventLoopDelay: EventLoopDelaySnapshot;
  activeWarmSessions: number;
  inFlightCount?: number;
  maxConcurrency?: number;
  state?: string;
}

export interface ExecdDiagnosticsSnapshot {
  configured: boolean;
  available: boolean;
  socketPath: string | null;
  latencyMs?: number;
  ping?: ExecdPingSnapshot;
  error?: string;
}

export interface KernelNodesSummary {
  totalNodes: number;
  onlineNodes: number;
  drainingNodes: number;
  activeWorktreeLeases: number;
  waitingNodeLeases: number;
}

export interface KernelDiagnosticsSnapshot {
  available: boolean;
  socketPath: string;
  latencyMs: number;
  metrics: Record<string, unknown> | null;
  nodes: Array<Record<string, unknown>>;
  nodesSummary?: KernelNodesSummary | null;
  error?: string;
}

export interface GatewayNodeDispatchSnapshot {
  mode: string;
  running: boolean;
  dispatchedCount: number;
  skippedCount: number;
  failedDispatchCount: number;
  inFlightCount: number;
  stickyBindings: number;
  backedOffActors: number;
  nackCooldownNodes: number;
  lastDispatchedAt: number | null;
  lastError: string | null;
}

export interface GatewayDiagnosticsSnapshot {
  ok: true;
  ts: number;
  gateway: {
    pid: number;
    uptimeSec: number;
    startedAt: number;
    memory: { rssBytes: number; heapUsedBytes: number; heapTotalBytes: number };
    cache: SyncResponseCacheStats;
    slowRequestThresholdMs: number;
    recentSlowRequests: SlowRequestEntry[];
    latency?: KeyedLatencySnapshot;
    eventLoopDelay?: EventLoopDelaySnapshot;
  };
  kernel: { available: boolean; latencyMs: number; metrics: Record<string, unknown> | null; error?: string };
  execd: ExecdDiagnosticsSnapshot;
  runner: {
    pid?: number | null;
    memory?: DaemonMemorySnapshot | null;
    eventLoopDelay?: EventLoopDelaySnapshot | null;
    activeWarmSessions?: number | null;
    processes?: RunnerProcessDiagnosticsSnapshot[];
    activeTurns: number | null;
    activeTurnActors: string[];
    draining: boolean | null;
    quarantinedActors: number | null;
    providerCircuitOpen: boolean | null;
    providerFailuresInWindow: number | null;
    haltedEngines: string[];
    nodes: Array<Record<string, unknown>>;
    nodesSummary: KernelNodesSummary | null;
    actors: {
      total: number;
      running: number;
      idle: number;
      exited: number;
      byStatus?: Record<string, number>;
      byRole?: Record<string, number>;
      byEngine?: Record<string, number>;
    };
  };
  actors?: CursorActorPage;
  nodeDispatch?: GatewayNodeDispatchSnapshot;
}

export interface LocalRuntimeRunnersState {
  readonly configured: number;
  readonly active: number;
  readonly degraded: boolean;
  readonly circuitOpen: boolean;
  readonly circuitOpenRunners: readonly string[];
  readonly recovering: boolean;
  readonly nextRecoveryAt: number | null;
}

export interface ResolveDiagGatewayUrlOptions {
  readonly explicitGatewayUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly dataDir?: string | null;
  readonly defaultUrl?: string;
}

export interface QueryKernelDiagnosticsOptions {
  authToken?: string | null;
  env?: NodeJS.ProcessEnv;
}

export type GatewayHealthzState = 'ok' | 'degraded' | 'unknown';
