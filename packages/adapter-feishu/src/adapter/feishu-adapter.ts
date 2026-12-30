import type {
  GatewayRoStore,
  ImAdapter,
  ImAdapterContext,
  ImAdapterHealth,
  ImAdapterPairingState,
  ImAttachment,
  ImDeliveryReceipt,
  ImInboundMessage,
  ImOutboundMessage,
  ImStateStore,
  OutboundChannelAdapter,
} from '../../../gateway/src/index.ts';
import { FeishuAlertChannel } from '../alerts.ts';
import { FeishuApiClient, inferFeishuReceiveIdType } from '../api-client.ts';
import { resolveFeishuConfig } from '../config.ts';
import {
  FeishuFirstReplyLatencyTracker,
  formatLatencySummaryLine,
  type FeishuFirstReplyLatencySummary,
} from '../latency-tracker.ts';
import { maskFeishuOwnerId, readFeishuPairingToken } from '../pairing.ts';
import type {
  FeishuAdapterConfig,
  FeishuImageType,
  FeishuInteractiveCard,
  FeishuRequestOptions,
  FeishuSendOptions,
  FeishuUploadFileType,
  FeishuWebhookResult,
  ResolvedFeishuConfig,
  SystemAlertInput,
  SystemAlertResult,
} from '../types.ts';
import { ChatSerialQueue, EventDeduplicator } from '../webhook.ts';
import { logFeishuSecurityWarn } from '../webhook-security.ts';
import type { FeishuInboundTracker } from './inbound-events.ts';
import type { FeishuMarkdownSendTarget, FeishuOutboundContext } from './outbound.ts';
import { FeishuAdapterState } from './state.ts';
import type { FeishuWsStagingController, FeishuWsTransportContext } from './ws-transport.ts';

let cachedInboundContentMod: typeof import('./inbound-content.ts') | null = null;
let cachedInboundEventsMod: typeof import('./inbound-events.ts') | null = null;
let cachedPollRunnerMod: typeof import('./poll-runner.ts') | null = null;
let cachedOutboundMod: typeof import('./outbound.ts') | null = null;

let inboundContentModP: Promise<typeof import('./inbound-content.ts')> | null = null;
let inboundEventsModP: Promise<typeof import('./inbound-events.ts')> | null = null;
let wsTransportModP: Promise<typeof import('./ws-transport.ts')> | null = null;
let pollRunnerModP: Promise<typeof import('./poll-runner.ts')> | null = null;
let outboundModP: Promise<typeof import('./outbound.ts')> | null = null;

const loadInboundContentMod = () => (inboundContentModP ??= import('./inbound-content.ts').then((m) => (cachedInboundContentMod = m)));
const loadInboundEventsMod = () => (inboundEventsModP ??= import('./inbound-events.ts').then((m) => (cachedInboundEventsMod = m)));
const loadWsTransportMod = () => (wsTransportModP ??= import('./ws-transport.ts'));
const loadPollRunnerMod = () => (pollRunnerModP ??= import('./poll-runner.ts').then((m) => (cachedPollRunnerMod = m)));
const loadOutboundMod = () => (outboundModP ??= import('./outbound.ts').then((m) => (cachedOutboundMod = m)));

export class FeishuAdapter implements ImAdapter, OutboundChannelAdapter {
  readonly channel = 'feishu' as const;
  readonly displayName = 'Feishu (Lark)';
  readonly supportsLocalDeliverableUpload = true;
  readonly handlesIssueRequestsViaSyncWatcher = true;
  readonly criticalErrorCodes: ReadonlySet<string> = new Set(['FEISHU_403', 'FEISHU_99991668', 'FEISHU_99991672']);

  private readonly config: ResolvedFeishuConfig;
  private readonly apiClient: FeishuApiClient;
  private readonly alertChannel: FeishuAlertChannel;
  private readonly dedup: EventDeduplicator;
  private readonly inboundChatQueue = new ChatSerialQueue();
  private readonly latencyTracker: FeishuFirstReplyLatencyTracker;
  private readonly state: FeishuAdapterState;
  private readonly usesPairing: boolean;

  private adapterCtx: ImAdapterContext | null = null;
  private status: 'ready' | 'degraded' | 'stopped' = 'stopped';
  private lastEventAt: number | undefined;
  private lastErrorDetail: string | undefined;

