// Public exports for @leaf/node passive local capability scanner & 0600 reference-only config store.

export type {
  CapabilityTier,
  CliAuthStatusProbeOutput,
  CliAuthStatusProbeRequest,
  CliAuthStatusProber,
  CodingCliAuthStatus,
  CodingCliDiscovery,
  CodingCliModelOptionDiscovery,
  DesktopCapabilityDescriptor,
  FetchLike,
  LocalModelEndpointDiscovery,
  NodeCapabilitiesConfig,
  NodeCapabilitySummary,
  NodeScanOptions,
  NodeScanSummary,
  TierEnablementConfig,
} from './types.ts';

export { sanitizeCliProbeEnv } from './cli-probe-env.ts';
export {
  buildIsolatedCliProbeEnv,
  cliSlotProxyEnv,
  resolveCliAuthProbeHomeCandidates,
} from './cli-pool-homes.ts';
export type {
  CliAuthProbeHomeCandidate,
  CliAuthProbeHomeSource,
} from './cli-pool-homes.ts';
export {
  OFFICIAL_CLI_AUTH_STATUS_COMMANDS,
  detectCliAuthEnvVar,
  filterChatCapableModels,
  isBlankLocalCliProfile,
  isNonChatUtilityModel,
  parseAgyModelsOutput,
  parseOfficialCliAuthStatusOutput,
  parsePiModelsOutput,
  probeOfficialCliAuthStatus,
  probeOfficialCliAuthStatusAsync,
  resolveCliAuthProbeTimeoutMs,
  resolveCodingCliBinaryPath,
  resolveExplicitCodingCliBinOverride,
  scanCodingClis,
  scanCodingClisAsync,
  scanDesktopCapabilities,
  scanLocalModels,
} from './local-probes.ts';

export {
  CLI_PROBE_DEFAULT_TIMEOUT_MS,
  CLI_PROBE_INSTALLATION_SUB_TIMEOUT_MS,
  CLI_PROBE_NETWORK_HINT_MS,
  CLI_PROBE_SLOW_CLI_TIMEOUT_MS,
  CLI_PROBE_SLOW_INSTALLATION_SUB_TIMEOUT_MS,
  CLI_PROBE_UNPACK_HINT_MS,
  buildCliProbeTimeoutDiagnostics,
  cliCatalogIdToShortId,
  getCliProbeProfile,
  getCuratedCliModels,
  getPassiveCliModelCatalog,
  normalizeCliCatalogId,
  parseCodexPassiveModelToml,
  readPassiveCliDefaultModel,
  sanitizeCliModelId,
  shortIdToCliCatalogId,
} from './cli-models.ts';
export type {
  CanonicalCliCatalogId,
  CliProbeProfile,
  CliProbeTimeoutDiagnostics,
  PassiveCliModelCatalog,
  PassiveCliModelOption,
  SupportedCliShortId,
} from './cli-models.ts';

export {
  CLI_PROBE_CACHE_FILENAME,
  CLI_PROBE_CACHE_SCHEMA_VERSION,
  DEFAULT_CLI_AUTH_CACHE_TTL_MS,
  DEFAULT_DYNAMIC_LAUNCHER_CACHE_TTL_MS,
  DEFAULT_NATIVE_BINARY_CACHE_TTL_MS,
  cliProbeProfileKey,
  computeBinaryFingerprint,
  invalidateCliProbeDiskCache,
  isCliProbeAuthCacheFresh,
  isDynamicCliLauncher,
  readCliProbeDiskCache,
  resolveCliProbeCachePath,
  writeCliProbeDiskCache,
} from './cli-probe-cache.ts';
export type {
  BinaryFingerprint,
  CliProbeCacheEntry,
  CliProbeCachePathOptions,
} from './cli-probe-cache.ts';

