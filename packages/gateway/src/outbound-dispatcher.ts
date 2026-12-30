import path from 'node:path';
import { UploadSecurityError, validateSafeUploadPath } from '../../platform/src/index.ts';
import { listConsoleConsumedSeqs, normalizeOwnerSignal } from '../../store/src/index.ts';
import { ImStateStore } from './adapters/im-state-store.ts';
import type {
  ImAdapterRegistry,
  ImAttachment,
  ImChannelId,
  OutboundChannelAdapter,
  SystemAlertInput,
  SystemAlertResult,
  SystemAlertSeverity,
} from './adapters/interface.ts';
import type { KernelWriteBridge } from './kernel-bridge.ts';
import type { GatewayRoStore, PendingUserInboxRow } from './ro-store.ts';
import type { ChannelConnectorScope } from './connector-layer.ts';

export type {
  OutboundChannelAdapter,
  SystemAlertInput,
  SystemAlertResult,
  SystemAlertSeverity,
};

export const DEFAULT_OUTBOUND_STOP_DRAIN_TIMEOUT_MS = 4_000;

export interface OutboundDispatcherOptions {
  store: GatewayRoStore;
  bridge: KernelWriteBridge;
  adapters?: ImAdapterRegistry;
  outboundAdapters?: Iterable<OutboundChannelAdapter>;
  channel?: ImChannelId;
  transformOutbound?: (
    text: string,
    ctx: { channel: string; conversationId: string; refId?: string | null; idempotencyKey?: string },
  ) => string;
  defaultChatId?: string | null;
  defaultChatIds?: Readonly<Record<string, string | null>>;
  pollMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  stopDrainTimeoutMs?: number;
  batchSize?: number;
  maxConfirmedSeqs?: number;
  maxPermanentAttempts?: number;
  maxRetryStates?: number;
  stateDbPath?: string | null;
  stateStore?: ImStateStore | null;
  workFileRoots?: readonly string[] | (() => readonly string[]);
  log?: (entry: Record<string, unknown>) => void;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  connectorScope?: ChannelConnectorScope;
}

export interface OutboundHealthMetrics {
  running: boolean;
  channel: string;
  channels: string[];
  sentCount: number;
  failedCount: number;
  deadLetterCount?: number;
  retryStateCount?: number;
  lastSentAt: number | null;
  lastError: string | null;
  pendingUserInboxCount: number;
  oldestPendingUserMsgAgeMs: number;
}

interface RetryState {
  attempts: number;
  nextAttemptAt: number;
  orderingKeys?: string[];
  waitingForConversation?: boolean;
}

export interface SendSystemAlertOptions {
  /** Target a specific registered channel (or '*' for fan-out across all alert-capable adapters). */
  channel?: ImChannelId;
  /** When true, fan out the alert to every alert-capable registered adapter. */
  fanOut?: boolean;
}

function isImageFilePath(filePath: string): boolean {
  return /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i.test(filePath);
}

function defaultLog(entry: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

function nonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function getOutboundSuppressionReason(row: PendingUserInboxRow): string | null {
  if (typeof row.kind === 'string' && row.kind.trim().toLowerCase() === 'issue.read') {
    return 'issue.read';
  }
  const p = row.payload;
  if (p && (p.quiet === true || normalizeOwnerSignal(p.signal) === 'quiet')) {
    return 'quiet';
  }
  if (typeof row.ownerRequestResolvedAt === 'number' && Number.isFinite(row.ownerRequestResolvedAt)) {
    const reason = nonEmptyString(row.ownerRequestResolvedReason) ?? 'resolved';
    return `owner_request_${reason}`;
  }
  return null;
}

function computeOrderingKeys(
  channel: string,
  conversationId: string | null,
  refId: string | null,
): string[] {
  const keys: string[] = [];
  if (conversationId) {
    keys.push(`conv:${channel}:${conversationId}`);
  }
  const normRef = nonEmptyString(refId);
  if (normRef) {
    const canonicalRef = /^i\d+$/i.test(normRef) ? normRef.toUpperCase() : normRef;
    keys.push(`issue:${channel}:${canonicalRef}`);
  }
  return keys;
}

function normalizeOutboundAttachment(raw: unknown): ImAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const localPath = nonEmptyString(r.localPath) ?? nonEmptyString(r.filePath) ?? nonEmptyString(r.path);
  const fileKey = nonEmptyString(r.fileKey) ?? nonEmptyString(r.file_key) ?? nonEmptyString(r.image_key);
  if (!localPath && !fileKey) return null;
  const rawKind = nonEmptyString(r.kind) ?? nonEmptyString(r.type);
  const kind: ImAttachment['kind'] =
    rawKind === 'image' || rawKind === 'file' || rawKind === 'audio' || rawKind === 'link'
      ? rawKind
      : localPath && isImageFilePath(localPath) ? 'image' : 'file';
  const name = nonEmptyString(r.name) ?? nonEmptyString(r.fileName) ?? (localPath ? path.basename(localPath) : fileKey!);
  return { kind, type: kind, name, ...(localPath ? { localPath } : {}), ...(fileKey ? { fileKey } : {}) };
}

function extractOutboundAttachments(row: PendingUserInboxRow): ImAttachment[] {
  const p = row.payload;
  const out: ImAttachment[] = [];
  for (const val of [p.attachments, p.media]) {
    const items = Array.isArray(val) ? val : val && typeof val === 'object' ? [val] : [];
    for (const item of items) {
      const norm = normalizeOutboundAttachment(item);
      if (norm) out.push(norm);
    }
  }
  const imgPath = nonEmptyString(p.imagePath);
  if (imgPath) out.push({ kind: 'image', type: 'image', name: path.basename(imgPath), localPath: imgPath });
  const fPath = nonEmptyString(p.filePath);
  if (fPath) out.push({ kind: 'file', type: 'file', name: path.basename(fPath), localPath: fPath });
  return out;
}

