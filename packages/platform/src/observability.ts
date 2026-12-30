// Diagnostics, local-runtime endpoint discovery, IPC/HTTP probes, and HTTP observability barrel.

export { buildObservabilityPullSummary } from './latency-metrics.ts';
export {
  DEFAULT_SLOW_REQUEST_MS,
  DEFAULT_SLOW_RING_CAPACITY,
  RequestTimingCollector,
  SlowRequestRingBuffer,
  beginGatewayRequestObservability,
  classifyGatewayRoute,
  formatServerTiming,
  getRecentGatewayErrors,
  getRecentSlowRequests,
  getSlowRequestBuffer,
  recordRecentGatewayError,
  recordResponseStage,
  resolveResponseCompression,
  resolveSlowThresholdMs,
  roundDurationMs,
  runTimedCachedSend,
  sanitizeServerTimingToken,
  sanitizeSlowRequestPath,
  type ClassifiedRoute,
  type GatewayRequestObserver,
  type RecentGatewayErrorEntry,
  type ResponseCompression,
  type SlowRequestEntry,
} from './observability-http.ts';
export type {
  ActorAggregateSummary,
  ActorModelAggregateRow,
  CursorActorPage,
  DaemonMemorySnapshot,
  ExecdActiveBackgroundTasksSnapshot,
  ExecdDiagnosticsSnapshot,
  ExecdPingSnapshot,
  GatewayDiagnosticsSnapshot,
  GatewayHealthzState,
  GatewayNodeDispatchSnapshot,
  KernelDiagnosticsSnapshot,
  KernelNodesSummary,
  LocalRuntimeRunnersState,
  PaginatedActorItem,
  QueryKernelDiagnosticsOptions,
  ResolveDiagGatewayUrlOptions,
  RunnerProcessDiagnosticsSnapshot,
  SyncResponseCacheStats,
} from './observability/types.ts';
export {
  DEFAULT_LOCAL_GATEWAY_PORT,
  DEFAULT_LOCAL_GATEWAY_URL,
  formatGatewayConnectUrl,
  normalizeGatewayConnectUrl,
  parseLocalRuntimeRunnersState,
  readLocalRuntimeGatewayUrl,
  readLocalRuntimeRunnersHealth,
  resolveDiagGatewayUrl,
} from './observability/local-runtime.ts';
export {
  probeExecdDiagnostics,
  queryGatewayDiagnosticsHttp,
  queryKernelDiagnostics,
  readLocalRunnerDiagnostics,
} from './observability/probes.ts';
export {
  classifyGatewayHealthz,
  collectGatewayDiagnostics,
  formatDiagnosticsSummary,
} from './observability/diagnostics.ts';