  private readonly hasExplicitSyncPollMs: boolean;
  private liveWakeupActive = false;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private syncPolling = false;
  private activeSyncPollPromise: Promise<number> | null = null;
  private consecutiveSyncErrors = 0;
  private syncRetryAfterMs: number | undefined;
  private syncWaitingForTarget = false;
  private loggedSyncNoTarget = false;

  private inboundTimer: ReturnType<typeof setTimeout> | null = null;
  private inboundTimerDueAt: number | null = null;
  private inboundPolling = false;
  private activeInboundPollPromise: Promise<number> | null = null;
  private consecutiveInboundErrors = 0;
  private loggedInvalidPollChatId = false;
  private lastConversationActivityAt: number | null = null;
  private lifecycleAbortController: AbortController | null = null;
  private wsError: string | null = null;

  private inboundTracker: FeishuInboundTracker | null = null;
  private wsTransport: FeishuWsStagingController | null = null;

  constructor(config: FeishuAdapterConfig) {
    this.hasExplicitSyncPollMs = config.syncPollMs !== undefined;
    this.config = resolveFeishuConfig(config);
    this.usesPairing = this.config.inboundMode === 'ws' && !this.config.ownerOpenId && !this.config.ownerUserId;
    this.apiClient = new FeishuApiClient(this.config);
    this.alertChannel = new FeishuAlertChannel(this.config, this.apiClient);
    this.latencyTracker = new FeishuFirstReplyLatencyTracker({ now: this.config.now });
    this.state = new FeishuAdapterState(this.channel, config, this.config, this.usesPairing);
    this.dedup = new EventDeduplicator(this.config.dedupMaxEntries, this.config.dedupTtlMs, this.state.stateStore);
  }

  private logWarn(event: string, data: Record<string, unknown>): void {
    logFeishuSecurityWarn(this.config, event, data);
  }

  private async loadInboundRuntime() {
    const [eventsMod, wsMod, pollMod] = await Promise.all([
      loadInboundEventsMod(),
      loadWsTransportMod(),
      loadPollRunnerMod(),
      loadInboundContentMod(),
    ]);
    if (!this.inboundTracker) this.inboundTracker = new eventsMod.FeishuInboundTracker();
    if (!this.wsTransport) this.wsTransport = new wsMod.FeishuWsStagingController();
    return { eventsMod, wsMod, pollMod, tracker: this.inboundTracker, transport: this.wsTransport };
  }

