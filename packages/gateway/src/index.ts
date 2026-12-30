import { applyGlobalFetchProxyFromEnv, installGracefulShutdownListener, isMainModuleUrl } from '../../platform/src/index.ts';
import { createExecdSlotReauthenticatedHook } from './routes/runtime-pools.ts';
import { startGateway } from './server.ts';

export { loadGatewayConfig, type GatewayConfig, type TrustProxySetting } from './config.ts';
export {
  GatewayAuth,
  isSecureRequest,
  resolveClientIp,
  sendError,
  sendJson,
} from './auth.ts';
export {
  GatewayRoStore,
  type IssueListFilter, type PendingUserInboxRow,
  type WireActor, type WireIssue, type WireIssueDetail, type WireSyncAction,
} from './ro-store.ts';
export { UnixKernelBridge, type KernelWriteBridge } from './kernel-bridge.ts';
export { OutboundDispatcher } from './outbound-dispatcher.ts';
export {
  GatewayServer, startGateway,
  type GatewayServerOptions,
} from './server.ts';
export {
  GatewayTurnRuntimeAdapter,
  createGatewayTurnRuntime,
  type RemoteTurnRuntime,
  type TurnControl,
} from './turn-runtime.ts';
export { handleGatewayRequest, type RouteContext } from './routes.ts';
export { agentSettingKeys, validAgentSetting } from './agent-settings.ts';
export { RuntimeSettingsStore, findSecretViolation } from './settings-store.ts';
export { initialMaxConcurrent } from './routes/runner-concurrency.ts';
export { normalizeGatewayLatencyRoute } from './route-observability.ts';
export {
  checkResolvedDnsForSsrf,
  findBlockedProbeAddressReason,
  findBlockedProviderAddressReason,
  originsMatchForKeyInheritance,
  validateProviderApiKeyEnv,
  type DnsLookupAllFn,
} from './routes/onboarding.ts';
export {
  DEFAULT_CLI_MODELS_TIMEOUT_MS,
  INSTALLATION_SUB_TIMEOUT_MS,
  MAX_CLI_MODELS_TIMEOUT_MS,
  SLOW_CLI_INSTALLATION_SUB_TIMEOUT_MS,
  SLOW_CLI_MODELS_TIMEOUT_MS,
  clearCliModelsCacheForTests,
  probeOarCliModels,
  resolveCliModelsCatalog,
  resolveEffectiveCliModelsTimeoutMs,
  resolveInstallationSubTimeoutMs,
  warmCliCatalogs,
  type CliModelsProbeRequest,
  type CliModelsProbeResult,
  type GatewayCliModelsProber,
  type WarmCliCatalogHarness,
  type WarmCliCatalogsOptions,
} from './routes/onboarding-cli-models.ts';
export {
  cancelCliOnboardingActionJobAsync,
  clearCliOnboardingActionsForTests,
  defaultCliOnboardingActionRunner,
  extractSafeAuthUrl,
  extractSafeDeviceCode,
  findActiveCliOnboardingActionJob,
  getCliOnboardingActionJobAsync,
  getCliOnboardingFallbackCommand,
  isLoopbackRedirectAuthUrl,
  resolveCliOnboardingActionSpec,
  sanitizeActionOutputLines,
  sanitizeOnboardingActionEnv,
  shouldUseCodexDeviceAuth,
  startCliOnboardingActionJob,
  submitCliOnboardingActionInput,
  type CliOnboardingActionCommandSpec,
  type CliOnboardingActionJob,
  type CliOnboardingActionKind,
  type CliOnboardingActionStatus,
  type GatewayCliOnboardingActionRunner,
} from './routes/onboarding-cli-actions.ts';
export {
  scanGatewayLocalTools,
} from './routes/onboarding-local-tools.ts';
export type { GatewaySlotReauthenticatedHook, GatewayUpdateDrainHook } from './routes/context.ts';
export {
  buildIsolatedSlotReauthEnv,
  createExecdSlotReauthenticatedHook,
  detectClientLocality,
  resolveSlotCredentialLockPathForGateway,
  sanitizeRuntimePoolText,
  validateRuntimePoolNodeId,
  validateRuntimePoolSlotId,
  type RuntimePoolSlotView,
} from './routes/runtime-pools.ts';
export {
  ImStateStore, resolveImStateDbPath,
  type PluginDedupStore,
} from './adapters/im-state-store.ts';
export {
  ImAdapterRegistry, inboundToInboxPost,
  type ImAdapter, type ImAdapterContext,
  type ImAdapterHealth, type ImAdapterPairingState, type ImAttachment, type ImDeliveryReceipt,
  type ImInboundMessage, type ImOutboundMessage, type ImRouteTarget,
  type OutboundChannelAdapter,
} from './adapters/interface.ts';
export {
  interpolateEnvVars,
  isAllowedPluginEnvVar,
  listBuiltinChannelDescriptors,
  loadBuiltinChannelPlugin,
  loadConfiguredPlugins,
  resolvePluginsConfigSource,
  sanitizeChannelError,
  type BuiltinChannelLoaderTarget,
  type BuiltinChannelPlugin,
  type ChannelConfigFieldDescriptor,
  type ChannelDeviceSetupPollResult,
  type ChannelDeviceSetupSession,
  type ChannelPluginCapabilities,
  type ChannelPluginContext,
  type ChannelRedactedConfigView,
  type ChannelValidationContext,
  type ChannelValidationResult,
  type InterpolateEnvVarsOptions,
  type PluginConfigEntry,
  type ResolvedBuiltinChannelDescriptor,
} from './builtin-channels.ts';
export {
  CHANNEL_VAULT_MAX_BYTES,
  CHANNEL_VAULT_VERSION,
  ChannelVaultStore,
  isValidChannelId,
  type ChannelVaultDocument,
  type ChannelVaultEntry,
} from './channel-vault-store.ts';
export {
  GatewayChannelManager,
  type ChannelManagerInitialPlugin,
  type GatewayChannelManagerOptions,
} from './channel-manager.ts';
export type {
  ChannelConfigureResult,
  ChannelStatusView,
  GatewayChannelController,
} from './routes/channels.ts';
export {
  assertPathInsideConnectorScope,
  isPathInsideConnectorScope,
  resolveChannelConnectorScope,
  ChannelConnectorRegistry,
  type ChannelAdapter,
  type ChannelConnector,
  type ChannelConnectorScope,
  type ChannelPairingPollResult,
  type ChannelPairingProvider,
  type ChannelPairingSession,
  type ChannelPairingStatus,
  type ChannelProbeResult,
} from './connector-layer.ts';
export {
  MANAGED_RUNTIME_HOST_LABEL,
  extractAssistantRowTokens,
  inferRootRuntimeFromModel,
  isManagedRuntimeForbiddenSettingKey,
  isManagedRuntimeMode,
  readManagedQuotaStatus,
  readManagedQuotaStatusFromDb,
  utc8DayStartMs,
  type ManagedQuotaStatus,
} from './managed-runtime.ts';
export { linkifyOutboundIssueRefs } from './outbound-linkifier.ts';

async function runDirectEntry(): Promise<void> {
  await applyGlobalFetchProxyFromEnv(process.env);
  const gw = await startGateway({
    autoDiscoverPlugins: true,
    warmCliCatalogs: true,
    onSlotReauthenticated: createExecdSlotReauthenticatedHook(process.env),
  });
  const addr = gw.address();
  process.stdout.write(`${JSON.stringify({ event: 'gateway.started', ts: Date.now(), ...addr, stateDbPath: gw.config.stateDbPath, tracesDir: gw.config.tracesDir, socketPath: gw.config.socketPath })}\n`);
  let stopping = false;
  installGracefulShutdownListener(async (sig) => {
    if (stopping) return;
    stopping = true;
    process.stdout.write(`${JSON.stringify({ event: 'gateway.stopping', signal: sig, ts: Date.now() })}\n`);
    await gw.close();
    process.exit(0);
  });
}

if (isMainModuleUrl(import.meta.url)) {
  runDirectEntry().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
