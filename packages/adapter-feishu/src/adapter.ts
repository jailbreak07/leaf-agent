import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  ImRouteTarget,
  ImStateStore,
  OutboundChannelAdapter,
} from '../../gateway/src/index.ts';
import { FeishuAlertChannel } from './alerts.ts';
import {
  FeishuApiClient,
  FeishuApiError,
  FeishuMediaValidationError,
  inferFeishuReceiveIdType,
} from './api-client.ts';
import { isStrictlyWithinDir } from './api-media.ts';
import { createFeishuAbortError, createRequestAbortScope } from './http-timeout.ts';
import { normalizeFeishuIssueId, resolveFeishuIssueReplyTargetActor } from './issue-routing.ts';
import { resolveFeishuConfig } from './config.ts';
import {
  FeishuFirstReplyLatencyTracker,
  formatLatencySummaryLine,
  type FeishuFirstReplyLatencySummary,
  type FeishuInboundSource,
} from './latency-tracker.ts';
import {
  FEISHU_CARD_MAX_BYTES,
  FEISHU_CARD_V2_TABLE_MAX_BYTES,
  buildFeishuMarkdownCardV2Content,
  enforceFeishuCardByteLimit,
  formatFeishuMediaFallbackReason,
  hasGfmPipeTable,
  larkMarkdown,
  linkifyFeishuIssueRefs,
  literalTildes,
  renderGfmTablesForFeishuPost,
  splitFeishuCardV2Markdown,
  splitFeishuMarkdown,
} from './markdown.ts';
import {
  appendInboundAttachmentsToText,
  extractAndStripEmbeddedLocalMedia,
  extractFeishuMergeForwardFromRawContent,
  extractFeishuMessageSummary,
  extractFeishuMessageText,
  extractFeishuResources,
  extractFeishuRoutingText,
  findFeishuMessageItemById,
  formatFeishuMergeForwardSummary,
  formatFeishuQuotedContext,
  isImageFilePath,
  needsBotOpenIdResolution,
  resolveDefaultAttachmentsDir,
  sanitizeFileToken,
} from './message-parser.ts';
import { runFeishuInboundPollOnce, runFeishuSyncPollOnce } from './poller.ts';
import {
  maskFeishuOwnerId,
  prepareFeishuPairing,
  readFeishuPairingToken,
  type PairingHandler,
} from './pairing.ts';
import {
  DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  type FeishuAdapterConfig,
  type FeishuBotIdentity,
  type FeishuImageType,
  type FeishuInteractiveCard,
  type FeishuQuotedContextResult,
  type FeishuRequestOptions,
  type FeishuSendOptions,
  type FeishuUploadFileType,
  type FeishuWebhookResult,
  type ResolvedFeishuConfig,
  type SystemAlertInput,
  type SystemAlertResult,
} from './types.ts';
import { ChatSerialQueue, EventDeduplicator, processFeishuEvent, processFeishuWebhook, type ProcessWebhookDeps } from './webhook.ts';
import { logFeishuSecurityWarn } from './webhook-security.ts';
import { runFeishuWebSocket } from './websocket.ts';

const MAX_NOTIFIED_ISSUES_CACHE = 10_000;
const MAX_NOTIFIED_ISSUE_PARENTS = 4_096;
const MAX_TRACKED_INBOUND_MESSAGES = 2_048;
const MAX_TRACKED_ACK_REACTIONS = 1_024;
const WS_FAST_ACK_STAGE_PREFIX = 'ws_fast_ack_stage:';
const WS_FAST_ACK_STAGE_TTL_MS = 24 * 60 * 60 * 1_000;
const STAGED_WS_REPLAY_DEFAULT_BASE_MS = 1_000;
const STAGED_WS_REPLAY_MAX_MS = 30_000;
const NOTIFIED_SUBKEYS_KV_PREFIX = 'notified_subkeys:';
const NOTIFIED_SUBKEYS_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const MSG_INBOX_SEQ_KV_PREFIX = 'msg_inbox_seq:';
const MSG_INBOX_SEQ_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const PRIMARY_DELIVERED_KV_PREFIX = 'inbox_primary_delivered:';
const PRIMARY_DELIVERED_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_DELIVERED_INBOX_SEQS = 10_000;

type ImStateStoreCtor = new (dbPath?: string | null) => ImStateStore;
let cachedImStateStoreCtor: ImStateStoreCtor | null = null;

/**
 * Lazily resolves `ImStateStore` only when a caller asks `FeishuAdapter` to open
 * its own SQLite state DB via `config.stateDbPath` (injected `stateStore` callers
 * and pure module imports avoid loading `@leaf/gateway`, `@leaf/kernel`, `@leaf/store`,
 * and `node:sqlite`).
 */
function loadImStateStoreCtor(): ImStateStoreCtor {
  if (cachedImStateStoreCtor) return cachedImStateStoreCtor;
  const req = createRequire(import.meta.url);
  const selfPath = fileURLToPath(import.meta.url);
  const siblingGatewayPath = selfPath.endsWith('.js')
    ? path.resolve(path.dirname(selfPath), '..', '..', 'gateway', 'dist', 'index.js')
    : selfPath.endsWith('.ts')
      ? path.resolve(path.dirname(selfPath), '..', '..', 'gateway', 'src', 'index.ts')
      : null;
  const gatewayMod = (
    siblingGatewayPath && fs.existsSync(siblingGatewayPath)
      ? req(siblingGatewayPath)
      : req('@leaf/gateway')
  ) as { ImStateStore?: ImStateStoreCtor };
  if (typeof gatewayMod.ImStateStore !== 'function') {
    throw new Error('ImStateStore export is unavailable from @leaf/gateway');
  }
  cachedImStateStoreCtor = gatewayMod.ImStateStore;
  return cachedImStateStoreCtor;
}

interface TrackedInboundMessageState {
  conversationId: string;
  senderId: string;
  targetActorId: string;
  issueId: string | null;
  dispatched: boolean;
  recalled: boolean;
  controller: AbortController;
}

interface TrackedAckReactionState {
  promise: Promise<string | null>;
  reactionId: string | null;
  revoked: boolean;
}

function buildFallbackDeliverableConsoleUrl(cleanBase: string, relDelivPath: string): string {
  const encoded = encodeURIComponent(relDelivPath);
  const seg1 = relDelivPath.split('/')[1] ?? '';
  if (/\.html?$/i.test(relDelivPath)) {
    const issueQuery = /^I\d+$/.test(seg1) ? `&issueId=${encodeURIComponent(seg1)}` : '';
    return `${cleanBase}/api/deliverables/${encoded}/1/page?standalone=1${issueQuery}`;
  }
  if (/\.(?:md|markdown)$/i.test(relDelivPath)) {
    const targetQuery = /^I\d+$/.test(seg1)
      ? `&issue=${encodeURIComponent(seg1)}`
      : `&ref=${encoded}`;
    return `${cleanBase}/artifacts?path=${encoded}${targetQuery}`;
  }
  return `${cleanBase}/api/deliverables/${encoded}/1/raw`;
}

