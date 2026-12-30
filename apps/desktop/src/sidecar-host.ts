/** Local execution state and IPC commands forwarded by the desktop host. */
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
  type PanicSource,
  type WindowCraftState,
} from '../../../packages/platform/src/desktop-contracts/contracts.ts';
import { DesktopConfigSync } from './config-sync.ts';
import {
  DesktopLifecycleController, resolveDefaultPanicHotkey, type BeginUpdateDrainOptions,
  type DesktopUpdateStatus, type WindowCloseOutcome,
} from './lifecycle.ts';
import { sanitizeFreeText } from './redact.ts';
import { mapNodePlatformToHostPlatform } from './scan-adapter.ts';
import { DesktopExtendedController, validateCapabilityPatch } from './sidecar-extended.ts';
import { deriveSidecarIdentity } from './sidecar-host/hold.ts';
import { invokeCommand } from './sidecar-host/commands.ts';
import * as scan from './sidecar-host/scan.ts';
import * as hold from './sidecar-host/hold.ts';
import * as update from './sidecar-host/update.ts';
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
export class DesktopSidecarHost implements LeafDesktopHostBridge {
  readonly kind: Exclude<HostBridgeKind, 'mock'>;
  readonly platform: NodeJS.Platform;
  readonly configPath: string;
  readonly privilegedGate: PrivilegedAccessGate;
  readonly lifecycle: DesktopLifecycleController;
  readonly onRedaction = (count: number, surface: string): void => this.recordOutboundRedaction(count, surface);
  private _nodeId: string;
  private readonly _nodeName: string;
  private readonly _now: () => number;
  private readonly _sync: DesktopConfigSync;
  private readonly _ext: DesktopExtendedController;
  private readonly _wssClient?: DesktopSidecarHostOptions['wssClient'];
  private readonly _envReady?: Promise<void>;
  private readonly _envReadyTimeoutMs: number;
  private _envReadySettled = false;
  private _envReadyTimedOut = false;
  private _scanStarted = false;
  private _envRefresh?: Promise<NodeScanSnapshot>;
  private readonly _listeners = new Set<(event: HostBridgeEvent) => void>();
  private _desktopControl: DesktopControlPolicy;
  private _paused = false;
  private _pausedMutatedInSession = false;
  private _panicMutatedInSession = false;
  private _updateDrainSyncChain: Promise<number> = Promise.resolve(0);
  private _updateDrainController = new AbortController();
  private _updateDrainTimer?: NodeJS.Timeout;
  private _online = true;
  private _childConnection: ChildNodeConnectionStatus | null | undefined = undefined;
  private _closed = false;
  private _lastPanicAt = 0;
  private _closePromise: Promise<void> | null = null;
  private _updatedAt: string;
  private _localCredentials = false;
  private _panic: CapabilityConfig['panic'] = { engaged: false, engagedAt: null, source: null };
  private _auditSeq = 0;
  constructor(opts: DesktopSidecarHostOptions = {}) {
    this.kind = opts.kind ?? 'tauri';
    this._now = opts.now ?? (() => Date.now());
    const platform = opts.platform ?? process.platform;
    this.platform = platform;
    const baseEnv = opts.env ?? process.env;
    this._desktopControl = {
      ...(baseEnv.LEAF_ISOLATED_INSTANCE === '1'
        ? { panicHotkey: '未绑定' }
        : { panicHotkey: resolveDefaultPanicHotkey(platform), panicHotkeyRegistered: true }),
      platform: mapNodePlatformToHostPlatform(platform),
    };
    const explicitDataDir = opts.dataDir?.trim() || undefined;
    const env = explicitDataDir ? { ...baseEnv, LEAF_DATA_DIR: explicitDataDir } : baseEnv;
    const maxConcurrency = Math.max(1, opts.maxConcurrency ?? DESKTOP_DEFAULT_MAX_CONCURRENCY);
    this._wssClient = opts.wssClient;
    this._envReady = opts.envReady;
    this._envReadyTimeoutMs = Math.max(0, Math.trunc(opts.envReadyTimeoutMs ?? DEFAULT_SIDECAR_HOST_ENV_READY_TIMEOUT_MS));
    if (this._envReady) {
      const onEnvReadySettled = () => {
        this._envReadySettled = true;
        if (this._envReadyTimedOut && !this._closed) {
          this.notifyEnvHydrated();
        }
      };
      void this._envReady.then(onEnvReadySettled, onEnvReadySettled);
    }
    this._online = opts.online ?? (opts.wssClient ? false : true);
    const identity = deriveSidecarIdentity(opts);
    this._nodeId = identity.nodeId;
    this._nodeName = identity.nodeName;
    this._updatedAt = this._iso();
    this.privilegedGate = new PrivilegedAccessGate({
      auditLogPath: opts.auditLogPath,
      homeDir: opts.homeDir,
      env,
      platform,
      now: this._now,
    });
    this._sync = new DesktopConfigSync({
      nodeId: this.nodeId, nodeName: this._nodeName,
      configPath: opts.configPath, homeDir: opts.homeDir, env, platform, maxConcurrency,
      scanOptions: opts.scanOptions ?? {}, wssClient: opts.wssClient,
      hotReloadDebounceMs: opts.hotReloadDebounceMs,
      enableHotReloadWatcher: opts.enableHotReloadWatcher !== false,
      now: this._now,
      onExternalDiskSynced: (securityClamped) => {
        if (this._closed) return;
        if (securityClamped) this._recordAudit('fail_closed', 'denied', '检测到外部修改能力配置文件，已恢复安全配置');
        this._publishConfig();
      },
    });
    this.configPath = this._sync.configPath;
    this._ext = new DesktopExtendedController({
      statePath: path.join(path.dirname(this.configPath), 'desktop-sidecar-state.json'),
      platform, homeDir: opts.homeDir, env, now: this._now,
      fetchImpl: opts.fetchImpl,
    });
    this._paused = this._ext.paused;
    this._desktopControl = {
      ...this._desktopControl,
      quickDispatchHotkeyEnabled: this._ext.quickDispatchHotkeyEnabled,
    };
    if (this._ext.corruptedStateBackupPath) this._recordAudit('fail_closed', 'denied', '检测到损坏的桌面状态配置文件，已按安全默认配置恢复');
    const persistedWindow = this._ext.windowCraft;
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
      now: this._now,
      onWindowChange: (state) => this._emit({ type: 'window', state }),
      onWindowPreferenceChange: (state) => {
        if (this._closed) return;
        this._ext.setWindowCraft({
          fullscreen: state.fullscreen,
          focused: state.focused,
          appearance: state.appearance,
          prefersReducedTransparency: state.prefersReducedTransparency,
          prefersReducedMotion: state.prefersReducedMotion,
          hideOnClose: state.hideOnClose,
        });
      },
    });
    const hydrated = this._sync.hydrateFromDisk();
    if (hydrated.corruptedBackupPath) this._recordAudit('fail_closed', 'denied', '检测到损坏的节点能力配置文件，已按安全默认配置恢复');
    this._localCredentials = hydrated.tier2Enabled;
    if (this._ext.panicEngaged) this._engagePanic(this._ext.panicSource ?? 'hotkey');
    if (hydrated.needsTierRewrite) this._persistNodeConfig();
    if (this._paused || this._panic.engaged) this._syncWssDrainState();
    this._sync.startWatcher();
  }
  recordOutboundRedaction(count: number, _surface = 'ipc'): void {
    if (count > 0) this._recordAudit('secret_redacted', 'redacted', `已移除 ${count} 段敏感内容`);
  }
  get nodeId(): string { return this._nodeId; }
  getAuthoritativeManifestUpdate() { return this._sync.getAuthoritativeManifestUpdate(); }
  setNodeId(nextNodeId: string): NodeRuntimeStatus {
    const trimmed = nextNodeId.trim();
    if (!trimmed || this._closed || this._nodeId === trimmed) return this._buildNodeStatus();
    this._nodeId = trimmed; this._sync.setNodeId(trimmed); this._updatedAt = this._iso();
    const status = this._buildNodeStatus();
    this._emit({ type: 'runtime', status }); this._emit({ type: 'config', config: this._buildCapabilityConfig() });
    return status;
  }
  async getNodeStatus(): Promise<NodeRuntimeStatus & { activeTaskCountKnown?: boolean; gatewayBusyActorsUnknown?: boolean; localOnly?: boolean }> {
    const gwProbe = await this._ext.probeGatewayBusyActors();
    const remoteTasks = this._getRemoteTaskCount();
    const base = this._buildNodeStatus();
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
        ? await this._syncUpdateDrain('probe')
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
    if (this._closed) return;
    this._emit({ type: 'runtime', status: this._buildNodeStatus() });
  }
  setRegisteredPanicHotkey(label: string | null, registered: boolean): CapabilityConfig {
    const trimmed = typeof label === 'string' && label.trim() ? sanitizeFreeText(label.trim()) : '';
    this._desktopControl = {
      ...this._desktopControl,
      panicHotkey: registered && trimmed ? trimmed : '未绑定',
      panicHotkeyRegistered: registered && Boolean(trimmed),
      platform: mapNodePlatformToHostPlatform(this.platform),
    };
    return this._publishConfig();
  }
  setOnline(online: boolean): NodeRuntimeStatus {
    const next = Boolean(online);
    if (this._closed || this._online === next) return this._buildNodeStatus();
    this._online = next; this._updatedAt = this._iso();
    const status = this._buildNodeStatus();
    this._emit({ type: 'runtime', status }); this._emit({ type: 'config', config: this._buildCapabilityConfig() });
    return status;
  }
  setChildConnection(next: ChildNodeConnectionStatus | null, online?: boolean): NodeRuntimeStatus {
    if (this._closed) return this._buildNodeStatus();
    const prev = this._childConnection;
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
    const nextOnline = online !== undefined ? Boolean(online) : this._online;
    const onlineChanged = this._online !== nextOnline;
    if (sameChild && !onlineChanged) return this._buildNodeStatus();
    this._childConnection = next ? { ...next } : null;
    this._online = nextOnline;
    this._updatedAt = this._iso();
    const status = this._buildNodeStatus();
    this._emit({ type: 'runtime', status });
    if (onlineChanged) this._emit({ type: 'config', config: this._buildCapabilityConfig() });
    return status;
  }
  setGatewayUrl(url: string | null): void {
    this._resetUpdateDrainSync();
    this._ext.setGatewayUrl(url);
  }
  getGatewayUrl(): string | null {
    return this._ext.getGatewayUrl();
  }
  async invoke(command: string, args?: Record<string, unknown>): Promise<unknown> { return invokeCommand(this, command, args); }
  notifyEnvHydrated(): void { scan.notifyEnvHydrated(this); }
  async scanLocalTools(options?: { signal?: AbortSignal; quick?: boolean }): Promise<NodeScanSnapshot> { return scan.scanLocalTools(this, options); }
  async getCapabilityConfig(): Promise<CapabilityConfig> {
    return this._buildCapabilityConfig();
  }
  async saveCapabilityConfig(patch: CapabilityConfigPatch): Promise<CapabilityConfig> {
    this._assertOpen();
    const validated = validateCapabilityPatch(patch, this._desktopControl);
    if (validated.desktopControl !== undefined) {
      this._desktopControl = validated.desktopControl;
      if (validated.desktopControl.quickDispatchHotkeyEnabled !== undefined) {
        this._ext.setQuickDispatchHotkeyEnabled(validated.desktopControl.quickDispatchHotkeyEnabled);
      }
    }
    return this._publishConfig();
  }
  async pauseNode(req: { paused: boolean }): Promise<NodeRuntimeStatus> { return hold.pauseNode(this, req); }
  async reconcilePausedWithLocalGateway(): Promise<boolean> { return hold.reconcilePausedWithLocalGateway(this); }
  async panicStop(req: { source: PanicSource; requestedAt?: number; reconcile?: boolean }): Promise<CapabilityConfig> { return hold.panicStop(this, req); }
  async openQuickDispatch(req: import('../../../packages/platform/src/desktop-contracts/contracts.ts').QuickDispatchOpenRequest): Promise<{ opened: boolean }> { return hold.openQuickDispatch(this, req); }
  subscribe(listener: (event: HostBridgeEvent) => void): () => void {
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  }
  handleWindowCloseRequested(): WindowCloseOutcome {
    const outcome = this.lifecycle.handleWindowCloseRequested(this._online);
    if (!outcome.hidden && outcome.shouldExitProcess && this._getRemoteTaskCount() > 0) {
      return { ...outcome, shouldExitProcess: false };
    }
    return outcome;
  }
  showWindow(): WindowCraftState { return this.lifecycle.showWindow(); }
  updateWindowCraftState(patch: Partial<WindowCraftState>): WindowCraftState { return this.lifecycle.updateWindowCraftState(patch); }
  setTrayAvailable(available: boolean | null): WindowCraftState { return this.lifecycle.setTrayAvailable(available); }
  stageUpdate(input: { version: string; artifactPath: string; sha256: string }): DesktopUpdateStatus { return update.stageUpdate(this, input); }
  beginUpdateDrain(options?: BeginUpdateDrainOptions): DesktopUpdateStatus { return update.beginUpdateDrain(this, options); }
  cancelUpdateDrain(): DesktopUpdateStatus { return update.cancelUpdateDrain(this); }
  getUpdateStatus(): DesktopUpdateStatus { return update.getUpdateStatus(this); }
  async reconcileUpdateDrainWithLocalGateway(): Promise<void> { return update.reconcileUpdateDrainWithLocalGateway(this); }
  async waitForUpdateDrainSync(): Promise<void> { return update.waitForUpdateDrainSync(this); }
  private _resetUpdateDrainSync(): void { update.resetUpdateDrainSync(this); }
  private _scheduleUpdateDrainSync(delayMs: number, retry = false): void { update.scheduleUpdateDrainSync(this, delayMs, retry); }
  private _syncUpdateDrain(mode: 'change' | 'probe' | 'check' | 'retry', retryMs = 100): Promise<number> { return update.syncUpdateDrain(this, mode, retryMs); }
  async getLiveUpdateStatus(): Promise<DesktopUpdateStatus> { return update.getLiveUpdateStatus(this); }
  async close(): Promise<void> {
    if (this._closePromise) return await this._closePromise;
    if (this._closed) return;
    this._closePromise = (async () => { this._closed = true; this._online = false; this._resetUpdateDrainSync(); this._sync.close(); })();
    return await this._closePromise;
  }
  private _assertOpen(): void { if (this._closed) throw new HostBridgeError('fail_closed', '桌面宿主已关闭'); }
  private _iso(ms = this._now()): string { return new Date(ms).toISOString(); }
  private _persistNodeConfig(): void { if (!this._closed) this._sync.persist(this._localCredentials); }
  private _syncWssDrainState(): void {
    const panicked = this._panic.engaged;
    const draining = panicked || this._paused || this.lifecycle.isDrainingForUpdate;
    const reason = panicked ? 'panic_stop' : this._paused ? 'node_paused' : draining ? 'update_drain' : undefined;
    this._wssClient?.setDraining?.(draining, reason);
    void this._wssClient
      ?.flushHeartbeat?.({
        immediate: true,
        status: draining ? 'draining' : 'online',
        ...(reason ? { drainReason: reason } : {}),
      })
      .catch(() => false);
  }
  private _emit(event: HostBridgeEvent): void {
    if (this._closed) return;
    for (const listener of [...this._listeners]) {
      try { listener(event); } catch { /* isolate subscriber exceptions */ }
    }
  }
  private _buildCapabilityConfig(): CapabilityConfig {
    return {
      nodeId: this.nodeId,
      desktopControl: { ...this._desktopControl },
      panic: this._panic,
      paused: this._paused,
      updatedAt: this._updatedAt,
    };
  }
  private _getRemoteActiveTurnCount(): number {
    const raw = this._wssClient?.getActiveTurnCount?.();
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }
  private _getRemotePendingCompletionCount(): number {
    const raw = this._wssClient?.getPendingCompletionCount?.();
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }
  private _getRemoteTaskCount(): number {
    return this._getRemoteActiveTurnCount() + this._getRemotePendingCompletionCount();
  }
  private _withRemoteUpdateStatus(status: DesktopUpdateStatus): DesktopUpdateStatus {
    const remoteTasks = this._getRemoteTaskCount();
    if (remoteTasks === 0) return status;
    return {
      ...status,
      activeTaskCount: status.activeTaskCount + remoteTasks,
      readyToRestart: false,
    };
  }
  private _buildNodeStatus(): NodeRuntimeStatus & { localOnly?: boolean } {
    return {
      nodeId: this.nodeId,
      nodeName: this._nodeName,
      paused: this._paused,
      online: this._online,
      activeTaskCount: this._getRemoteTaskCount(),
      localOnly: true,
      ...(this._childConnection !== undefined ? { childConnection: this._childConnection } : {}),
    };
  }
  private _engagePanic(source: PanicSource): void {
    this._panic = { engaged: true, engagedAt: this._iso(), source, localAbort: 'pending' };
    this._localCredentials = false;
    this.privilegedGate.triggerPanicStop(`panic_stop:${source}`);
  }
  private _clearPanic(): boolean {
    if (!this._panic.engaged) return false;
    this._panic = { engaged: false, engagedAt: null, source: null };
    this.privilegedGate.resetPanicStop();
    return true;
  }
  private _recordAudit(kind: NodeAuditEntry['kind'], outcome: NodeAuditEntry['outcome'], summary: string, actor: NodeAuditEntry['actor'] = 'system'): void {
    this._emit({
      type: 'audit',
      entry: { id: 'audit-' + ++this._auditSeq, at: this._iso(), actor, kind, outcome, summary: sanitizeFreeText(summary) },
    });
  }
  private _publishConfig(): CapabilityConfig {
    this._updatedAt = this._iso();
    const cfg = this._buildCapabilityConfig();
    this._emit({ type: 'config', config: cfg });
    return cfg;
  }
}
