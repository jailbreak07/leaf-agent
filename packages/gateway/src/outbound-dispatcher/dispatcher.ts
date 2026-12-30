import type { ImAdapterRegistry, ImChannelId } from '../adapters/interface.ts';
import type { ChannelConnectorScope } from '../connector-layer.ts';
import type { KernelWriteBridge } from '../kernel-bridge.ts';
import type { GatewayRoStore } from '../ro-store.ts';
import { dispatchSystemAlert } from './alerts.ts';
import { OutboundConfirmationStore } from './confirmation-store.ts';
import { runOutboundPollCycle, type OutboundPollHost } from './delivery-cycle.ts';
import {
  DEFAULT_OUTBOUND_STOP_DRAIN_TIMEOUT_MS,
  defaultLog,
  nonEmptyString,
  type OutboundChannelAdapter,
  type OutboundDispatcherOptions,
  type OutboundHealthMetrics,
  type SendSystemAlertOptions,
  type SystemAlertInput,
  type SystemAlertResult,
} from './payload.ts';
import { resolveDefaultConversationId, resolveTargetChannel } from './routing.ts';
import { OutboundSettlement } from './settlement.ts';

/**
 * Channel-agnostic outbound dispatcher: polls undrained `user` inbox rows, routes messages &
 * alerts through registered adapters with idempotent dedup and exponential backoff, and drains
 * each row in leaf-kernel ONLY after delivery succeeds.
 */
export class OutboundDispatcher {
  private readonly store: GatewayRoStore;
  private readonly bridge: KernelWriteBridge;
  private readonly registry: ImAdapterRegistry | null;
  private readonly outboundAdapters = new Map<string, OutboundChannelAdapter>();
  private channel: string;
  private readonly explicitChannel: boolean;
  private defaultChatId: string | null;
  private readonly explicitDefaultChatId: boolean;
  private readonly defaultChatIds = new Map<string, string>();
  private readonly pollMs: number;
  private readonly explicitPollMs: boolean;
  private readonly stopDrainTimeoutMs: number;
  private readonly batchSize: number;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly connectorScope?: ChannelConnectorScope;
  private readonly workFileRoots?: readonly string[] | (() => readonly string[]);
  private readonly transformOutbound?: (
    text: string,
    ctx: { channel: string; conversationId: string; refId?: string | null; idempotencyKey?: string },
  ) => string;
  private readonly confirmations: OutboundConfirmationStore;
  private readonly settlement: OutboundSettlement;

  private timer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private liveWakeupActive = false;
  private running = false;
  private stopping = false;
  // A temporarily empty registry after a disconnect is not Console-only.
  private hadAdapter = false;
  private polling = false;
  private activePollPromise: Promise<number> | null = null;
  private scanAfterSeq = 0;
  private scanEndSeq = 0;
  private wakeRequested = false;

