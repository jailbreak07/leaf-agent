/** Native preferences and execution holds shared with the supervised runtime. */
import { normalizeGatewayConnectUrl } from '../../../packages/platform/src/index.ts';
import { type PanicSource } from '../../../packages/platform/src/desktop-contracts/contracts.ts';
import {
  probeGatewayBusyActors,
  type BgTaskFileCacheEntry,
  type GatewayActivityContext,
} from './sidecar-extended/gateway-activity.ts';
import {
  abortLocalGatewayActiveTurns,
  engagePanicAndAbortLocalGateway,
  readLocalGatewayExecutionState,
  requestLocalGatewayDrain,
  syncExecutionHoldToLocalGateway,
  type GatewayHoldContext,
  type LocalGatewayAbortResult,
  type LocalGatewayExecutionState,
} from './sidecar-extended/gateway-execution-hold.ts';
import {
  bindLocalGatewaySession,
  buildLocalGatewayHeaders,
  isLocalGatewayUrl,
} from './sidecar-extended/local-gateway-auth.ts';
import {
  VALID_PERSISTED_PANIC_SOURCES,
  backupCorruptJsonFile,
  hydrateSidecarState,
  mergeWindowCraftPreference,
  persistSidecarState,
  validateCapabilityPatch,
  type PersistedDesktopSidecarState,
  type PersistedWindowCraftPreference,
} from './sidecar-extended/state-store.ts';

export {
  bindLocalGatewaySession,
  buildLocalGatewayHeaders,
  isLocalGatewayUrl,
  backupCorruptJsonFile,
  validateCapabilityPatch,
  type PersistedWindowCraftPreference,
  type PersistedDesktopSidecarState,
  type LocalGatewayExecutionState,
  type LocalGatewayAbortResult,
};

export interface DesktopExtendedControllerOptions {
  readonly statePath: string;
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => number;
  readonly fetchImpl?: typeof fetch;
}

export class DesktopExtendedController {
  readonly statePath: string;
  readonly #opts: DesktopExtendedControllerOptions;
  #gatewayUrlOverride: string | null | undefined = undefined;
  #corruptedStateBackupPath: string | null = null;
  #state: PersistedDesktopSidecarState;
  #bgTaskFileCache: BgTaskFileCacheEntry | null = null;