function extractOutboundText(row: PendingUserInboxRow, hasAttachments: boolean): string {
  const p = row.payload;
  if (typeof p.text === 'string' && p.text.length > 0) return p.text;
  if (typeof p.body === 'string' && p.body.length > 0) return p.body;
  if (typeof p.message === 'string' && p.message.length > 0) return p.message;
  if (typeof p.content === 'string' && p.content.length > 0) return p.content;
  if (hasAttachments) return '';
  const serialized = JSON.stringify(p);
  return serialized === '{}' ? `[${row.kind}]` : serialized;
}

function formatIssueRequestOutboundText(row: PendingUserInboxRow, body: string): string {
  const p = row.payload;
  const issueId = nonEmptyString(p.issueId) ?? nonEmptyString(row.refId);
  const requestRef = nonEmptyString(p.requestRef);
  const cleanBody = body.trim();
  if (!issueId) return cleanBody || '[待回复请求]';
  const refBadge = requestRef ? ` (${requestRef})` : '';
  const header = `**待回复 [[${issueId}]]${refBadge}**`;
  const replyHint = `> 回复时带上 \`[[${issueId}]]\` 可直接关联到该工单。`;
  return cleanBody ? `${header}\n\n${cleanBody}\n\n${replyHint}` : `${header}\n\n${replyHint}`;
}

function parseAlertSeverity(raw: unknown): SystemAlertSeverity {
  return raw === 'info' || raw === 'warning' || raw === 'error' || raw === 'critical' ? raw : 'error';
}

function buildSystemAlertFromRow(row: PendingUserInboxRow): {
  alert: SystemAlertInput;
  opts: SendSystemAlertOptions;
} {
  const p = row.payload;
  const alertChannel = nonEmptyString(p.channel);
  const fanOut = p.fanOut === true || alertChannel === '*';
  return {
    alert: {
      severity: parseAlertSeverity(p.severity),
      source: nonEmptyString(p.source) ?? row.senderId,
      title: nonEmptyString(p.title) ?? `System alert (${row.kind})`,
      detail: nonEmptyString(p.detail) ?? nonEmptyString(p.text) ?? undefined,
      dedupKey: nonEmptyString(p.dedupKey) ?? row.dedupKey ?? undefined,
    },
    opts: {
      ...(alertChannel && alertChannel !== '*' ? { channel: alertChannel } : {}),
      ...(fanOut ? { fanOut: true } : {}),
    },
  };
}

const MAX_RETRY_AFTER_CAP_MS = 300_000;

function computeRetryBackoff(
  prevAttempts: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
  retryable: boolean,
  retryAfterMs?: number,
): { attempts: number; delayMs: number } {
  const attempts = prevAttempts + 1;
  const backoffMs = retryable
    ? Math.min(baseBackoffMs * 2 ** Math.min(attempts - 1, 10), maxBackoffMs)
    : maxBackoffMs;
  const delayMs =
    retryable && typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
      ? Math.max(backoffMs, Math.min(Math.ceil(retryAfterMs), Math.max(maxBackoffMs, MAX_RETRY_AFTER_CAP_MS)))
      : backoffMs;
  return { attempts, delayMs };
}

const UNCONFIGURED_ALERT_CHANNEL_RE =
  /\b(?:no\s+(?:[a-z0-9_-]+\s+)?alert(?:-capable)?\s+(?:channel|adapter|adapters)\s+(?:configured|registered|for\s+channel)|alert\s+channel\s+(?:is\s+)?not\s+configured)\b/i;

function isUnconfiguredAlertChannelResult(res: SystemAlertResult): boolean {
  if (res.ok) return false;
  if (res.channelResults && Object.keys(res.channelResults).length > 0) {
    return Object.values(res.channelResults).every((child) => isUnconfiguredAlertChannelResult(child));
  }
  return res.target === 'none' && typeof res.error === 'string' && UNCONFIGURED_ALERT_CHANNEL_RE.test(res.error);
}

