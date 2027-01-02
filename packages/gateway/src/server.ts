import { restoreSavedConcurrency } from './routes/runner-concurrency.ts';
import { actorBudgetBlock } from './routes/workspace-budget.ts';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import {
  DEFAULT_CLI_AUTH_CACHE_TTL_MS,
  createGatewayNodeWssBridge,
  type GatewayNodeTurnDispatcher,
  NodeCasPolicy,
  type NodeTurnResultStoreDb,
  resolveNodeTurnResultsDbPath,
  TURN_BUSY_FEATURE,
  type GatewayNodeTurnDispatcherOptions,
  type GatewayNodeWssBridge,
  type NodeTokenInput,
  type NodeTurnDispatcherStore,
  type NodeTurnResultRecord,
} from '../../node/src/index.ts';
import { findRecoverableKernelRestartRemoteAttemptInDb } from '../../kernel/src/scheduler/turn-attempts/remote-recovery.ts';
import { tryLockHostWriteback } from '../../kernel/src/store/db.ts';
import {
  formatGatewayConnectUrl,
  EventLoopDelayTracker,
  KeyedLatencyTracker,
  recordRecentGatewayError,
} from '../../platform/src/index.ts';
import {
  createTurnDispatchBudgetCommands,
  createTurnDispatchReads,
  databaseReportWorkspace,
  isTerminalActorInDb,
  prewarmWorkspaceExportWorker,
} from '../../store/src/index.ts';
import { ImStateStore, resolveImStateDbPath } from './adapters/im-state-store.ts';
import { createAdapterContext, start, startCliCatalogWarmup, stopCliCatalogWarmup, getNodeTurnResult, listNodeTurnResults, address, close } from './server/lifecycle.ts';
import { setupGatewayTail } from './server/http-tail.ts';
import { ImAdapterRegistry, type ImAdapterContext } from './adapters/interface.ts';
import { GatewayAuth } from './auth.ts';
import { DEFAULT_GATEWAY_HOST, loadGatewayConfig, type GatewayConfig } from './config.ts';
import { UnixKernelBridge, type KernelWriteBridge } from './kernel-bridge.ts';
import { OutboundDispatcher, type OutboundDispatcherOptions } from './outbound-dispatcher.ts';
import {
  sanitizeChannelError,
  type BuiltinChannelPlugin,
} from './builtin-channels.ts';
import { GatewayChannelManager } from './channel-manager.ts';
import { ChannelVaultStore } from './channel-vault-store.ts';
import { resolveChannelConnectorScope, type ChannelConnectorScope } from './connector-layer.ts';
import { linkifyOutboundIssueRefs } from './outbound-linkifier.ts';
import { GatewayRoStore } from './ro-store.ts';
import { handleGatewayRequest, type RouteContext } from './routes.ts';
import {
  allowDevCorsRequest,
  getEphemeralUiState,
  readEffectiveSettings,
} from './routes/context.ts';
import { invalidateResponseCacheDomain } from './routes/response-cache.ts';
import { warmCliCatalogs, type GatewayCliModelsProber } from './routes/onboarding-cli-models.ts';
import type { GatewaySlotReauthenticatedHook, GatewayUpdateDrainHook } from './routes/context.ts';
import type { GatewayCliOnboardingActionRunner } from './routes/onboarding-cli-actions.ts';
import type { GatewayLocalToolsScanner } from './routes/onboarding-local-tools.ts';
import { registerNodeDispatchMetricsProvider } from './routes/agents-and-ops.ts';
import { prewarmResourcesCpuSnapshot } from './routes/resources.ts';
import { publishLiveEvent } from './routes/sync-and-sse.ts';
import { RuntimeSettingsStore } from './settings-store.ts';
import { openGatewayTurnRuntime } from './turn-runtime-factory.ts';
import type { RemoteTurnRuntime } from './turn-runtime.ts';

export type GatewayPluginEntry =
  | BuiltinChannelPlugin<any>
  | { plugin: BuiltinChannelPlugin<any>; config?: unknown };

export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 4_000;

function resolveShutdownDrainTimeoutMs(explicit: number | undefined, env: NodeJS.ProcessEnv): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit);
  }
  const raw = env.LEAF_GATEWAY_SHUTDOWN_DRAIN_MS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
}