  constructor(opts: DesktopExtendedControllerOptions) {
    this.#opts = opts;
    this.statePath = opts.statePath;
    const hydrated = hydrateSidecarState(this.statePath, this.#opts.now, this.#opts.platform);
    this.#state = hydrated.state;
    this.#corruptedStateBackupPath = hydrated.corruptedStateBackupPath;
  }

  get paused(): boolean {
    return this.#state.paused === true;
  }

  get panicEngaged(): boolean {
    return this.#state.panicEngaged === true;
  }

  get panicEngagedAt(): string | null {
    return typeof this.#state.panicEngagedAt === 'string' ? this.#state.panicEngagedAt : null;
  }

  get panicSource(): PanicSource | null {
    return this.#state.panicSource && VALID_PERSISTED_PANIC_SOURCES.has(this.#state.panicSource)
      ? this.#state.panicSource
      : null;
  }

  get corruptedStateBackupPath(): string | null {
    return this.#corruptedStateBackupPath;
  }

  get windowCraft(): PersistedWindowCraftPreference | undefined {
    return this.#state.windowCraft ? { ...this.#state.windowCraft } : undefined;
  }

  setWindowCraft(patch: PersistedWindowCraftPreference): void {
    const { next, changed } = mergeWindowCraftPreference(this.#state.windowCraft, patch);
    if (!changed) return;
    this.#state.windowCraft = next;
    this.#persistState();
  }

  get quickDispatchHotkeyEnabled(): boolean {
    return this.#state.quickDispatchHotkeyEnabled === true;
  }

  setQuickDispatchHotkeyEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if ((this.#state.quickDispatchHotkeyEnabled === true) === next) return;
    this.#state.quickDispatchHotkeyEnabled = next;
    this.#persistState();
  }

  setPaused(paused: boolean): void {
    const next = Boolean(paused);
    if (this.#state.paused === next) return;
    this.#state.paused = next;
    this.#persistState();
  }

  setPanicState(next: { engaged: boolean; engagedAt: string | null; source: PanicSource | null }): void {
    const engaged = Boolean(next.engaged);
    const engagedAt = engaged && typeof next.engagedAt === 'string' ? next.engagedAt : null;
    const source = engaged && next.source && VALID_PERSISTED_PANIC_SOURCES.has(next.source) ? next.source : null;
    if (
      (this.#state.panicEngaged === true) === engaged &&
      (this.#state.panicEngagedAt ?? null) === engagedAt &&
      (this.#state.panicSource ?? null) === source
    ) {
      return;
    }
    this.#state.panicEngaged = engaged;
    this.#state.panicEngagedAt = engagedAt;
    this.#state.panicSource = source;
    this.#persistState();
  }

  setExecutionHold(next: {
    paused: boolean;
    panicEngaged?: boolean;
    panicEngagedAt?: string | null;
    panicSource?: PanicSource | null;
  }): void {
    const nextPaused = Boolean(next.paused);
    let dirty = this.#state.paused !== nextPaused;
    this.#state.paused = nextPaused;
    if (next.panicEngaged !== undefined) {
      const engaged = Boolean(next.panicEngaged);
      const engagedAt = engaged && typeof next.panicEngagedAt === 'string' ? next.panicEngagedAt : null;
      const source =
        engaged && next.panicSource && VALID_PERSISTED_PANIC_SOURCES.has(next.panicSource)
          ? next.panicSource
          : null;
      if (
        (this.#state.panicEngaged === true) !== engaged ||
        (this.#state.panicEngagedAt ?? null) !== engagedAt ||
        (this.#state.panicSource ?? null) !== source
      ) {
        this.#state.panicEngaged = engaged;
        this.#state.panicEngagedAt = engagedAt;
        this.#state.panicSource = source;
        dirty = true;
      }
    }
    if (dirty) {
      this.#persistState();
    }
  }

  setGatewayUrl(url: string | null): void {
    const trimmed = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
    this.#gatewayUrlOverride = trimmed ? normalizeGatewayConnectUrl(trimmed) : null;
  }

  getGatewayUrl(): string | null {
    // Once explicitly set (including revoked/unbound via empty/null), never fall back to stale env.
    if (this.#gatewayUrlOverride !== undefined) return this.#gatewayUrlOverride;
    // Only the authenticated Rust handoff owns an isolated binding, including revocation.
    if (this.#opts.env.LEAF_ISOLATED_INSTANCE === '1') return null;
    const base = this.#opts.env.LEAF_GATEWAY_URL?.trim().replace(/\/+$/, '');
    return base ? normalizeGatewayConnectUrl(base) : null;
  }

  #activityContext(): GatewayActivityContext {
    return {
      env: this.#opts.env,
      statePath: this.statePath,
      fetchImpl: this.#opts.fetchImpl,
      getGatewayUrl: () => this.getGatewayUrl(),
      getBgTaskFileCache: () => this.#bgTaskFileCache,
      setBgTaskFileCache: (entry) => {
        this.#bgTaskFileCache = entry;
      },
    };
  }

  #holdContext(): GatewayHoldContext {
    return {
      env: this.#opts.env,
      now: this.#opts.now,
      fetchImpl: this.#opts.fetchImpl,
      getGatewayUrl: () => this.getGatewayUrl(),
    };
  }

  async probeGatewayBusyActors(): Promise<
    { status: 'ok'; busy: number } | { status: 'unknown'; reason: string } | { status: 'unbound' }
  > {
    return probeGatewayBusyActors(this.#activityContext());
  }

  async abortLocalGatewayActiveTurns(
    reason: string,
    requestedAt?: number,
    reconcile = false,
    deadlinePerfMs?: number,
  ): Promise<LocalGatewayAbortResult> {
    return abortLocalGatewayActiveTurns(this.#holdContext(), reason, requestedAt, reconcile, deadlinePerfMs);
  }

  async engagePanicAndAbortLocalGateway(
    reason: string,
    engagedAt: string | null,
    requestedAt?: number,
    reconcile = false,
  ): Promise<LocalGatewayAbortResult> {
    return engagePanicAndAbortLocalGateway(this.#holdContext(), reason, engagedAt, requestedAt, reconcile);
  }

  async readLocalGatewayExecutionState(): Promise<LocalGatewayExecutionState | null> {
    return readLocalGatewayExecutionState(this.#holdContext());
  }

  async requestLocalGatewayDrain(
    change?: { draining: boolean; reason: string },
    signal?: AbortSignal,
  ): Promise<{ draining: boolean; activeTurnCount?: number } | null> {
    return requestLocalGatewayDrain(this.#holdContext(), change, signal);
  }

  async syncExecutionHoldToLocalGateway(opts: {
    paused?: boolean;
    panicEngaged?: boolean;
    panicEngagedAt?: string | null;
    effectiveHoldReason?: 'panic_stop' | 'node_paused';
  }): Promise<boolean> {
    return syncExecutionHoldToLocalGateway(this.#holdContext(), opts);
  }

  #persistState(): void {
    persistSidecarState(this.statePath, this.#state, this.#opts.now, this.#opts.platform);
  }
}
