// Owner-only `POST /api/onboarding/cli-models` route + three-tier (L0 / L1 OAR / L2 curated)
// progressive model catalog resolver with executable-fingerprint disk cache, 5-minute memory TTL,
// single-flight dedup, 90s slow-CLI (`agy`) unpack timeout ceiling, and phased timeout diagnostics.

export {
  CLI_MODELS_CACHE_TTL_MS,
  CLI_MODELS_UNKNOWN_CACHE_TTL_MS,
  DEFAULT_CLI_MODELS_TIMEOUT_MS,
  INSTALLATION_SUB_TIMEOUT_MS,
  MAX_CLI_MODELS_TIMEOUT_MS,
  MIN_CLI_MODELS_TIMEOUT_MS,
  SHARED_SHORT_CLI_PROBE_TTL_MS,
  SLOW_CLI_INSTALLATION_SUB_TIMEOUT_MS,
  SLOW_CLI_MODELS_TIMEOUT_MS,
  resolveEffectiveCliModelsTimeoutMs,
  resolveInstallationSubTimeoutMs,
  type CliModelCatalogOption,
  type CliModelsProbeRequest,
  type CliModelsProbeResult,
  type GatewayCliModelsProber,
  type SharedShortCliProbeCacheEntry,
  type WarmCliCatalogHarness,
  type WarmCliCatalogsOptions,
} from './onboarding-cli-models/types.ts';
export {
  buildCliModelsProbeEnvOverlay,
  resolveCliModelsCacheCwd,
  resolveSafeOnboardingCwd,
  sanitizeCliModelsProbeEnv,
} from './onboarding-cli-models/env-and-normalize.ts';
export {
  clearCliModelsCacheForTests,
  discoveryCliSummary,
  invalidateCliProbeCacheForCli,
  nextCliObservationSeq,
  readRecentCliProbeSnapshot,
  readSharedShortCliProbeCache,
  registerRecentCliScanProbeListener,
  writeSharedShortCliProbeCache,
} from './onboarding-cli-models/cache.ts';
export { probeOarCliModels } from './onboarding-cli-models/oar-probe.ts';
export { resolveCliModelsCatalog } from './onboarding-cli-models/catalog-resolver.ts';
export {
  canDeferBlankCliProfiles,
  warmCliCatalogs,
} from './onboarding-cli-models/warmup.ts';
export { handleOnboardingCliModelsRoute } from './onboarding-cli-models/routes.ts';