// Embedded files are re-discovered on every retry. Bind both the local receipt and
// Feishu UUID to the source, without exposing the path or file key in either.
function attachmentDeliveryKey(baseKey: string, att: ImAttachment, isImage: boolean): string {
  const fileKey = att.fileKey?.trim();
  const source = fileKey ? ['key', fileKey] : ['path', att.localPath && path.resolve(att.localPath)];
  const identity = JSON.stringify([source, isImage, att.name]);
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  return `${baseKey}:att:${digest}`;
}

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
  private stateStore: ImStateStore | null = null;
  private ownsStateStore = false;

  private adapterCtx: ImAdapterContext | null = null;
  private status: 'ready' | 'degraded' | 'stopped' = 'stopped';
  private lastEventAt: number | undefined;
  private lastErrorDetail: string | undefined;
  private lastConversationId: string | null = null;
  private readonly knownGroupChatIds = new Set<string>();
  private readonly knownP2pChatIds = new Set<string>();
  private readonly messageIssueMap = new Map<string, string>();
  private readonly messageInboxSeqMap = new Map<string, number>();
  private readonly deliveredInboxSeqs = new Set<number>();
  private readonly primaryPartDeliveredInboxSeqs = new Set<number>();
  private readonly inFlightInboxSeqDeliveries = new Map<number, Promise<void>>();

  // Sync watcher for Owner-facing issue reminders
  private readonly hasExplicitSyncPollMs: boolean;
  private liveWakeupActive = false;
  private roStore: GatewayRoStore | null = null;
  private activeDbEpoch = '';
  private syncCursor = 0;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private syncPolling = false;
  private activeSyncPollPromise: Promise<number> | null = null;
  private consecutiveSyncErrors = 0;
  private syncRetryAfterMs: number | undefined;
  private syncWaitingForTarget = false;
  private loggedSyncNoTarget = false;
  private readonly notifiedUserIssues = new Set<string>();
  private readonly notifiedSubkeysByIssue = new Map<string, Set<string>>();
  private wsFastAckStageSeq = 0;
  private readonly activeWsStageKeys = new Set<string>();
  private readonly activeStagedReplayPromises = new Set<Promise<void>>();
  private stagedReplayTimer: ReturnType<typeof setTimeout> | null = null;
  private stagedReplayBackoffMs = 0;
  private readonly inboundMessageStates = new Map<string, TrackedInboundMessageState>();
  private readonly inboundAckReactions = new Map<string, TrackedAckReactionState>();

  // NAT-friendly inbound message polling state
  private readonly hasExplicitInitialStartTime: boolean;
  private inboundStartTimeSec: number;
  private inboundCursorAdvanced = false;
  private inboundTimer: ReturnType<typeof setTimeout> | null = null;
  private inboundTimerDueAt: number | null = null;
  private inboundPolling = false;
  private activeInboundPollPromise: Promise<number> | null = null;
  private consecutiveInboundErrors = 0;
  private loggedInvalidPollChatId = false;
  private lastConversationActivityAt: number | null = null;
  private lifecycleAbortController: AbortController | null = null;
  private wsLoop: Promise<void> | null = null;
  private wsError: string | null = null;
  private readonly usesPairing: boolean;
  private readonly ownDbPath?: string;

  constructor(config: FeishuAdapterConfig) {
    this.hasExplicitSyncPollMs = config.syncPollMs !== undefined;
    this.config = resolveFeishuConfig(config);
    this.usesPairing = this.config.inboundMode === 'ws' && !this.config.ownerOpenId && !this.config.ownerUserId;
    this.apiClient = new FeishuApiClient(this.config);
    this.alertChannel = new FeishuAlertChannel(this.config, this.apiClient);
    this.latencyTracker = new FeishuFirstReplyLatencyTracker({ now: this.config.now });
    if (config.stateStore) {
      this.stateStore = config.stateStore;
      this.ownsStateStore = false;
    } else if (config.stateDbPath) {
      const StateStore = loadImStateStoreCtor();
      this.stateStore = new StateStore(config.stateDbPath);
      this.ownDbPath = this.stateStore.dbPath;
      this.ownsStateStore = true;
    }
    this.restorePersistedRoutingState(this.stateStore);
    this.hasExplicitInitialStartTime =
      config.inboundInitialStartTimeSec !== undefined &&
      Number.isFinite(config.inboundInitialStartTimeSec);
    if (this.hasExplicitInitialStartTime) {
      this.inboundStartTimeSec = Math.max(0, Math.floor(config.inboundInitialStartTimeSec!));
    } else {
      const persisted = this.readPersistedInboundStartTimeSec(this.stateStore);
      this.inboundStartTimeSec = persisted ?? Math.floor(this.config.now() / 1000);
    }
    this.dedup = new EventDeduplicator(this.config.dedupMaxEntries, this.config.dedupTtlMs, this.stateStore);
  }

  private activeStore(store: ImStateStore | null = this.stateStore): ImStateStore | null {
    return store && !store.isClosed() ? store : null;
  }

  private addBoundedSetEntry(set: Set<string>, value: string, maxSize: number): void {
    if (set.size >= maxSize && !set.has(value)) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(value);
  }

  private setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  private restorePersistedRoutingState(store: ImStateStore | null): void {
    const active = this.activeStore(store);
    if (!active || typeof active.getPluginKv !== 'function') return;
    const now = this.config.now();
    const savedGroups = active.getPluginKv<unknown>(this.channel, 'known_group_chat_ids', now);
    if (Array.isArray(savedGroups)) {
      for (const raw of savedGroups) {
        if (typeof raw === 'string' && raw.trim()) {
          const groupId = raw.trim();
          this.knownGroupChatIds.add(groupId);
          this.knownP2pChatIds.delete(groupId);
        }
      }
    }
    if (this.lastConversationId && this.knownGroupChatIds.has(this.lastConversationId)) {
      this.lastConversationId = null;
    }
    // A paired installation restores the DM from its per-app Owner binding.
    if (!this.usesPairing && !this.lastConversationId) {
      const savedP2p = active.getPluginKv<unknown>(this.channel, 'last_p2p_conversation_id', now);
      if (typeof savedP2p === 'string' && savedP2p.trim()) {
        const p2pId = savedP2p.trim();
        if (!this.knownGroupChatIds.has(p2pId)) {
          this.lastConversationId = p2pId;
          this.knownP2pChatIds.add(p2pId);
        }
      }
    }
  }

  private recordP2pConversationId(conversationId: string): void {
    const trimmed = conversationId.trim();
    if (!trimmed) return;
    if (this.knownGroupChatIds.has(trimmed)) {
      // Fail-closed: a known group chat_id must never be downgraded to p2p or erased from knownGroupChatIds.
      return;
    }
    this.addBoundedSetEntry(this.knownP2pChatIds, trimmed, 512);
    this.lastConversationId = trimmed;
    const store = this.activeStore();
    if (!this.usesPairing && store && typeof store.setPluginKv === 'function') {
      store.setPluginKv(this.channel, 'last_p2p_conversation_id', trimmed, undefined, this.config.now());
    }
    if (this.status === 'ready') {
      if (this.syncWaitingForTarget && this.roStore) {
        this.syncWaitingForTarget = false;
        this.loggedSyncNoTarget = false;
        this.scheduleSyncPoll(0);
      }
      if (this.isInboundPollingEnabled() && !this.inboundTimer && !this.inboundPolling) {
        if (this.readPersistedInboundStartTimeSec(this.stateStore) === null) {
          this.persistInboundStartTimeSec(this.inboundStartTimeSec);
        }
        this.scheduleInboundPoll(this.config.inboundPollMs);
      }
    }
  }

  private recordGroupChatId(chatId: string): void {
    const trimmed = chatId.trim();
    if (!trimmed) return;
    this.knownP2pChatIds.delete(trimmed);
    const clearedLast = this.lastConversationId === trimmed;
    if (clearedLast) {
      this.lastConversationId = null;
    }
    const alreadyKnown = this.knownGroupChatIds.has(trimmed);
    if (!alreadyKnown) {
      this.addBoundedSetEntry(this.knownGroupChatIds, trimmed, 512);
    }
    const store = this.activeStore();
    if (store && typeof store.setPluginKv === 'function') {
      const now = this.config.now();
      if (!alreadyKnown) {
        store.setPluginKv(
          this.channel,
          'known_group_chat_ids',
          [...this.knownGroupChatIds],
          undefined,
          now,
        );
      }
      if (clearedLast && !this.usesPairing) {
        store.setPluginKv(this.channel, 'last_p2p_conversation_id', null, undefined, now);
      }
    }
  }

  private getInboundCursorKvKey(chatIdOverride?: string | null): string {
    const chatId = chatIdOverride ?? this.resolvePollChatId() ?? this.config.defaultChatId;
    return chatId
      ? `inbound_poll_start_time_sec:${chatId}`
      : 'inbound_poll_start_time_sec';
  }

  private readPersistedInboundStartTimeSec(store: ImStateStore | null): number | null {
    const active = this.activeStore(store);
    if (!active || typeof active.getPluginKv !== 'function') return null;
    const raw = active.getPluginKv<unknown>(this.channel, this.getInboundCursorKvKey(), this.config.now());
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return Math.floor(raw);
    }
    return null;
  }

  private persistInboundStartTimeSec(sec: number): void {
    const store = this.activeStore();
    if (!store || typeof store.setPluginKv !== 'function') return;
    store.setPluginKv(
      this.channel,
      this.getInboundCursorKvKey(),
      Math.max(0, Math.floor(sec)),
      undefined,
      this.config.now(),
    );
  }

  private advanceInboundStartTimeSec(sec: number): void {
    const normalized = Math.max(0, Math.floor(sec));
    this.inboundStartTimeSec = normalized;
    this.inboundCursorAdvanced = true;
    this.persistInboundStartTimeSec(normalized);
  }

  private resolveCurrentDbEpoch(): string {
    return this.activeDbEpoch || this.readRoStoreDbEpoch() || this.activeStore()?.getActiveDbEpoch() || '';
  }

  recordMessageIssue(messageId: string, issueId: string): void {
    const trimmedMsgId = messageId.trim();
    const normalizedIssueId = normalizeFeishuIssueId(issueId);
    if (!trimmedMsgId || !normalizedIssueId) return;
    this.setBoundedMapEntry(this.messageIssueMap, trimmedMsgId, normalizedIssueId, 4096);
    const store = this.activeStore();
    if (store && typeof store.recordMessageIssue === 'function') {
      store.recordMessageIssue(this.channel, trimmedMsgId, normalizedIssueId, this.config.now());
    }
  }

  recordMessageInboxSeq(messageId: string, inboxSeq: number): void {
    const trimmedMsgId = messageId.trim();
    if (!trimmedMsgId || !Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return;
    this.setBoundedMapEntry(this.messageInboxSeqMap, trimmedMsgId, inboxSeq, 4096);
    const store = this.activeStore();
    if (store && typeof store.setPluginKv === 'function') {
      store.setPluginKv(
        this.channel,
        `${MSG_INBOX_SEQ_KV_PREFIX}${trimmedMsgId}`,
        { inboxSeq, dbEpoch: this.resolveCurrentDbEpoch() },
        MSG_INBOX_SEQ_TTL_MS,
        this.config.now(),
      );
    }
  }

  resolveInboxSeqByMessageId(messageId: string): number | null {
    const trimmedMsgId = messageId.trim();
    if (!trimmedMsgId) return null;
    const cached = this.messageInboxSeqMap.get(trimmedMsgId);
    if (cached !== undefined && Number.isSafeInteger(cached) && cached > 0) return cached;
    const store = this.activeStore();
    if (store && typeof store.getPluginKv === 'function') {
      const saved = store.getPluginKv<{ inboxSeq?: unknown; dbEpoch?: unknown }>(
        this.channel,
        `${MSG_INBOX_SEQ_KV_PREFIX}${trimmedMsgId}`,
        this.config.now(),
      );
      if (saved && typeof saved.inboxSeq === 'number' && Number.isSafeInteger(saved.inboxSeq) && saved.inboxSeq > 0) {
        const currentEpoch = this.resolveCurrentDbEpoch();
        const savedEpoch = typeof saved.dbEpoch === 'string' ? saved.dbEpoch.trim() : '';
        if (!currentEpoch || !savedEpoch || savedEpoch === currentEpoch) {
          this.setBoundedMapEntry(this.messageInboxSeqMap, trimmedMsgId, saved.inboxSeq, 4096);
          return saved.inboxSeq;
        }
      }
    }
    return null;
  }

  hasDeliveredInboxSeq(inboxSeq: number): boolean {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return false;
    if (this.deliveredInboxSeqs.has(inboxSeq)) return true;
    const store = this.activeStore();
    if (store && typeof store.hasOutboundConfirmed === 'function') {
      const dbEpoch = this.resolveCurrentDbEpoch();
      if (store.hasOutboundConfirmed(this.channel, inboxSeq, dbEpoch)) {
        this.addDeliveredInboxSeqMemory(inboxSeq);
        return true;
      }
    }
    return false;
  }

  private addDeliveredInboxSeqMemory(inboxSeq: number): void {
    if (this.deliveredInboxSeqs.size >= MAX_DELIVERED_INBOX_SEQS && !this.deliveredInboxSeqs.has(inboxSeq)) {
      const oldest = this.deliveredInboxSeqs.values().next().value;
      if (oldest !== undefined) this.deliveredInboxSeqs.delete(oldest);
    }
    this.deliveredInboxSeqs.add(inboxSeq);
  }

  private hasPrimaryPartDeliveredInboxSeq(inboxSeq: number): boolean {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return false;
    if (this.primaryPartDeliveredInboxSeqs.has(inboxSeq)) return true;
    const store = this.activeStore();
    if (store && typeof store.getPluginKv === 'function') {
      const saved = store.getPluginKv<{ dbEpoch?: string }>(
        this.channel,
        `${PRIMARY_DELIVERED_KV_PREFIX}${inboxSeq}`,
        this.config.now(),
      );
      if (saved) {
        const currentEpoch = this.resolveCurrentDbEpoch();
        const savedEpoch = typeof saved.dbEpoch === 'string' ? saved.dbEpoch.trim() : '';
        if (!currentEpoch || !savedEpoch || savedEpoch === currentEpoch) {
          this.addPrimaryPartDeliveredInboxSeq(inboxSeq, this.config.now(), false);
          return true;
        }
      }
    }
    return false;
  }

  private addPrimaryPartDeliveredInboxSeq(
    inboxSeq: number,
    deliveredAtMs = this.config.now(),
    persist = true,
  ): void {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return;
    if (this.primaryPartDeliveredInboxSeqs.size >= MAX_DELIVERED_INBOX_SEQS && !this.primaryPartDeliveredInboxSeqs.has(inboxSeq)) {
      const oldest = this.primaryPartDeliveredInboxSeqs.values().next().value;
      if (oldest !== undefined) this.primaryPartDeliveredInboxSeqs.delete(oldest);
    }
    this.primaryPartDeliveredInboxSeqs.add(inboxSeq);
    if (persist) {
      const store = this.activeStore();
      if (store && typeof store.setPluginKv === 'function') {
        store.setPluginKv(
          this.channel,
          `${PRIMARY_DELIVERED_KV_PREFIX}${inboxSeq}`,
          { dbEpoch: this.resolveCurrentDbEpoch(), deliveredAtMs },
          PRIMARY_DELIVERED_TTL_MS,
          deliveredAtMs,
        );
      }
    }
  }

  private inboxRowHasPotentialAttachments(inboxSeq: number): boolean {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return false;
    const db = this.roStore?.db;
    if (!db || typeof db.prepare !== 'function') return false;
    let rawPayload: string | null = null;
    try {
      const row = db
        .prepare(`SELECT payload FROM inbox WHERE seq = ? LIMIT 1`)
        .get(inboxSeq) as { payload?: unknown } | undefined;
      if (typeof row?.payload === 'string') rawPayload = row.payload;
    } catch {
      return false;
    }
    if (!rawPayload) return false;
    let p: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawPayload) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      p = parsed as Record<string, unknown>;
    } catch {
      return false;
    }
    const hasNonEmptyString = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
    for (const val of [p.attachments, p.media]) {
      const items = Array.isArray(val) ? val : val && typeof val === 'object' ? [val] : [];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        if (
          hasNonEmptyString(r.localPath) ||
          hasNonEmptyString(r.filePath) ||
          hasNonEmptyString(r.path) ||
          hasNonEmptyString(r.fileKey) ||
          hasNonEmptyString(r.file_key) ||
          hasNonEmptyString(r.image_key)
        ) {
          return true;
        }
      }
    }
    if (hasNonEmptyString(p.imagePath) || hasNonEmptyString(p.filePath)) {
      return true;
    }
    const rawText =
      (typeof p.text === 'string' && p.text) ||
      (typeof p.body === 'string' && p.body) ||
      (typeof p.message === 'string' && p.message) ||
      (typeof p.content === 'string' && p.content) ||
      '';
    if (rawText) {
      const { attachments: embedded } = extractAndStripEmbeddedLocalMedia(rawText, {
        uploadRoots: this.config.uploadRoots,
        consoleBaseUrl: this.config.consoleBaseUrl,
      });
      if (embedded.length > 0) return true;
    }
    return false;
  }

  private markInboxSeqDelivered(
    inboxSeq: number,
    deliveredAtMs = this.config.now(),
    opts?: { confirmInStore?: boolean },
  ): void {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return;
    this.addPrimaryPartDeliveredInboxSeq(inboxSeq, deliveredAtMs, true);
    if (opts?.confirmInStore !== false) {
      this.addDeliveredInboxSeqMemory(inboxSeq);
      const store = this.activeStore();
      if (store && typeof store.recordOutboundConfirmed === 'function') {
        store.recordOutboundConfirmed(
          this.channel,
          inboxSeq,
          deliveredAtMs,
          MAX_DELIVERED_INBOX_SEQS,
          this.resolveCurrentDbEpoch(),
        );
      }
    }
  }

  private async isInboxSeqAlreadyDelivered(inboxSeq: number): Promise<boolean> {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return false;
    const inFlight = this.inFlightInboxSeqDeliveries.get(inboxSeq);
    if (inFlight) {
      await inFlight.catch(() => {});
    }
    return this.hasPrimaryPartDeliveredInboxSeq(inboxSeq) || this.hasDeliveredInboxSeq(inboxSeq);
  }

  private async withInFlightInboxSeqDelivery<T>(
    inboxSeq: number | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (inboxSeq === undefined || !Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) {
      return fn();
    }
    while (this.inFlightInboxSeqDeliveries.has(inboxSeq)) {
      await this.inFlightInboxSeqDeliveries.get(inboxSeq)!.catch(() => {});
    }
    const gate = Promise.withResolvers<void>();
    this.inFlightInboxSeqDeliveries.set(inboxSeq, gate.promise);
    try {
      return await fn();
    } finally {
      if (this.inFlightInboxSeqDeliveries.get(inboxSeq) === gate.promise) {
        this.inFlightInboxSeqDeliveries.delete(inboxSeq);
      }
      gate.resolve();
    }
  }

  resolveIssueByMessageId(messageId: string): string | null {
    const trimmedMsgId = messageId.trim();
    if (!trimmedMsgId) return null;
    const cached = this.messageIssueMap.get(trimmedMsgId);
    if (cached) return cached;
    const store = this.activeStore();
    if (store && typeof store.getMessageIssue === 'function') {
      const persisted = normalizeFeishuIssueId(store.getMessageIssue(this.channel, trimmedMsgId));
      if (persisted) {
        this.setBoundedMapEntry(this.messageIssueMap, trimmedMsgId, persisted, 4096);
        return persisted;
      }
    }
    return null;
  }

  /**
   * Attach a shared SQLite IM state store (used by GatewayServer when an existing
   * FeishuAdapter instance was pre-registered).
   */
  attachStateStore(store: ImStateStore): void {
    if (this.ownsStateStore && this.stateStore && this.stateStore !== store) {
      this.stateStore.close();
    }
    this.stateStore = store;
    this.ownsStateStore = false;
    this.dedup.attachStateStore(store);
    const currentEpoch = this.readRoStoreDbEpoch();
    if (!store.isClosed() && currentEpoch) {
      store.syncWorkspaceEpoch(currentEpoch);
      this.activeDbEpoch = currentEpoch;
    }
    this.restorePersistedRoutingState(store);
    if (!store.isClosed() && typeof store.recordMessageIssue === 'function' && this.messageIssueMap.size > 0) {
      const now = this.config.now();
      for (const [msgId, issueId] of this.messageIssueMap) {
        store.recordMessageIssue(this.channel, msgId, issueId, now);
      }
    }
    if (!store.isClosed() && typeof store.setPluginKv === 'function' && this.messageInboxSeqMap.size > 0) {
      const now = this.config.now();
      const dbEpoch = this.resolveCurrentDbEpoch();
      for (const [msgId, inboxSeq] of this.messageInboxSeqMap) {
        store.setPluginKv(
          this.channel,
          `${MSG_INBOX_SEQ_KV_PREFIX}${msgId}`,
          { inboxSeq, dbEpoch },
          MSG_INBOX_SEQ_TTL_MS,
          now,
        );
      }
    }
    if (!store.isClosed() && typeof store.setPluginKv === 'function' && this.primaryPartDeliveredInboxSeqs.size > 0) {
      const now = this.config.now();
      const dbEpoch = this.resolveCurrentDbEpoch();
      for (const inboxSeq of this.primaryPartDeliveredInboxSeqs) {
        store.setPluginKv(
          this.channel,
          `${PRIMARY_DELIVERED_KV_PREFIX}${inboxSeq}`,
          { dbEpoch, deliveredAtMs: now },
          PRIMARY_DELIVERED_TTL_MS,
          now,
        );
      }
    }
    if (!this.hasExplicitInitialStartTime && !this.inboundCursorAdvanced) {
      const persisted = this.readPersistedInboundStartTimeSec(store);
      if (persisted !== null) {
        this.inboundStartTimeSec = persisted;
      }
    }
  }

  private readRoStoreDbEpoch(store: GatewayRoStore | null = this.roStore): string {
    if (!store || typeof store.getDbEpoch !== 'function') return '';
    const raw = store.getDbEpoch();
    return typeof raw === 'string' ? raw.trim() : '';
  }

  /**
   * Reset in-memory and SQLite workspace-scoped state (`syncCursor`, `notifiedUserIssues`,
   * `messageIssueMap`, `im_delivery_keys`) when the workspace DB epoch rotates via
   * `/api/workspace/reset` or `/api/workspace/import`, while preserving channel pairing
   * and conversation bindings.
   */
  onWorkspaceEpochChange(dbEpoch?: string | null): void {
    const nextEpoch =
      typeof dbEpoch === 'string' && dbEpoch.trim() ? dbEpoch.trim() : this.readRoStoreDbEpoch();
    this.activeDbEpoch = nextEpoch;
    this.syncCursor = 0;
    this.notifiedUserIssues.clear();
    this.notifiedSubkeysByIssue.clear();
    this.messageIssueMap.clear();
    this.messageInboxSeqMap.clear();
    this.deliveredInboxSeqs.clear();
    this.primaryPartDeliveredInboxSeqs.clear();
    this.consecutiveSyncErrors = 0;
    this.syncRetryAfterMs = undefined;
    const store = this.activeStore();
    if (store) {
      store.onWorkspaceEpochChange(nextEpoch);
      store.setSyncCursor(this.channel, 0, this.config.now(), nextEpoch);
    }
    if (this.status === 'ready' && this.roStore) {
      this.scheduleSyncPoll();
    }
  }

  /**
   * Attach a read-only store so the adapter watches `sync_actions` for newly created
   * or assigned Owner-facing issues and pushes Feishu reminder cards.
   */
  attachSyncWatcher(store: GatewayRoStore, opts: { initialSeq?: number } = {}): void {
    this.roStore = store;
    const currentEpoch = this.readRoStoreDbEpoch(store);
    const activeImStore = this.activeStore();
    let epochChanged = false;
    if (currentEpoch) {
      if (this.activeDbEpoch && this.activeDbEpoch !== currentEpoch) {
        epochChanged = true;
      }
      if (activeImStore) {
        const syncRes = activeImStore.syncWorkspaceEpoch(currentEpoch);
        if (syncRes.changed) epochChanged = true;
      }
      this.activeDbEpoch = currentEpoch;
    }
    if (epochChanged) {
      this.notifiedUserIssues.clear();
      this.notifiedSubkeysByIssue.clear();
      this.messageIssueMap.clear();
      this.messageInboxSeqMap.clear();
      this.deliveredInboxSeqs.clear();
      this.primaryPartDeliveredInboxSeqs.clear();
    }
    if (opts.initialSeq !== undefined) {
      this.syncCursor = opts.initialSeq;
    } else if (epochChanged) {
      this.syncCursor = 0;
      activeImStore?.setSyncCursor(this.channel, 0, this.config.now());
    } else {
      const latestSyncSeq = store.getLatestSyncSeq();
      const storedCursor = activeImStore?.getSyncCursor(this.channel) ?? null;
      if (storedCursor !== null) {
        // Auto-clamp safely if DB was rolled back below stored cursor
        const clamped = latestSyncSeq < storedCursor ? latestSyncSeq : storedCursor;
        this.syncCursor = clamped;
        if (clamped !== storedCursor) {
          activeImStore?.setSyncCursor(this.channel, clamped, this.config.now());
        }
      } else {
        this.syncCursor = latestSyncSeq;
        activeImStore?.setSyncCursor(this.channel, latestSyncSeq, this.config.now());
      }
    }
    if (this.status === 'ready') {
      this.scheduleSyncPoll(this.config.syncPollMs);
    }
  }

  async start(ctx: ImAdapterContext): Promise<void> {
    if (this.wsLoop) await this.stop();
    if (this.config.inboundMode === 'ws' && !this.stateStore && this.ownDbPath) {
      const StateStore = loadImStateStoreCtor();
      this.attachStateStore(new StateStore(this.ownDbPath));
      this.ownsStateStore = true;
    }
    this.adapterCtx = ctx;
    this.lifecycleAbortController?.abort();
    this.lifecycleAbortController = new AbortController();
    this.status = 'ready';
    this.lastErrorDetail = undefined;
    this.consecutiveInboundErrors = 0;
    this.consecutiveSyncErrors = 0;
    this.syncRetryAfterMs = undefined;
    this.syncWaitingForTarget = false;
    this.loggedSyncNoTarget = false;
    this.loggedInvalidPollChatId = false;
    this.stagedReplayBackoffMs = 0;
    if (this.roStore) {
      this.scheduleSyncPoll(this.config.syncPollMs);
    }
    // Start WS (including synchronous `prepareFeishuPairing()` restore of `owner.json`)
    // BEFORE replaying staged Fast-ACK events so pairing-mode restarts never treat
    // already-verified Owner messages as `unpaired` and erase them.
    if (this.config.inboundMode === 'ws') {
      if (this.readPersistedInboundStartTimeSec(this.stateStore) === null) {
        this.persistInboundStartTimeSec(this.inboundStartTimeSec);
      }
      this.startWebSocket(this.lifecycleAbortController.signal);
    } else if (this.isInboundPollingEnabled()) {
      if (this.readPersistedInboundStartTimeSec(this.stateStore) === null) {
        this.persistInboundStartTimeSec(this.inboundStartTimeSec);
      }
      this.scheduleInboundPoll(this.config.inboundPollMs);
    } else if (this.hasInvalidPollDefaultChatId()) {
      this.reportInvalidPollChatId();
    }
    this.replayStagedWsFastAckEvents(this.lifecycleAbortController.signal, { isStartup: true });
  }

  private stageWsFastAckEvent(
    messageId: string,
    rawEvent: Record<string, unknown>,
    dedupIds: readonly string[],
    nowMs: number,
  ): string | null {
    const store = this.activeStore();
    if (!store || typeof store.setPluginKv !== 'function') return null;
    const seq = ++this.wsFastAckStageSeq;
    const safeId = sanitizeFileToken(messageId) || 'msg';
    const key = `${WS_FAST_ACK_STAGE_PREFIX}${String(Math.max(0, Math.floor(nowMs))).padStart(15, '0')}:${String(seq).padStart(6, '0')}:${safeId}`;
    store.setPluginKv(
      this.channel,
      key,
      {
        event: rawEvent,
        dedupIds: [...dedupIds],
        messageId,
        stagedAt: nowMs,
      },
      WS_FAST_ACK_STAGE_TTL_MS,
      nowMs,
    );
    this.activeWsStageKeys.add(key);
    return key;
  }

  private clearStagedWsFastAckEvent(stageKey: string): void {
    const store = this.activeStore();
    if (!store || typeof store.deletePluginKv !== 'function') return;
    store.deletePluginKv(this.channel, stageKey);
  }

  private nextStagedWsReplayDelayMs(): number {
    const maxCap = Math.max(50, Math.min(STAGED_WS_REPLAY_MAX_MS, this.config.inboundMaxBackoffMs));
    const base = Math.min(STAGED_WS_REPLAY_DEFAULT_BASE_MS, maxCap);
    const delayMs = this.stagedReplayBackoffMs > 0
      ? Math.min(this.stagedReplayBackoffMs * 2, maxCap)
      : base;
    this.stagedReplayBackoffMs = delayMs;
    return delayMs;
  }

  private hasPendingStagedWsEvents(): boolean {
    const store = this.activeStore();
    if (!store) return false;
    if (typeof store.countPluginKvByPrefix === 'function') {
      return store.countPluginKvByPrefix(this.channel, WS_FAST_ACK_STAGE_PREFIX) > 0;
    }
    if (typeof store.listPluginKvKeysByPrefix === 'function') {
      return store.listPluginKvKeysByPrefix(this.channel, WS_FAST_ACK_STAGE_PREFIX, 1).length > 0;
    }
    return false;
  }

  private scheduleStagedWsReplay(delayMsOverride?: number): void {
    const signal = this.lifecycleAbortController?.signal;
    if (this.status === 'stopped' || !signal || signal.aborted) return;
    if (this.usesPairing && !this.config.ownerOpenId) return;
    if (!this.hasPendingStagedWsEvents()) return;
    if (this.stagedReplayTimer) return;
    const waitMs =
      delayMsOverride !== undefined ? Math.max(0, Math.floor(delayMsOverride)) : this.nextStagedWsReplayDelayMs();
    this.stagedReplayTimer = setTimeout(() => {
      this.stagedReplayTimer = null;
      const activeSignal = this.lifecycleAbortController?.signal;
      if (this.status === 'stopped' || !activeSignal || activeSignal.aborted) return;
      this.replayStagedWsFastAckEvents(activeSignal);
    }, waitMs);
    this.stagedReplayTimer.unref?.();
  }

  private handleStagedWsEventSettled(stageKey: string, info: { committed: boolean }): void {
    this.activeWsStageKeys.delete(stageKey);
    if (info.committed) {
      this.stagedReplayBackoffMs = 0;
      return;
    }
    const signal = this.lifecycleAbortController?.signal;
    if (this.status !== 'stopped' && signal && !signal.aborted) {
      this.scheduleStagedWsReplay();
    }
  }

  private replayStagedWsFastAckEvents(signal: AbortSignal, opts?: { isStartup?: boolean }): void {
    if (this.status === 'stopped' || signal.aborted) return;
    if (this.usesPairing && !this.config.ownerOpenId) return;
    const store = this.activeStore();
    if (
      !store ||
      typeof store.listPluginKvKeysByPrefix !== 'function' ||
      typeof store.getPluginKv !== 'function' ||
      typeof store.deletePluginKv !== 'function'
    ) {
      return;
    }
    const entries = store
      .listPluginKvKeysByPrefix(this.channel, WS_FAST_ACK_STAGE_PREFIX, 1024)
      .sort((a, b) => a.key.localeCompare(b.key));
    if (entries.length === 0) {
      this.stagedReplayBackoffMs = 0;
      return;
    }

    const now = this.config.now();
    let hasDeferredInFlight = false;
    for (const { key } of entries) {
      if (signal.aborted) break;
      if (this.activeWsStageKeys.has(key)) {
        hasDeferredInFlight = true;
        continue;
      }
      const rec = store.getPluginKv<{
        event?: Record<string, unknown>;
        dedupIds?: unknown;
        messageId?: unknown;
      }>(this.channel, key, now);
      if (!rec || !rec.event || typeof rec.event !== 'object' || Array.isArray(rec.event)) {
        store.deletePluginKv(this.channel, key);
        continue;
      }
      const dedupIds = Array.isArray(rec.dedupIds)
        ? rec.dedupIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      if (dedupIds.length > 0) {
        const state = this.dedup.getConflictState(dedupIds, now);
        if (state.status === 'committed') {
          store.deletePluginKv(this.channel, key);
          continue;
        }
        if (state.status === 'in_flight') {
          if (opts?.isStartup) {
            // Release any uncommitted in-flight lease left over from the prior session before replay.
            this.dedup.release(dedupIds);
          } else {
            hasDeferredInFlight = true;
            continue;
          }
        }
      }
      this.activeWsStageKeys.add(key);
      let replayTask!: Promise<void>;
      replayTask = processFeishuEvent(this.eventDeps('ws', signal), rec.event, 'ws', true, {
        shouldFastAck: true,
        onFastAck: () => {},
        isFastAckInFlight: () => true,
        canEnqueueChat: (cid) => this.inboundChatQueue.canAccept(cid),
        existingStageKey: key,
        runSerialized: <T>(cid: string, fn: () => Promise<T>) => this.inboundChatQueue.run(cid, fn),
      })
        .then(() => {})
        .catch((err) => {
          if (!signal.aborted) {
            this.logWarn('feishu.ws.staged_replay_failed', {
              stageKey: key,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })
        .finally(() => {
          this.activeWsStageKeys.delete(key);
          this.activeStagedReplayPromises.delete(replayTask);
          if (!signal.aborted && this.status !== 'stopped') {
            const active = this.activeStore();
            if (active && typeof active.getPluginKv === 'function' && active.getPluginKv(this.channel, key, this.config.now()) !== null) {
              this.scheduleStagedWsReplay();
            }
          }
        });
      this.activeStagedReplayPromises.add(replayTask);
    }
    if (hasDeferredInFlight && !signal.aborted) {
      this.scheduleStagedWsReplay();
    }
  }

  private startWebSocket(signal: AbortSignal): void {
    if (!this.config.appId.trim() || !this.config.appSecret.trim()) {
      this.wsError = '飞书长连接需要 App ID 和 App Secret';
      this.logWarn('feishu.ws.credentials_missing', {});
      return;
    }
    let pairing: PairingHandler | undefined;
    if (this.usesPairing) {
      this.config.ownerOpenId = null;
      this.lastConversationId = null;
      try {
        pairing = prepareFeishuPairing(this.config, this.stateStore?.dbPath, (chatId) => {
          this.recordP2pConversationId(chatId);
          if (!signal.aborted && this.status !== 'stopped') {
            this.stagedReplayBackoffMs = 0;
            this.replayStagedWsFastAckEvents(signal);
          }
        });
      } catch {
        this.wsError = '无法读取或创建飞书配对文件，请检查数据目录及权限';
        this.logWarn('feishu.pairing.unavailable', {});
        return;
      }
    }
    this.wsError = '正在连接飞书';
    this.wsLoop = runFeishuWebSocket(
      this.config,
      signal,
      (event, wsCtx) =>
        processFeishuEvent({ ...this.eventDeps('ws', signal), pairing }, event, 'ws', true, wsCtx),
      (error) => {
        const wasDisconnected = this.wsError !== null;
        this.wsError = error;
        if (error === null && wasDisconnected && !signal.aborted) {
          this.stagedReplayBackoffMs = 0;
          this.replayStagedWsFastAckEvents(signal);
          void this.backfillWsInboundOnce(signal).catch(() => {});
        }
      },
      this.inboundChatQueue,
    ).catch(() => {
      if (!signal.aborted) {
        this.wsError = '飞书长连接异常退出';
        this.logWarn('feishu.ws.stopped', {});
      }
    });
  }

  async stop(): Promise<void> {
    this.status = 'stopped';
    const lifecycleController = this.lifecycleAbortController;
    this.lifecycleAbortController = null;
    lifecycleController?.abort();
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.inboundTimer) {
      clearTimeout(this.inboundTimer);
      this.inboundTimer = null;
      this.inboundTimerDueAt = null;
    }
    if (this.stagedReplayTimer) {
      clearTimeout(this.stagedReplayTimer);
      this.stagedReplayTimer = null;
    }
    const inFlight: Array<Promise<unknown>> = [
      this.inboundChatQueue.drain(),
      ...this.activeStagedReplayPromises,
    ];
    if (this.wsLoop) inFlight.push(this.wsLoop);
    if (this.activeInboundPollPromise) inFlight.push(this.activeInboundPollPromise);
    if (this.activeSyncPollPromise) inFlight.push(this.activeSyncPollPromise);
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight);
    }
    this.activeWsStageKeys.clear();
    this.activeStagedReplayPromises.clear();
    this.stagedReplayBackoffMs = 0;
    this.wsLoop = null;
    this.wsError = null;
    if (this.ownsStateStore && this.stateStore) {
      this.stateStore.close();
      this.stateStore = null;
      this.ownsStateStore = false;
      this.dedup.attachStateStore(null);
    }
    this.adapterCtx = null;
  }

  /** Restart the transport through the same lifecycle path used by hot-plug. */
  async reload(ctx: ImAdapterContext): Promise<void> {
    await this.stop();
    await this.start(ctx);
  }

  getSyncCursor(): number {
    return this.syncCursor;
  }

  private advanceSyncCursor(seq: number): void {
    this.syncCursor = seq;
    this.stateStore?.setSyncCursor(this.channel, seq);
  }

  private isIssueNotified(issueId: string): boolean {
    if (this.notifiedUserIssues.has(issueId)) return true;
    if (this.stateStore?.hasNotifiedIssue(this.channel, issueId)) {
      this.addBoundedSetEntry(this.notifiedUserIssues, issueId, MAX_NOTIFIED_ISSUES_CACHE);
      return true;
    }
    return false;
  }

  private markIssueNotified(issueId: string): void {
    this.addBoundedSetEntry(this.notifiedUserIssues, issueId, MAX_NOTIFIED_ISSUES_CACHE);
    this.stateStore?.addNotifiedIssue(this.channel, issueId);
    const hashIdx = issueId.indexOf('#');
    if (hashIdx > 0) {
      const baseIssueId = issueId.slice(0, hashIdx);
      let subSet = this.notifiedSubkeysByIssue.get(baseIssueId);
      if (!subSet) {
        const store = this.activeStore();
        const saved =
          store && typeof store.getPluginKv === 'function'
            ? store.getPluginKv<unknown>(
                this.channel,
                `${NOTIFIED_SUBKEYS_KV_PREFIX}${baseIssueId}`,
                this.config.now(),
              )
            : null;
        subSet = new Set<string>(
          Array.isArray(saved) ? saved.filter((s): s is string => typeof s === 'string' && s.length > 0) : [],
        );
      }
      if (!subSet.has(issueId)) {
        this.addBoundedSetEntry(subSet, issueId, 128);
        this.setBoundedMapEntry(this.notifiedSubkeysByIssue, baseIssueId, subSet, MAX_NOTIFIED_ISSUE_PARENTS);
        const store = this.activeStore();
        if (store && typeof store.setPluginKv === 'function') {
          store.setPluginKv(
            this.channel,
            `${NOTIFIED_SUBKEYS_KV_PREFIX}${baseIssueId}`,
            [...subSet],
            NOTIFIED_SUBKEYS_TTL_MS,
            this.config.now(),
          );
        }
      }
    }
  }

  private clearIssueNotified(issueId: string): void {
    this.notifiedUserIssues.delete(issueId);
    this.stateStore?.deleteNotifiedIssue(this.channel, issueId);
    if (!issueId.includes('#')) {
      const prefix = `${issueId}#`;
      const toClear = new Set<string>();
      for (const cachedKey of this.notifiedUserIssues) {
        if (cachedKey.startsWith(prefix)) {
          toClear.add(cachedKey);
        }
      }
      const memSubkeys = this.notifiedSubkeysByIssue.get(issueId);
      if (memSubkeys) {
        for (const k of memSubkeys) toClear.add(k);
        this.notifiedSubkeysByIssue.delete(issueId);
      }
      const store = this.activeStore();
      if (store && typeof store.getPluginKv === 'function') {
        const saved = store.getPluginKv<unknown>(
          this.channel,
          `${NOTIFIED_SUBKEYS_KV_PREFIX}${issueId}`,
          this.config.now(),
        );
        if (Array.isArray(saved)) {
          for (const k of saved) {
            if (typeof k === 'string' && k.startsWith(prefix)) {
              toClear.add(k);
            }
          }
        }
        if (typeof store.deletePluginKv === 'function') {
          store.deletePluginKv(this.channel, `${NOTIFIED_SUBKEYS_KV_PREFIX}${issueId}`);
        }
      }
      for (const subKey of toClear) {
        this.notifiedUserIssues.delete(subKey);
        this.stateStore?.deleteNotifiedIssue(this.channel, subKey);
      }
    }
  }

  health(): ImAdapterHealth {
    if (this.status !== 'stopped' && this.wsError) {
      return { channel: this.channel, status: 'degraded', detail: this.wsError, lastEventAt: this.lastEventAt };
    }
    const summary = this.status === 'ready' && !this.lastErrorDetail ? this.latencyTracker.getSummary() : null;
    const detail = this.lastErrorDetail ?? (summary && summary.sampleCount > 0 ? formatLatencySummaryLine(summary) : undefined);
    return { channel: this.channel, status: this.status, detail, lastEventAt: this.lastEventAt };
  }

  healthSnapshot(): ImAdapterHealth {
    return this.health();
  }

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
      return {
        required: false,
        paired: Boolean(explicitOwner),
        ...(explicitOwner ? { ownerHint: maskFeishuOwnerId(explicitOwner) } : {}),
      };
    }
    if (this.config.ownerOpenId) {
      return {
        required: true,
        paired: true,
        ownerHint: maskFeishuOwnerId(this.config.ownerOpenId),
      };
    }
    let token: string | null = null;
    try {
      token = readFeishuPairingToken(this.config, this.stateStore?.dbPath);
    } catch {
      token = null;
    }
    return {
      required: true,
      paired: false,
      ...(token ? { command: `/pair ${token}` } : {}),
    };
  }

  getFirstReplyLatencySummary(opts?: { recentLimit?: number }): FeishuFirstReplyLatencySummary { return this.latencyTracker.getSummary(opts); }
  formatFirstReplyLatencySummary(): string { return formatLatencySummaryLine(this.latencyTracker.getSummary()); }
  getNextInboundPollDelayMs(): number { return this.nextInboundPollDelayMs(); }
  getNextSyncPollDelayMs(): number { return this.nextSyncPollDelayMs(); }
  getInboundStartTimeSec(): number { return this.inboundStartTimeSec; }
  getLastConversationId(): string | null { return this.lastConversationId; }
  getDefaultConversationId(): string | null { return this.config.defaultChatId; }
  isKnownGroupConversationId(conversationId: string): boolean {
    return this.knownGroupChatIds.has(conversationId.trim());
  }
  getConversationWaitError(conversationId: string | null) {
    if (this.usesPairing && !this.config.ownerOpenId) {
      return { code: 'OWNER_NOT_CONFIGURED', message: '飞书尚未配对', retryable: true as const };
    }
    if (!conversationId && (this.config.ownerOpenId || this.config.ownerUserId)) {
      return { code: 'MISSING_CONVERSATION_ID', message: '等待飞书 Owner 首条私聊', retryable: true as const };
    }
    return null;
  }
  close(): Promise<void> { return this.stop(); }

  async downloadMessageResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    fileName?: string,
    onError?: (detail: string, retryable: boolean) => void,
    opts?: { signal?: AbortSignal; backgroundRetry?: boolean },
  ): Promise<ImAttachment | null> {
    const signal = opts?.signal ?? this.lifecycleAbortController?.signal;
    return this.apiClient.downloadMessageResource(
      messageId,
      fileKey,
      type,
      fileName,
      (detail, retryable) => {
        this.lastErrorDetail = detail;
        onError?.(detail, retryable);
      },
      {
        ...(signal ? { signal } : {}),
        ...(opts?.backgroundRetry !== undefined ? { backgroundRetry: opts.backgroundRetry } : {}),
      },
    );
  }

  private async resolveChatType(
    chatId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<string | null> {
    const trimmed = chatId.trim();
    if (!trimmed) return null;
    if (this.knownGroupChatIds.has(trimmed)) return 'group';
    if (this.knownP2pChatIds.has(trimmed)) return 'p2p';
    if (!this.config.appId || !this.config.appSecret) return null;
    const mode = await this.apiClient.getChatMode(trimmed, {
      signal: opts?.signal ?? this.lifecycleAbortController?.signal,
    });
    if (mode === 'p2p') {
      if (this.knownGroupChatIds.has(trimmed)) return 'group';
      this.addBoundedSetEntry(this.knownP2pChatIds, trimmed, 512);
      return 'p2p';
    }
    if (mode) {
      this.recordGroupChatId(trimmed);
      return mode;
    }
    return null;
  }

  private async resolveBotIdentity(
    mentions: unknown,
    messageType: string,
    rawContent: string,
    opts?: { signal?: AbortSignal },
  ): Promise<FeishuBotIdentity> {
    const base: FeishuBotIdentity = {
      botOpenId: this.config.botOpenId,
      appId: this.config.appId,
    };
    if (
      this.config.appId &&
      this.config.appSecret &&
      needsBotOpenIdResolution(mentions, messageType, rawContent, base, this.config.ownerOpenId)
    ) {
      const info = await this.apiClient.getBotInfo({
        signal: opts?.signal ?? this.lifecycleAbortController?.signal,
      });
      return {
        botOpenId: info.openId ?? this.config.botOpenId,
        appId: this.config.appId,
        botName: info.appName,
      };
    }
    return base;
  }

  private async buildInboundContent(
    messageId: string,
    messageType: string,
    rawContent: string,
    mentions: unknown,
    botIdentity?: FeishuBotIdentity,
    opts?: { signal?: AbortSignal; allowRetryableThrow?: boolean; backgroundRetry?: boolean },
  ): Promise<{ text: string; routingText: string; attachments: ImAttachment[] }> {
    const signal = opts?.signal ?? this.lifecycleAbortController?.signal;
    const inlineImages = new Map<string, ImAttachment>();
    const trailing: ImAttachment[] = [];
    const attachments: ImAttachment[] = [];
    const failedNotices: string[] = [];
    const effectiveBotIdentity = botIdentity ?? {
      botOpenId: this.config.botOpenId,
      appId: this.config.appId,
    };

    if (messageType === 'merge_forward') {
      let expanded = extractFeishuMergeForwardFromRawContent(rawContent, effectiveBotIdentity);
      if (!expanded && this.config.appId && this.config.appSecret) {
        const timeoutMs = Math.min(
          this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
          DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
        );
        try {
          const items = await this.apiClient.getMessageItems(messageId, {
            timeoutMs,
            ...(signal ? { signal } : {}),
          });
          if (signal?.aborted) {
            throw createFeishuAbortError('merge_forward fetch', signal.reason);
          }
          expanded = formatFeishuMergeForwardSummary(items, messageId, {
            botIdentity: effectiveBotIdentity,
          });
        } catch (err) {
          if (signal?.aborted || (err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED')) {
            throw err;
          }
          this.logWarn('feishu.inbound_merge_forward.fetch_failed', {
            messageId,
            ...(err instanceof FeishuApiError ? { code: err.code } : {}),
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const text =
        expanded ??
        extractFeishuMessageText(messageType, rawContent, mentions, effectiveBotIdentity);
      return { text, routingText: '', attachments };
    }

    for (const ref of extractFeishuResources(messageType, rawContent)) {
      if (signal?.aborted) {
        throw createFeishuAbortError('resource download', signal.reason);
      }
      let downloadErr: string | undefined;
      let retryable = false;
      const downloaded = await this.downloadMessageResource(
        messageId,
        ref.fileKey,
        ref.type,
        ref.fileName,
        (detail, canRetry) => {
          downloadErr = detail;
          retryable = canRetry;
        },
        {
          ...(signal ? { signal } : {}),
          ...(opts?.backgroundRetry !== undefined ? { backgroundRetry: opts.backgroundRetry } : {}),
        },
      );
      if (signal?.aborted) {
        throw createFeishuAbortError('resource download', signal.reason);
      }
      if (downloaded) {
        attachments.push(downloaded);
        if (messageType === 'post') {
          inlineImages.set(ref.fileKey, downloaded);
        } else {
          trailing.push(downloaded);
        }
      } else {
        const label = ref.fileName || ref.fileKey;
        this.logWarn('feishu.inbound_attachment.download_failed', {
          messageId,
          retryable,
          fileKey: ref.fileKey,
          type: ref.type,
          ...(ref.fileName ? { fileName: ref.fileName } : {}),
          ...(downloadErr ? { error: downloadErr } : {}),
        });
        if (retryable && opts?.allowRetryableThrow !== false) {
          throw new FeishuApiError('FEISHU_RESOURCE_UNAVAILABLE', downloadErr ?? 'Feishu resource unavailable', { retryable });
        }
        failedNotices.push(
          `[附件下载失败 (${ref.type}): ${label}${downloadErr ? ` — ${downloadErr}` : ''}]`,
        );
      }
    }
    const routingText = extractFeishuRoutingText(
      messageType,
      rawContent,
      mentions,
      effectiveBotIdentity,
    );
    const rawText = extractFeishuMessageText(
      messageType,
      rawContent,
      mentions,
      effectiveBotIdentity,
      inlineImages,
    );
    let text = appendInboundAttachmentsToText(rawText, [...trailing, ...inlineImages.values()]);
    if (failedNotices.length > 0) {
      const noticeBlock = failedNotices.join('\n');
      text = text ? `${text}\n\n${noticeBlock}` : noticeBlock;
    }
    return { text, routingText, attachments };
  }

  private async resolveQuotedContext(
    parentMessageId: string,
    botIdentity?: FeishuBotIdentity,
    opts?: { signal?: AbortSignal },
  ): Promise<FeishuQuotedContextResult | null> {
    const trimmedId = parentMessageId.trim();
    if (!trimmedId || !this.config.appId || !this.config.appSecret) return null;
    const signal = opts?.signal ?? this.lifecycleAbortController?.signal;
    if (signal?.aborted) {
      throw createFeishuAbortError('resolveQuotedContext', signal.reason);
    }
    const timeoutMs = Math.min(
      this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
    );
    let items;
    try {
      items = await this.apiClient.getMessageItems(trimmedId, {
        timeoutMs,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted || (err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED')) {
        throw err;
      }
      this.logWarn('feishu.inbound_quote.fetch_failed', {
        parentMessageId: trimmedId,
        ...(err instanceof FeishuApiError ? { code: err.code } : {}),
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    if (signal?.aborted) {
      throw createFeishuAbortError('resolveQuotedContext', signal.reason);
    }

    const target = findFeishuMessageItemById(items, trimmedId);
    if (!target) return null;

    const effectiveBotIdentity = botIdentity ?? {
      botOpenId: this.config.botOpenId,
      appId: this.config.appId,
    };
    const msgType =
      (typeof target.msg_type === 'string' && target.msg_type.trim()) ||
      (typeof target.message_type === 'string' && target.message_type.trim()) ||
      'text';
    const rawContent =
      (typeof target.body?.content === 'string' && target.body.content) ||
      (typeof target.content === 'string' && target.content) ||
      '{}';

    const attachments: ImAttachment[] = [];
    const inlineImages = new Map<string, ImAttachment>();
    let summary: string;

    if (target.deleted === true) {
      summary = '[原消息已撤回]';
    } else if (msgType === 'merge_forward') {
      summary =
        formatFeishuMergeForwardSummary(items, trimmedId, { botIdentity: effectiveBotIdentity }) ??
        extractFeishuMessageSummary(target, { botIdentity: effectiveBotIdentity });
    } else {
      const resourceRefs = extractFeishuResources(msgType, rawContent).slice(0, 3);
      for (const ref of resourceRefs) {
        if (signal?.aborted) {
          throw createFeishuAbortError('quoted resource download', signal.reason);
        }
        const dlScope = createRequestAbortScope({
          label: 'quoted resource download',
          timeoutMs: Math.min(
            this.config.resourceDownloadTimeoutMs ?? DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
            DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
          ),
          signal,
        });
        try {
          let downloadErr: string | undefined;
          const downloaded = await this.apiClient.downloadMessageResource(
            trimmedId,
            ref.fileKey,
            ref.type,
            ref.fileName,
            (detail) => {
              downloadErr = detail;
            },
            { signal: dlScope.signal },
          );
          if (downloaded) {
            attachments.push(downloaded);
            inlineImages.set(ref.fileKey, downloaded);
          } else if (downloadErr) {
            this.logWarn('feishu.inbound_quote.resource_download_failed', {
              parentMessageId: trimmedId,
              fileKey: ref.fileKey,
              type: ref.type,
              error: downloadErr,
            });
          }
        } catch (err) {
          if (signal?.aborted) {
            throw createFeishuAbortError('quoted resource download', signal.reason);
          }
          this.logWarn('feishu.inbound_quote.resource_download_failed', {
            parentMessageId: trimmedId,
            fileKey: ref.fileKey,
            type: ref.type,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          dlScope.cleanup();
        }
      }
      summary = extractFeishuMessageSummary(target, {
        botIdentity: effectiveBotIdentity,
        inlineImages,
        imagePlaceholder: '[图片]',
      });
    }

    if (!summary.trim()) return null;

    const senderType =
      typeof target.sender?.sender_type === 'string'
        ? target.sender.sender_type.trim().toLowerCase()
        : '';
    const senderLabel =
      (typeof target.sender?.name === 'string' && target.sender.name.trim()) ||
      (senderType === 'app'
        ? '应用'
        : typeof target.sender?.id === 'string' && target.sender.id.trim()
          ? target.sender.id.trim()
          : undefined);

    const block = formatFeishuQuotedContext({
      messageId: trimmedId,
      senderLabel,
      summary,
    });
    if (!block) return null;

    return { block, attachments, messageType: msgType };
  }

  private resolvePollChatId(): string | null {
    const def = this.config.defaultChatId?.trim() || '';
    if (def && inferFeishuReceiveIdType(def, this.config.defaultReceiveIdType) === 'chat_id') {
      return def;
    }
    const last = this.lastConversationId?.trim() || '';
    if (last && inferFeishuReceiveIdType(last, 'chat_id') === 'chat_id') {
      return last;
    }
    return null;
  }

  private hasInvalidPollDefaultChatId(): boolean {
    return (
      (this.config.inboundMode === 'poll' || this.config.inboundMode === 'both') &&
      Boolean(this.config.defaultChatId && this.config.appId && this.config.appSecret) &&
      !this.resolvePollChatId()
    );
  }

  private reportInvalidPollChatId(): void {
    const configuredId = this.config.defaultChatId ?? '';
    const resolvedType = inferFeishuReceiveIdType(configuredId, this.config.defaultReceiveIdType);
    const detail = `Feishu inbound polling requires a chat_id (oc_*) for container_id_type=chat; configured defaultChatId uses receive_id_type=${resolvedType}`;
    this.lastErrorDetail = detail;
    if (this.config.inboundMode === 'poll' && this.status === 'ready') {
      this.status = 'degraded';
    }
    if (!this.loggedInvalidPollChatId) {
      this.loggedInvalidPollChatId = true;
      this.logWarn('feishu.inbound_poll.invalid_chat_id_type', {
        inboundMode: this.config.inboundMode,
        receiveIdType: resolvedType,
      });
    }
  }

  private isInboundPollingEnabled(): boolean {
    return (
      (this.config.inboundMode === 'poll' || this.config.inboundMode === 'both') &&
      Boolean(this.resolvePollChatId() && this.config.appId && this.config.appSecret)
    );
  }

  private isWsBackfillEnabled(): boolean {
    return (
      this.config.inboundMode === 'ws' &&
      Boolean(this.resolvePollChatId() && this.config.appId && this.config.appSecret) &&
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
      if (elapsedMs >= 0 && elapsedMs <= this.config.activePollWindowMs) {
        return Math.min(base, this.config.activeInboundPollMs);
      }
    }
    return base;
  }

  private markConversationActive(atMs = this.config.now()): void {
    this.lastConversationActivityAt = atMs;
    if (this.status === 'ready' && this.isInboundPollingEnabled() && !this.inboundPolling && this.inboundTimer && this.inboundTimerDueAt !== null && this.consecutiveInboundErrors === 0) {
      const fastDelay = this.nextInboundPollDelayMs();
      if (atMs + fastDelay < this.inboundTimerDueAt) this.scheduleInboundPoll(fastDelay);
    }
  }

  private scheduleInboundPoll(delayMs?: number): void {
    if (this.status === 'stopped' || !this.isInboundPollingEnabled()) return;
    if (this.inboundTimer) {
      clearTimeout(this.inboundTimer);
      this.inboundTimer = null;
      this.inboundTimerDueAt = null;
    }
    const waitMs = delayMs ?? this.nextInboundPollDelayMs();
    this.inboundTimerDueAt = this.config.now() + waitMs;
    this.inboundTimer = setTimeout(() => {
      this.inboundTimer = null;
      this.inboundTimerDueAt = null;
      void this.pollInboundOnce()
        .catch((err) => {
          this.logWarn('feishu.inbound_poll.unhandled_error', {
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          if (this.status !== 'stopped' && this.isInboundPollingEnabled()) {
            this.scheduleInboundPoll();
          }
        });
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
    if (this.syncWaitingForTarget) {
      return Math.min(Math.max(base * 4, 2_000), maxBackoff);
    }
    if (!this.hasExplicitSyncPollMs && this.liveWakeupActive) {
      return Math.max(base, 15_000);
    }
    return base;
  }

  setLiveWakeupActive(active: boolean): void {
    const next = Boolean(active);
    if (this.liveWakeupActive === next) return;
    this.liveWakeupActive = next;
    if (this.status === 'ready' && this.roStore && !this.syncPolling && this.syncTimer) {
      this.scheduleSyncPoll();
    }
  }

  wakeSync(): void {
    if (this.status !== 'ready' || !this.roStore || this.syncPolling || this.consecutiveSyncErrors > 0) return;
    this.scheduleSyncPoll(0);
  }

  private scheduleSyncPoll(delayMs?: number): void {
    if (this.status === 'stopped' || !this.roStore) return;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    const waitMs = Math.max(0, delayMs ?? this.nextSyncPollDelayMs());
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.pollSyncOnce()
        .catch((err) => {
          this.logWarn('feishu.sync_poll.unhandled_error', {
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          if (this.status !== 'stopped' && this.roStore) {
            this.scheduleSyncPoll();
          }
        });
    }, waitMs);
    this.syncTimer.unref?.();
  }

  private resolveSyncReminderTargetChatId(): string | null {
    if (this.usesPairing && !this.config.ownerOpenId) return null;
    const last = this.lastConversationId?.trim();
    if (last && !this.knownGroupChatIds.has(last)) return last;
    const fromStore =
      typeof this.roStore?.getLatestInboundConversation === 'function'
        ? this.roStore.getLatestInboundConversation(this.channel)?.trim() || null
        : null;
    if (fromStore && !this.knownGroupChatIds.has(fromStore)) return fromStore;
    const def = this.config.defaultChatId?.trim();
    if (def) return def;
    return null;
  }

  private logWarn(event: string, data: Record<string, unknown>): void {
    logFeishuSecurityWarn(this.config, event, data);
  }

  private handleAcceptedUserMessage(
    messageId: string,
    source: FeishuInboundSource,
    meta?: { conversationId: string; feishuCreatedAtMs: number | null; acceptedAtMs: number },
  ): void {
    const acceptedAtMs = meta?.acceptedAtMs ?? this.config.now();
    const conversationId =
      meta?.conversationId ?? this.lastConversationId ?? this.config.defaultChatId ?? 'default';
    this.markConversationActive(acceptedAtMs);
    const lifecycleSignal = this.lifecycleAbortController?.signal;
    void this.apiClient.warmTenantAccessToken(lifecycleSignal ? { signal: lifecycleSignal } : undefined).catch(() => {});
    this.latencyTracker.recordInboundAccepted({
      externalMessageId: messageId,
      conversationId,
      source,
      feishuCreatedAtMs: meta?.feishuCreatedAtMs ?? null,
      acceptedAtMs,
    });
    if (!this.adapterCtx?.workspaceBudgetBlock?.()) {
      this.fireInboundAckReaction(messageId);
    }
  }

  private registerInboundMessageSignal(
    messageId: string,
    meta: { conversationId: string; senderId: string },
  ): AbortSignal {
    const existing = this.inboundMessageStates.get(messageId);
    if (existing) {
      existing.conversationId = meta.conversationId;
      existing.senderId = meta.senderId;
      if (existing.recalled && !existing.controller.signal.aborted) {
        existing.controller.abort(new Error(`Feishu message ${messageId} recalled`));
      }
      return existing.controller.signal;
    }
    const controller = new AbortController();
    const state: TrackedInboundMessageState = {
      conversationId: meta.conversationId,
      senderId: meta.senderId,
      targetActorId: this.config.defaultTargetActorId,
      issueId: null,
      dispatched: false,
      recalled: false,
      controller,
    };
    this.setBoundedMapEntry(this.inboundMessageStates, messageId, state, MAX_TRACKED_INBOUND_MESSAGES);
    return controller.signal;
  }

  private markInboundDispatchedState(
    messageId: string,
    meta: { conversationId: string; senderId: string; targetActorId: string; issueId?: string | null },
  ): void {
    const existing = this.inboundMessageStates.get(messageId);
    if (existing) {
      existing.dispatched = true;
      existing.conversationId = meta.conversationId;
      existing.senderId = meta.senderId;
      existing.targetActorId = meta.targetActorId;
      existing.issueId = meta.issueId ?? existing.issueId;
      return;
    }
    const state: TrackedInboundMessageState = {
      conversationId: meta.conversationId,
      senderId: meta.senderId,
      targetActorId: meta.targetActorId,
      issueId: meta.issueId ?? null,
      dispatched: true,
      recalled: false,
      controller: new AbortController(),
    };
    this.setBoundedMapEntry(this.inboundMessageStates, messageId, state, MAX_TRACKED_INBOUND_MESSAGES);
  }

  private isInboundMessageRecalled(messageId: string): boolean {
    return this.inboundMessageStates.get(messageId)?.recalled === true;
  }

  private resolveConfiguredAttachmentsDir(): string {
    return (
      this.config.attachmentsDir ||
      resolveDefaultAttachmentsDir({ dataDir: this.config.dataDir })
    );
  }

  private async cleanupRecalledMessageAttachments(messageId: string): Promise<void> {
    const safePrefix = `${sanitizeFileToken(messageId)}_`;
    if (!safePrefix || safePrefix === '_') return;
    const rawDir = this.resolveConfiguredAttachmentsDir();
    let realDir: string;
    try {
      const st = await fsp.lstat(rawDir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      realDir = await fsp.realpath(rawDir);
    } catch {
      return;
    }
    try {
      const entries = await fsp.readdir(realDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.name.startsWith(safePrefix)) continue;
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const targetPath = path.resolve(realDir, entry.name);
        if (!isStrictlyWithinDir(targetPath, realDir)) continue;
        let lst: fs.Stats;
        try {
          lst = await fsp.lstat(targetPath);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        await fsp.unlink(targetPath).catch(() => {});
      }
    } catch {
      /* best-effort cleanup */
    }
  }

  private fireInboundAckReaction(messageId: string): void {
    const emoji = this.config.ackReactionEmoji;
    if (!emoji || !messageId || !this.config.appId || !this.config.appSecret) return;
    if (this.isInboundMessageRecalled(messageId)) return;
    if (this.inboundAckReactions.has(messageId)) return;
    const lifecycleSignal = this.lifecycleAbortController?.signal;
    const state: TrackedAckReactionState = {
      promise: Promise.resolve(null),
      reactionId: null,
      revoked: false,
    };
    this.setBoundedMapEntry(this.inboundAckReactions, messageId, state, MAX_TRACKED_ACK_REACTIONS);
    state.promise = this.apiClient
      .addMessageReaction(messageId, emoji, {
        timeoutMs: this.config.ackReactionTimeoutMs,
        ...(lifecycleSignal ? { signal: lifecycleSignal } : {}),
      })
      .then((res) => {
        this.latencyTracker.recordAckReactionCompleted(messageId, this.config.now());
        const rid = typeof res.reactionId === 'string' && res.reactionId.trim() ? res.reactionId.trim() : null;
        state.reactionId = rid;
        if (state.revoked && rid) {
          this.inboundAckReactions.delete(messageId);
          void this.apiClient
            .deleteMessageReaction(messageId, rid, {
              timeoutMs: this.config.ackReactionTimeoutMs,
              ...(lifecycleSignal ? { signal: lifecycleSignal } : {}),
            })
            .catch(() => {});
        }
        return rid;
      })
      .catch((err) => {
        if (this.inboundAckReactions.get(messageId) === state) {
          this.inboundAckReactions.delete(messageId);
        }
        if (!lifecycleSignal?.aborted && this.status !== 'stopped') {
          this.logWarn('feishu.ack_reaction.failed', {
            messageId,
            emoji,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return null;
      });
  }

  private revokeInboundAckReaction(messageId: string): void {
    const state = this.inboundAckReactions.get(messageId);
    if (!state) return;
    state.revoked = true;
    this.inboundAckReactions.delete(messageId);
    if (!this.config.appId || !this.config.appSecret) return;
    const lifecycleSignal = this.lifecycleAbortController?.signal;
    if (this.status === 'stopped' || lifecycleSignal?.aborted) return;
    if (state.reactionId) {
      void this.apiClient
        .deleteMessageReaction(messageId, state.reactionId, {
          timeoutMs: this.config.ackReactionTimeoutMs,
          ...(lifecycleSignal ? { signal: lifecycleSignal } : {}),
        })
        .catch((err) => {
          if (!lifecycleSignal?.aborted && this.status !== 'stopped') {
            this.logWarn('feishu.ack_reaction.revoke_failed', {
              messageId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });
    }
  }

  private async handleMessageRecalled(params: {
    recalledMessageId: string;
    chatId: string;
    recallTimeMs: number | null;
    source: 'webhook' | 'ws';
  }): Promise<void> {
    const { recalledMessageId, chatId, recallTimeMs, source } = params;
    const tracked = this.inboundMessageStates.get(recalledMessageId);
    const mappedIssueId = tracked?.issueId ?? this.resolveIssueByMessageId(recalledMessageId);
    // Security gate: ignore recalls for messages that were never accepted from the verified Owner.
    if (!tracked && !mappedIssueId) {
      return;
    }

    const wasDispatched = Boolean(tracked?.dispatched || (!tracked && mappedIssueId));
    if (tracked) {
      tracked.recalled = true;
      if (!tracked.controller.signal.aborted) {
        tracked.controller.abort(new Error(`Feishu message ${recalledMessageId} recalled`));
      }
    }

    this.latencyTracker.cancelInbound(recalledMessageId);
    this.revokeInboundAckReaction(recalledMessageId);
    await this.cleanupRecalledMessageAttachments(recalledMessageId);

    if (wasDispatched && this.adapterCtx) {
      const conversationId =
        tracked?.conversationId ||
        chatId ||
        this.lastConversationId ||
        this.config.defaultChatId ||
        'feishu-recall';
      const senderId =
        tracked?.senderId ||
        this.config.ownerOpenId ||
        this.config.ownerUserId ||
        'owner';
      const resolvedTargetActorId =
        tracked?.targetActorId?.trim() ||
        (mappedIssueId && this.roStore && typeof this.roStore.getIssueById === 'function'
          ? (() => {
              const issue = this.roStore!.getIssueById(mappedIssueId);
              return issue
                ? resolveFeishuIssueReplyTargetActor(
                    this.roStore,
                    issue,
                    this.config.defaultTargetActorId,
                  )
                : this.config.defaultTargetActorId;
            })()
          : this.config.defaultTargetActorId);
      const rootId =
        typeof this.roStore?.getRootActorId === 'function'
          ? this.roStore.getRootActorId().trim() || null
          : null;
      const isRootTarget =
        resolvedTargetActorId === 'root' ||
        (rootId !== null && resolvedTargetActorId === rootId);
      const coordinatorTarget = rootId ?? this.config.defaultTargetActorId;
      const noticeRouteHint: ImRouteTarget = {
        targetActorId: resolvedTargetActorId,
        readUrgency: 'now',
        ...(mappedIssueId
          ? {
              issueId: mappedIssueId,
              ...(!isRootTarget && coordinatorTarget !== resolvedTargetActorId
                ? {
                    fallbackTargetActorId: coordinatorTarget,
                    ccTargetActorId: coordinatorTarget,
                  }
                : {}),
            }
          : {}),
      };
      const issueClause = mappedIssueId ? `（关联工单 ${mappedIssueId}）` : '';
      const noticeText = `[系统通知：Owner 已在飞书撤回消息 ${recalledMessageId}${issueClause}，请停止基于该消息的未确认操作]`;
      const receivedAt = recallTimeMs ?? this.config.now();
      const noticeInbound: ImInboundMessage = {
        channel: this.channel,
        externalMessageId: `${recalledMessageId}:recalled`,
        conversationId,
        senderId,
        senderName: `user:${senderId}`,
        text: noticeText,
        receivedAt,
        routeHint: noticeRouteHint,
        channelMeta: {
          source,
          messageType: 'system_recall_notice',
          isOwner: true,
          recalledMessageId,
          ...(recallTimeMs !== null ? { recallTimeMs } : {}),
        },
      };
      await this.adapterCtx.onInbound(noticeInbound);
    }
  }

  private buildSharedInboundHooks(source: FeishuInboundSource, lifecycleSignal?: AbortSignal) {
    const resolveSignal = (explicit?: AbortSignal) => explicit ?? lifecycleSignal ?? this.lifecycleAbortController?.signal;
    return {
      chatQueue: this.inboundChatQueue,
      sendCard: (receiveId: string, card: FeishuInteractiveCard, o?: FeishuSendOptions) => {
        const signal = resolveSignal(o?.signal);
        return this.sendCard(receiveId, card, signal ? { ...o, signal } : o);
      },
      sendText: (receiveId: string, text: string, o?: FeishuSendOptions) => {
        const signal = resolveSignal(o?.signal);
        return this.sendText(receiveId, text, signal ? { ...o, signal } : o);
      },
      buildInboundContent: (
        messageId: string,
        messageType: string,
        rawContent: string,
        mentions: unknown,
        botIdentity?: FeishuBotIdentity,
        opts?: { signal?: AbortSignal; allowRetryableThrow?: boolean; backgroundRetry?: boolean },
      ) => {
        const signal = resolveSignal(opts?.signal);
        return this.buildInboundContent(messageId, messageType, rawContent, mentions, botIdentity, {
          ...(signal ? { signal } : {}),
          ...(opts?.allowRetryableThrow !== undefined ? { allowRetryableThrow: opts.allowRetryableThrow } : {}),
          ...(opts?.backgroundRetry !== undefined ? { backgroundRetry: opts.backgroundRetry } : {}),
        });
      },
      resolveQuotedContext: (
        parentMessageId: string,
        botIdentity?: FeishuBotIdentity,
        opts?: { signal?: AbortSignal },
      ) => {
        const signal = resolveSignal(opts?.signal);
        return this.resolveQuotedContext(parentMessageId, botIdentity, signal ? { signal } : undefined);
      },
      resolveBotIdentity: (
        mentions: unknown,
        messageType: string,
        rawContent: string,
        opts?: { signal?: AbortSignal },
      ) => {
        const signal = resolveSignal(opts?.signal);
        return this.resolveBotIdentity(mentions, messageType, rawContent, signal ? { signal } : undefined);
      },
      onConversationId: (conversationId: string) => { this.recordP2pConversationId(conversationId); },
      onGroupChatId: (chatId: string) => { this.recordGroupChatId(chatId); },
      isKnownGroupChatId: (chatId: string) => this.knownGroupChatIds.has(chatId.trim()),
      resolveChatType: (chatId: string, opts?: { signal?: AbortSignal }) => {
        const signal = resolveSignal(opts?.signal);
        return this.resolveChatType(chatId, signal ? { signal } : undefined);
      },
      onAcceptedUserMessage: (messageId: string, meta?: { conversationId: string; feishuCreatedAtMs: number | null; acceptedAtMs: number }) => {
        this.handleAcceptedUserMessage(messageId, source, meta);
      },
      onInboundDispatched: (messageId: string, dispatchedAtMs: number) => {
        this.latencyTracker.recordInboundDispatched(messageId, dispatchedAtMs);
        if (source !== 'poll') {
          this.lastErrorDetail = undefined;
          if (this.status === 'degraded' && this.consecutiveInboundErrors < 3 && !this.hasInvalidPollDefaultChatId()) {
            this.status = 'ready';
          }
        }
        const activeSignal = this.lifecycleAbortController?.signal;
        if (activeSignal && !activeSignal.aborted && this.hasPendingStagedWsEvents()) {
          this.stagedReplayBackoffMs = 0;
          this.replayStagedWsFastAckEvents(activeSignal);
        }
      },
      onInboundAborted: (messageId: string) => {
        this.latencyTracker.cancelInbound(messageId);
        this.revokeInboundAckReaction(messageId);
      },
      lookupIssueByMessageId: (messageId: string) => this.resolveIssueByMessageId(messageId),
      lookupInboxSeqByMessageId: (messageId: string) => this.resolveInboxSeqByMessageId(messageId),
      recordIssueMessage: (messageId: string, issueId: string) => { this.recordMessageIssue(messageId, issueId); },
      onStaleIssueRef: (info: { issueId: string; source: 'quote' | 'text'; refMessageId: string | null }) => {
        this.logWarn('feishu.inbound.stale_issue_ref', {
          inboundSource: source,
          issueId: info.issueId,
          matchSource: info.source,
          ...(info.refMessageId ? { refMessageId: info.refMessageId } : {}),
        });
      },
      onAmbiguousIssueRef: (info: {
        issueId: string;
        otherIssueIds: string[];
        source: 'quote' | 'text';
        refMessageId: string | null;
      }) => {
        this.logWarn('feishu.inbound.ambiguous_issue_ref', {
          inboundSource: source,
          issueId: info.issueId,
          otherIssueIds: info.otherIssueIds,
          matchSource: info.source,
          ...(info.refMessageId ? { refMessageId: info.refMessageId } : {}),
        });
      },
      onEventAt: (atMs: number) => { this.lastEventAt = atMs; },
    };
  }

  /**
   * Poll Feishu Open API `GET /im/v1/messages` once for NAT-friendly inbound reception
   * without requiring a public webhook ingress.
   */
  async pollInboundOnce(): Promise<number> {
    if (this.status === 'stopped' || !this.adapterCtx) {
      return 0;
    }
    if (this.hasInvalidPollDefaultChatId()) {
      this.reportInvalidPollChatId();
      return 0;
    }
    if (!this.isInboundPollingEnabled() || this.inboundPolling) {
      return 0;
    }
    this.inboundPolling = true;
    const lifecycleSignal = this.lifecycleAbortController?.signal;
    let pollPromise!: Promise<number>;
    pollPromise = (async () => {
      try {
        return await runFeishuInboundPollOnce({
          channel: this.channel,
          config: this.config,
          apiClient: this.apiClient,
          dedup: this.dedup,
          adapterCtx: this.adapterCtx!,
          roStore: this.roStore,
          ...this.buildSharedInboundHooks('poll', lifecycleSignal),
          getPollChatId: () => this.resolvePollChatId(),
          getInboundStartTimeSec: () => this.inboundStartTimeSec,
          setInboundStartTimeSec: (sec) => { this.advanceInboundStartTimeSec(sec); },
          onInboundSuccess: () => {
            this.consecutiveInboundErrors = 0;
            this.lastErrorDetail = undefined;
            if (this.status === 'degraded') this.status = 'ready';
          },
          onInboundError: (detail) => {
            if (this.status === 'stopped') return;
            this.consecutiveInboundErrors += 1;
            this.lastErrorDetail = detail;
            if (this.consecutiveInboundErrors >= 3 && this.status === 'ready') this.status = 'degraded';
          },
          signal: lifecycleSignal,
        });
      } finally {
        this.inboundPolling = false;
        if (this.activeInboundPollPromise === pollPromise) {
          this.activeInboundPollPromise = null;
        }
      }
    })();
    this.activeInboundPollPromise = pollPromise;
    return pollPromise;
  }

  /**
   * Bounded history backfill executed after WebSocket (re)connect to recover
   * messages missed during half-open TCP disconnects or daemon restarts.
   * Deduplicated against already-ingested message IDs; errors are logged
   * without degrading an otherwise healthy WebSocket connection.
   */
  private async backfillWsInboundOnce(signal?: AbortSignal): Promise<number> {
    const effectiveSignal = signal ?? this.lifecycleAbortController?.signal;
    if (this.status === 'stopped' || !this.adapterCtx || effectiveSignal?.aborted) {
      return 0;
    }
    if (!this.isWsBackfillEnabled() || this.inboundPolling) {
      return 0;
    }
    this.inboundPolling = true;
    let pollPromise!: Promise<number>;
    pollPromise = (async () => {
      try {
        return await runFeishuInboundPollOnce({
          channel: this.channel,
          config: this.config,
          apiClient: this.apiClient,
          dedup: this.dedup,
          adapterCtx: this.adapterCtx!,
          roStore: this.roStore,
          ...this.buildSharedInboundHooks('poll', effectiveSignal),
          getPollChatId: () => this.resolvePollChatId(),
          getInboundStartTimeSec: () => this.inboundStartTimeSec,
          setInboundStartTimeSec: (sec) => {
            if (sec > this.inboundStartTimeSec) {
              this.advanceInboundStartTimeSec(sec);
            }
          },
          onInboundSuccess: () => {},
          onInboundError: (detail) => {
            if (this.status === 'stopped' || effectiveSignal?.aborted) return;
            this.logWarn('feishu.ws.backfill_failed', { error: detail });
          },
          signal: effectiveSignal,
        });
      } finally {
        this.inboundPolling = false;
        if (this.activeInboundPollPromise === pollPromise) {
          this.activeInboundPollPromise = null;
        }
      }
    })();
    this.activeInboundPollPromise = pollPromise;
    return pollPromise;
  }

  /**
   * Poll `sync_actions` once and push interactive reminder cards for any newly
   * created or newly assigned Owner-facing open issues.
   */
  async pollSyncOnce(): Promise<number> {
    if (!this.roStore || this.syncPolling || this.status === 'stopped') return 0;
    const currentEpoch = this.readRoStoreDbEpoch();
    if (currentEpoch && this.activeDbEpoch !== currentEpoch) {
      if (this.activeDbEpoch) {
        this.activeDbEpoch = currentEpoch;
        this.syncCursor = 0;
        this.notifiedUserIssues.clear();
        this.notifiedSubkeysByIssue.clear();
        this.messageIssueMap.clear();
        this.messageInboxSeqMap.clear();
        this.deliveredInboxSeqs.clear();
        this.primaryPartDeliveredInboxSeqs.clear();
        this.consecutiveSyncErrors = 0;
        this.syncRetryAfterMs = undefined;
        const store = this.activeStore();
        if (store) {
          store.onWorkspaceEpochChange(currentEpoch);
          store.setSyncCursor(this.channel, 0, this.config.now(), currentEpoch);
        }
      } else {
        const syncRes = this.activeStore()?.syncWorkspaceEpoch(currentEpoch);
        this.activeDbEpoch = currentEpoch;
        if (syncRes?.changed) {
          this.syncCursor = 0;
          this.notifiedUserIssues.clear();
          this.notifiedSubkeysByIssue.clear();
          this.messageIssueMap.clear();
          this.messageInboxSeqMap.clear();
          this.deliveredInboxSeqs.clear();
          this.primaryPartDeliveredInboxSeqs.clear();
          this.activeStore()?.setSyncCursor(this.channel, 0, this.config.now(), currentEpoch);
        }
      }
    }
    this.syncPolling = true;
    const lifecycleSignal = this.lifecycleAbortController?.signal;
    let syncPromise!: Promise<number>;
    syncPromise = (async () => {
      try {
        return await runFeishuSyncPollOnce({
          config: this.config,
          roStore: this.roStore!,
          getSyncCursor: () => this.syncCursor,
          advanceSyncCursor: (seq) => { this.advanceSyncCursor(seq); },
          isIssueNotified: (issueId) => this.isIssueNotified(issueId),
          markIssueNotified: (issueId) => { this.markIssueNotified(issueId); },
          clearIssueNotified: (issueId) => { this.clearIssueNotified(issueId); },
          resolveTargetChatId: () => this.resolveSyncReminderTargetChatId(),
          isInboxSeqAlreadyDelivered: (inboxSeq) => this.isInboxSeqAlreadyDelivered(inboxSeq),
          sendCard: (receiveId, card, opts) => {
            const signal = opts?.signal ?? lifecycleSignal ?? this.lifecycleAbortController?.signal;
            const reqSeq =
              typeof opts?.inboxSeq === 'number' && Number.isSafeInteger(opts.inboxSeq) && opts.inboxSeq > 0
                ? opts.inboxSeq
                : undefined;
            return this.withInFlightInboxSeqDelivery(reqSeq, async () => {
              if (
                reqSeq !== undefined &&
                (this.hasDeliveredInboxSeq(reqSeq) || this.hasPrimaryPartDeliveredInboxSeq(reqSeq))
              ) {
                return { ok: true, channel: this.channel, deliveredAt: this.config.now() };
              }
              const receipt = await this.sendCard(receiveId, card, {
                ...opts,
                isBackgroundNotification: true,
                ...(signal ? { signal } : {}),
              });
              if (receipt.ok && reqSeq !== undefined) {
                const hasAttachments = this.inboxRowHasPotentialAttachments(reqSeq);
                this.markInboxSeqDelivered(reqSeq, receipt.deliveredAt, { confirmInStore: !hasAttachments });
              }
              return receipt;
            });
          },
          onOwnerRequestDelivered: (inboxSeq, deliveredAtMs) => {
            const hasAttachments = this.inboxRowHasPotentialAttachments(inboxSeq);
            this.markInboxSeqDelivered(inboxSeq, deliveredAtMs, { confirmInStore: !hasAttachments });
          },
          recordIssueMessage: (messageId, issueId) => { this.recordMessageIssue(messageId, issueId); },
          signal: lifecycleSignal,
          onSyncWaitingForTarget: (issueId) => {
            this.syncWaitingForTarget = true;
            if (!this.loggedSyncNoTarget) {
              this.loggedSyncNoTarget = true;
              this.logWarn('feishu.sync_poll.no_target_chat', {
                issueId,
                detail: 'Holding reminder syncCursor until defaultChatId or a p2p conversationId is available',
              });
            }
          },
          onSyncRetryableFailure: ({ detail, retryAfterMs }) => {
            if (this.status === 'stopped') return;
            this.consecutiveSyncErrors += 1;
            this.syncRetryAfterMs = retryAfterMs;
            if (detail) this.lastErrorDetail = detail;
            if (this.syncTimer) {
              this.scheduleSyncPoll();
            }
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
          onErrorDetail: (detail) => { this.lastErrorDetail = detail; },
        });
      } finally {
        this.syncPolling = false;
        if (this.activeSyncPollPromise === syncPromise) {
          this.activeSyncPollPromise = null;
        }
      }
    })();
    this.activeSyncPollPromise = syncPromise;
    return syncPromise;
  }

  /**
   * Verify signature/token, decrypt if needed, handle url_verification, deduplicate,
   * and normalize `im.message.receive_v1` events into `ImInboundMessage`.
   */
  async handleWebhook(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    opts: { dispatch?: boolean } = {},
  ): Promise<FeishuWebhookResult> {
    return processFeishuWebhook(
      this.eventDeps('webhook', this.lifecycleAbortController?.signal),
      headers,
      rawBody,
      opts,
    );
  }

  private eventDeps(source: 'webhook' | 'ws', signal?: AbortSignal): ProcessWebhookDeps {
    return {
      config: this.config,
      dedup: this.dedup,
      ...(signal ? { signal } : {}),
      adapterCtx: this.adapterCtx,
      roStore: this.roStore,
      getInboundStartTimeSec: () => this.inboundStartTimeSec,
      setInboundStartTimeSec: (sec) => {
        if (sec > this.inboundStartTimeSec) {
          this.advanceInboundStartTimeSec(sec);
        }
      },
      ...this.buildSharedInboundHooks(source, signal),
      onVerifiedOwnerIds: (userId, openId) => {
        this.apiClient.learnOwnerOpenIdForUserId(userId, openId);
      },
      stageInboundEvent: (messageId, rawEvent, dedupIds, nowMs) =>
        this.stageWsFastAckEvent(messageId, rawEvent, dedupIds, nowMs),
      clearStagedInboundEvent: (stageKey) => {
        this.clearStagedWsFastAckEvent(stageKey);
      },
      onStagedInboundSettled: (stageKey, info) => {
        this.handleStagedWsEventSettled(stageKey, info);
      },
      registerInboundAbortSignal: (messageId, meta) =>
        this.registerInboundMessageSignal(messageId, meta),
      markInboundMessageDispatched: (messageId, meta) => {
        this.markInboundDispatchedState(messageId, meta);
      },
      isMessageRecalled: (messageId) => this.isInboundMessageRecalled(messageId),
      onMessageRecalled: (params) => this.handleMessageRecalled(params),
      onDispatchError: (err) => {
        const detail = err instanceof Error ? err.message : String(err);
        this.lastErrorDetail = detail;
        void this.alertChannel
          .send({ severity: 'error', source: `feishu-${source}`, title: '飞书消息接收暂时中断', detail, dedupKey: 'feishu-inbound-kernel-unreachable' })
          .catch((alertErr) => {
            this.logWarn('feishu.alert_send.failed', {
              error: alertErr instanceof Error ? alertErr.message : String(alertErr),
            });
          });
      },
    };
  }

  async normalizeWebhook(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
  ): Promise<ImInboundMessage | null> {
    const result = await this.handleWebhook(headers, rawBody, { dispatch: false });
    if (!result.ok) {
      const err = new Error(result.error ?? 'Feishu webhook rejected') as Error & {
        status?: number;
        code?: string;
      };
      err.status = result.status;
      err.code = result.code;
      throw err;
    }
    return result.inbound ?? null;
  }

  /**
   * Fetch and cache Feishu `tenant_access_token` with concurrent refresh coalescing.
   */
  async getTenantAccessToken(forceRefresh = false, opts?: FeishuRequestOptions): Promise<string> {
    return this.apiClient.getTenantAccessToken(forceRefresh, opts);
  }

  async warmTenantAccessToken(opts?: FeishuRequestOptions): Promise<void> {
    return this.apiClient.warmTenantAccessToken(opts);
  }

  private async postMessage(
    receiveId: string,
    msgType: 'text' | 'post' | 'interactive' | 'image' | 'file',
    content: string,
    opts: FeishuSendOptions = {},
  ): Promise<ImDeliveryReceipt> {
    const sendStartedAtMs = this.config.now();
    const receipt = await this.apiClient.postMessage(receiveId, msgType, content, opts, (atMs) => {
      this.lastEventAt = atMs;
    });
    if (receipt.ok && receipt.externalMessageId && opts.issueId) {
      this.recordMessageIssue(receipt.externalMessageId, opts.issueId);
    }
    if (
      receipt.ok &&
      receipt.externalMessageId &&
      typeof opts.inboxSeq === 'number' &&
      Number.isSafeInteger(opts.inboxSeq) &&
      opts.inboxSeq > 0
    ) {
      this.recordMessageInboxSeq(receipt.externalMessageId, opts.inboxSeq);
    }
    if (receipt.ok && !opts.isBackgroundNotification) {
      const deliveredAtMs = this.config.now();
      this.markConversationActive(deliveredAtMs);
      const sample = this.latencyTracker.recordOutboundDelivered({
        conversationId: receiveId,
        replyToExternalId: opts.replyToExternalId,
        outboundExternalMessageId: receipt.externalMessageId ?? null,
        sendStartedAtMs,
        deliveredAtMs,
        isBackgroundNotification: opts.isBackgroundNotification,
      });
      if (sample) {
        this.config.log?.('info', 'feishu.first_reply.latency', sample as unknown as Record<string, unknown>);
      }
    }
    return receipt;
  }

  async uploadImage(filePath: string, imageType: FeishuImageType = 'message', opts?: FeishuRequestOptions): Promise<string> { return this.apiClient.uploadImage(filePath, imageType, opts); }
  async uploadFile(filePath: string, fileType?: FeishuUploadFileType, fileName?: string, opts?: FeishuRequestOptions): Promise<string> { return this.apiClient.uploadFile(filePath, fileType, fileName, opts); }
  async sendSystemAlert(alert: SystemAlertInput): Promise<SystemAlertResult> { return this.alertChannel.send(alert); }

  private mediaError(err: unknown): ImDeliveryReceipt {
    const known = err instanceof FeishuMediaValidationError || err instanceof FeishuApiError;
    return {
      ok: false, channel: this.channel, deliveredAt: Date.now(),
      error: {
        code: known ? err.code : 'FEISHU_MEDIA_UPLOAD_ERROR',
        message: err instanceof Error ? err.message : String(err),
        retryable: err instanceof FeishuApiError ? err.retryable : !known,
        ...(err instanceof FeishuApiError && err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
      },
    };
  }

  private extractUploadOpts(opts: FeishuSendOptions): FeishuRequestOptions | undefined {
    return opts.timeoutMs !== undefined || opts.signal !== undefined
      ? { timeoutMs: opts.timeoutMs, signal: opts.signal }
      : undefined;
  }

  async sendImage(receiveId: string, src: { filePath?: string; imageKey?: string }, opts: FeishuSendOptions = {}): Promise<ImDeliveryReceipt> {
    try {
      const key = src.imageKey?.trim() || (src.filePath ? await this.uploadImage(src.filePath, 'message', this.extractUploadOpts(opts)) : '');
      if (!key) throw new FeishuMediaValidationError('FEISHU_MEDIA_INVALID', 'Missing image source');
      return this.postMessage(receiveId, 'image', JSON.stringify({ image_key: key }), opts);
    } catch (err) {
      return this.mediaError(err);
    }
  }

  async sendFile(
    receiveId: string,
    src: { filePath?: string; fileKey?: string; fileType?: FeishuUploadFileType; fileName?: string },
    opts: FeishuSendOptions = {},
  ): Promise<ImDeliveryReceipt> {
    try {
      const key = src.fileKey?.trim() || (src.filePath ? await this.uploadFile(src.filePath, src.fileType, src.fileName, this.extractUploadOpts(opts)) : '');
      if (!key) throw new FeishuMediaValidationError('FEISHU_MEDIA_INVALID', 'Missing file source');
      return this.postMessage(receiveId, 'file', JSON.stringify({ file_key: key }), opts);
    } catch (err) {
      return this.mediaError(err);
    }
  }

  async sendText(receiveId: string, text: string, opts: FeishuSendOptions = {}): Promise<ImDeliveryReceipt> {
    return this.postMessage(receiveId, 'text', JSON.stringify({ text }), opts);
  }

  async sendMarkdown(receiveId: string, markdown: string, opts: FeishuSendOptions = {}): Promise<ImDeliveryReceipt> {
    const linkified = linkifyFeishuIssueRefs(literalTildes(markdown), this.config?.consoleBaseUrl);
    if (hasGfmPipeTable(linkified)) {
      const cardV2Json = buildFeishuMarkdownCardV2Content(linkified);
      if (Buffer.byteLength(cardV2Json, 'utf8') <= FEISHU_CARD_V2_TABLE_MAX_BYTES) {
        return this.postMessage(receiveId, 'interactive', cardV2Json, opts);
      }
      const cardChunks = splitFeishuCardV2Markdown(linkified, FEISHU_CARD_V2_TABLE_MAX_BYTES);
      if (cardChunks.length === 1) {
        return this.postMessage(receiveId, 'interactive', buildFeishuMarkdownCardV2Content(cardChunks[0]!), opts);
      }
      let lastCardReceipt: ImDeliveryReceipt | null = null;
      for (let i = 0; i < cardChunks.length; i += 1) {
        const chunkKey = opts.idempotencyKey ? `${opts.idempotencyKey}:p${i + 1}/${cardChunks.length}` : undefined;
        if (chunkKey && this.stateStore?.hasDeliveryKey(this.channel, chunkKey)) {
          lastCardReceipt = { ok: true, channel: this.channel, deliveredAt: this.config.now() };
          continue;
        }
        const receipt = await this.postMessage(
          receiveId,
          'interactive',
          buildFeishuMarkdownCardV2Content(cardChunks[i]!),
          {
            ...opts,
            idempotencyKey: chunkKey,
            isBackgroundNotification: Boolean(opts.isBackgroundNotification) || i > 0,
          },
        );
        if (!receipt.ok) return receipt;
        if (chunkKey) {
          this.stateStore?.recordDeliveryKey(this.channel, chunkKey, receipt.deliveredAt);
        }
        lastCardReceipt = receipt;
      }
      return lastCardReceipt!;
    }

    const formatted = larkMarkdown(linkified);
    const rawChunks = splitFeishuMarkdown(formatted);
    const chunks: string[] = [];
    for (const rawChunk of rawChunks) {
      if (hasGfmPipeTable(rawChunk)) {
        chunks.push(...splitFeishuMarkdown(renderGfmTablesForFeishuPost(rawChunk)));
      } else {
        chunks.push(rawChunk);
      }
    }
    const toPost = (md: string) => JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: md }]] } });
    if (chunks.length === 1) return this.postMessage(receiveId, 'post', toPost(chunks[0]!), opts);

    let lastReceipt: ImDeliveryReceipt | null = null;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunkKey = opts.idempotencyKey ? `${opts.idempotencyKey}:p${i + 1}/${chunks.length}` : undefined;
      if (chunkKey && this.stateStore?.hasDeliveryKey(this.channel, chunkKey)) {
        lastReceipt = { ok: true, channel: this.channel, deliveredAt: this.config.now() };
        continue;
      }
      const receipt = await this.postMessage(receiveId, 'post', toPost(chunks[i]!), {
        ...opts,
        idempotencyKey: chunkKey,
        isBackgroundNotification: Boolean(opts.isBackgroundNotification) || i > 0,
      });
      if (!receipt.ok) return receipt;
      if (chunkKey) {
        this.stateStore?.recordDeliveryKey(this.channel, chunkKey, receipt.deliveredAt);
      }
      lastReceipt = receipt;
    }
    return lastReceipt!;
  }

  async sendCard(receiveId: string, card: FeishuInteractiveCard, opts: FeishuSendOptions = {}): Promise<ImDeliveryReceipt> {
    const { json } = enforceFeishuCardByteLimit(card, FEISHU_CARD_MAX_BYTES);
    return this.postMessage(receiveId, 'interactive', json, opts);
  }

  async addMessageReaction(messageId: string, emojiType?: string, opts?: FeishuRequestOptions): Promise<{ reactionId?: string }> {
    return this.apiClient.addMessageReaction(messageId, emojiType, opts);
  }

  async deleteMessageReaction(messageId: string, reactionId: string, opts?: FeishuRequestOptions): Promise<void> {
    return this.apiClient.deleteMessageReaction(messageId, reactionId, opts);
  }

  async send(message: ImOutboundMessage): Promise<ImDeliveryReceipt> {
    const outboundInboxSeq =
      typeof message.inboxSeq === 'number' && Number.isSafeInteger(message.inboxSeq) && message.inboxSeq > 0
        ? message.inboxSeq
        : undefined;
    return this.withInFlightInboxSeqDelivery(outboundInboxSeq, async () => {
      if (outboundInboxSeq !== undefined && this.hasDeliveredInboxSeq(outboundInboxSeq)) {
        return { ok: true, channel: this.channel, deliveredAt: this.config.now() };
      }
      let receiveId = message.conversationId || this.lastConversationId || this.config.defaultChatId;
      const waiting = this.getConversationWaitError(receiveId);
      if (waiting) return { ok: false, channel: this.channel, deliveredAt: this.config.now(), error: waiting };
      try {
        if (
          receiveId &&
          !message.replyToExternalId &&
          this.knownGroupChatIds.has(receiveId) &&
          receiveId !== this.config.defaultChatId
        ) {
          const privateFallback =
            (this.lastConversationId && !this.knownGroupChatIds.has(this.lastConversationId)
              ? this.lastConversationId
              : null) ??
            (this.config.defaultChatId && !this.knownGroupChatIds.has(this.config.defaultChatId)
              ? this.config.defaultChatId
              : null);
          if (privateFallback) {
            this.logWarn('feishu.outbound.group_hijack_prevented', {
              blockedGroupChatId: receiveId,
              redirectedTo: privateFallback,
            });
            receiveId = privateFallback;
          } else if (message.idempotencyKey?.startsWith('outbound:user:')) {
            this.logWarn('feishu.outbound.group_hijack_blocked', {
              blockedGroupChatId: receiveId,
            });
            return {
              ok: false,
              channel: this.channel,
              deliveredAt: this.config.now(),
              error: {
                code: 'GROUP_OUTBOUND_BLOCKED',
                message: `Refusing to route unaddressed outbound reply to Feishu group chat ${receiveId}`,
                retryable: false,
              },
            };
          }
        }
        if (!receiveId) {
          return {
            ok: false,
            channel: this.channel,
            deliveredAt: Date.now(),
            error: {
              code: 'MISSING_CONVERSATION_ID',
              message: 'No Feishu conversationId or LEAF_FEISHU_DEFAULT_CHAT_ID configured',
              retryable: false,
            },
          };
        }
        const targetReceiveId: string = receiveId;
        const baseKey = message.idempotencyKey ?? message.refId ?? undefined;
        const outboundIssueId =
          typeof message.refId === 'string' && /^I\d+$/i.test(message.refId.trim())
            ? message.refId.trim().toUpperCase()
            : undefined;
        const uploadRoots = this.config.uploadRoots;
        const attachments: ImAttachment[] = [...(message.attachments ?? [])];
        const seen = new Set(attachments.map((a) => a.localPath).filter(Boolean));
        const embeddedLocalPaths = new Set<string>();
        const isRasterImageAttachment = (att: ImAttachment): boolean => {
          const wantsImage = att.kind === 'image' || att.type === 'image';
          if (!wantsImage) return false;
          if (att.fileKey || !att.localPath) return true;
          const ext = path.extname(att.localPath);
          return ext.length === 0 || isImageFilePath(att.localPath);
        };
        const preExistingImageCount = attachments.filter(isRasterImageAttachment).length;
        const {
          attachments: embeddedAttachments,
          cleanedText,
          extractedMetaByLocalPath,
        } = extractAndStripEmbeddedLocalMedia(
          message.text,
          {
            uploadRoots,
            consoleBaseUrl: this.config.consoleBaseUrl,
            imageAnchorStartIndex: preExistingImageCount + 1,
          },
        );
        for (const emb of embeddedAttachments) {
          if (emb.localPath && !seen.has(emb.localPath)) {
            seen.add(emb.localPath);
            embeddedLocalPaths.add(emb.localPath);
            attachments.push(emb);
          }
        }

        const sendPart = async (key: string | undefined, fn: () => Promise<ImDeliveryReceipt>) => {
          if (key && this.stateStore?.hasDeliveryKey(this.channel, key)) {
            return { ok: true, channel: this.channel, deliveredAt: Date.now() } as ImDeliveryReceipt;
          }
          const receipt = await fn();
          if (receipt.ok && key) this.stateStore?.recordDeliveryKey(this.channel, key, receipt.deliveredAt);
          return receipt;
        };

        const primaryAlreadyDelivered =
          outboundInboxSeq !== undefined && this.hasPrimaryPartDeliveredInboxSeq(outboundInboxSeq);
        let sentPrimaryPart = primaryAlreadyDelivered;
        let lastReceipt: ImDeliveryReceipt | null = null;
        if (!primaryAlreadyDelivered && (cleanedText.trim().length > 0 || attachments.length === 0)) {
          const textKey = baseKey && attachments.length > 0 ? `${baseKey}:text` : baseKey;
          lastReceipt = await sendPart(textKey, () =>
            this.sendMarkdown(targetReceiveId, cleanedText, {
              replyToExternalId: message.replyToExternalId,
              idempotencyKey: textKey,
              ...(outboundIssueId ? { issueId: outboundIssueId } : {}),
              ...(outboundInboxSeq !== undefined ? { inboxSeq: outboundInboxSeq } : {}),
            }),
          );
          if (!lastReceipt.ok) return lastReceipt;
          sentPrimaryPart = true;
          if (outboundInboxSeq !== undefined && attachments.length > 0) {
            this.markInboxSeqDelivered(outboundInboxSeq, lastReceipt.deliveredAt, { confirmInStore: false });
          }
        }

        let firstPermanentFailure: ImDeliveryReceipt | null = null;
        for (let i = 0; i < attachments.length; i += 1) {
          const att = attachments[i]!;
          const isImg = isRasterImageAttachment(att);
          const attKey = baseKey ? attachmentDeliveryKey(baseKey, att, isImg) : undefined;
          const sendOpts: FeishuSendOptions = {
            replyToExternalId: message.replyToExternalId,
            idempotencyKey: attKey,
            ...(outboundIssueId ? { issueId: outboundIssueId } : {}),
            ...(outboundInboxSeq !== undefined ? { inboxSeq: outboundInboxSeq } : {}),
            isBackgroundNotification: sentPrimaryPart || i > 0,
          };
          lastReceipt = await sendPart(attKey, async () => {
            if (!isImg) {
              return this.sendFile(targetReceiveId, { filePath: att.localPath, fileKey: att.fileKey, fileName: att.name }, sendOpts);
            }
            const imgReceipt = await this.sendImage(targetReceiveId, { filePath: att.localPath, imageKey: att.fileKey }, sendOpts);
            if (
              !imgReceipt.ok &&
              imgReceipt.error?.code === 'FEISHU_MEDIA_INVALID_IMAGE' &&
              att.localPath &&
              !att.fileKey
            ) {
              return this.sendFile(targetReceiveId, { filePath: att.localPath, fileName: att.name }, sendOpts);
            }
            return imgReceipt;
          });
          if (lastReceipt.ok) continue;
          // Keep the row pending (including Retry-After) until recoverable parts have been sent.
          if (lastReceipt.error?.retryable !== false) return lastReceipt;
          if (lastReceipt.error.code.startsWith('FEISHU_MEDIA_')) {
            this.logWarn('feishu.outbound.attachment_failed', {
              code: lastReceipt.error.code,
              message: lastReceipt.error.message,
              attachmentIndex: i,
              ...(att.name ? { fileName: att.name } : {}),
              sentPrimaryPart,
            });
            // E2E-05: If an embedded attachment token was stripped from prose and permanently failed
            // (e.g. >30MB `FEISHU_MEDIA_TOO_LARGE`), emit a brief fallback notice (with Console URL
            // when available) so text + attachment never both vanish silently.
            if (att.localPath && embeddedLocalPaths.has(att.localPath)) {
              const meta = extractedMetaByLocalPath?.get(att.localPath);
              const rawLabel = (meta?.label || att.name || path.basename(att.localPath)).replace(/([[\]])/g, '\\$1');
              const cleanBase = this.config.consoleBaseUrl?.trim().replace(/\/+$/, '') || '';
              const consoleUrl =
                cleanBase && meta?.deliverableRelPath
                  ? buildFallbackDeliverableConsoleUrl(cleanBase, meta.deliverableRelPath)
                  : null;
              const fallbackReason = formatFeishuMediaFallbackReason(lastReceipt.error.code);
              const fallbackNotice = consoleUrl
                ? `⚠️ 附件「[${rawLabel}](${consoleUrl})」：${fallbackReason} 请点击链接在控制台查看。`
                : `⚠️ 附件「${rawLabel}」：${fallbackReason}`;
              const fbKey = attKey ? `${attKey}:fallback` : undefined;
              const fbReceipt = await sendPart(fbKey, () =>
                this.sendMarkdown(targetReceiveId, fallbackNotice, {
                  ...sendOpts,
                  idempotencyKey: fbKey,
                }),
              );
              if (fbReceipt.ok && lastReceipt.error.code === 'FEISHU_MEDIA_TOO_LARGE') {
                lastReceipt = fbReceipt;
                sentPrimaryPart = true;
                continue;
              }
            }
          }
          firstPermanentFailure ??= lastReceipt;
          if (!lastReceipt.error.code.startsWith('FEISHU_MEDIA_')) break;
        }

        const finalReceipt =
          firstPermanentFailure ??
          lastReceipt ??
          ({ ok: true, channel: this.channel, deliveredAt: this.config.now() } as ImDeliveryReceipt);
        if (finalReceipt.ok && outboundInboxSeq !== undefined) {
          this.markInboxSeqDelivered(outboundInboxSeq, finalReceipt.deliveredAt, { confirmInStore: true });
        }
        return finalReceipt;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.logWarn('feishu.outbound.send_exception', { error: detail });
        return {
          ok: false,
          channel: this.channel,
          deliveredAt: this.config.now(),
          error: {
            code: 'FEISHU_SEND_EXCEPTION',
            message: detail,
            retryable: true,
          },
        };
      }
    });
  }
}