export interface GatewayServerOptions extends Partial<GatewayConfig> {
  store?: GatewayRoStore;
  bridge?: KernelWriteBridge;
  adapters?: ImAdapterRegistry;
  plugins?: readonly GatewayPluginEntry[];
  channelConfigs?: Record<string, unknown>;
  autoDiscoverPlugins?: boolean;
  outbound?: Partial<Pick<OutboundDispatcherOptions, 'pollMs' | 'baseBackoffMs' | 'maxBackoffMs' | 'stopDrainTimeoutMs' | 'defaultChatId' | 'channel' | 'log'>>;
  slowRequestThresholdMs?: number;
  slowLog?: (entry: Record<string, unknown>) => void;
  authLog?: (entry: Record<string, unknown>) => void;
  shutdownDrainTimeoutMs?: number;
  maxRevokedTokens?: number;
  now?: () => number;
  deliverableCapTtlMs?: number;
  nodeBridge?: GatewayNodeWssBridge;
  nodeTokens?: NodeTokenInput;
  nodeCasMaxBytes?: number;
  getNodeDispatchPolicy?: GatewayNodeTurnDispatcherOptions['getNodeDispatchPolicy'];
  getPolicyDocument?: GatewayNodeTurnDispatcherOptions['getPolicyDocument'];
  nodeTurnDispatcher?: Partial<Pick<GatewayNodeTurnDispatcherOptions, 'tickMs' | 'syncPollMs' | 'claimGraceMs' | 'baseBackoffMs' | 'maxBackoffMs' | 'nackCooldownMs' | 'soonWakeupMs' | 'batchLimit' | 'policyStatCacheMs' | 'worktreeLeaseTtlMs' | 'worktreeLeaseHeartbeatMs' | 'casKeepaliveMs' | 'ackTimeoutMs' | 'maxTurnDurationMs' | 'persistentMaxTurnDurationMs' | 'turnResultStore' | 'maxStoredTurnResults' | 'onTurnResult' | 'getPolicyDocument' | 'getSettings' | 'log'>>;
  fetchImpl?: typeof fetch;
  cliEnvironmentReady?: Promise<void>;
  probeCliModels?: GatewayCliModelsProber;
  warmCliCatalogs?: boolean | {
    readonly initialDelayMs?: number | null;
    readonly refreshIntervalMs?: number;
  };
  runCliOnboardingAction?: GatewayCliOnboardingActionRunner;
  onSlotReauthenticated?: GatewaySlotReauthenticatedHook;
  onUpdateDrainChange?: GatewayUpdateDrainHook;
  scanLocalOnboardingTools?: GatewayLocalToolsScanner;
  env?: NodeJS.ProcessEnv;
  /** Explicit partner connector scope for managed instances. */
  connectorScope?: Partial<ChannelConnectorScope>;
}

export class GatewayServer {
  readonly config: GatewayConfig;
  readonly store: GatewayRoStore;
  readonly bridge: KernelWriteBridge;
  readonly nodeBridge: GatewayNodeWssBridge;
  readonly auth: GatewayAuth;
  readonly adapters: ImAdapterRegistry;
  readonly outbound: OutboundDispatcher;
  readonly nodeTurnDispatcher!: GatewayNodeTurnDispatcher;
  /** Structural runtime boundary used by Gateway lifecycle and routes. */
  readonly nodeTurnRuntime!: RemoteTurnRuntime;
  readonly nodeTurnResultStore!: NodeTurnResultStoreDb;
  readonly imStateStore: ImStateStore;
  readonly channelVault: ChannelVaultStore;
  readonly channelManager!: GatewayChannelManager;
  readonly connectorScope: ChannelConnectorScope;
  private readonly nodeCas: NodeCasPolicy;
  private readonly closeTurnStorage!: () => void;
  readonly latencyTracker = new KeyedLatencyTracker();
  readonly eventLoopDelay = new EventLoopDelayTracker();

