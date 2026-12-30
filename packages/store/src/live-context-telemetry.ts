// Live in-flight actor context telemetry shared across @leaf/runner, @leaf/store,
// @leaf/kernel, and @leaf/gateway, eliminating stale `0/400k` or
// prior-turn readings when a worker posts or is observed before `boundary.commit` lands.

export {
  clearLiveActorContextTelemetry,
  getLiveActorContextTelemetryFreshnessToken,
  hasLiveActorContextTelemetryInMemory,
  markLiveActorContextTelemetrySettled,
  readLiveActorContextTelemetry,
  recordLiveActorContextTelemetry,
  resetLiveActorContextTelemetryMemoryForTests,
} from './live-context-telemetry/lifecycle.ts';
export {
  flushLiveActorContextTelemetry,
  listLiveActorContextTelemetrySidecarFiles,
  sweepLiveActorContextTelemetrySidecars,
  sweepLiveActorContextTelemetrySidecarsAsync,
} from './live-context-telemetry/sidecar-io.ts';
export {
  DEFAULT_LIVE_TELEMETRY_FLUSH_INTERVAL_MS,
  LIVE_TELEMETRY_AUTO_SWEEP_INTERVAL_MS,
  LIVE_TELEMETRY_IN_FLIGHT_MAX_AGE_MS,
  LIVE_TELEMETRY_SETTLED_MAX_AGE_MS,
  LIVE_TELEMETRY_SIDECAR_DIRNAME,
  LIVE_TELEMETRY_TMP_MAX_AGE_MS,
  normalizeLiveTelemetryDbPath,
  resolveLiveTelemetrySidecarDir,
  resolveLiveTelemetrySidecarFilename,
  type LiveActorContextTelemetry,
  type RecordLiveActorContextTelemetryInput,
  type SweepLiveContextTelemetryOptions,
  type SweepLiveContextTelemetryResult,
} from './live-context-telemetry/state.ts';