async function fanOutSystemAlert(
  alert: SystemAlertInput,
  adapters: OutboundChannelAdapter[],
): Promise<SystemAlertResult> {
  const alertCapable = adapters.filter((a) => typeof a.sendSystemAlert === 'function');
  if (alertCapable.length === 0) {
    return { ok: false, target: 'none', error: 'No alert-capable adapters registered' };
  }
  const channelResults: Record<string, SystemAlertResult> = {};
  let firstOk: SystemAlertResult | null = null;
  const errors: string[] = [];

  for (const adapter of alertCapable) {
    try {
      const res = await adapter.sendSystemAlert!(alert);
      channelResults[adapter.channel] = res;
      if (res.ok && !firstOk) firstOk = res;
      if (!res.ok && res.error) errors.push(`${adapter.channel}: ${res.error}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      channelResults[adapter.channel] = { ok: false, target: 'none', error: msg };
      errors.push(`${adapter.channel}: ${msg}`);
    }
  }

  return {
    ok: firstOk !== null,
    target: firstOk?.target ?? 'none',
    ...(firstOk?.externalMessageId ? { externalMessageId: firstOk.externalMessageId } : {}),
    ...(firstOk === null ? { error: errors.join('; ') || 'All alert adapters failed' } : {}),
    channelResults,
  };
}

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
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly stopDrainTimeoutMs: number;
  private readonly batchSize: number;
  private readonly maxConfirmedSeqs: number;
  private readonly maxPermanentAttempts: number;
  private readonly maxRetryStates: number;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly connectorScope?: ChannelConnectorScope;
  private readonly workFileRoots?: readonly string[] | (() => readonly string[]);
  private readonly transformOutbound?: (
    text: string,
    ctx: { channel: string; conversationId: string; refId?: string | null; idempotencyKey?: string },
  ) => string;
  private stateStore: ImStateStore | null = null;
  private ownsStateStore = false;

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

  private readonly confirmedSeqs = new Set<string>();
  private readonly retryStates = new Map<number, RetryState>();
  private activeDbEpoch: string | null = null;

  private sentCount = 0;
  private failedCount = 0;
  private deadLetterCount = 0;
  private lastSentAt: number | null = null;
  private lastError: string | null = null;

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
    this.baseBackoffMs = opts.baseBackoffMs ?? 500;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30_000;
    this.stopDrainTimeoutMs =
      typeof opts.stopDrainTimeoutMs === 'number' && Number.isFinite(opts.stopDrainTimeoutMs) && opts.stopDrainTimeoutMs >= 0
        ? Math.floor(opts.stopDrainTimeoutMs)
        : DEFAULT_OUTBOUND_STOP_DRAIN_TIMEOUT_MS;
    this.batchSize = opts.batchSize ?? 32;
    this.maxConfirmedSeqs = opts.maxConfirmedSeqs ?? 10_000;
    const permEnv = Number.parseInt(this.env.LEAF_OUTBOUND_MAX_PERMANENT_ATTEMPTS ?? '', 10);
    this.maxPermanentAttempts =
      opts.maxPermanentAttempts !== undefined && Number.isInteger(opts.maxPermanentAttempts) && opts.maxPermanentAttempts >= 1
        ? opts.maxPermanentAttempts
        : (Number.isFinite(permEnv) && permEnv >= 1 ? permEnv : 3);
    this.maxRetryStates =
      opts.maxRetryStates !== undefined && Number.isInteger(opts.maxRetryStates) && opts.maxRetryStates >= 1
        ? opts.maxRetryStates
        : 4096;
    this.log = opts.log ?? defaultLog;
    this.now = opts.now ?? (() => Date.now());
    this.workFileRoots = opts.workFileRoots;
    if (opts.stateStore) {
      this.stateStore = opts.stateStore;
      this.ownsStateStore = false;
    } else if (opts.stateDbPath) {
      this.stateStore = new ImStateStore(opts.stateDbPath);
      this.ownsStateStore = true;
    }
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
      for (const [seq, state] of this.retryStates.entries()) {
        if (state.orderingKeys?.some((k) => k === `waiting:${cleanChannel}` || k.startsWith(`${cleanChannel}:`))) {
          this.retryStates.delete(seq);
        }
      }
    }
    if (this.listAdapters().length === 0) {
      this.hadAdapter = false;
      this.retryStates.clear();
      this.clearRetryTimer();
      this.scanAfterSeq = 0;
      this.scanEndSeq = 0;
      if (!this.explicitChannel) this.channel = '';
      if (!this.explicitDefaultChatId) this.defaultChatId = null;
      this.lastError = null;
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
    if (!this.running || this.stopping || this.explicitPollMs || !this.liveWakeupActive || this.retryStates.size === 0) {
      return;
    }
    const fallbackMs = this.getEffectivePollMs();
    const now = this.now();
    let earliestDelayMs = Infinity;
    for (const state of this.retryStates.values()) {
      if (state.waitingForConversation) continue;
      const delayMs = Math.max(20, state.nextAttemptAt - now);
      if (delayMs < earliestDelayMs) earliestDelayMs = delayMs;
    }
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
      this.lastError = msg;
      this.log({ event: 'gateway.outbound.poll_error', ts: this.now(), error: msg });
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

    if (this.ownsStateStore && this.stateStore) {
      if (!this.stateStore.isClosed()) {
        this.stateStore.close();
      }
      this.stateStore = null;
      this.ownsStateStore = false;
    }
  }

  wake(): void {
    if (!this.running || this.stopping) return;
    if (this.polling) { this.wakeRequested = true; return; }
    this.triggerPoll();
  }

  private resolveTargetChannel(row: PendingUserInboxRow): string {
    const fromPayload = nonEmptyString(row.payload.channel);
    if (fromPayload) return fromPayload;
    if (this.explicitChannel && this.channel && this.getAdapter(this.channel)) return this.channel;

    const all = this.listAdapters();
    if (all.length > 1) {
      const registered = new Set(all.map((a) => a.channel));
      const issueId = nonEmptyString(row.refId) ?? nonEmptyString(row.payload.issueId);
      const getLatestRoute =
        typeof this.store.getLatestInboundRoute === 'function'
          ? (opts: { refId?: string | null; maxSeq?: number | null; allowedChannels?: ReadonlySet<string> }) =>
              this.store.getLatestInboundRoute(opts)
          : null;

      if (issueId) {
        const issueRoute = getLatestRoute?.({ refId: issueId, maxSeq: row.seq, allowedChannels: registered });
        if (issueRoute && registered.has(issueRoute.channel)) return issueRoute.channel;
        const regIssueChannel = this.registry?.getLastInboundChannel?.(issueId);
        if (regIssueChannel && registered.has(regIssueChannel)) return regIssueChannel;
      }

      const globalRoute = getLatestRoute?.({ maxSeq: row.seq, allowedChannels: registered });
      if (globalRoute && registered.has(globalRoute.channel)) return globalRoute.channel;

      const regChannel = this.registry?.getLastInboundChannel?.();
      if (regChannel && registered.has(regChannel)) return regChannel;

      let freshestChannel: string | null = null;
      let freshestAt = 0;
      for (const adapter of all) {
        const lastAt = adapter.health?.().lastEventAt;
        if (typeof lastAt === 'number' && Number.isFinite(lastAt) && lastAt > freshestAt) {
          freshestAt = lastAt;
          freshestChannel = adapter.channel;
        }
      }
      if (freshestChannel) return freshestChannel;
    }

    if (this.channel && this.getAdapter(this.channel)) return this.channel;
    if (!this.explicitChannel && all.length > 0) return all[0]!.channel;
    return this.channel || (all[0]?.channel ?? '');
  }

  private readCurrentDbEpoch(): string {
    if (typeof this.store.getDbEpoch !== 'function') return '';
    const raw = this.store.getDbEpoch();
    return typeof raw === 'string' ? raw.trim() : '';
  }

  private hasEpochChanged(expectedDbEpoch: string): boolean {
    if (!expectedDbEpoch) return false;
    return this.readCurrentDbEpoch() !== expectedDbEpoch;
  }

  private syncDbEpoch(): string {
    const dbEpoch = this.readCurrentDbEpoch();
    if (this.activeDbEpoch === null) {
      if (dbEpoch && this.stateStore && !this.stateStore.isClosed()) {
        this.stateStore.syncWorkspaceEpoch(dbEpoch);
      }
    } else if (this.activeDbEpoch !== dbEpoch) {
      this.confirmedSeqs.clear();
      this.retryStates.clear();
      this.scanAfterSeq = 0;
      this.scanEndSeq = 0;
      if (dbEpoch && this.stateStore && !this.stateStore.isClosed()) {
        this.stateStore.onWorkspaceEpochChange(dbEpoch);
      }
    }
    this.activeDbEpoch = dbEpoch;
    return dbEpoch;
  }

  onWorkspaceEpochChange(dbEpoch?: string | null): void {
    const nextEpoch = typeof dbEpoch === 'string' && dbEpoch.trim() ? dbEpoch.trim() : this.readCurrentDbEpoch();
    this.confirmedSeqs.clear();
    this.retryStates.clear();
    this.scanAfterSeq = 0;
    this.scanEndSeq = 0;
    this.activeDbEpoch = nextEpoch;
    if (this.stateStore && !this.stateStore.isClosed()) {
      this.stateStore.onWorkspaceEpochChange(nextEpoch);
    }
  }

  private isConfirmedSeq(channel: string, seq: number, dbEpoch: string): boolean {
    const key = `${dbEpoch}:${channel}:${seq}`;
    if (this.confirmedSeqs.has(key)) return true;
    if (this.stateStore && !this.stateStore.isClosed() && this.stateStore.hasOutboundConfirmed(channel, seq, dbEpoch)) {
      this.confirmedSeqs.add(key);
      return true;
    }
    return false;
  }

  private recordConfirmedSeq(channel: string, seq: number, dbEpoch: string): void {
    const key = `${dbEpoch}:${channel}:${seq}`;
    if (this.confirmedSeqs.size >= this.maxConfirmedSeqs) {
      const first = this.confirmedSeqs.values().next().value;
      if (first !== undefined) this.confirmedSeqs.delete(first);
    }
    this.confirmedSeqs.add(key);
    if (this.stateStore && !this.stateStore.isClosed()) {
      this.stateStore.recordOutboundConfirmed(channel, seq, this.now(), this.maxConfirmedSeqs, dbEpoch);
    }
  }

  private resolveDefaultConversationId(channel: string, adapter: OutboundChannelAdapter): string | null {
    const fromAdapterLast = adapter.getLastConversationId?.();
    if (fromAdapterLast && !adapter.isKnownGroupConversationId?.(fromAdapterLast)) return fromAdapterLast;
    const fromStore = this.store.getLatestInboundConversation(channel);
    if (fromStore && !adapter.isKnownGroupConversationId?.(fromStore)) return fromStore;
    const fromAdapterDefault = adapter.getDefaultConversationId?.();
    if (fromAdapterDefault) return fromAdapterDefault;
    const perChannelDefault = this.defaultChatIds.get(channel);
    if (perChannelDefault) return perChannelDefault;
    const effectiveChannel = this.channel || (this.listAdapters()[0]?.channel ?? '');
    return channel === effectiveChannel && this.defaultChatId ? this.defaultChatId : null;
  }

  private failRow(
    seq: number,
    senderId: string,
    channel: string,
    code: string,
    error: string,
    retryable: boolean,
    opts?: {
      conversationId?: string | null;
      retryAfterMs?: number;
      alert?: SystemAlertInput;
      orderingKeys?: string[];
      waitingForConversation?: boolean;
    },
  ): number {
    const now = this.now();
    const prevRetry = this.retryStates.get(seq);
    const { attempts, delayMs } = computeRetryBackoff(
      prevRetry?.attempts ?? 0,
      this.baseBackoffMs,
      this.maxBackoffMs,
      retryable,
      opts?.retryAfterMs,
    );
    const orderingKeys =
      opts?.orderingKeys !== undefined
        ? (opts.orderingKeys.length > 0 ? opts.orderingKeys : undefined)
        : prevRetry?.orderingKeys;
    this.retryStates.delete(seq);
    this.retryStates.set(seq, {
      attempts,
      nextAttemptAt: now + delayMs,
      ...(orderingKeys ? { orderingKeys } : {}),
      ...(opts?.waitingForConversation ? { waitingForConversation: true } : {}),
    });
    while (this.retryStates.size > this.maxRetryStates) {
      const oldest = this.retryStates.keys().next().value;
      if (oldest === undefined) break;
      this.retryStates.delete(oldest);
    }
    this.failedCount += 1;
    this.lastError = error;
    if (opts?.alert) void this.sendSystemAlert(opts.alert, { channel });
    this.log({
      event: 'gateway.outbound.failed',
      ts: this.now(),
      seq,
      senderId,
      channel,
      ...(opts?.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
      code,
      error,
      retryable,
      attempts,
      nextRetryMs: delayMs,
    });
    return attempts;
  }

  private async maybeDeadLetterPermanentRow(
    seq: number,
    senderId: string,
    channel: string,
    code: string,
    error: string,
    attempts: number,
    opts?: { conversationId?: string | null; immediate?: boolean },
  ): Promise<boolean> {
    if (!opts?.immediate && attempts < this.maxPermanentAttempts) return false;
    try {
      await this.drainRow(seq);
      this.retryStates.delete(seq);
      this.deadLetterCount += 1;
      this.log({
        event: 'gateway.outbound.dead_lettered',
        ts: this.now(),
        seq,
        senderId,
        channel,
        ...(opts?.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
        code,
        error,
        attempts,
        maxPermanentAttempts: this.maxPermanentAttempts,
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.log({
        event: 'gateway.outbound.dead_letter_drain_failed',
        ts: this.now(),
        seq,
        senderId,
        channel,
        code,
        error: msg,
        attempts,
      });
      return false;
    }
  }

  private pruneRetryStates(startExclusive: number, endInclusive: number, seenPendingSeqs: ReadonlySet<number>): void {
    // A resumed scan says nothing about pending retries outside its own range.
    for (const seq of this.retryStates.keys()) {
      if (seq > startExclusive && seq <= endInclusive && !seenPendingSeqs.has(seq)) this.retryStates.delete(seq);
    }
    while (this.retryStates.size > this.maxRetryStates) {
      const oldest = this.retryStates.keys().next().value;
      if (oldest === undefined) break;
      this.retryStates.delete(oldest);
    }
  }

  private async drainRow(seq: number): Promise<void> {
    if (!this.bridge.drainInbox) throw new Error('KernelWriteBridge.drainInbox is not implemented');
    await this.bridge.drainInbox([seq]);
  }

  async sendSystemAlert(alert: SystemAlertInput, opts?: SendSystemAlertOptions): Promise<SystemAlertResult> {
    try {
      if (opts?.fanOut === true || opts?.channel === '*') {
        return await fanOutSystemAlert(alert, this.listAdapters());
      }
      if (opts?.channel) {
        const adapter = this.getAdapter(opts.channel);
        if (adapter?.sendSystemAlert) return await adapter.sendSystemAlert(alert);
        return { ok: false, target: 'none', error: `No alert-capable adapter for channel: ${opts.channel}` };
      }
      const defaultAdapter = this.channel ? this.getAdapter(this.channel) : undefined;
      if (defaultAdapter?.sendSystemAlert) return await defaultAdapter.sendSystemAlert(alert);

      const alertCapable = this.listAdapters().filter((a) => typeof a.sendSystemAlert === 'function');
      if (alertCapable.length === 1) return await alertCapable[0]!.sendSystemAlert!(alert);
      if (alertCapable.length > 1) return await fanOutSystemAlert(alert, alertCapable);
      return { ok: false, target: 'none', error: `No alert-capable adapter for channel: ${this.channel || '(none)'}` };
    } catch (err) {
      return { ok: false, target: 'none', error: err instanceof Error ? err.message : String(err) };
    }
  }

  private checkOutboundAttachment(localPath: string): string | null {
    const trimmed = localPath.trim();
    if (!trimmed) return null;
    try {
      const roots = typeof this.workFileRoots === 'function' ? this.workFileRoots() : this.workFileRoots;
      validateSafeUploadPath(trimmed, { workFileRoots: roots });
      return null;
    } catch (err) {
      if (err instanceof UploadSecurityError) return err.code === 'NOT_FOUND' ? null : err.message;
      return err instanceof Error ? err.message : String(err);
    }
  }

  private async tryDrainRow(
    row: PendingUserInboxRow,
    targetChannel: string,
    seenPendingSeqs: Set<number>,
    errPrefix: string,
    opts?: { conversationId?: string; emitAlert?: boolean },
  ): Promise<boolean> {
    try {
      await this.drainRow(row.seq);
      this.retryStates.delete(row.seq);
      seenPendingSeqs.delete(row.seq);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.failRow(row.seq, row.senderId, targetChannel, 'KERNEL_DRAIN_ERROR', `${errPrefix}: ${msg}`, true, {
        ...(opts?.conversationId ? { conversationId: opts.conversationId } : {}),
        ...(opts?.emitAlert !== false
          ? {
              alert: {
                severity: 'error',
                source: 'outbound-dispatcher',
                title: 'Kernel UDS drain failed',
                detail: `${msg} (channel=${targetChannel}, seq=${row.seq})`,
                dedupKey: `outbound-kernel-drain:${targetChannel}`,
              },
            }
          : {}),
      });
      return false;
    }
  }

  private async handleSendFailure(
    row: PendingUserInboxRow,
    targetChannel: string,
    adapter: { criticalErrorCodes?: ReadonlySet<string> },
    conversationId: string,
    seenPendingSeqs: Set<number>,
    errCode: string,
    errMsg: string,
    retryable: boolean,
    retryAfterMs: number | undefined,
    orderingKeys?: string[],
  ): Promise<boolean> {
    const attempts = this.failRow(row.seq, row.senderId, targetChannel, errCode, errMsg, retryable, {
      conversationId,
      retryAfterMs,
      orderingKeys,
      alert: adapter.criticalErrorCodes?.has(errCode)
        ? {
            severity: 'critical',
            source: 'outbound-dispatcher',
            title: `Outbound IM critical error (${errCode})`,
            detail: `${errMsg} (channel=${targetChannel}, seq=${row.seq}, conversationId=${conversationId})`,
            dedupKey: `outbound-critical:${targetChannel}:${errCode}`,
          }
        : undefined,
    });
    if (!retryable) {
      if (await this.maybeDeadLetterPermanentRow(row.seq, row.senderId, targetChannel, errCode, errMsg, attempts, { conversationId })) {
        seenPendingSeqs.delete(row.seq);
        return true;
      }
    }
    return false;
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
      let delivered = 0;

      try {
        const now = this.now();
        if (!hasAdapters) {
          // The read receipt can come from either a single reply or an issue cursor.
          // Only the dispatcher knows whether an external delivery is still owed.
          const seqs = listConsoleConsumedSeqs(this.store.db, now, this.batchSize);
          if (seqs.length) await this.bridge.drainInbox?.(seqs, 'user');
          return 0; // no IM sends
        }
        const dbEpoch = this.syncDbEpoch();
        let epochChangedMidPoll = false;
        let afterSeq = this.scanAfterSeq;
        let failedThisPoll = 0;
        const maxPages = 64;
        const maxFailedPerPoll = Math.max(this.batchSize * 2, 64);
        let reachedEnd = false;
        const seenPendingSeqs = new Set<number>();
        // R72 #4: Track earliest undrained/backed-off seq per (channel, conversation) and (channel, issue)
        // so a newer message never overtakes an older message waiting in retry backoff (e.g. HTTP 429).
        const blockedSeqByKey = new Map<string, number>();
        const markBlockedKeys = (keys: readonly string[], seq: number): void => {
          for (const key of keys) {
            const prev = blockedSeqByKey.get(key);
            if (prev === undefined || seq < prev) {
              blockedSeqByKey.set(key, seq);
            }
          }
        };
        const isBlockedByEarlierSeq = (keys: readonly string[], seq: number): boolean => {
          for (const key of keys) {
            const blockedSeq = blockedSeqByKey.get(key);
            if (blockedSeq !== undefined && blockedSeq < seq) return true;
          }
          return false;
        };
        const clearBlockedSeqForRow = (seq: number, keys?: readonly string[]): void => {
          const candidateKeys = keys && keys.length > 0 ? keys : [...blockedSeqByKey.keys()];
          for (const key of candidateKeys) {
            if (blockedSeqByKey.get(key) !== seq) continue;
            blockedSeqByKey.delete(key);
            for (const [retrySeq, retryState] of this.retryStates.entries()) {
              if (retrySeq === seq || !retryState.orderingKeys?.includes(key)) continue;
              const cur = blockedSeqByKey.get(key);
              if (cur === undefined || retrySeq < cur) {
                blockedSeqByKey.set(key, retrySeq);
              }
            }
          }
        };
        for (const [retrySeq, retryState] of this.retryStates.entries()) {
          if (retryState.orderingKeys && retryState.orderingKeys.length > 0) {
            markBlockedKeys(retryState.orderingKeys, retrySeq);
          }
        }

        for (let page = 0; page < maxPages && delivered < this.batchSize && failedThisPoll < maxFailedPerPoll; page += 1) {
          if (this.stopping) break;
          const rows = this.store.listPendingUserInbox(now, this.batchSize, afterSeq);
          if (rows.length === 0) {
            reachedEnd = true;
            break;
          }

          let stoppedMidPage = false;
          for (const row of rows) {
            if (this.stopping || delivered >= this.batchSize || failedThisPoll >= maxFailedPerPoll) {
              stoppedMidPage = true;
              break;
            }
          afterSeq = row.seq;
          seenPendingSeqs.add(row.seq);
          const targetChannel = this.resolveTargetChannel(row);

          // Check suppression BEFORE retry backoff and head-of-line ordering so quiet rows and
          // already-resolved owner_requests (e.g. answered in Console while in 429 backoff) are
          // drained immediately and never resend stale asks or block newer messages.
          const suppressionReason = getOutboundSuppressionReason(row);
          if (suppressionReason) {
            if (await this.tryDrainRow(row, targetChannel, seenPendingSeqs, 'drain failed for suppressed row')) {
              clearBlockedSeqForRow(row.seq);
              this.log({
                event: 'gateway.outbound.suppressed',
                ts: this.now(),
                seq: row.seq,
                senderId: row.senderId,
                kind: row.kind,
                reason: suppressionReason,
                refId: row.refId,
              });
            } else {
              failedThisPoll += 1;
            }
            continue;
          }

          const adapter = this.getAdapter(targetChannel);
          if (
            this.isConfirmedSeq(targetChannel, row.seq, dbEpoch) ||
            Boolean(adapter?.hasDeliveredInboxSeq?.(row.seq))
          ) {
            const retry = this.retryStates.get(row.seq);
            if (retry && now < retry.nextAttemptAt) continue;
            if (this.hasEpochChanged(dbEpoch)) {
              epochChangedMidPoll = true;
              stoppedMidPage = true;
              break;
            }
            if (!(await this.tryDrainRow(row, targetChannel, seenPendingSeqs, 'drain failed'))) {
              failedThisPoll += 1;
            } else {
              clearBlockedSeqForRow(row.seq);
            }
            continue;
          }

          // Synthetic `issue.request` rows are delivered as interactive reminder cards by
          // adapters that run their own sync watcher. Only skip them when the target adapter
          // handles `issue.request` via its sync watcher; otherwise deliver them through the
          // standard outbound path so sync-watcher-free adapters still receive them.
          const isIssueRequestRow =
            typeof row.kind === 'string' && row.kind.trim().toLowerCase() === 'issue.request';
          const handledByAdapterSyncWatcher =
            Boolean(adapter?.handlesIssueRequestsViaSyncWatcher) ||
            typeof adapter?.hasDeliveredInboxSeq === 'function';
          if (isIssueRequestRow && handledByAdapterSyncWatcher) {
            continue;
          }

          if (row.kind === 'system_alert' || row.payload.alert === true) {
            const retry = this.retryStates.get(row.seq);
            if (retry && now < retry.nextAttemptAt) continue;
            const { alert, opts } = buildSystemAlertFromRow(row);
            const alertRes = await this.sendSystemAlert(alert, opts);
            if (this.hasEpochChanged(dbEpoch)) {
              epochChangedMidPoll = true;
              stoppedMidPage = true;
              break;
            }
            if (!alertRes.ok) {
              failedThisPoll += 1;
              const errMsg = alertRes.error ?? 'System alert delivery failed';
              if (isUnconfiguredAlertChannelResult(alertRes)) {
                const attempts = this.failRow(
                  row.seq,
                  row.senderId,
                  targetChannel,
                  'ALERT_CHANNEL_NOT_CONFIGURED',
                  errMsg,
                  false,
                );
                if (
                  await this.maybeDeadLetterPermanentRow(
                    row.seq,
                    row.senderId,
                    targetChannel,
                    'ALERT_CHANNEL_NOT_CONFIGURED',
                    errMsg,
                    attempts,
                    { immediate: true },
                  )
                ) {
                  seenPendingSeqs.delete(row.seq);
                }
                continue;
              }
              this.failRow(row.seq, row.senderId, targetChannel, 'SYSTEM_ALERT_FAILED', errMsg, true);
              continue;
            }
            this.recordConfirmedSeq(targetChannel, row.seq, dbEpoch);
            if (!(await this.tryDrainRow(row, targetChannel, seenPendingSeqs, 'drain failed after system alert', { emitAlert: false }))) {
              failedThisPoll += 1;
              continue;
            }
            this.sentCount += 1;
            this.lastSentAt = this.now();
            this.lastError = null;
            delivered += 1;
            continue;
          }

          const p = row.payload;
          const explicitId = nonEmptyString(p.conversationId) ?? nonEmptyString(p.chatId) ?? nonEmptyString(p.chat_id);
          const conversationId = adapter ? explicitId ?? this.resolveDefaultConversationId(targetChannel, adapter) : null;
          const waiting = adapter?.getConversationWaitError?.(conversationId);
          const orderingKeys = computeOrderingKeys(targetChannel, conversationId, row.refId);
          // A resumed scan can first see the new default on a later page.
          // Keep implicit replies behind the head until it has been revisited.
          const waitKey = `waiting:${targetChannel}`;
          if (waiting || (!explicitId && blockedSeqByKey.has(waitKey))) orderingKeys.push(waitKey);

          if (isBlockedByEarlierSeq(orderingKeys, row.seq)) {
            continue;
          }
          const retry = this.retryStates.get(row.seq);
          if (retry?.waitingForConversation && !waiting) {
            // Send on the first poll after pairing. Waiting is not a delivery attempt.
            this.retryStates.delete(row.seq);
            clearBlockedSeqForRow(row.seq);
          } else if (retry && now < retry.nextAttemptAt) {
            markBlockedKeys(orderingKeys, row.seq);
            continue;
          }
          if (waiting) {
            this.failRow(row.seq, row.senderId, targetChannel, waiting.code, waiting.message, waiting.retryable,
              { conversationId, orderingKeys, waitingForConversation: true });
            markBlockedKeys(orderingKeys, row.seq);
            continue;
          }

          const failPermanentRow = async (
            code: string,
            message: string,
            convId: string | null,
            immediate?: boolean,
          ): Promise<void> => {
            failedThisPoll += 1;
            const attempts = this.failRow(row.seq, row.senderId, targetChannel, code, message, false, { conversationId: convId, orderingKeys });
            if (await this.maybeDeadLetterPermanentRow(row.seq, row.senderId, targetChannel, code, message, attempts, { conversationId: convId, ...(immediate ? { immediate: true } : {}) })) {
              seenPendingSeqs.delete(row.seq);
              clearBlockedSeqForRow(row.seq, orderingKeys);
            } else {
              markBlockedKeys(orderingKeys, row.seq);
            }
          };

          const requestedConnectorInstance = nonEmptyString(p.connectorInstanceId);
          const adapterConnectorScope = (adapter as OutboundChannelAdapter & {
            connectorScope?: ChannelConnectorScope;
          } | undefined)?.connectorScope;
          const expectedConnectorInstance = this.connectorScope?.instanceId ?? adapterConnectorScope?.instanceId;
          if (
            requestedConnectorInstance &&
            expectedConnectorInstance &&
            requestedConnectorInstance !== expectedConnectorInstance
          ) {
            await failPermanentRow(
              'CONNECTOR_SCOPE_MISMATCH',
              'Outbound message connector scope does not match this instance',
              conversationId,
              true,
            );
            continue;
          }

          if (!adapter) {
            await failPermanentRow('ADAPTER_NOT_FOUND', `No outbound adapter registered for channel: ${targetChannel}`, null);
            continue;
          }

          if (!conversationId) {
            await failPermanentRow('MISSING_CONVERSATION_ID', `No conversationId or defaultChatId configured for channel: ${targetChannel}`, null);
            continue;
          }

          const attachments = extractOutboundAttachments(row);
          let attachmentError: string | null = null;
          for (const a of attachments) {
            if (!a.fileKey && a.localPath) {
              attachmentError = this.checkOutboundAttachment(a.localPath);
              if (attachmentError) break;
            }
          }
          if (attachmentError) {
            await failPermanentRow('OUTBOUND_MEDIA_PATH_DENIED', attachmentError, conversationId, true);
            continue;
          }
          const extractedText = extractOutboundText(row, attachments.length > 0);
          const rawText = isIssueRequestRow
            ? formatIssueRequestOutboundText(row, extractedText)
            : extractedText;
          const replyToExternalId = nonEmptyString(row.payload.replyToExternalId);
          // Key IM delivery idempotency strictly on (dbEpoch, inbox.seq), NEVER on
          // reusable `row.dedupKey` (e.g. `runtime_auth_required:<slot>`, `runner_auth_hold:...`).
          // Kernel `inbox.dedup_key` only coalesces *undrained* rows; passing it into adapter
          // `im_delivery_keys` (no TTL) or vendor UUID dedup permanently drops future alerts
          // for the same slot/actor after recovery. Scoping by `dbEpoch` ensures a
          // workspace reset/restore that resets `inbox.seq` back to 1 never collides with
          // prior-epoch `im_delivery_keys` or vendor UUID dedup.
          const idempotencyKey = dbEpoch ? `outbound:user:${dbEpoch}:${row.seq}` : `outbound:user:${row.seq}`;
          let text: string;
          try {
            text = this.transformOutbound
              ? this.transformOutbound(rawText, { channel: targetChannel, conversationId, refId: row.refId, idempotencyKey })
              : rawText;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await failPermanentRow('OUTBOUND_TRANSFORM_ERROR', msg, conversationId);
            continue;
          }

          const payload = {
            channel: targetChannel,
            conversationId,
            ...((requestedConnectorInstance ?? expectedConnectorInstance)
              ? { connectorInstanceId: requestedConnectorInstance ?? expectedConnectorInstance }
              : {}),
            replyToExternalId,
            text,
            ...(attachments.length > 0 ? { attachments } : {}),
            refId: row.refId,
            inboxSeq: row.seq,
            idempotencyKey,
          };

          const recordSendFailure = async (errCode: string, errMsg: string, retryable: boolean, retryAfterMs?: number): Promise<void> => {
            failedThisPoll += 1;
            const deadLettered = await this.handleSendFailure(row, targetChannel, adapter, conversationId, seenPendingSeqs, errCode, errMsg, retryable, retryAfterMs, orderingKeys);
            if (deadLettered) {
              clearBlockedSeqForRow(row.seq, orderingKeys);
            } else {
              markBlockedKeys(orderingKeys, row.seq);
            }
          };

          let receipt: Awaited<ReturnType<NonNullable<OutboundChannelAdapter['send']>>>;
          try {
            const sendFn = adapter.send ?? adapter.deliver;
            if (!sendFn) {
              throw Object.assign(new Error(`Outbound adapter for channel "${targetChannel}" implements neither send() nor deliver()`), {
                code: 'ADAPTER_SEND_NOT_IMPLEMENTED',
                retryable: false,
              });
            }
            receipt = await sendFn.call(adapter, payload);
          } catch (err) {
            const errObj = err && typeof err === 'object' ? (err as { code?: unknown; retryable?: unknown; retryAfterMs?: unknown }) : null;
            const retryable = errObj?.retryable !== false;
            const retryAfterMs = typeof errObj?.retryAfterMs === 'number' ? errObj.retryAfterMs : undefined;
            const errCode = nonEmptyString(errObj?.code) ?? 'OUTBOUND_SEND_EXCEPTION';
            const errMsg = err instanceof Error ? err.message : String(err);
            await recordSendFailure(errCode, errMsg, retryable, retryAfterMs);
            continue;
          }

          if (this.hasEpochChanged(dbEpoch)) {
            epochChangedMidPoll = true;
            stoppedMidPage = true;
            break;
          }
          if (!receipt.ok) {
            const retryable = receipt.error?.retryable !== false;
            const retryAfterMs = receipt.error?.retryAfterMs;
            const errMsg = receipt.error?.message ?? 'Outbound IM delivery failed';
            const errCode = receipt.error?.code ?? 'OUTBOUND_SEND_FAILED';
            await recordSendFailure(errCode, errMsg, retryable, retryAfterMs);
            continue;
          }

          this.recordConfirmedSeq(targetChannel, row.seq, dbEpoch);
          clearBlockedSeqForRow(row.seq, orderingKeys);
          if (!(await this.tryDrainRow(row, targetChannel, seenPendingSeqs, 'drain failed after send', { conversationId }))) {
            failedThisPoll += 1;
            continue;
          }

          const sentAt = this.now();
          this.sentCount += 1;
          this.lastSentAt = sentAt;
          this.lastError = null;
          delivered += 1;
          this.log({ event: 'gateway.outbound.sent', ts: sentAt, seq: row.seq, senderId: row.senderId, channel: targetChannel, conversationId, externalMessageId: receipt.externalMessageId ?? null, refId: row.refId });
          if (this.stopping) {
            stoppedMidPage = true;
            break;
          }
        }

        if (this.stopping || epochChangedMidPoll) break;
        if (!stoppedMidPage && rows.length < this.batchSize) {
          reachedEnd = true;
          break;
        }
      }
      if (!this.stopping && !epochChangedMidPoll && !this.hasEpochChanged(dbEpoch)) {
        this.pruneRetryStates(this.scanAfterSeq, reachedEnd ? Infinity : afterSeq, seenPendingSeqs);
        // Bound each sweep so continuous arrivals cannot postpone older retries forever.
        if (!reachedEnd && this.scanAfterSeq === 0) this.scanEndSeq = this.store.getLatestInboxSeq();
        this.scanAfterSeq = reachedEnd || afterSeq >= this.scanEndSeq ? 0 : afterSeq;
      }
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
      return delivered;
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
    return {
      running: this.running,
      channel: this.channel || (adapters[0]?.channel ?? ''),
      channels: adapters.map((a) => a.channel),
      sentCount: this.sentCount,
      failedCount: this.failedCount,
      deadLetterCount: this.deadLetterCount,
      retryStateCount: this.retryStates.size,
      lastSentAt: this.lastSentAt,
      lastError: this.lastError,
      pendingUserInboxCount: metrics.pendingUserInboxCount,
      oldestPendingUserMsgAgeMs: metrics.oldestPendingUserMsgAgeMs,
    };
  }
}