  private readonly env: NodeJS.ProcessEnv;
  private readonly ownsStore: boolean;
  private readonly ownsBridge: boolean;
  private readonly ownsNodeBridge: boolean;
  private readonly detachNodeBridge: () => void;
  private readonly server!: http.Server;
  private readonly shutdownDrainTimeoutMs: number;
  private readonly activeSseCloseFns = new Set<() => void>();
  private readonly activeUpgradedSockets = new Set<Duplex>();
  private readonly settingsOverlay = new Map<string, unknown>();
  private readonly settingsStore: RuntimeSettingsStore;
  private readonly startedAt = Date.now();
  private readonly cliEnvironmentReady?: Promise<void>;
  private readonly probeCliModels?: GatewayCliModelsProber;
  private readonly warmCliCatalogsConfig: { readonly initialDelayMs: number | null; readonly refreshIntervalMs: number } | null;
  private warmAbortController: AbortController | null = null;
  private warmInitialTimer: ReturnType<typeof setTimeout> | null = null;
  private warmRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private warmInFlight = false;
  private unsubscribeLive: (() => void) | null = null;
  private listening = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(opts: GatewayServerOptions = {}) {
    this.config = loadGatewayConfig(opts, opts.env, () => {
      const root = this.store.getAgent(this.store.getRootActorId());
      return root?.kind === 'root' ? root.work_dir : null;
    }, () => this.store.db ? databaseReportWorkspace(this.store.db, this.env) : null);
    this.env = opts.env ?? process.env;
    this.connectorScope = resolveChannelConnectorScope(this.config.settingsPath, this.env, opts.connectorScope);
    this.cliEnvironmentReady = opts.cliEnvironmentReady;
    this.probeCliModels = opts.probeCliModels;
    const warmOpt = opts.warmCliCatalogs ?? (opts.autoDiscoverPlugins === true);
    this.warmCliCatalogsConfig =
      warmOpt === false
        ? null
        : warmOpt === true
          ? { initialDelayMs: 400, refreshIntervalMs: DEFAULT_CLI_AUTH_CACHE_TTL_MS }
          : {
              initialDelayMs: warmOpt.initialDelayMs === undefined ? 400 : warmOpt.initialDelayMs,
              refreshIntervalMs: warmOpt.refreshIntervalMs ?? DEFAULT_CLI_AUTH_CACHE_TTL_MS,
            };
    this.shutdownDrainTimeoutMs = resolveShutdownDrainTimeoutMs(opts.shutdownDrainTimeoutMs, this.env);
    const initialPlugins = opts.plugins ?? [];
    const skipAutoDiscoverPlugins =
      opts.autoDiscoverPlugins === false ||
      (opts.autoDiscoverPlugins !== true && initialPlugins.length > 0);
    this.channelVault = new ChannelVaultStore(
      this.config.channelsVaultPath ?? path.join(path.dirname(this.config.settingsPath), 'vault', 'channels.json'),
    );
    this.settingsStore = new RuntimeSettingsStore(this.config.settingsPath, {
      onExternalReload: () => {
        this.settingsOverlay.clear();
        if (this.store) {
          getEphemeralUiState(this.store).settingsChangedAt.clear();
          invalidateResponseCacheDomain(this.store, 'bootstrap');
        }
      },
    });
    restoreSavedConcurrency(this.config.policyStore, this.settingsStore.readAll().maxConcurrent);
    this.ownsStore = !opts.store;
    this.ownsBridge = !opts.bridge;
    this.ownsNodeBridge = !opts.nodeBridge;

    this.store = opts.store ?? new GatewayRoStore({
      dbPath: this.config.stateDbPath,
      settingsStore: this.settingsStore,
      tracesDir: this.config.tracesDir,
      buildId: this.config.buildId,
      busyTimeoutMs: this.config.busyTimeoutMs,
      cacheSizeKb: this.config.sqliteCacheSizeKb,
    });
    void prewarmResourcesCpuSnapshot(this.store);
    this.bridge = opts.bridge ?? new UnixKernelBridge(this.config.socketPath, this.env);
    this.nodeBridge = opts.nodeBridge ?? createGatewayNodeWssBridge({
      features: [TURN_BUSY_FEATURE],
      env: this.env, nodeTokens: opts.nodeTokens, kernelSocketPath: this.config.socketPath,
      trustProxy: this.config.trustProxy,
      onNodeRegistered: (node) => this.nodeTurnRuntime?.onNodeRegistered(node),
      onNodeHeartbeat: (node, frame) => this.nodeTurnRuntime?.onNodeHeartbeat(node, frame),
      onNodeDisconnected: (nodeId) => this.nodeTurnRuntime?.onNodeDisconnected(nodeId),
      onTurnAck: (frame) => this.nodeTurnRuntime?.onTurnAck(frame.turnId, frame.accepted, frame.reason),
      onTurnProgress: (frame, nodeId) => this.nodeTurnRuntime?.onTurnProgress(frame, nodeId),
      onTurnComplete: (frame, nodeId) => this.nodeTurnRuntime?.onTurnComplete(frame.turnId, frame.outcome, {
        ...(frame.outputSha256 !== undefined ? { outputSha256: frame.outputSha256 } : {}),
        ...(frame.error !== undefined ? { error: frame.error } : {}),
        nodeId,
        leaseEpoch: frame.leaseEpoch,
        completedAt: frame.ts,
      }),
      getDispatchedTurnMeta: (turnId) => this.nodeTurnRuntime?.getDispatchedTurnOwnership(turnId) ?? null,
    });
    this.adapters =
      opts.adapters ??
      new ImAdapterRegistry({
        sink: (post) => this.bridge.postInbox(post),
        store: this.store,
        connectorScope: this.connectorScope,
      });
    this.adapters.workspaceBudgetBlock = () => actorBudgetBlock(this.store, this.settingsStore.readAll(), this.env);

    const isFileUri = this.config.stateDbPath.startsWith('file:');
    const isReadOnlyFileUri = isFileUri && (/(?:[?&])immutable=1(?:&|$)/i.test(this.config.stateDbPath) || /(?:[?&])mode=ro(?:&|$)/i.test(this.config.stateDbPath));
    const imStateDbPath = isReadOnlyFileUri
      ? ':memory:'
      : isFileUri
        ? resolveImStateDbPath(this.config.settingsPath)
        : opts.stateDbPath || !opts.store
          ? resolveImStateDbPath(this.config.stateDbPath)
          : ':memory:';
    const hasConfiguredChannels =
      initialPlugins.length > 0 ||
      Boolean(this.config.pluginsConfigPath) ||
      Boolean(opts.channelConfigs && Object.values(opts.channelConfigs).some((v) => v != null)) ||
      this.channelVault.exists() ||
      this.adapters.list().length > 0;
    try {
      this.imStateStore = new ImStateStore(imStateDbPath, { lazy: !hasConfiguredChannels });
    } catch (err) {
      if (hasConfiguredChannels && !isReadOnlyFileUri) throw err;
      process.stderr.write(`${JSON.stringify({ event: 'gateway.im_state_store_fallback', dbPath: imStateDbPath, error: err instanceof Error ? err.message : String(err) })}\n`);
      this.imStateStore = new ImStateStore(':memory:');
    }
    this.auth = new GatewayAuth(this.config, this.env, {
      rootActorId: () => this.store.getRootActorId(),
      revocationStore: this.imStateStore,
      ...(opts.maxRevokedTokens !== undefined ? { maxRevokedTokens: opts.maxRevokedTokens } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    });

    const getWorkFileRoots = () => this.config.fileReadRoots ?? this.config.workFileRoots;
    for (const adapter of this.adapters.list()) {
      adapter.attachStateStore?.(this.imStateStore);
      adapter.attachSyncWatcher?.(this.store);
    }

    const primaryAdapter = this.adapters.list()[0];
    const defaultChannel = opts.outbound?.channel ?? primaryAdapter?.channel;
    const defaultAdapter = defaultChannel ? this.adapters.get(defaultChannel) : undefined;
    const resolveOutboundWorkFileRoots = () => [...new Set([
      ...getWorkFileRoots(),
      this.config.attachmentsDir,
      this.config.uploadsDir,
    ].filter((r): r is string => Boolean(r && r.trim())))];
    this.outbound = new OutboundDispatcher({
      store: this.store,
      bridge: this.bridge,
      adapters: this.adapters,
      ...(opts.outbound?.channel !== undefined ? { channel: opts.outbound.channel } : {}),
      stateStore: this.imStateStore,
      transformOutbound: this.config.consoleBaseUrl
        ? (text, ctx) => {
            const targetAdapter = this.adapters.get(ctx.channel) ?? this.outbound?.getAdapter(ctx.channel);
            const preserveLocalDeliverablesForAdapter =
              this.config.workFileRoots.length > 0 &&
              Boolean(targetAdapter?.supportsLocalDeliverableUpload);
            return linkifyOutboundIssueRefs(text, this.config.consoleBaseUrl, {
              preserveLocalDeliverablesForAdapter,
            });
          }
        : undefined,
      defaultChatId: opts.outbound?.defaultChatId !== undefined ? opts.outbound.defaultChatId : defaultAdapter?.getDefaultConversationId?.() ?? undefined,
      workFileRoots: resolveOutboundWorkFileRoots,
      pollMs: opts.outbound?.pollMs,
      baseBackoffMs: opts.outbound?.baseBackoffMs,
      maxBackoffMs: opts.outbound?.maxBackoffMs,
      stopDrainTimeoutMs: opts.outbound?.stopDrainTimeoutMs,
      log: opts.outbound?.log,
      env: this.env,
      connectorScope: this.connectorScope,
    });
    const nodeTurnResultsDbPath = isReadOnlyFileUri
      ? ':memory:'
      : isFileUri
        ? resolveNodeTurnResultsDbPath(this.config.settingsPath)
        : opts.stateDbPath || !opts.store
          ? resolveNodeTurnResultsDbPath(this.config.stateDbPath)
          : ':memory:';
    this.nodeCas = new NodeCasPolicy(this.config.tracesDir, this.env);
    const dispatcherStoreDb = (this.store as { db?: Parameters<typeof createTurnDispatchReads>[0] }).db;
    const dispatcherStore: NodeTurnDispatcherStore = {
      tracesDir: this.store.tracesDir,
      ...(dispatcherStoreDb
        ? {
            reads: createTurnDispatchReads(dispatcherStoreDb),
            budgetCommands: createTurnDispatchBudgetCommands(dispatcherStoreDb),
            findRecoverableKernelRestartAttempt: (query, now) =>
              findRecoverableKernelRestartRemoteAttemptInDb(dispatcherStoreDb, query, now),
            tryLockHostWriteback: (input) =>
              tryLockHostWriteback(
                dispatcherStoreDb,
                input.actorId,
                input.workspaceRoot,
                input.issueId,
                input.mode,
                input.deliverablesDir,
              ),
          }
        : {}),
      ...(typeof this.store.getDataVersion === 'function' ? { getDataVersion: () => this.store.getDataVersion() } : {}),
      ...(typeof this.store.getLatestSyncSeq === 'function' ? { getLatestSyncSeq: () => this.store.getLatestSyncSeq() } : {}),
      ...(typeof this.store.getSettings === 'function' ? { getSettings: () => this.store.getSettings() } : {}),
      ...(typeof this.store.getSync === 'function' ? { getSync: (since, limit) => this.store.getSync(since, limit) } : {}),
    };
    const turns = openGatewayTurnRuntime({
      config: this.config,
      resultDbPath: nodeTurnResultsDbPath,
      imStateDbPath,
      channelVault: this.channelVault,
      env: this.env,
      resultStoreStore: this.store,
      dispatcher: {
        nodeBridge: this.nodeBridge,
        store: dispatcherStore,
        kernelSocketPath: this.config.socketPath,
        commitBoundary: this.bridge.commitBoundary?.bind(this.bridge),
        ...(typeof this.bridge.subscribeLive !== 'function'
          ? { onLiveEvent: (event) => { publishLiveEvent(this.store, event); } }
          : {}),
        ...(!this.ownsBridge && typeof this.bridge.drainInbox === 'function'
          ? { drainInbox: (seqs: number[], ownerActorId?: string) => this.bridge.drainInbox!(seqs, ownerActorId) }
          : {}),
        policyStore: this.config.policyStore,
        policyFilePath: this.config.policyFilePath,
        getNodeDispatchPolicy: opts.getNodeDispatchPolicy,
        ...(opts.getPolicyDocument ? { getPolicyDocument: opts.getPolicyDocument } : {}),
        getSettings: () => readEffectiveSettings({
          store: this.store,
          settingsStore: this.settingsStore,
          settingsOverlay: this.settingsOverlay,
        }),
        ...opts.nodeTurnDispatcher,
      },
    });
    setupGatewayTail.call(this, turns, opts, initialPlugins, skipAutoDiscoverPlugins);
    this.detachNodeBridge = this.nodeBridge.attachToHttpServer(this.server);
    this.server.keepAliveTimeout = 125_000;
    this.server.headersTimeout = 130_000;
  }

  private createAdapterContext(): ImAdapterContext {
    return createAdapterContext.call(this);
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    return start.call(this);
  }

  private startCliCatalogWarmup(): void {
    startCliCatalogWarmup.call(this);
  }

  private stopCliCatalogWarmup(): void {
    stopCliCatalogWarmup.call(this);
  }

  getNodeTurnResult(turnId: string): NodeTurnResultRecord | null {
    return getNodeTurnResult.call(this, turnId);
  }

  listNodeTurnResults(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[] {
    return listNodeTurnResults.call(this, opts);
  }

  address(): { host: string; port: number; url: string } {
    return address.call(this);
  }

  async close(opts?: { drainTimeoutMs?: number }): Promise<void> {
    return close.call(this, opts);
  }
}

export async function startGateway(opts: GatewayServerOptions = {}): Promise<GatewayServer> {
  const gw = new GatewayServer(opts);
  try { await gw.start(); } catch (err) { await gw.close().catch(() => {}); throw err; }
  return gw;
}