  constructor(opts: OutboundDispatcherOptions) {
    this.store = opts.store;
    this.bridge = opts.bridge;
    this.registry = opts.adapters ?? null;
    this.hadAdapter = Boolean(this.registry?.list().length);
    this.explicitChannel = opts.channel !== undefined;
    this.channel = opts.channel ?? '';
    this.transformOutbound = opts.transformOutbound;
    this.env = opts.env ?? process.env;
    this.connectorScope = opts.connectorScope;
    this.explicitDefaultChatId =
      opts.defaultChatId !== undefined || Boolean(nonEmptyString(this.env.LEAF_OUTBOUND_DEFAULT_CHAT_ID));
    this.defaultChatId =
      opts.defaultChatId !== undefined
        ? opts.defaultChatId
        : nonEmptyString(this.env.LEAF_OUTBOUND_DEFAULT_CHAT_ID);

    if (opts.defaultChatIds) {
      for (const [ch, chatId] of Object.entries(opts.defaultChatIds)) {
        const clean = nonEmptyString(chatId);
        if (clean) this.defaultChatIds.set(ch, clean);
      }
    }
    if (opts.outboundAdapters) {
      for (const adapter of opts.outboundAdapters) this.registerAdapter(adapter);
    }

    const pollEnv = Number.parseInt(this.env.LEAF_OUTBOUND_POLL_MS ?? '', 10);
    const hasEnvPollMs = Number.isFinite(pollEnv) && pollEnv >= 20;
    this.explicitPollMs = opts.pollMs !== undefined || hasEnvPollMs;
    this.pollMs = opts.pollMs ?? (hasEnvPollMs ? pollEnv : 500);
    this.stopDrainTimeoutMs =
      typeof opts.stopDrainTimeoutMs === 'number' && Number.isFinite(opts.stopDrainTimeoutMs) && opts.stopDrainTimeoutMs >= 0
        ? Math.floor(opts.stopDrainTimeoutMs)
        : DEFAULT_OUTBOUND_STOP_DRAIN_TIMEOUT_MS;
    this.batchSize = opts.batchSize ?? 32;
    const permEnv = Number.parseInt(this.env.LEAF_OUTBOUND_MAX_PERMANENT_ATTEMPTS ?? '', 10);
    const maxPermanentAttempts =
      opts.maxPermanentAttempts !== undefined && Number.isInteger(opts.maxPermanentAttempts) && opts.maxPermanentAttempts >= 1
        ? opts.maxPermanentAttempts
        : (Number.isFinite(permEnv) && permEnv >= 1 ? permEnv : 3);
    const maxRetryStates =
      opts.maxRetryStates !== undefined && Number.isInteger(opts.maxRetryStates) && opts.maxRetryStates >= 1
        ? opts.maxRetryStates
        : 4096;
    this.log = opts.log ?? defaultLog;
    this.now = opts.now ?? (() => Date.now());
    this.workFileRoots = opts.workFileRoots;
    this.confirmations = new OutboundConfirmationStore({
      store: this.store,
      stateStore: opts.stateStore,
      stateDbPath: opts.stateDbPath,
      maxConfirmedSeqs: opts.maxConfirmedSeqs ?? 10_000,
      now: this.now,
    });
    this.settlement = new OutboundSettlement({
      bridge: this.bridge,
      baseBackoffMs: opts.baseBackoffMs ?? 500,
      maxBackoffMs: opts.maxBackoffMs ?? 30_000,
      maxPermanentAttempts,
      maxRetryStates,
      log: this.log,
      now: this.now,
      sendSystemAlert: (alert, alertOpts) => this.sendSystemAlert(alert, alertOpts),
    });
  }

  registerAdapter(adapter: OutboundChannelAdapter): void {
    const channel = adapter.channel?.trim();
    if (!channel) throw new Error('OutboundChannelAdapter must define a non-empty channel id');
    this.hadAdapter = true;
    this.outboundAdapters.set(channel, adapter);
  }

  unregisterAdapter(channel: ImChannelId): boolean {
    return this.outboundAdapters.delete(channel);
  }

  /**
   * Called when an external channel is explicitly unbound/deactivated via settings.
   * Unlike a temporary `unregisterAdapter()`, reaching zero active adapters restores
   * Console-only inbox draining so user messages never stall behind a removed channel.
   */
  onChannelUnregistered(channel?: ImChannelId): void {
    const cleanChannel = channel?.trim();
    if (cleanChannel) {
      this.outboundAdapters.delete(cleanChannel);
      this.defaultChatIds.delete(cleanChannel);
      if (this.channel === cleanChannel && !this.explicitChannel) {
        this.channel = '';
      }
      this.settlement.clearChannelRetries(cleanChannel);
    }
    if (this.listAdapters().length === 0) {
      this.hadAdapter = false;
      this.settlement.clearAllRetries();
      this.clearRetryTimer();
      this.scanAfterSeq = 0;
      this.scanEndSeq = 0;
      if (!this.explicitChannel) this.channel = '';
      if (!this.explicitDefaultChatId) this.defaultChatId = null;
      this.settlement.clearLastError();
    }
    if (this.running && !this.stopping) {
      this.wake();
    }
  }

  getAdapter(channel: ImChannelId): OutboundChannelAdapter | undefined {
    return this.outboundAdapters.get(channel) ?? this.registry?.get(channel);
  }