  private buildTransportHost(tracker: FeishuInboundTracker): FeishuWsTransportContext {
    return {
      channel: this.channel,
      config: this.config,
      apiClient: this.apiClient,
      alertChannel: this.alertChannel,
      dedup: this.dedup,
      inboundChatQueue: this.inboundChatQueue,
      latencyTracker: this.latencyTracker,
      state: this.state,
      usesPairing: this.usesPairing,
      tracker,
      getLifecycleSignal: () => this.lifecycleAbortController?.signal,
      setLastErrorDetail: (detail) => { this.lastErrorDetail = detail; },
      logWarn: (event, data) => this.logWarn(event, data),
      downloadMessageResource: (msgId, fk, type, name, onErr, opts) =>
        this.downloadMessageResource(msgId, fk, type, name, onErr, opts),
      getAdapterCtx: () => this.adapterCtx,
      getStatus: () => this.status,
      setStatus: (s) => { this.status = s; },
      getConsecutiveInboundErrors: () => this.consecutiveInboundErrors,
      hasInvalidPollDefaultChatId: () => this.hasInvalidPollDefaultChatId(),
      setLastEventAt: (atMs) => { this.lastEventAt = atMs; },
      markConversationActive: (atMs) => { this.markConversationActive(atMs); },
      onP2pConversationId: (cid) => { this.recordP2pConversationId(cid); },
      onInboundDispatchedReplay: (signal) => {
        if (!this.wsTransport) return;
        const host = this.buildTransportHost(tracker);
        if (this.wsTransport.hasPendingStagedEvents(host)) {
          this.wsTransport.resetBackoff();
          this.wsTransport.replayStagedEvents(host, signal);
        }
      },
      sendCard: (id, card, opts) => this.sendCard(id, card, opts),
      sendText: (id, text, opts) => this.sendText(id, text, opts),
      stageWsFastAckEvent: (msgId, rawEvent, dedupIds, nowMs) =>
        this.wsTransport?.stageEvent(this.buildTransportHost(tracker), msgId, rawEvent, dedupIds, nowMs) ?? null,
      clearStagedWsFastAckEvent: (key) => { this.wsTransport?.clearStagedEvent(this.buildTransportHost(tracker), key); },
      handleStagedWsEventSettled: (key, info) => { this.wsTransport?.handleStagedEventSettled(this.buildTransportHost(tracker), key, info); },
      getWsError: () => this.wsError,
      setWsError: (err) => { this.wsError = err; },
      isWsBackfillEnabled: () => this.isWsBackfillEnabled(),
      isInboundPolling: () => this.inboundPolling,
      setInboundPolling: (active) => { this.inboundPolling = active; },
      getActiveInboundPollPromise: () => this.activeInboundPollPromise,
      setActiveInboundPollPromise: (p) => { this.activeInboundPollPromise = p; },
      onInboundPollSuccess: () => {
        this.consecutiveInboundErrors = 0;
        this.lastErrorDetail = undefined;
        if (this.status === 'degraded') this.status = 'ready';
      },
      onInboundPollError: (detail) => {
        if (this.status === 'stopped') return;
        this.consecutiveInboundErrors += 1;
        this.lastErrorDetail = detail;
        if (this.consecutiveInboundErrors >= 3 && this.status === 'ready') this.status = 'degraded';
      },
      onSyncWaitingForTarget: (issueId) => {
        this.syncWaitingForTarget = true;
        if (this.loggedSyncNoTarget) return;
        this.loggedSyncNoTarget = true;
        this.logWarn('feishu.sync_poll.no_target_chat', {
          issueId,
          detail: 'Holding reminder syncCursor until defaultChatId or a p2p conversationId is available',
        });
      },
      onSyncRetryableFailure: ({ detail, retryAfterMs }) => {
        if (this.status === 'stopped') return;
        this.consecutiveSyncErrors += 1;
        this.syncRetryAfterMs = retryAfterMs;
        if (detail) this.lastErrorDetail = detail;
        if (this.syncTimer) this.scheduleSyncPoll();
      },
      onSyncSuccess: ({ pushed }) => {
        const hadSyncError = this.consecutiveSyncErrors > 0;
        this.consecutiveSyncErrors = 0;
        this.syncRetryAfterMs = undefined;
        this.syncWaitingForTarget = false;
        this.loggedSyncNoTarget = false;
        if (pushed > 0 || hadSyncError) {
          this.lastErrorDetail = undefined;
          if (this.status === 'degraded' && this.consecutiveInboundErrors < 3 && !this.hasInvalidPollDefaultChatId()) {
            this.status = 'ready';
          }
        }
      },
    };
  }

  private outboundHost(): FeishuOutboundContext {
    return {
      channel: this.channel,
      config: this.config,
      apiClient: this.apiClient,
      state: this.state,
      latencyTracker: this.latencyTracker,
      setLastEventAt: (atMs) => { this.lastEventAt = atMs; },
      markConversationActive: (atMs) => { this.markConversationActive(atMs); },
      getConversationWaitError: (cid) => this.getConversationWaitError(cid),
      logWarn: (event, data) => this.logWarn(event, data),
    };
  }

  private recordP2pConversationId(conversationId: string): void {
    if (!this.state.recordP2pConversationId(conversationId)) return;
    if (this.status === 'ready') {
      if (this.syncWaitingForTarget && this.state.roStore) {
        this.syncWaitingForTarget = false;
        this.loggedSyncNoTarget = false;
        this.scheduleSyncPoll(0);
      }
      if (this.isInboundPollingEnabled() && !this.inboundTimer && !this.inboundPolling) {
        if (this.state.readPersistedInboundStartTimeSec(this.state.stateStore) === null) {
          this.state.persistInboundStartTimeSec(this.state.inboundStartTimeSec);
        }
        this.scheduleInboundPoll(this.config.inboundPollMs);
      }
    }
  }

  recordMessageIssue(messageId: string, issueId: string): void { this.state.recordMessageIssue(messageId, issueId); }
  recordMessageInboxSeq(messageId: string, inboxSeq: number): void { this.state.recordMessageInboxSeq(messageId, inboxSeq); }
  resolveInboxSeqByMessageId(messageId: string): number | null { return this.state.resolveInboxSeqByMessageId(messageId); }
  hasDeliveredInboxSeq(inboxSeq: number): boolean { return this.state.hasDeliveredInboxSeq(inboxSeq); }
  resolveIssueByMessageId(messageId: string): string | null { return this.state.resolveIssueByMessageId(messageId); }
  attachStateStore(store: ImStateStore): void { this.state.attachStateStore(store, this.dedup); }

