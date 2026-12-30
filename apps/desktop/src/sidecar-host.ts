/** Local execution state and IPC commands forwarded by the desktop host. */
import os from 'node:os';
import path from 'node:path';
import {
  DESKTOP_DEFAULT_MAX_CONCURRENCY, PrivilegedAccessGate,
  type HotSyncWssClientLike, type NodeScanOptions,
} from '../../../packages/node/src/index.ts';
import {
  HostBridgeError,
  type CapabilityConfig, type CapabilityConfigPatch, type ChildNodeConnectionStatus,
  type DesktopControlPolicy, type HostBridgeEvent,
  type HostBridgeKind, type LeafDesktopHostBridge,
  type NodeAuditEntry, type NodeRuntimeStatus, type NodeScanSnapshot,
  type PanicSource, type QuickDispatchOpenRequest,
  type WindowCraftState,
} from '../../../packages/platform/src/desktop-contracts/contracts.ts';
import {
  HOST_BRIDGE_COMMANDS,
} from '../../../packages/platform/src/desktop-contracts/invoke-bridge.ts';
import { DesktopConfigSync } from './config-sync.ts';
import {
  DesktopLifecycleController, resolveDefaultPanicHotkey, type BeginUpdateDrainOptions,
  type DesktopUpdateStatus, type WindowCloseOutcome,
} from './lifecycle.ts';
import { sanitizeFreeText } from './redact.ts';
import { mapNodePlatformToHostPlatform } from './scan-adapter.ts';
import {
  DesktopExtendedController,
  isLocalGatewayUrl,
  validateCapabilityPatch,
  type LocalGatewayAbortResult,
} from './sidecar-extended.ts';

export interface DesktopSidecarHostOptions {
  readonly kind?: Exclude<HostBridgeKind, 'mock'>;
  readonly nodeId?: string;
  readonly nodeName?: string;
  readonly homeDir?: string;
  readonly dataDir?: string;
  readonly configPath?: string;
  readonly auditLogPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly scanOptions?: Omit<NodeScanOptions, 'homeDir' | 'env' | 'platform' | 'now'>;
  readonly wssClient?: HotSyncWssClientLike & {
    setDraining?: (draining: boolean, reason?: string) => void;
    abortActiveTurns?: (reason?: string) => string[];
    getActiveTurnCount?: () => number;
    getPendingCompletionCount?: () => number;
  };
  readonly online?: boolean;
  readonly hotReloadDebounceMs?: number;
  readonly enableHotReloadWatcher?: boolean;
  readonly initialWindow?: Partial<WindowCraftState>;
  readonly hideOnClose?: boolean;
  readonly trayAvailable?: boolean | null;
  readonly maxConcurrency?: number;
  readonly now?: () => number;
  readonly fetchImpl?: typeof fetch;
  /** Optional promise settling once background login-shell env hydration completes. */
  readonly envReady?: Promise<void>;
  /** Maximum initial wait for `envReady` before proceeding and scheduling a post-hydration refresh (default: 2500ms). */
  readonly envReadyTimeoutMs?: number;
}

export const DEFAULT_SIDECAR_HOST_ENV_READY_TIMEOUT_MS = 2_500;

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function formatPanicStopAuditSummary(localAbort: LocalGatewayAbortResult): string {
  const prefix = '急停：已关闭桌面扩展';
  if (localAbort.status === 'unbound') return `${prefix}，未连接本地服务，未能确认中止本机任务`;
  const cause = localAbort.listError === 'timeout' ? '查询本机任务超时'
    : localAbort.listError === 'network_error' ? '本地服务未响应' : '查询本机任务失败';
  if (localAbort.status === 'unreachable') return `${prefix}，${cause}，未发出本机中止请求，未能确认任务已停止`;
  if (localAbort.status === 'incomplete') {
    return `${prefix}，${cause}，列表不完整，已发现 ${localAbort.attempted} 个任务，成功中止 ${localAbort.aborted} 个`;
  }
  if (localAbort.failed > 0) {
    return `${prefix}，已中止 ${localAbort.aborted} 个本机任务，另有 ${localAbort.failed} 个未能确认中止`;
  }
  if (localAbort.cancelledQueued) {
    return `急停：已中止 ${localAbort.aborted} 个本机任务（含 ${localAbort.cancelledQueued} 个排队中的任务）并关闭桌面扩展`;
  }
  if (localAbort.aborted > 0) {
    return `急停：已中止 ${localAbort.aborted} 个运行中的本机任务并关闭桌面扩展`;
  }
  return '急停：已关闭桌面扩展（当前无运行中的本机任务）';
}

