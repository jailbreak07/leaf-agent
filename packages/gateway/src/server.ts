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
import {
  findRecoverableKernelRestartRemoteAttemptInDb,
  tryLockHostWriteback,
} from '../../kernel/src/index.ts';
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

function devCorsOrigins(raw = ''): Set<string> {
  return new Set(raw.split(',').map(item => item.trim()).filter(origin => {
    if (!URL.canParse(origin)) return false;
    const url = new URL(origin);
    return url.origin === origin && ['http:', 'https:'].includes(url.protocol) &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  }));
}

function handleDevCors(req: IncomingMessage, res: ServerResponse, origins: Set<string>): boolean {
  if (!origins.size || !req.url?.startsWith('/api/')) return false;
  res.setHeader('Vary', 'Origin');
  const origin = req.headers.origin;
  if (!origin || !origins.has(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  if (req.method !== 'OPTIONS') {
    allowDevCorsRequest(req);
    return false;
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Accept, Authorization, Content-Type, Last-Event-ID, X-Leaf-Click, X-Leaf-Db-Epoch');
  res.writeHead(204);
  res.end();
  return true;
}

export class GatewayServer {
  readonly config: GatewayConfig;
  readonly store: GatewayRoStore;
  readonly bridge: KernelWriteBridge;
  readonly nodeBridge: GatewayNodeWssBridge;
  readonly auth: GatewayAuth;
  readonly adapters: ImAdapterRegistry;
  readonly outbound: OutboundDispatcher;
  readonly nodeTurnDispatcher: GatewayNodeTurnDispatcher;
  /** Structural runtime boundary used by Gateway lifecycle and routes. */
  readonly nodeTurnRuntime: RemoteTurnRuntime;
  readonly nodeTurnResultStore: NodeTurnResultStoreDb;
  readonly imStateStore: ImStateStore;
  readonly channelVault: ChannelVaultStore;
  readonly channelManager: GatewayChannelManager;
  readonly connectorScope: ChannelConnectorScope;
  private readonly nodeCas: NodeCasPolicy;
  private readonly closeTurnStorage: () => void;
  readonly latencyTracker = new KeyedLatencyTracker();
  readonly eventLoopDelay = new EventLoopDelayTracker();

  private readonly env: NodeJS.ProcessEnv;
  private readonly ownsStore: boolean;
  private readonly ownsBridge: boolean;
  private readonly ownsNodeBridge: boolean;
  private readonly detachNodeBridge: () => void;
  private readonly server: http.Server;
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
      this.imStateStore = new ImStateStore(imStateDbPath);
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
    this.nodeTurnDispatcher = turns.dispatcher;
    this.nodeTurnRuntime = turns.runtime;
    this.nodeTurnResultStore = turns.resultStore;
    this.closeTurnStorage = turns.closeStorage;
    registerNodeDispatchMetricsProvider(this.store, () => {
      const m = this.nodeTurnRuntime?.getMetrics();
      if (!m) return undefined;
      return { mode: m.mode, running: m.running, dispatchedCount: m.dispatchedCount, skippedCount: m.skippedCount, failedDispatchCount: m.failedDispatchCount, inFlightCount: m.inFlightGuardedActors, stickyBindings: m.stickyActors, backedOffActors: m.backedOffActors, nackCooldownNodes: m.nackCooledRuntimes, lastDispatchedAt: m.lastDispatchedAt, lastError: m.lastError };
    });

    this.channelManager = new GatewayChannelManager({
      config: this.config,
      env: this.env,
      store: this.store,
      adapters: this.adapters,
      outbound: this.outbound,
      imStateStore: this.imStateStore,
      vaultStore: this.channelVault,
      initialPlugins,
      skipAutoDiscoverPlugins,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      isLiveWakeupActive: () => Boolean(this.unsubscribeLive) || typeof this.bridge.subscribeLive === 'function',
      createAdapterContext: () => this.createAdapterContext(),
      connectorScope: this.connectorScope,
      onChannelsChanged: () => {
        invalidateResponseCacheDomain(this.store, 'bootstrap');
      },
    });

    const ctx: RouteContext = {
      config: this.config,
      env: this.env,
      store: this.store,
      bridge: this.bridge,
      nodeBridge: this.nodeBridge,
      nodeTurnDispatcher: this.nodeTurnDispatcher,
      nodeTurnRuntime: this.nodeTurnRuntime,
      nodeCas: this.nodeCas,
      ...(opts.nodeCasMaxBytes !== undefined ? { nodeCasMaxBytes: opts.nodeCasMaxBytes } : {}),
      auth: this.auth,
      adapters: this.adapters,
      outbound: this.outbound,
      channels: this.channelManager,
      startedAt: this.startedAt,
      settingsOverlay: this.settingsOverlay,
      settingsStore: this.settingsStore,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      cliEnvironmentReady: opts.cliEnvironmentReady,
      ...(opts.probeCliModels ? { probeCliModels: opts.probeCliModels } : {}),
      ...(opts.runCliOnboardingAction ? { runCliOnboardingAction: opts.runCliOnboardingAction } : {}),
      ...(opts.onSlotReauthenticated ? { onSlotReauthenticated: opts.onSlotReauthenticated } : {}),
      ...(opts.onUpdateDrainChange ? { onUpdateDrainChange: opts.onUpdateDrainChange } : {}),
      ...(opts.scanLocalOnboardingTools ? { scanLocalOnboardingTools: opts.scanLocalOnboardingTools } : {}),
      activeSseCloseFns: this.activeSseCloseFns,
      slowRequestThresholdMs: opts.slowRequestThresholdMs,
      slowLog: opts.slowLog,
      latencyTracker: this.latencyTracker,
      eventLoopDelay: this.eventLoopDelay,
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.deliverableCapTtlMs !== undefined ? { deliverableCapTtlMs: opts.deliverableCapTtlMs } : {}),
    };

    const devOrigins = devCorsOrigins(this.env.LEAF_DEV_CORS_ORIGINS);
    this.server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      if (handleDevCors(req, res, devOrigins)) return;
      if (this.closed && !res.headersSent) {
        res.setHeader('Connection', 'close');
      }
      const onSettled = () => {
        res.off('finish', onSettled);
        res.off('close', onSettled);
        if (this.closed) this.server.closeIdleConnections?.();
      };
      res.once('finish', onSettled);
      res.once('close', onSettled);
      handleGatewayRequest(ctx, req, res).then(() => {
        if (this.closed && this.activeSseCloseFns.size > 0) {
          for (const closeSse of [...this.activeSseCloseFns]) closeSse();
          this.activeSseCloseFns.clear();
        }
      }).catch((err) => {
        if (!res.writableEnded && !res.destroyed) { try { res.destroy(); } catch { /* ignore */ } }
        const errorText = err instanceof Error ? err.message : String(err);
        const ts = Date.now();
        recordRecentGatewayError(ctx.store, { ts, event: 'gateway.request.unhandled_error', error: errorText });
        try { process.stderr.write(`${JSON.stringify({ event: 'gateway.request.unhandled_error', error: errorText, ts })}\n`); } catch { /* ignore */ }
      });
    });
    this.server.on('upgrade', (_req: IncomingMessage, socket: Duplex) => {
      if (this.closed) {
        if (!socket.destroyed) { try { socket.destroy(); } catch { /* ignore */ } }
        return;
      }
      this.activeUpgradedSockets.add(socket);
      socket.once('close', () => {
        this.activeUpgradedSockets.delete(socket);
      });
    });
    this.detachNodeBridge = this.nodeBridge.attachToHttpServer(this.server);
    this.server.keepAliveTimeout = 125_000;
    this.server.headersTimeout = 130_000;
  }

  private createAdapterContext(): ImAdapterContext {
    return {
      connectorScope: this.connectorScope,
      workspaceBudgetBlock: this.adapters.workspaceBudgetBlock,
      onInbound: (msg) => this.adapters.dispatchInbound(msg),
      resolveRoute: async (msg) => ({
        targetActorId: msg.routeHint?.targetActorId ?? 'root',
        issueId: msg.routeHint?.issueId ?? null,
        readUrgency: msg.routeHint?.readUrgency ?? 'now',
      }),
    };
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.listening) return this.address();
    await this.channelManager.initializeStartupChannels();
    const adapterCtx = this.createAdapterContext();
    for (const adapter of this.adapters.list()) {
      try { await adapter.start(adapterCtx); }
      catch (err) {
        process.stderr.write(`${JSON.stringify({ event: 'gateway.adapter.start_failed', channel: adapter.channel, error: sanitizeChannelError(err), ts: Date.now() })}\n`);
      }
    }
    const hasLiveWakeup = typeof this.bridge.subscribeLive === 'function';
    if (hasLiveWakeup) {
      this.outbound.setLiveWakeupActive(true);
      for (const adapter of this.adapters.list()) {
        adapter.setLiveWakeupActive?.(true);
      }
    }
    this.outbound.start();
    this.nodeTurnRuntime.start();
    if (!this.unsubscribeLive && hasLiveWakeup) {
      this.unsubscribeLive = this.bridge.subscribeLive((event) => {
        publishLiveEvent(this.store, event);
        this.nodeTurnRuntime.onKernelLiveEvent(event);
        if (event.kind !== 'token' && event.kind !== 'thinking' && event.kind !== 'tool_stdout') {
          this.outbound.wake();
          for (const adapter of this.adapters.list()) {
            adapter.wakeSync?.();
          }
        }
      });
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => { this.server.off('listening', onListening); reject(err); };
      const onListening = () => { this.server.off('error', onError); this.listening = true; resolve(); };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      const listenHost = this.config.host.trim() || DEFAULT_GATEWAY_HOST;
      this.server.listen(this.config.port, listenHost);
    });
    this.eventLoopDelay.start();
    await prewarmResourcesCpuSnapshot(this.store);
    this.startCliCatalogWarmup();
    // Ensure the first large export starts with a loaded worker while keeping
    // the worker lifetime bounded when a Gateway instance is never started.
    await prewarmWorkspaceExportWorker();
    return this.address();
  }

  private startCliCatalogWarmup(): void {
    const cfg = this.warmCliCatalogsConfig;
    if (!cfg || this.closed || this.warmAbortController) return;
    const controller = new AbortController();
    this.warmAbortController = controller;
    const runWarm = (): void => {
      if (this.closed || controller.signal.aborted || this.warmInFlight) return;
      this.warmInFlight = true;
      const settings = readEffectiveSettings({
        store: this.store,
        settingsStore: this.settingsStore,
        settingsOverlay: this.settingsOverlay,
      });
      void warmCliCatalogs({
        env: this.env,
        settings,
        probeCliModels: this.probeCliModels,
        signal: controller.signal,
      }).catch(() => {
        // Best-effort background CLI catalog warmup/renewal; never crash Gateway.
      }).finally(() => {
        this.warmInFlight = false;
      });
    };
    if (cfg.initialDelayMs !== null) {
      const delayMs = Math.max(0, Math.floor(cfg.initialDelayMs));
      const scheduleInitial = () => {
        if (this.closed || controller.signal.aborted) return;
        if (delayMs === 0) {
          runWarm();
          return;
        }
        this.warmInitialTimer = setTimeout(() => {
          this.warmInitialTimer = null;
          runWarm();
        }, delayMs);
        this.warmInitialTimer.unref?.();
      };
      if (this.cliEnvironmentReady) {
        void this.cliEnvironmentReady.then(scheduleInitial, scheduleInitial);
      } else {
        scheduleInitial();
      }
    }
    if (cfg.refreshIntervalMs > 0) {
      this.warmRefreshTimer = setInterval(runWarm, Math.max(1_000, Math.floor(cfg.refreshIntervalMs)));
      this.warmRefreshTimer.unref?.();
    }
  }

  private stopCliCatalogWarmup(): void {
    if (this.warmInitialTimer) {
      clearTimeout(this.warmInitialTimer);
      this.warmInitialTimer = null;
    }
    if (this.warmRefreshTimer) {
      clearInterval(this.warmRefreshTimer);
      this.warmRefreshTimer = null;
    }
    if (this.warmAbortController) {
      this.warmAbortController.abort();
      this.warmAbortController = null;
    }
  }

  getNodeTurnResult(turnId: string): NodeTurnResultRecord | null {
    return this.nodeTurnRuntime.getTurnResult(turnId);
  }

  listNodeTurnResults(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[] {
    return this.nodeTurnRuntime.listTurnResults(opts);
  }

  address(): { host: string; port: number; url: string } {
    const addr = this.server.address() as AddressInfo | null;
    const host = addr?.address ?? (this.config.host.trim() || DEFAULT_GATEWAY_HOST);
    const port = addr?.port ?? this.config.port;
    return { host, port, url: formatGatewayConnectUrl(host, port) };
  }

  async close(opts?: { drainTimeoutMs?: number }): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const drainTimeoutMs =
      typeof opts?.drainTimeoutMs === 'number' && Number.isFinite(opts.drainTimeoutMs) && opts.drainTimeoutMs >= 0
        ? Math.floor(opts.drainTimeoutMs)
        : this.shutdownDrainTimeoutMs;
    this.closePromise = (async () => {
      this.stopCliCatalogWarmup();
      this.eventLoopDelay.stop();
      for (const closeSse of [...this.activeSseCloseFns]) closeSse();
      this.activeSseCloseFns.clear();
      registerNodeDispatchMetricsProvider(this.store, null);
      if (this.unsubscribeLive) {
        this.unsubscribeLive();
        this.unsubscribeLive = null;
        this.outbound.setLiveWakeupActive(false);
        for (const adapter of this.adapters.list()) {
          adapter.setLiveWakeupActive?.(false);
        }
      }

      // Stop accepting new HTTP connections immediately while keeping store/bridge/plugins alive
      // so in-flight HTTP requests (e.g. POST /api/say) finish cleanly within the drain window.
      let serverClosePromise: Promise<void> | null = null;
      let serverClosed = false;
      const drainStartedAt = Date.now();
      if (this.listening) {
        this.listening = false;
        serverClosePromise = new Promise<void>((resolve) => {
          this.server.close(() => {
            serverClosed = true;
            resolve();
          });
        });
        this.server.closeIdleConnections?.();
      }

      // Stop dispatching new node turns and close owned WS sessions before awaiting HTTP drain
      // so upgraded /ws/node sockets do not stall server.close(). Defer closing nodeBridge
      // (and its owned UDS RPC client) until after HTTP drain finishes so in-flight node HTTP
      // requests (e.g. /api/node/cas/* LeafSig auth) still succeed during drain.
      await this.nodeTurnRuntime.stop();
      this.detachNodeBridge();
      if (this.ownsNodeBridge) await this.nodeBridge.wssServer?.close();
      for (const closeSse of [...this.activeSseCloseFns]) closeSse();
      this.activeSseCloseFns.clear();

      if (serverClosePromise && !serverClosed) {
        this.server.closeIdleConnections?.();
        const remainingMs = Math.max(0, drainTimeoutMs - (Date.now() - drainStartedAt));
        const forceCloseConnections = () => {
          for (const closeSse of [...this.activeSseCloseFns]) closeSse();
          this.activeSseCloseFns.clear();
          this.server.closeAllConnections?.();
          for (const socket of [...this.activeUpgradedSockets]) {
            if (!socket.destroyed) {
              try { socket.destroy(); } catch { /* ignore */ }
            }
          }
          this.activeUpgradedSockets.clear();
        };
        const FORCE_CLOSE_SETTLE_GRACE_MS = 250;
        let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;
        let hardDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              if (forceCloseTimer) { clearTimeout(forceCloseTimer); forceCloseTimer = null; }
              if (hardDeadlineTimer) { clearTimeout(hardDeadlineTimer); hardDeadlineTimer = null; }
              resolve();
            };
            const triggerForceClose = () => {
              if (serverClosed || done) return;
              forceCloseConnections();
              hardDeadlineTimer = setTimeout(finish, FORCE_CLOSE_SETTLE_GRACE_MS);
              hardDeadlineTimer.unref?.();
            };
            if (remainingMs === 0) {
              triggerForceClose();
            } else {
              forceCloseTimer = setTimeout(triggerForceClose, remainingMs);
              forceCloseTimer.unref?.();
            }
            void serverClosePromise!.then(finish);
          });
        } finally {
          if (forceCloseTimer) { clearTimeout(forceCloseTimer); forceCloseTimer = null; }
          if (hardDeadlineTimer) { clearTimeout(hardDeadlineTimer); hardDeadlineTimer = null; }
        }
      }

      if (this.ownsNodeBridge) await this.nodeBridge.close();
      const remainingOutboundDrainMs = Math.max(0, drainTimeoutMs - (Date.now() - drainStartedAt));
      const outboundDrainTimeoutMs =
        drainTimeoutMs === 0
          ? 0
          : Math.max(remainingOutboundDrainMs, Math.min(drainTimeoutMs, 1_000));
      await this.outbound.stop({ drainTimeoutMs: outboundDrainTimeoutMs });
      await this.adapters.stopAll();
      await this.nodeCas.flush().catch(() => {});
      this.nodeCas.close();
      this.closeTurnStorage();
      this.imStateStore.close();
      if (this.ownsBridge) await this.bridge.close();
      if (this.ownsStore) this.store.close();
    })();
    return this.closePromise;
  }
}

export async function startGateway(opts: GatewayServerOptions = {}): Promise<GatewayServer> {
  const gw = new GatewayServer(opts);
  try { await gw.start(); } catch (err) { await gw.close().catch(() => {}); throw err; }
  return gw;
}