export {
  DEFAULT_WIN32_PATHEXT,
  discoverOllamaCliBinary,
  ensureWindowsPathextWithPs1,
  extractCrossPlatformBasename,
  findAsdfNodeBinDirs,
  findFnmVersionedBinDirs,
  findMacosClaudeDesktopCliDirs,
  findMiseNodeBinDirs,
  findWindowsCodexDesktopBinDirs,
  findWindowsCodexMsixBinDirs,
  getEnvVar,
  isWindowsAppsPath,
  isWindowsDriveOrUncPath,
  isWindowsExecutableFile,
  joinPathForHost,
  lookupBinaryOnPath,
  normalizePathKey,
  normalizeWindowsDriveLetter,
  parseStrictLoopbackBaseUrl,
  resolveHomeDir,
  resolveLoopbackBaseUrl,
  resolvePlatformScanEnv,
  resolvePlatformUserDirs,
  resolvePosixStandardCliDirs,
  resolveWindowsStandardCliDirs,
  shouldScanSystemDirs,
  stripUtf8Bom,
} from './platform-paths.ts';
export type {
  PlatformUserDirs,
  ResolvePlatformScanEnvOptions,
  WindowsExecutableFsOps,
} from './platform-paths.ts';
export {
  CRITICAL_HYDRATED_ENV_KEYS,
  clearShellEnvHydrationCacheForTests,
  expandWindowsEnvVars,
  hydrateProcessEnvIfNeeded,
  hydrateUserEnvironment,
  isWslMountPathEntry,
  mergeHydratedEnvironment,
  parseWindowsRegQueryOutput,
} from './shell-env.ts';
export type {
  HydrateUserEnvironmentOptions,
  HydratedEnvSource,
  HydratedEnvironmentResult,
} from './shell-env.ts';

export {
  ManifestSecurityError,
  buildCapabilitySummaryFromScan,
  buildNodeCapabilityManifest,
  extractAdvertisedCapabilities,
  localModelCapabilities,
  scanLocalNodeCapabilities,
} from './scanner.ts';

export {
  CapabilityConfigSecurityError,
  DEFAULT_DESKTOP_MAX_CONCURRENCY,
  DEFAULT_HOT_SYNC_DEBOUNCE_MS,
  DEFAULT_TIER_CONFIG,
  NODE_CAPABILITIES_FILE_MODE,
  NodeCapabilitiesWatcher,
  assertConfigFreeOfSecrets,
  loadNodeCapabilitiesConfig,
  mergeScanIntoConfig,
  resolveNodeCapabilitiesConfigPath,
  saveNodeCapabilitiesConfig,
} from './config-store.ts';
export type {
  HotSyncWssClientLike,
  MergeScanIntoConfigResult,
  NodeCapabilitiesWatcherOptions,
} from './config-store.ts';

export {
  CLI_DEFAULT_SOURCES,
  TAKEOVER_HISTORY_SOURCES,
  TAKEOVER_SESSION_DIRS,
  DEFAULT_TAKEOVER_DAYS,
  DEFAULT_TAKEOVER_MAX_BYTES,
  DEFAULT_TAKEOVER_MAX_MESSAGES_PER_PROJECT,
  DEFAULT_TAKEOVER_MAX_MESSAGE_CHARS,
  DEFAULT_TAKEOVER_MAX_PROJECTS,
  DEFAULT_TAKEOVER_MAX_RULE_CHARS,
  MAX_TAKEOVER_MAX_BYTES,
  MIN_TAKEOVER_MAX_BYTES,
  redactTakeoverText,
  resolveTakeoverSessionDir,
  scanLocalHistoryTakeover,
  truncateUnicodeSafe,
} from './history-takeover.ts';
export {
  scanCliHistoryImport,
  importCliHistory,
  deleteImportedCliHistory,
  type CliHistoryImportDb,
  type CliHistoryImportOptions,
  type CliHistoryImportPreview,
  type CliHistoryImportResult,
  type CliHistoryProjectPreview,
  type CliHistorySource,
} from './cli-history-import.ts';
export type {
  HistoryTakeoverScanOptions,
  HistoryTakeoverScanResult,
  TakeoverGitSummary,
  TakeoverHistorySource,
  TakeoverProjectSummary,
  TakeoverRuleDoc,
  TakeoverSourceStats,
  TakeoverUserMessage,
} from './history-takeover.ts';
export { mapScanBatch } from './scan-batch.ts';