function deriveSidecarIdentity(opts: DesktopSidecarHostOptions): {
  nodeId: string;
  nodeName: string;
} {
  const hostName = os.hostname() || 'leaf-desktop';
  const nodeId = opts.nodeId ?? `node-${hostName.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 32)}`;
  const nodeName = sanitizeFreeText(opts.nodeName ?? hostName);
  return { nodeId, nodeName };
}

export class DesktopSidecarHost implements LeafDesktopHostBridge {
  readonly kind: Exclude<HostBridgeKind, 'mock'>;
  readonly platform: NodeJS.Platform;
  readonly configPath: string;
  readonly privilegedGate: PrivilegedAccessGate;
  readonly lifecycle: DesktopLifecycleController;
  readonly onRedaction = (count: number, surface: string): void => this.recordOutboundRedaction(count, surface);

  #nodeId: string;
  readonly #nodeName: string;
  readonly #now: () => number;
  readonly #sync: DesktopConfigSync;
  readonly #ext: DesktopExtendedController;
  readonly #wssClient?: DesktopSidecarHostOptions['wssClient'];
  readonly #envReady?: Promise<void>;
  readonly #envReadyTimeoutMs: number;
  #envReadySettled = false;
  #envReadyTimedOut = false;
  #scanStarted = false;
  #envRefresh?: Promise<NodeScanSnapshot>;

  readonly #listeners = new Set<(event: HostBridgeEvent) => void>();
  #desktopControl: DesktopControlPolicy;
  #paused = false;
  #pausedMutatedInSession = false;
  #panicMutatedInSession = false;
  #updateDrainSyncChain: Promise<number> = Promise.resolve(0);
  #updateDrainController = new AbortController();
  #updateDrainTimer?: NodeJS.Timeout;
  #online = true;
  #childConnection: ChildNodeConnectionStatus | null | undefined = undefined;
  #closed = false;
  #lastPanicAt = 0;
  #closePromise: Promise<void> | null = null;
  #updatedAt: string;
  #localCredentials = false;
  #panic: CapabilityConfig['panic'] = { engaged: false, engagedAt: null, source: null };
  #auditSeq = 0;

  constructor(opts: DesktopSidecarHostOptions = {}) {
    this.kind = opts.kind ?? 'tauri';
    this.#now = opts.now ?? (() => Date.now());
    const platform = opts.platform ?? process.platform;
    this.platform = platform;
    const baseEnv = opts.env ?? process.env;
    this.#desktopControl = {
      ...(baseEnv.LEAF_ISOLATED_INSTANCE === '1'
        ? { panicHotkey: '未绑定' }
        : { panicHotkey: resolveDefaultPanicHotkey(platform), panicHotkeyRegistered: true }),
      platform: mapNodePlatformToHostPlatform(platform),
    };
    const explicitDataDir = opts.dataDir?.trim() || undefined;
    const env = explicitDataDir ? { ...baseEnv, LEAF_DATA_DIR: explicitDataDir } : baseEnv;
    const maxConcurrency = Math.max(1, opts.maxConcurrency ?? DESKTOP_DEFAULT_MAX_CONCURRENCY);
    this.#wssClient = opts.wssClient;
    this.#envReady = opts.envReady;
    this.#envReadyTimeoutMs = Math.max(0, Math.trunc(opts.envReadyTimeoutMs ?? DEFAULT_SIDECAR_HOST_ENV_READY_TIMEOUT_MS));
    if (this.#envReady) {
      const onEnvReadySettled = () => {
        this.#envReadySettled = true;
        if (this.#envReadyTimedOut && !this.#closed) {
          this.notifyEnvHydrated();
        }
      };
      void this.#envReady.then(onEnvReadySettled, onEnvReadySettled);
    }
    this.#online = opts.online ?? (opts.wssClient ? false : true);