  onWorkspaceEpochChange(dbEpoch?: string | null): void {
    this.state.onWorkspaceEpochChange(dbEpoch);
    this.consecutiveSyncErrors = 0;
    this.syncRetryAfterMs = undefined;
    if (this.status === 'ready' && this.state.roStore) this.scheduleSyncPoll();
  }

  attachSyncWatcher(store: GatewayRoStore, opts: { initialSeq?: number } = {}): void {
    this.state.attachSyncWatcher(store, opts);
    if (this.status === 'ready') this.scheduleSyncPoll(this.config.syncPollMs);
  }

  async start(ctx: ImAdapterContext): Promise<void> {
    if (this.wsTransport?.hasWsLoop()) await this.stop();
    this.state.ensureOwnStateStoreForWs(this.dedup);
    this.adapterCtx = ctx;
    this.lifecycleAbortController?.abort();
    const controller = new AbortController();
    this.lifecycleAbortController = controller;
    this.status = 'ready';
    this.lastErrorDetail = undefined;
    this.consecutiveInboundErrors = 0;
    this.consecutiveSyncErrors = 0;
    this.syncRetryAfterMs = undefined;
    this.syncWaitingForTarget = false;
    this.loggedSyncNoTarget = false;
    this.loggedInvalidPollChatId = false;

    const { tracker, transport } = await this.loadInboundRuntime();
    if (this.lifecycleAbortController !== controller || controller.signal.aborted) return;
    transport.resetBackoff();
    if (this.state.roStore) this.scheduleSyncPoll(this.config.syncPollMs);
    const host = this.buildTransportHost(tracker);
    // Start WS (including synchronous `prepareFeishuPairing()` restore of `owner.json`)
    // BEFORE replaying staged Fast-ACK events so pairing-mode restarts never treat
    // already-verified Owner messages as `unpaired` and erase them.
    if (this.config.inboundMode === 'ws') {
      if (this.state.readPersistedInboundStartTimeSec(this.state.stateStore) === null) {
        this.state.persistInboundStartTimeSec(this.state.inboundStartTimeSec);
      }
      transport.startWebSocket(host, controller.signal);
    } else if (this.isInboundPollingEnabled()) {
      if (this.state.readPersistedInboundStartTimeSec(this.state.stateStore) === null) {
        this.state.persistInboundStartTimeSec(this.state.inboundStartTimeSec);
      }
      this.scheduleInboundPoll(this.config.inboundPollMs);
    } else if (this.hasInvalidPollDefaultChatId()) {
      this.reportInvalidPollChatId();
    }
    transport.replayStagedEvents(host, controller.signal, { isStartup: true });
  }

  async stop(): Promise<void> {
    this.status = 'stopped';
    const lifecycleController = this.lifecycleAbortController;
    this.lifecycleAbortController = null;
    lifecycleController?.abort();
    if (this.syncTimer) { clearTimeout(this.syncTimer); this.syncTimer = null; }
    if (this.inboundTimer) { clearTimeout(this.inboundTimer); this.inboundTimer = null; this.inboundTimerDueAt = null; }
    this.wsTransport?.clearTimer();
    const inFlight: Array<Promise<unknown>> = [
      this.inboundChatQueue.drain(),
      ...(this.wsTransport?.getInFlightPromises() ?? []),
    ];
    if (this.activeInboundPollPromise) inFlight.push(this.activeInboundPollPromise);
    if (this.activeSyncPollPromise) inFlight.push(this.activeSyncPollPromise);
    if (inFlight.length > 0) await Promise.allSettled(inFlight);
    this.wsTransport?.resetOnStop();
    this.wsError = null;
    this.state.closeOwnedStateStore(this.dedup);
    this.adapterCtx = null;
  }

  async reload(ctx: ImAdapterContext): Promise<void> {
    await this.stop();
    await this.start(ctx);
  }

  getSyncCursor(): number { return this.state.syncCursor; }