  listAdapters(): OutboundChannelAdapter[] {
    const merged = new Map<string, OutboundChannelAdapter>();
    if (this.registry) {
      for (const adapter of this.registry.list()) merged.set(adapter.channel, adapter);
    }
    for (const [channel, adapter] of this.outboundAdapters.entries()) merged.set(channel, adapter);
    return [...merged.values()];
  }

  private static readonly LIVE_WAKEUP_FALLBACK_POLL_MS = 15_000;

  getEffectivePollMs(): number {
    return !this.explicitPollMs && this.liveWakeupActive
      ? Math.max(this.pollMs, OutboundDispatcher.LIVE_WAKEUP_FALLBACK_POLL_MS)
      : this.pollMs;
  }

  private resetPollInterval(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.running || this.stopping) return;
    this.timer = setInterval(() => { this.triggerPoll(); }, this.getEffectivePollMs());
    this.timer.unref?.();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleRetryTimerIfNeeded(): void {
    this.clearRetryTimer();
    if (
      !this.running ||
      this.stopping ||
      this.explicitPollMs ||
      !this.liveWakeupActive ||
      this.settlement.retryStates.size === 0
    ) {
      return;
    }
    const fallbackMs = this.getEffectivePollMs();
    const earliestDelayMs = this.settlement.computeEarliestRetryDelayMs();
    if (!Number.isFinite(earliestDelayMs) || earliestDelayMs >= fallbackMs) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.running && !this.stopping) this.triggerPoll();
    }, earliestDelayMs);
    this.retryTimer.unref?.();
  }

  setLiveWakeupActive(active: boolean): void {
    const next = Boolean(active);
    if (this.liveWakeupActive === next) return;
    this.liveWakeupActive = next;
    if (this.running && !this.stopping) {
      this.resetPollInterval();
      if (!next) this.clearRetryTimer();
      else this.scheduleRetryTimerIfNeeded();
    }
  }

  private triggerPoll(): void {
    void this.pollOnce().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.settlement.recordPollError(msg);
    });
  }

  start(): void {
    if (this.running) return;
    this.stopping = false;
    this.running = true;
    this.resetPollInterval();
    this.triggerPoll();
  }

  async stop(opts?: { drainTimeoutMs?: number }): Promise<void> {
    this.running = false;
    this.stopping = true;
    this.wakeRequested = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.clearRetryTimer();

    const inFlight = this.activePollPromise;
    if (inFlight) {
      const timeoutMs =
        typeof opts?.drainTimeoutMs === 'number' && Number.isFinite(opts.drainTimeoutMs) && opts.drainTimeoutMs >= 0
          ? Math.floor(opts.drainTimeoutMs)
          : this.stopDrainTimeoutMs;
      if (timeoutMs > 0) {
        let drainTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            inFlight.catch(() => 0),
            new Promise<void>((resolve) => {
              drainTimer = setTimeout(resolve, timeoutMs);
              drainTimer.unref?.();
            }),
          ]);
        } finally {
          if (drainTimer) {
            clearTimeout(drainTimer);
            drainTimer = null;
          }
        }
      }
    }

    this.confirmations.close();
  }

  wake(): void {
    if (!this.running || this.stopping) return;
    if (this.polling) { this.wakeRequested = true; return; }
    this.triggerPoll();
  }

  onWorkspaceEpochChange(dbEpoch?: string | null): void {
    this.settlement.clearAllRetries();
    this.scanAfterSeq = 0;
    this.scanEndSeq = 0;
    this.confirmations.onWorkspaceEpochChange(dbEpoch);
  }

  private syncDbEpoch(): string {
    const { dbEpoch, changed } = this.confirmations.syncDbEpoch();
    if (changed) {
      this.settlement.clearAllRetries();
      this.scanAfterSeq = 0;
      this.scanEndSeq = 0;
    }
    return dbEpoch;
  }

  async sendSystemAlert(alert: SystemAlertInput, opts?: SendSystemAlertOptions): Promise<SystemAlertResult> {
    return await dispatchSystemAlert(alert, opts, {
      defaultChannel: this.channel,
      getAdapter: (ch) => this.getAdapter(ch),
      listAdapters: () => this.listAdapters(),
    });
  }

  private createPollHost(): OutboundPollHost {
    return {
      store: this.store,
      bridge: this.bridge,
      settlement: this.settlement,
      batchSize: this.batchSize,
      connectorScope: this.connectorScope,
      workFileRoots: this.workFileRoots,
      transformOutbound: this.transformOutbound,
      now: () => this.now(),
      log: (entry) => this.log(entry),
      isStopping: () => this.stopping,
      syncDbEpoch: () => this.syncDbEpoch(),
      hasEpochChanged: (expectedDbEpoch) => this.confirmations.hasEpochChanged(expectedDbEpoch),
      getAdapter: (channel) => this.getAdapter(channel),
      resolveTargetChannel: (row) =>
        resolveTargetChannel(row, {
          store: this.store,
          registry: this.registry,
          channel: this.channel,
          explicitChannel: this.explicitChannel,
          defaultChatId: this.defaultChatId,
          defaultChatIds: this.defaultChatIds,
          getAdapter: (ch) => this.getAdapter(ch),
          listAdapters: () => this.listAdapters(),
        }),
      resolveDefaultConversationId: (channel, adapter) =>
        resolveDefaultConversationId(channel, adapter, {
          store: this.store,
          channel: this.channel,
          defaultChatId: this.defaultChatId,
          defaultChatIds: this.defaultChatIds,
          listAdapters: () => this.listAdapters(),
        }),
      isConfirmedSeq: (channel, seq, dbEpoch) => this.confirmations.isConfirmedSeq(channel, seq, dbEpoch),
      recordConfirmedSeq: (channel, seq, dbEpoch) => this.confirmations.recordConfirmedSeq(channel, seq, dbEpoch),
      sendSystemAlert: (alert, opts) => this.sendSystemAlert(alert, opts),
      getScanState: () => ({ scanAfterSeq: this.scanAfterSeq, scanEndSeq: this.scanEndSeq }),
      setScanState: (scanAfterSeq, scanEndSeq) => {
        this.scanAfterSeq = scanAfterSeq;
        this.scanEndSeq = scanEndSeq;
      },
    };
  }

  async pollOnce(): Promise<number> {
    if (this.polling || this.stopping) return 0;
    const hasAdapters = this.listAdapters().length > 0;
    if (hasAdapters) this.hadAdapter = true;
    if (!hasAdapters && (this.hadAdapter || this.channel || this.defaultChatId || this.defaultChatIds.size ||
        !this.bridge.drainInbox || !this.store.db)) return 0;
    this.polling = true;
    let pollPromise!: Promise<number>;
    pollPromise = (async () => {
      try {
        return await runOutboundPollCycle(this.createPollHost(), hasAdapters);
      } finally {
        this.polling = false;
        if (this.activePollPromise === pollPromise) {
          this.activePollPromise = null;
        }
        if (this.wakeRequested && this.running && !this.stopping) {
          this.wakeRequested = false;
          this.triggerPoll();
        } else {
          this.scheduleRetryTimerIfNeeded();
        }
      }
    })();
    this.activePollPromise = pollPromise;
    return pollPromise;
  }

  getHealth(): OutboundHealthMetrics {
    const adapters = this.listAdapters();
    // Console/web traffic is delivered by SSE/REST and has no external IM
    // obligation. Do not expose those rows as a permanent outbound backlog
    // when this gateway has no configured adapter.
    const metrics = adapters.length > 0
      ? this.store.getUserInboxMetrics(this.now())
      : { pendingUserInboxCount: 0, oldestPendingUserMsgAgeMs: 0 };
    const delivery = this.settlement.getMetrics();
    return {
      running: this.running,
      channel: this.channel || (adapters[0]?.channel ?? ''),
      channels: adapters.map((a) => a.channel),
      sentCount: delivery.sentCount,
      failedCount: delivery.failedCount,
      deadLetterCount: delivery.deadLetterCount,
      retryStateCount: delivery.retryStateCount,
      lastSentAt: delivery.lastSentAt,
      lastError: delivery.lastError,
      pendingUserInboxCount: metrics.pendingUserInboxCount,
      oldestPendingUserMsgAgeMs: metrics.oldestPendingUserMsgAgeMs,
    };
  }
}