    const identity = deriveSidecarIdentity(opts);
    this.#nodeId = identity.nodeId;
    this.#nodeName = identity.nodeName;
    this.#updatedAt = this.#iso();
    this.privilegedGate = new PrivilegedAccessGate({
      auditLogPath: opts.auditLogPath,
      homeDir: opts.homeDir,
      env,
      platform,
      now: this.#now,
    });
    this.#sync = new DesktopConfigSync({
      nodeId: this.nodeId, nodeName: this.#nodeName,
      configPath: opts.configPath, homeDir: opts.homeDir, env, platform, maxConcurrency,
      scanOptions: opts.scanOptions ?? {}, wssClient: opts.wssClient,
      hotReloadDebounceMs: opts.hotReloadDebounceMs,
      enableHotReloadWatcher: opts.enableHotReloadWatcher !== false,
      now: this.#now,
      onExternalDiskSynced: (securityClamped) => {
        if (this.#closed) return;
        if (securityClamped) this.#recordAudit('fail_closed', 'denied', '检测到外部修改能力配置文件，已恢复安全配置');
        this.#publishConfig();
      },
    });
    this.configPath = this.#sync.configPath;
    this.#ext = new DesktopExtendedController({
      statePath: path.join(path.dirname(this.configPath), 'desktop-sidecar-state.json'),
      platform, homeDir: opts.homeDir, env, now: this.#now,
      fetchImpl: opts.fetchImpl,
    });
    this.#paused = this.#ext.paused;
    this.#desktopControl = {
      ...this.#desktopControl,
      quickDispatchHotkeyEnabled: this.#ext.quickDispatchHotkeyEnabled,
    };
    if (this.#ext.corruptedStateBackupPath) this.#recordAudit('fail_closed', 'denied', '检测到损坏的桌面状态配置文件，已按安全默认配置恢复');

    const persistedWindow = this.#ext.windowCraft;
    const initialWindow =
      persistedWindow || opts.initialWindow
        ? { ...persistedWindow, ...opts.initialWindow }
        : undefined;
    const initialHideOnClose = opts.hideOnClose ?? persistedWindow?.hideOnClose;

    this.lifecycle = new DesktopLifecycleController({
      platform,
      initialWindow,
      hideOnClose: initialHideOnClose,
      trayAvailable: opts.trayAvailable,
      now: this.#now,
      onWindowChange: (state) => this.#emit({ type: 'window', state }),
      onWindowPreferenceChange: (state) => {
        if (this.#closed) return;
        this.#ext.setWindowCraft({
          fullscreen: state.fullscreen,
          focused: state.focused,
          appearance: state.appearance,
          prefersReducedTransparency: state.prefersReducedTransparency,
          prefersReducedMotion: state.prefersReducedMotion,
          hideOnClose: state.hideOnClose,
        });
      },
    });

    const hydrated = this.#sync.hydrateFromDisk();
    if (hydrated.corruptedBackupPath) this.#recordAudit('fail_closed', 'denied', '检测到损坏的节点能力配置文件，已按安全默认配置恢复');
    this.#localCredentials = hydrated.tier2Enabled;
    if (this.#ext.panicEngaged) this.#engagePanic(this.#ext.panicSource ?? 'hotkey');
    if (hydrated.needsTierRewrite) this.#persistNodeConfig();
    if (this.#paused || this.#panic.engaged) this.#syncWssDrainState();
    this.#sync.startWatcher();
  }

  recordOutboundRedaction(count: number, _surface = 'ipc'): void {
    if (count > 0) this.#recordAudit('secret_redacted', 'redacted', `已移除 ${count} 段敏感内容`);
  }
  get nodeId(): string { return this.#nodeId; }
  getAuthoritativeManifestUpdate() { return this.#sync.getAuthoritativeManifestUpdate(); }
  setNodeId(nextNodeId: string): NodeRuntimeStatus {
    const trimmed = nextNodeId.trim();
    if (!trimmed || this.#closed || this.#nodeId === trimmed) return this.#buildNodeStatus();
    this.#nodeId = trimmed; this.#sync.setNodeId(trimmed); this.#updatedAt = this.#iso();
    const status = this.#buildNodeStatus();
    this.#emit({ type: 'runtime', status }); this.#emit({ type: 'config', config: this.#buildCapabilityConfig() });
    return status;
  }
  async getNodeStatus(): Promise<NodeRuntimeStatus & { activeTaskCountKnown?: boolean; gatewayBusyActorsUnknown?: boolean; localOnly?: boolean }> {
    const gwProbe = await this.#ext.probeGatewayBusyActors();
    const remoteTasks = this.#getRemoteTaskCount();
    const base = this.#buildNodeStatus();
    if (gwProbe.status === 'unknown') {
      return {
        ...base,
        localOnly: false,
        activeTaskCountKnown: false,
        gatewayBusyActorsUnknown: true,
      };
    }
    const gwBusy = gwProbe.status === 'ok' ? gwProbe.busy : 0;
    const drainTurns =
      gwProbe.status === 'ok' && this.lifecycle.isDrainingForUpdate
        ? await this.#syncUpdateDrain('probe')
        : 0;
    return {
      ...base,
      localOnly: false,
      activeTaskCount: Math.max(gwBusy, drainTurns) + remoteTasks,
      activeTaskCountKnown: true,
      gatewayBusyActorsUnknown: false,
    };
  }
  notifyActiveTasksChanged(): void {
    if (this.#closed) return;
    this.#emit({ type: 'runtime', status: this.#buildNodeStatus() });
  }
  setRegisteredPanicHotkey(label: string | null, registered: boolean): CapabilityConfig {
    const trimmed = typeof label === 'string' && label.trim() ? sanitizeFreeText(label.trim()) : '';
    this.#desktopControl = {
      ...this.#desktopControl,
      panicHotkey: registered && trimmed ? trimmed : '未绑定',
      panicHotkeyRegistered: registered && Boolean(trimmed),
      platform: mapNodePlatformToHostPlatform(this.platform),
    };
    return this.#publishConfig();
  }
  setOnline(online: boolean): NodeRuntimeStatus {
    const next = Boolean(online);
    if (this.#closed || this.#online === next) return this.#buildNodeStatus();
    this.#online = next; this.#updatedAt = this.#iso();
    const status = this.#buildNodeStatus();
    this.#emit({ type: 'runtime', status }); this.#emit({ type: 'config', config: this.#buildCapabilityConfig() });
    return status;
  }
  setChildConnection(next: ChildNodeConnectionStatus | null, online?: boolean): NodeRuntimeStatus {
    if (this.#closed) return this.#buildNodeStatus();
    const prev = this.#childConnection;
    const sameChild =
      prev === next ||
      (prev !== undefined &&
        prev !== null &&
        next !== null &&
        prev.state === next.state &&
        prev.nodeId === next.nodeId &&
        prev.wsUrl === next.wsUrl &&
        (prev.baseUrl ?? '') === (next.baseUrl ?? '') &&
        (prev.owner ?? '') === (next.owner ?? '') &&
        (prev.reason ?? null) === (next.reason ?? null));
    const nextOnline = online !== undefined ? Boolean(online) : this.#online;
    const onlineChanged = this.#online !== nextOnline;
    if (sameChild && !onlineChanged) return this.#buildNodeStatus();
    this.#childConnection = next ? { ...next } : null;
    this.#online = nextOnline;
    this.#updatedAt = this.#iso();
    const status = this.#buildNodeStatus();
    this.#emit({ type: 'runtime', status });
    if (onlineChanged) this.#emit({ type: 'config', config: this.#buildCapabilityConfig() });
    return status;
  }
  setGatewayUrl(url: string | null): void {
    this.#resetUpdateDrainSync();
    this.#ext.setGatewayUrl(url);
  }
  getGatewayUrl(): string | null {
    return this.#ext.getGatewayUrl();
  }
  async #awaitEnvReady(signal?: AbortSignal): Promise<void> {
    if (!this.#envReady || this.#envReadySettled || this.#envReadyTimedOut || this.#closed) return;
    if (signal?.aborted) return;
    if (this.#envReadyTimeoutMs <= 0) {
      this.#envReadyTimedOut = true;
      return;
    }
    const outcome = await new Promise<'ready' | 'timeout' | 'aborted'>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        resolve('aborted');
      };
      const onSettled = () => {
        cleanup();
        resolve('ready');
      };
      timer = setTimeout(() => {
        cleanup();
        resolve('timeout');
      }, this.#envReadyTimeoutMs);
      timer.unref?.();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      void this.#envReady!.then(onSettled, onSettled);
    });
    if (outcome === 'ready') {
      this.#envReadySettled = true;
    } else if (outcome === 'timeout' && !this.#envReadySettled) {
      this.#envReadyTimedOut = true;
    }
  }
  async invoke(command: string, args?: Record<string, unknown>): Promise<unknown> {
    const C = HOST_BRIDGE_COMMANDS;
    const unwrap = (key: string): unknown =>
      args === undefined ? undefined : !isPlainRecord(args) ? args : Object.hasOwn(args, key) ? args[key] : args;

    switch (command) {
      case C.scanLocalTools: {
        const rawOpts = args === undefined ? undefined : unwrap('opts');
        const quick = isPlainRecord(rawOpts) && typeof rawOpts.quick === 'boolean' ? rawOpts.quick : undefined;
        return await this.scanLocalTools(quick !== undefined ? { quick } : undefined);
      }
      case C.getCapabilityConfig: return await this.getCapabilityConfig();
      case C.saveCapabilityConfig: return await this.saveCapabilityConfig(unwrap('patch') as CapabilityConfigPatch);
      case C.pauseNode: return await this.pauseNode(unwrap('request') as { paused: boolean });
      case C.panicStop: return await this.panicStop(unwrap('request') as { source: PanicSource });
      case C.getNodeStatus: return await this.getNodeStatus();
      case C.openQuickDispatch: return await this.openQuickDispatch(unwrap('request') as QuickDispatchOpenRequest);
      default:
        throw new HostBridgeError('not_found', `未知的桌面宿主命令：${sanitizeFreeText(String(command))}`);
    }
  }

  notifyEnvHydrated(): void {
    // A scan still waiting for envReady will pick up the new environment itself.
    if (!this.#scanStarted || this.#closed) return;
    this.#sync.invalidateScan();
    this.#envRefresh = this.scanLocalTools({ quick: false });
    void this.#envRefresh.catch(() => {});
  }

  async scanLocalTools(options?: { signal?: AbortSignal; quick?: boolean }): Promise<NodeScanSnapshot> {
    this.#assertOpen();
    if (options?.signal?.aborted) throw new HostBridgeError('unavailable', '扫描已取消');
    // Quick discovery skips auth, but it still needs the login shell's search path.
    await this.#awaitEnvReady(options?.signal);
    this.#assertOpen();
    if (options?.signal?.aborted) throw new HostBridgeError('unavailable', '扫描已取消');
    this.#scanStarted = true;
    const refresh = this.#envRefresh;
    const quick = options?.quick ?? false;
    const { scan, snapshot } = await this.#sync.runFullScan(quick);
    this.#assertOpen();
    if (options?.signal?.aborted) throw new HostBridgeError('unavailable', '扫描已取消');
    // A pre-recovery probe may finish last. Join the replacement instead of
    // publishing or persisting stale credentials and paths over its result.
    if (this.#envRefresh && refresh !== this.#envRefresh) return this.#envRefresh;
    this.#sync.acceptScan(scan, quick);
    this.#persistNodeConfig();
    this.#recordAudit('scan', 'info', `扫描本机工具，用时 ${(snapshot.scanLatencyMs / 1000).toFixed(1)} 秒`);
    this.#emit({ type: 'scan', snapshot });
    return snapshot;
  }

  async getCapabilityConfig(): Promise<CapabilityConfig> {
    return this.#buildCapabilityConfig();
  }

  async saveCapabilityConfig(patch: CapabilityConfigPatch): Promise<CapabilityConfig> {
    this.#assertOpen();
    const validated = validateCapabilityPatch(patch, this.#desktopControl);
    if (validated.desktopControl !== undefined) {
      this.#desktopControl = validated.desktopControl;
      if (validated.desktopControl.quickDispatchHotkeyEnabled !== undefined) {
        this.#ext.setQuickDispatchHotkeyEnabled(validated.desktopControl.quickDispatchHotkeyEnabled);
      }
    }
    return this.#publishConfig();
  }

  async pauseNode(req: { paused: boolean }): Promise<NodeRuntimeStatus> {
    this.#assertOpen();
    if (!isPlainRecord(req) || typeof req.paused !== 'boolean') {
      throw new HostBridgeError('fail_closed', '节点暂停参数无效');
    }
    const clearedPanic = !req.paused && this.#clearPanic();
    if (clearedPanic) this.#persistNodeConfig();
    this.#paused = req.paused;
    this.#pausedMutatedInSession = true;
    if (clearedPanic) this.#panicMutatedInSession = true;
    this.#ext.setExecutionHold({
      paused: this.#paused,
      ...(clearedPanic ? { panicEngaged: false, panicEngagedAt: null, panicSource: null } : {}),
    });
    this.#syncWssDrainState();
    this.#recordAudit(
      this.#paused ? 'node_paused' : 'node_resumed',
      'info',
      this.#paused ? '已暂停接收快速派发与远端节点任务' : '已恢复接收快速派发与远端节点任务',
    );
    const runtime = this.#buildNodeStatus();
    this.#emit({ type: 'runtime', status: runtime });
    this.#publishConfig();
    const stillPanicked = this.#panic.engaged;
    await this.#ext.syncExecutionHoldToLocalGateway({
      paused: this.#paused,
      ...(clearedPanic ? { panicEngaged: false, panicEngagedAt: null } : {}),
      effectiveHoldReason: stillPanicked ? 'panic_stop' : this.#paused ? 'node_paused' : undefined,
    });
    return runtime;
  }

  /**
   * Reconciles sidecar pause & panic hold state with the bound local Gateway
   * (`desktop.paused`, `desktop.panicEngaged`) after gateway binding/reconnection
   * so sidecar/service restarts stay fail-closed and keep `runner-inline-1` gated.
   */
  async reconcilePausedWithLocalGateway(): Promise<boolean> {
    if (this.#closed) return this.#paused;
    const gatewayBase = this.getGatewayUrl();
    if (!gatewayBase) return this.#paused;
    if (this.#pausedMutatedInSession || this.#panicMutatedInSession) {
      const panicked = this.#panic.engaged;
      await this.#ext.syncExecutionHoldToLocalGateway({
        ...(this.#pausedMutatedInSession ? { paused: this.#paused } : {}),
        ...(this.#panicMutatedInSession
          ? { panicEngaged: panicked, panicEngagedAt: panicked ? this.#panic.engagedAt : null }
          : {}),
        effectiveHoldReason: panicked ? 'panic_stop' : this.#paused ? 'node_paused' : undefined,
      });
      return this.#paused;
    }
    const gwState = await this.#ext.readLocalGatewayExecutionState();
    if (
      this.#closed ||
      this.#pausedMutatedInSession ||
      this.#panicMutatedInSession ||
      gatewayBase !== this.getGatewayUrl()
    ) {
      return this.#paused;
    }
    if (gwState === null) {
      const panicked = this.#panic.engaged;
      if (this.#paused || panicked) {
        await this.#ext.syncExecutionHoldToLocalGateway({
          ...(this.#paused ? { paused: true } : {}),
          ...(panicked ? { panicEngaged: true, panicEngagedAt: this.#panic.engagedAt } : {}),
          effectiveHoldReason: panicked ? 'panic_stop' : 'node_paused',
        });
      }
      return this.#paused;
    }

    let stateChanged = false;
    let needsSettingsPush = false;
    const settingsToPush: {
      paused?: boolean;
      panicEngaged?: boolean;
      panicEngagedAt?: string | null;
    } = {};

    if (gwState.paused === null) {
      if (this.#paused) {
        needsSettingsPush = true;
        settingsToPush.paused = true;
      }
    } else if (gwState.paused !== this.#paused) {
      this.#paused = gwState.paused;
      this.#ext.setPaused(gwState.paused);
      stateChanged = true;
    }

    const sidecarPanicked = this.#panic.engaged;
    if (sidecarPanicked && gwState.panicEngaged !== true) {
      needsSettingsPush = true;
      settingsToPush.panicEngaged = true;
      settingsToPush.panicEngagedAt = this.#panic.engagedAt;
    } else if (!sidecarPanicked && gwState.panicEngaged === true) {
      await this.#engagePanic('hotkey');
      this.#ext.setPanicState({
        engaged: true,
        engagedAt: gwState.panicEngagedAt ?? this.#panic.engagedAt,
        source: 'hotkey',
      });
      this.#persistNodeConfig();
      stateChanged = true;
    }

    if (stateChanged) {
      this.#syncWssDrainState();
      this.#emit({ type: 'runtime', status: this.#buildNodeStatus() });
      this.#publishConfig();
    }

    const effectiveHoldReason = this.#panic.engaged
      ? 'panic_stop'
      : this.#paused
        ? 'node_paused'
        : undefined;
    if (needsSettingsPush) {
      await this.#ext.syncExecutionHoldToLocalGateway({
        ...settingsToPush,
        effectiveHoldReason,
      });
    } else if (effectiveHoldReason !== undefined) {
      await this.#ext.requestLocalGatewayDrain({ draining: true, reason: effectiveHoldReason });
    }
    return this.#paused;
  }

  async panicStop(req: { source: PanicSource; requestedAt?: number; reconcile?: boolean }): Promise<CapabilityConfig> {
    this.#assertOpen();
    const requestedAt = req?.requestedAt;
    if ((requestedAt !== undefined || req?.reconcile) &&
        (typeof requestedAt !== 'number' || !Number.isSafeInteger(requestedAt) || requestedAt <= 0)) {
      throw new HostBridgeError('fail_closed', '无效的急停时间');
    }
    if (req?.reconcile && requestedAt !== undefined && requestedAt <= this.#lastPanicAt) {
      return this.#buildCapabilityConfig();
    }
    const source = req.source;
    if (!this.#panic.engaged) this.#engagePanic(source);
    this.#panicMutatedInSession = true;
    this.#syncWssDrainState();
    // A reconnect cannot safely replay actor-wide WSS or process kills.
    if (!req?.reconcile) this.#wssClient?.abortActiveTurns?.(`panic_stop:${source}`);
    this.#persistNodeConfig();
    void this.#sync.pushCurrentManifestNow();
    let published = this.#publishConfig();
    const localAbort = await this.#ext.engagePanicAndAbortLocalGateway(
        `panic_stop:${source}`,
        this.#panic.engagedAt,
        requestedAt,
        req?.reconcile,
      );
    const confirmed = localAbort.status === 'ok' && !localAbort.failed;
    const summary = formatPanicStopAuditSummary(localAbort);
    if (requestedAt !== undefined && confirmed) {
      this.#lastPanicAt = Math.max(this.#lastPanicAt, requestedAt);
    }
    if (!this.#closed) {
      this.#panic.localAbort = confirmed ? 'confirmed' : 'unconfirmed';
      published = this.#publishConfig();
      this.#recordAudit('panic_stop', 'info', summary, 'owner');
      if (localAbort.aborted > 0) {
        this.#emit({ type: 'runtime', status: this.#buildNodeStatus() });
      }
    }
    // Native calls use requestedAt and treat RPC success as an acknowledgement.
    // Keep the panic latch engaged and let the shell reconcile the same cutoff on reconnect.
    if (requestedAt !== undefined && !confirmed) throw new HostBridgeError('unavailable', summary);
    return published;
  }

  async openQuickDispatch(req: QuickDispatchOpenRequest): Promise<{ opened: boolean }> {
    this.#assertOpen();
    if (
      !isPlainRecord(req) ||
      (req.origin !== 'hotkey' && req.origin !== 'menubar' && req.origin !== 'ui') ||
      (req.prefill !== undefined && typeof req.prefill !== 'string')
    ) {
      throw new HostBridgeError('fail_closed', '快速派发打开参数无效');
    }
    const sanitizedReq: QuickDispatchOpenRequest =
      req.prefill === undefined
        ? { origin: req.origin }
        : { origin: req.origin, prefill: sanitizeFreeText(req.prefill) };
    this.#emit({ type: 'quick_dispatch_requested', request: sanitizedReq });
    return { opened: true };
  }

  subscribe(listener: (event: HostBridgeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  handleWindowCloseRequested(): WindowCloseOutcome {
    const outcome = this.lifecycle.handleWindowCloseRequested(this.#online);
    if (!outcome.hidden && outcome.shouldExitProcess && this.#getRemoteTaskCount() > 0) {
      return { ...outcome, shouldExitProcess: false };
    }
    return outcome;
  }
  showWindow(): WindowCraftState { return this.lifecycle.showWindow(); }
  updateWindowCraftState(patch: Partial<WindowCraftState>): WindowCraftState { return this.lifecycle.updateWindowCraftState(patch); }
  setTrayAvailable(available: boolean | null): WindowCraftState { return this.lifecycle.setTrayAvailable(available); }
  stageUpdate(input: { version: string; artifactPath: string; sha256: string }): DesktopUpdateStatus { return this.#withRemoteUpdateStatus(this.lifecycle.stageUpdate(input)); }
  beginUpdateDrain(options?: BeginUpdateDrainOptions): DesktopUpdateStatus {
    const s = this.lifecycle.beginUpdateDrain(options);
    this.#syncWssDrainState();
    this.#resetUpdateDrainSync();
    void this.#syncUpdateDrain('change');
    return this.#withRemoteUpdateStatus(s);
  }
  cancelUpdateDrain(): DesktopUpdateStatus {
    const s = this.lifecycle.cancelUpdateDrain();
    this.#syncWssDrainState();
    this.#resetUpdateDrainSync();
    void this.#syncUpdateDrain('change');
    return this.#withRemoteUpdateStatus(s);
  }
  getUpdateStatus(): DesktopUpdateStatus { return this.#withRemoteUpdateStatus(this.lifecycle.getUpdateStatus()); }
  async reconcileUpdateDrainWithLocalGateway(): Promise<void> {
    if (this.#closed) return;
    if (this.lifecycle.isDrainingForUpdate) {
      await this.#syncUpdateDrain('change');
    } else {
      // Rust replays an active installer drain just after binding a new Worker.
      // Give that frame precedence over clearing a previous Worker's stale hold.
      this.#scheduleUpdateDrainSync(250);
    }
  }
  async waitForUpdateDrainSync(): Promise<void> {
    await this.#updateDrainSyncChain;
  }
  #resetUpdateDrainSync(): void {
    clearTimeout(this.#updateDrainTimer);
    this.#updateDrainController.abort();
    this.#updateDrainController = new AbortController();
  }
  #scheduleUpdateDrainSync(delayMs: number, retry = false): void {
    clearTimeout(this.#updateDrainTimer);
    this.#updateDrainTimer = setTimeout(() => {
      if (retry) void this.#syncUpdateDrain('retry', Math.min(5_000, delayMs * 2));
      else void this.#syncUpdateDrain('check');
    }, delayMs).unref();
  }
  #syncUpdateDrain(mode: 'change' | 'probe' | 'check' | 'retry', retryMs = 100): Promise<number> {
    const { signal } = this.#updateDrainController;
    const run = this.#updateDrainSyncChain.then(async () => {
      const gateway = this.getGatewayUrl();
      if (signal.aborted || this.#closed || !gateway || !isLocalGatewayUrl(gateway)) return 0;
      const draining = this.lifecycle.isDrainingForUpdate;
      if (mode === 'probe' && !draining) return 0;
      const write = () => this.#ext.requestLocalGatewayDrain({ draining, reason: 'update_drain' }, signal);
      let state = mode === 'check' ? await this.#ext.requestLocalGatewayDrain(undefined, signal) : await write();
      if (signal.aborted) return 0;
      if (state?.draining !== draining && (mode === 'check' || (mode === 'change' && !draining))) {
        state = await write();
      }
      if (signal.aborted) return 0;
      // A lost response can mean the change was already applied. Require an
      // acknowledgement of the desired value and keep only one retry outstanding.
      if (state?.draining !== draining) this.#scheduleUpdateDrainSync(retryMs, true);
      else this.#scheduleUpdateDrainSync(60_000);
      return state?.activeTurnCount ?? 0;
    });
    this.#updateDrainSyncChain = run.catch(() => 0);
    return this.#updateDrainSyncChain;
  }
  async getLiveUpdateStatus(): Promise<DesktopUpdateStatus> {
    const base = this.#withRemoteUpdateStatus(this.lifecycle.getUpdateStatus());
    const gwProbe = await this.#ext.probeGatewayBusyActors();
    if (gwProbe.status === 'unbound') return base;
    if (gwProbe.status === 'unknown') {
      return {
        ...base,
        readyToRestart: false,
      };
    }
    const remoteTasks = this.#getRemoteTaskCount();
    const drainTurns = base.draining ? await this.#syncUpdateDrain('probe') : 0;
    const stillDraining = this.lifecycle.isDrainingForUpdate;
    const activeTaskCount = Math.max(gwProbe.busy, drainTurns) + remoteTasks;
    return {
      ...base,
      draining: stillDraining,
      activeTaskCount,
      readyToRestart: stillDraining && activeTaskCount === 0,
    };
  }

  async close(): Promise<void> {
    if (this.#closePromise) return await this.#closePromise;
    if (this.#closed) return;
    this.#closePromise = (async () => {
      this.#closed = true; this.#online = false;
      this.#resetUpdateDrainSync();
      this.#sync.close();
    })();
    return await this.#closePromise;
  }

  #assertOpen(): void { if (this.#closed) throw new HostBridgeError('fail_closed', '桌面宿主已关闭'); }
  #iso(ms = this.#now()): string { return new Date(ms).toISOString(); }
  #persistNodeConfig(): void { if (!this.#closed) this.#sync.persist(this.#localCredentials); }
  #syncWssDrainState(): void {
    const panicked = this.#panic.engaged;
    const draining = panicked || this.#paused || this.lifecycle.isDrainingForUpdate;
    const reason = panicked ? 'panic_stop' : this.#paused ? 'node_paused' : draining ? 'update_drain' : undefined;
    this.#wssClient?.setDraining?.(draining, reason);
    void this.#wssClient
      ?.flushHeartbeat?.({
        immediate: true,
        status: draining ? 'draining' : 'online',
        ...(reason ? { drainReason: reason } : {}),
      })
      .catch(() => false);
  }
  #emit(event: HostBridgeEvent): void {
    if (this.#closed) return;
    for (const listener of [...this.#listeners]) {
      try { listener(event); } catch { /* isolate subscriber exceptions */ }
    }
  }
  #buildCapabilityConfig(): CapabilityConfig {
    return {
      nodeId: this.nodeId,
      desktopControl: { ...this.#desktopControl },
      panic: this.#panic,
      paused: this.#paused,
      updatedAt: this.#updatedAt,
    };
  }
  #getRemoteActiveTurnCount(): number {
    const raw = this.#wssClient?.getActiveTurnCount?.();
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }
  #getRemotePendingCompletionCount(): number {
    const raw = this.#wssClient?.getPendingCompletionCount?.();
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }
  #getRemoteTaskCount(): number {
    return this.#getRemoteActiveTurnCount() + this.#getRemotePendingCompletionCount();
  }
  #withRemoteUpdateStatus(status: DesktopUpdateStatus): DesktopUpdateStatus {
    const remoteTasks = this.#getRemoteTaskCount();
    if (remoteTasks === 0) return status;
    return {
      ...status,
      activeTaskCount: status.activeTaskCount + remoteTasks,
      readyToRestart: false,
    };
  }
  #buildNodeStatus(): NodeRuntimeStatus & { localOnly?: boolean } {
    return {
      nodeId: this.nodeId,
      nodeName: this.#nodeName,
      paused: this.#paused,
      online: this.#online,
      activeTaskCount: this.#getRemoteTaskCount(),
      localOnly: true,
      ...(this.#childConnection !== undefined ? { childConnection: this.#childConnection } : {}),
    };
  }
  #engagePanic(source: PanicSource): void {
    this.#panic = { engaged: true, engagedAt: this.#iso(), source, localAbort: 'pending' };
    this.#localCredentials = false;
    this.privilegedGate.triggerPanicStop(`panic_stop:${source}`);
  }
  #clearPanic(): boolean {
    if (!this.#panic.engaged) return false;
    this.#panic = { engaged: false, engagedAt: null, source: null };
    this.privilegedGate.resetPanicStop();
    return true;
  }
  #recordAudit(kind: NodeAuditEntry['kind'], outcome: NodeAuditEntry['outcome'], summary: string, actor: NodeAuditEntry['actor'] = 'system'): void {
    this.#emit({
      type: 'audit',
      entry: { id: 'audit-' + ++this.#auditSeq, at: this.#iso(), actor, kind, outcome, summary: sanitizeFreeText(summary) },
    });
  }
  #publishConfig(): CapabilityConfig {
    this.#updatedAt = this.#iso();
    const cfg = this.#buildCapabilityConfig();
    this.#emit({ type: 'config', config: cfg });
    return cfg;
  }
}