  health(): ImAdapterHealth {
    if (this.status !== 'stopped' && this.wsError) {
      return { channel: this.channel, status: 'degraded', detail: this.wsError, lastEventAt: this.lastEventAt };
    }
    const summary = this.status === 'ready' && !this.lastErrorDetail ? this.latencyTracker.getSummary() : null;
    const detail = this.lastErrorDetail ?? (summary && summary.sampleCount > 0 ? formatLatencySummaryLine(summary) : undefined);
    return { channel: this.channel, status: this.status, detail, lastEventAt: this.lastEventAt };
  }

  healthSnapshot(): ImAdapterHealth { return this.health(); }

  async testProbe(): Promise<{ ok: boolean; checkedAt: number; latencyMs?: number; error?: string }> {
    const startedAt = this.config.now();
    try {
      await this.apiClient.getTenantAccessToken(true, { timeoutMs: Math.min(this.config.requestTimeoutMs ?? 10_000, 10_000) });
      return { ok: true, checkedAt: this.config.now(), latencyMs: Math.max(0, this.config.now() - startedAt) };
    } catch (err: unknown) {
      return {
        ok: false,
        checkedAt: this.config.now(),
        latencyMs: Math.max(0, this.config.now() - startedAt),
        error: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
      };
    }
  }

  getPairingState(): ImAdapterPairingState {
    if (!this.usesPairing) {
      const explicitOwner = this.config.ownerOpenId ?? this.config.ownerUserId;
      return { required: false, paired: Boolean(explicitOwner), ...(explicitOwner ? { ownerHint: maskFeishuOwnerId(explicitOwner) } : {}) };
    }
    if (this.config.ownerOpenId) {
      return { required: true, paired: true, ownerHint: maskFeishuOwnerId(this.config.ownerOpenId) };
    }
    let token: string | null = null;
    try { token = readFeishuPairingToken(this.config, this.state.stateStore?.dbPath); } catch { token = null; }
    return { required: true, paired: false, ...(token ? { command: `/pair ${token}` } : {}) };
  }

  getFirstReplyLatencySummary(opts?: { recentLimit?: number }): FeishuFirstReplyLatencySummary { return this.latencyTracker.getSummary(opts); }
  formatFirstReplyLatencySummary(): string { return formatLatencySummaryLine(this.latencyTracker.getSummary()); }
  getNextInboundPollDelayMs(): number { return this.nextInboundPollDelayMs(); }
  getNextSyncPollDelayMs(): number { return this.nextSyncPollDelayMs(); }
  getInboundStartTimeSec(): number { return this.state.inboundStartTimeSec; }
  getLastConversationId(): string | null { return this.state.lastConversationId; }
  getDefaultConversationId(): string | null { return this.config.defaultChatId; }
  isKnownGroupConversationId(conversationId: string): boolean { return this.state.knownGroupChatIds.has(conversationId.trim()); }
  close(): Promise<void> { return this.stop(); }

  getConversationWaitError(conversationId: string | null) {
    if (this.usesPairing && !this.config.ownerOpenId) {
      return { code: 'OWNER_NOT_CONFIGURED', message: '飞书尚未配对', retryable: true as const };
    }
    if (!conversationId && (this.config.ownerOpenId || this.config.ownerUserId)) {
      return { code: 'MISSING_CONVERSATION_ID', message: '等待飞书 Owner 首条私聊', retryable: true as const };
    }
    return null;
  }

  downloadMessageResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    fileName?: string,
    onError?: (detail: string, retryable: boolean) => void,
    opts?: { signal?: AbortSignal; backgroundRetry?: boolean },
  ): Promise<ImAttachment | null> {
    const baseCtx = {
      config: this.config,
      apiClient: this.apiClient,
      state: this.state,
      getLifecycleSignal: () => this.lifecycleAbortController?.signal,
      setLastErrorDetail: (detail: string | undefined) => { this.lastErrorDetail = detail; },
      logWarn: (event: string, data: Record<string, unknown>) => this.logWarn(event, data),
    };
    if (cachedInboundContentMod) {
      return cachedInboundContentMod.downloadFeishuMessageResource(baseCtx, messageId, fileKey, type, fileName, onError, opts);
    }
    return loadInboundContentMod().then((m) => m.downloadFeishuMessageResource(baseCtx, messageId, fileKey, type, fileName, onError, opts));
  }

  private hasInvalidPollDefaultChatId(): boolean {
    return (
      (this.config.inboundMode === 'poll' || this.config.inboundMode === 'both') &&
      Boolean(this.config.defaultChatId && this.config.appId && this.config.appSecret) &&
      !this.state.resolvePollChatId()
    );
  }

  private reportInvalidPollChatId(): void {
    const resolvedType = inferFeishuReceiveIdType(this.config.defaultChatId ?? '', this.config.defaultReceiveIdType);
    this.lastErrorDetail = `Feishu inbound polling requires a chat_id (oc_*) for container_id_type=chat; configured defaultChatId uses receive_id_type=${resolvedType}`;
    if (this.config.inboundMode === 'poll' && this.status === 'ready') this.status = 'degraded';
    if (!this.loggedInvalidPollChatId) {
      this.loggedInvalidPollChatId = true;
      this.logWarn('feishu.inbound_poll.invalid_chat_id_type', { inboundMode: this.config.inboundMode, receiveIdType: resolvedType });
    }
  }

  private isInboundPollingEnabled(): boolean {
    return (
      (this.config.inboundMode === 'poll' || this.config.inboundMode === 'both') &&
      Boolean(this.state.resolvePollChatId() && this.config.appId && this.config.appSecret)
    );
  }

  private isWsBackfillEnabled(): boolean {
    return (
      this.config.inboundMode === 'ws' &&
      Boolean(this.state.resolvePollChatId() && this.config.appId && this.config.appSecret) &&
      Boolean(this.config.ownerOpenId?.trim() || this.config.ownerUserId?.trim())
    );
  }

  private nextInboundPollDelayMs(): number {
    const base = this.config.inboundPollMs;
    if (this.consecutiveInboundErrors > 0) {
      return Math.min(base * (2 ** Math.min(this.consecutiveInboundErrors, 5)), this.config.inboundMaxBackoffMs);
    }
    if (this.lastConversationActivityAt !== null && this.config.activePollWindowMs > 0) {
      const elapsedMs = this.config.now() - this.lastConversationActivityAt;
      if (elapsedMs >= 0 && elapsedMs <= this.config.activePollWindowMs) return Math.min(base, this.config.activeInboundPollMs);
    }
    return base;
  }

  private markConversationActive(atMs = this.config.now()): void {
    this.lastConversationActivityAt = atMs;
    if (
      this.status === 'ready' && this.isInboundPollingEnabled() && !this.inboundPolling &&
      this.inboundTimer && this.inboundTimerDueAt !== null && this.consecutiveInboundErrors === 0
    ) {
      const fastDelay = this.nextInboundPollDelayMs();
      if (atMs + fastDelay < this.inboundTimerDueAt) this.scheduleInboundPoll(fastDelay);
    }
  }

  private scheduleInboundPoll(delayMs?: number): void {
    if (this.status === 'stopped' || !this.isInboundPollingEnabled()) return;
    if (this.inboundTimer) { clearTimeout(this.inboundTimer); this.inboundTimer = null; this.inboundTimerDueAt = null; }
    const waitMs = delayMs ?? this.nextInboundPollDelayMs();
    this.inboundTimerDueAt = this.config.now() + waitMs;
    this.inboundTimer = setTimeout(() => {
      this.inboundTimer = null;
      this.inboundTimerDueAt = null;
      void this.pollInboundOnce()
        .catch((err) => { this.logWarn('feishu.inbound_poll.unhandled_error', { error: err instanceof Error ? err.message : String(err) }); })
        .finally(() => { if (this.status !== 'stopped' && this.isInboundPollingEnabled()) this.scheduleInboundPoll(); });
    }, waitMs);
    this.inboundTimer.unref?.();
  }

  private nextSyncPollDelayMs(): number {
    const base = this.config.syncPollMs;
    const maxBackoff = this.config.inboundMaxBackoffMs;
    if (this.consecutiveSyncErrors > 0) {
      const expDelay = Math.min(base * (2 ** Math.min(this.consecutiveSyncErrors, 8)), maxBackoff);
      if (this.syncRetryAfterMs !== undefined && Number.isFinite(this.syncRetryAfterMs) && this.syncRetryAfterMs > 0) {
        return Math.min(Math.max(expDelay, Math.ceil(this.syncRetryAfterMs)), Math.max(maxBackoff, 300_000));
      }
      return expDelay;
    }
    if (this.syncWaitingForTarget) return Math.min(Math.max(base * 4, 2_000), maxBackoff);
    if (!this.hasExplicitSyncPollMs && this.liveWakeupActive) return Math.max(base, 15_000);
    return base;
  }

  setLiveWakeupActive(active: boolean): void {
    const next = Boolean(active);
    if (this.liveWakeupActive === next) return;
    this.liveWakeupActive = next;
    if (this.status === 'ready' && this.state.roStore && !this.syncPolling && this.syncTimer) this.scheduleSyncPoll();
  }

  wakeSync(): void {
    if (this.status !== 'ready' || !this.state.roStore || this.syncPolling || this.consecutiveSyncErrors > 0) return;
    this.scheduleSyncPoll(0);
  }

  private scheduleSyncPoll(delayMs?: number): void {
    if (this.status === 'stopped' || !this.state.roStore) return;
    if (this.syncTimer) { clearTimeout(this.syncTimer); this.syncTimer = null; }
    const waitMs = Math.max(0, delayMs ?? this.nextSyncPollDelayMs());
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.pollSyncOnce()
        .catch((err) => { this.logWarn('feishu.sync_poll.unhandled_error', { error: err instanceof Error ? err.message : String(err) }); })
        .finally(() => { if (this.status !== 'stopped' && this.state.roStore) this.scheduleSyncPoll(); });
    }, waitMs);
    this.syncTimer.unref?.();
  }

  private async runPollWithRuntime(
    kind: 'inbound' | 'sync',
    lifecycleSignal: AbortSignal | undefined,
  ): Promise<number> {
    const pollMod = cachedPollRunnerMod;
    const tracker = this.inboundTracker;
    if (pollMod && tracker && this.wsTransport) {
      const host = this.buildTransportHost(tracker);
      return kind === 'inbound'
        ? pollMod.executeInboundPollOnce(host, lifecycleSignal)
        : pollMod.executeSyncPollOnce(host, lifecycleSignal);
    }
    const loaded = await this.loadInboundRuntime();
    if (this.status === 'stopped' || lifecycleSignal?.aborted) return 0;
    if (kind === 'inbound' ? !this.adapterCtx : !this.state.roStore) return 0;
    const host = this.buildTransportHost(loaded.tracker);
    return kind === 'inbound'
      ? loaded.pollMod.executeInboundPollOnce(host, lifecycleSignal)
      : loaded.pollMod.executeSyncPollOnce(host, lifecycleSignal);
  }

  async pollInboundOnce(): Promise<number> {
    if (this.status === 'stopped' || !this.adapterCtx) return 0;
    if (this.hasInvalidPollDefaultChatId()) { this.reportInvalidPollChatId(); return 0; }
    if (!this.isInboundPollingEnabled() || this.inboundPolling) return 0;
    this.inboundPolling = true;
    const signal = this.lifecycleAbortController?.signal;
    const pollPromise = this.runPollWithRuntime('inbound', signal).finally(() => {
      this.inboundPolling = false;
      if (this.activeInboundPollPromise === pollPromise) this.activeInboundPollPromise = null;
    });
    this.activeInboundPollPromise = pollPromise;
    return pollPromise;
  }

  async pollSyncOnce(): Promise<number> {
    if (!this.state.roStore || this.syncPolling || this.status === 'stopped') return 0;
    if (this.state.reconcileSyncPollEpoch() === 'reset_errors') {
      this.consecutiveSyncErrors = 0;
      this.syncRetryAfterMs = undefined;
    }
    this.syncPolling = true;
    const signal = this.lifecycleAbortController?.signal;
    const syncPromise = this.runPollWithRuntime('sync', signal).finally(() => {
      this.syncPolling = false;
      if (this.activeSyncPollPromise === syncPromise) this.activeSyncPollPromise = null;
    });
    this.activeSyncPollPromise = syncPromise;
    return syncPromise;
  }

  handleWebhook(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    opts: { dispatch?: boolean } = {},
  ): Promise<FeishuWebhookResult> {
    const signal = this.lifecycleAbortController?.signal;
    if (cachedInboundEventsMod && this.inboundTracker && this.wsTransport) {
      return cachedInboundEventsMod.executeFeishuWebhook(
        this.buildTransportHost(this.inboundTracker), this.inboundTracker, headers, rawBody, opts, signal,
      );
    }
    return this.loadInboundRuntime().then(({ eventsMod, tracker }) =>
      eventsMod.executeFeishuWebhook(this.buildTransportHost(tracker), tracker, headers, rawBody, opts, signal),
    );
  }

  async normalizeWebhook(headers: Record<string, string | string[] | undefined>, rawBody: string): Promise<ImInboundMessage | null> {
    const result = await this.handleWebhook(headers, rawBody, { dispatch: false });
    if (!result.ok) {
      const err = new Error(result.error ?? 'Feishu webhook rejected') as Error & { status?: number; code?: string };
      err.status = result.status;
      err.code = result.code;
      throw err;
    }
    return result.inbound ?? null;
  }

  getTenantAccessToken(forceRefresh = false, opts?: FeishuRequestOptions): Promise<string> { return this.apiClient.getTenantAccessToken(forceRefresh, opts); }
  warmTenantAccessToken(opts?: FeishuRequestOptions): Promise<void> { return this.apiClient.warmTenantAccessToken(opts); }
  uploadImage(filePath: string, imageType: FeishuImageType = 'message', opts?: FeishuRequestOptions): Promise<string> { return this.apiClient.uploadImage(filePath, imageType, opts); }
  uploadFile(filePath: string, fileType?: FeishuUploadFileType, fileName?: string, opts?: FeishuRequestOptions): Promise<string> { return this.apiClient.uploadFile(filePath, fileType, fileName, opts); }
  sendSystemAlert(alert: SystemAlertInput): Promise<SystemAlertResult> { return this.alertChannel.send(alert); }
  addMessageReaction(messageId: string, emojiType?: string, opts?: FeishuRequestOptions): Promise<{ reactionId?: string }> { return this.apiClient.addMessageReaction(messageId, emojiType, opts); }
  deleteMessageReaction(messageId: string, reactionId: string, opts?: FeishuRequestOptions): Promise<void> { return this.apiClient.deleteMessageReaction(messageId, reactionId, opts); }

  private callOutbound<T>(fn: (m: typeof import('./outbound.ts')) => Promise<T>): Promise<T> {
    return cachedOutboundMod ? fn(cachedOutboundMod) : loadOutboundMod().then(fn);
  }

  sendImage(receiveId: string, src: { filePath?: string; imageKey?: string }, opts: FeishuSendOptions = {}): Promise<ImDeliveryReceipt> {
    return this.callOutbound((m) => m.sendFeishuImage(this.outboundHost(), receiveId, src, opts));
  }
  sendFile(receiveId: string, src: { filePath?: string; fileKey?: string; fileType?: FeishuUploadFileType; fileName?: string }, opts: FeishuSendOptions = {}): Promise<ImDeliveryReceipt> {
    return this.callOutbound((m) => m.sendFeishuFile(this.outboundHost(), receiveId, src, opts));
  }
  sendText(receiveId: string, text: string, opts: FeishuSendOptions = {}): Promise<ImDeliveryReceipt> {
    return this.callOutbound((m) => m.sendFeishuText(this.outboundHost(), receiveId, text, opts));
  }
  sendCard(receiveId: string, card: FeishuInteractiveCard, opts: FeishuSendOptions = {}): Promise<ImDeliveryReceipt> {
    return this.callOutbound((m) => m.sendFeishuCard(this.outboundHost(), receiveId, card, opts));
  }
  sendMarkdown(receiveId: string, markdown: string, opts: FeishuSendOptions = {}): Promise<ImDeliveryReceipt> {
    const run = (m: typeof import('./outbound.ts')) => {
      const target: FeishuMarkdownSendTarget =
        typeof (this as unknown as { outboundHost?: unknown }).outboundHost === 'function'
          ? {
              channel: this.channel,
              config: this.config,
              stateStore: this.state.stateStore,
              postMessage: (id, msgType, content, o) => m.postFeishuMessage(this.outboundHost(), id, msgType, content, o),
            }
          : (this as unknown as FeishuMarkdownSendTarget);
      return m.sendFeishuMarkdown(target, receiveId, markdown, opts);
    };
    return cachedOutboundMod ? run(cachedOutboundMod) : loadOutboundMod().then(run);
  }
  send(message: ImOutboundMessage): Promise<ImDeliveryReceipt> {
    return this.callOutbound((m) => m.sendFeishuOutboundMessage(this.outboundHost(), message));
  }
}
