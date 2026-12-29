import type {
  ChannelAdapter,
  ChannelConnectorScope,
  ChannelProbeResult,
  ImAdapterContext,
  ImAdapterHealth,
  ImAdapterPairingState,
  ImDeliveryReceipt,
  ImInboundMessage,
  ImOutboundMessage,
  ImStateStore,
  PluginDedupStore,
} from '../../gateway/src/index.ts';
import { timingSafeEqualStr } from '../../platform/src/index.ts';
import { DingTalkApiClient, DingTalkApiError, type DingTalkSendResponse } from './api-client.ts';
import {
  maskDingTalkOwnerId,
  prepareDingTalkPairing,
  readDingTalkPairingToken,
  type DingTalkPairingHandler,
} from './pairing.ts';
import { runDingTalkStreamLoop } from './stream-client.ts';
import {
  DEFAULT_DINGTALK_API_BASE,
  DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS,
  DINGTALK_MAX_MARKDOWN_CHARS,
  DINGTALK_TOPIC_ROBOT,
  type DingTalkAdapterConfig,
  type DingTalkBotMessagePayload,
  type DingTalkStreamFrame,
  type ResolvedDingTalkConfig,
} from './types.ts';

const MAX_INMEM_DEDUP = 2048;
const DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_KNOWN_CONVERSATIONS = 512;
const WEBHOOK_EXPIRY_MARGIN_MS = 10_000;
const EXPLICIT_ISSUE_REF_RE = /\[\[(I\d+)\]\]/i;

function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function resolveContentRecord(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractQuotedText(container: Record<string, unknown> | null): string | null {
  if (!container || !container.isReplyMsg) return null;
  const replied = isRecord(container.repliedMsg) ? container.repliedMsg : null;
  if (!replied) return null;
  const msgType = trimString(replied.msgType) || 'text';
  const contentObj = resolveContentRecord(replied.content);
  let body = '';
  if (msgType === 'text') {
    body = trimString(contentObj?.text) || trimString(replied.text);
  } else if (msgType === 'richText' && Array.isArray(contentObj?.richText)) {
    body = contentObj.richText
      .map((item) => (isRecord(item) ? trimString(item.text) : ''))
      .filter(Boolean)
      .join('');
  } else if (msgType === 'audio') {
    body = trimString(contentObj?.recognition) || '[语音消息]';
  } else if (msgType === 'file') {
    const fileName = trimString(contentObj?.fileName) || 'file';
    body = `[文件: ${fileName}]`;
  } else if (msgType === 'picture') {
    body = '[图片]';
  } else if (msgType === 'video') {
    body = '[视频]';
  } else {
    body = trimString(contentObj?.text) || `[${msgType}]`;
  }
  return body ? `[引用] ${body}` : null;
}

export function extractDingTalkMessageText(payload: DingTalkBotMessagePayload): string {
  const msgtype = trimString(payload.msgtype) || 'text';
  const contentObj = resolveContentRecord(payload.content);
  const textObj = isRecord(payload.text) ? payload.text : null;
  const quoted = extractQuotedText(textObj) ?? extractQuotedText(contentObj);

  let body = '';
  if (msgtype === 'text') {
    body = trimString(payload.text?.content);
  } else if (msgtype === 'richText') {
    const richItems = Array.isArray(contentObj?.richText)
      ? contentObj.richText
      : Array.isArray(payload.richText?.richTextList)
        ? payload.richText.richTextList
        : [];
    const parts: string[] = [];
    for (const item of richItems) {
      if (!isRecord(item)) continue;
      if (typeof item.text === 'string' && item.text.length > 0) parts.push(item.text);
      else if (trimString(item.downloadCode) || trimString(item.pictureUrl)) parts.push('[图片]');
    }
    body = parts.join('').trim();
  } else if (msgtype === 'picture') {
    body = '[图片]';
  } else if (msgtype === 'audio') {
    body = trimString(contentObj?.recognition) || '[语音消息]';
  } else if (msgtype === 'file') {
    const name = trimString(contentObj?.fileName) || 'file';
    body = `[文件: ${name}]`;
  } else if (msgtype === 'video') {
    body = '[视频]';
  } else {
    body = trimString(payload.text?.content) || trimString(contentObj?.text) || `[${msgtype}]`;
  }

  if (quoted && body) return `${quoted}\n${body}`;
  return body || quoted || '';
}

export function splitDingTalkMarkdown(text: string, maxChars = DINGTALK_MAX_MARKDOWN_CHARS): string[] {
  if (!text) return [];
  const limit = Math.max(64, Math.floor(maxChars));
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + limit, text.length);
    if (end < text.length) {
      const minPreferred = offset + Math.floor(limit / 2);
      const nl = text.lastIndexOf('\n', end - 1);
      if (nl >= minPreferred) {
        end = nl + 1;
      }
      if (end > offset && end < text.length) {
        const prevCode = text.charCodeAt(end - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
          end -= 1;
        }
      }
      if (end === offset) {
        end = Math.min(offset + 2, text.length);
      }
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

export function resolveDingTalkConfig(input: DingTalkAdapterConfig): ResolvedDingTalkConfig {
  const clientId = trimString(input.clientId);
  const clientSecret = trimString(input.clientSecret);
  if (!clientId) throw new Error('DingTalk clientId is required');
  if (!clientSecret) throw new Error('DingTalk clientSecret is required');
  const apiBase = (trimString(input.apiBase) || DEFAULT_DINGTALK_API_BASE).replace(/\/+$/, '');
  const ownerStaffId = trimString(input.ownerStaffId) || undefined;
  const defaultConversationId = trimString(input.defaultConversationId) || undefined;
  return {
    clientId,
    clientSecret,
    robotCode: trimString(input.robotCode) || clientId,
    inboundMode: input.inboundMode ?? 'stream',
    apiBase,
    ...(ownerStaffId ? { ownerStaffId } : {}),
    ...(defaultConversationId ? { defaultConversationId } : {}),
    ...(input.dataDir ? { dataDir: input.dataDir } : {}),
    ...(input.stateDbPath ? { stateDbPath: input.stateDbPath } : {}),
    ...(input.stateStore ? { stateStore: input.stateStore } : {}),
    ...(input.dedup ? { dedup: input.dedup } : {}),
    ...(input.connectorScope ? { connectorScope: input.connectorScope } : {}),
    requestTimeoutMs:
      typeof input.requestTimeoutMs === 'number' && Number.isFinite(input.requestTimeoutMs) && input.requestTimeoutMs > 0
        ? Math.floor(input.requestTimeoutMs)
        : DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS,
    fetchImpl: input.fetchImpl ?? fetch,
    ...(input.webSocketFactory ? { webSocketFactory: input.webSocketFactory } : {}),
    now: input.now ?? (() => Date.now()),
    ...(input.log ? { log: input.log } : {}),
  };
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class DingTalkAdapter implements ChannelAdapter {
  readonly channel = 'dingtalk';
  readonly displayName = 'DingTalk';
  connectorScope?: ChannelConnectorScope;

  private readonly config: ResolvedDingTalkConfig;
  private readonly apiClient: DingTalkApiClient;
  private readonly usesPairing: boolean;
  private stateStore: ImStateStore | null;
  private dedupStore: PluginDedupStore | null;
  private readonly seenDedupKeys = new Set<string>();
  private readonly deliveredKeys = new Set<string>();
  private readonly knownGroupIds = new Set<string>();
  private readonly dmStaffByConversation = new Map<string, string>();
  private readonly webhooksByConversation = new Map<string, { url: string; expiresAt: number }>();

  private pairingHandler: DingTalkPairingHandler | null = null;
  private ctx: ImAdapterContext | null = null;
  private abortController: AbortController | null = null;
  private streamTask: Promise<void> | null = null;
  private started = false;
  private connected = false;
  private lastError: string | null = null;
  private lastEventAt: number | undefined = undefined;
  private lastDmConversationId: string | null = null;

  constructor(rawConfig: DingTalkAdapterConfig) {
    this.config = resolveDingTalkConfig(rawConfig);
    this.connectorScope = this.config.connectorScope;
    this.apiClient = new DingTalkApiClient(this.config);
    this.stateStore = this.config.stateStore ?? null;
    this.dedupStore = this.config.dedup ?? null;
    this.usesPairing = !this.config.ownerStaffId;
  }

  attachStateStore(store: ImStateStore): void {
    this.stateStore = store;
    if (!this.dedupStore) {
      this.dedupStore = store.createPluginStoreScope('dingtalk').dedup;
    }
  }

  onWorkspaceEpochChange(_dbEpoch: string): void {
    this.deliveredKeys.clear();
  }

  private hasDeliveredKey(key: string): boolean {
    if (!key) return false;
    if (this.stateStore && !this.stateStore.isClosed()) {
      return this.stateStore.hasDeliveryKey(this.channel, key);
    }
    return this.deliveredKeys.has(key);
  }

  private recordDeliveredKey(key: string, nowMs: number): void {
    if (!key) return;
    if (this.stateStore && !this.stateStore.isClosed()) {
      this.stateStore.recordDeliveryKey(this.channel, key, nowMs);
      return;
    }
    if (this.deliveredKeys.size >= MAX_INMEM_DEDUP) {
      const oldest = this.deliveredKeys.values().next().value;
      if (oldest !== undefined) this.deliveredKeys.delete(oldest);
    }
    this.deliveredKeys.add(key);
  }

  private isDuplicate(key: string): boolean {
    if (!key) return false;
    if (this.dedupStore) {
      const nowMs = this.config.now();
      const reserved = this.dedupStore.reserveDedup([key], nowMs, DEDUP_TTL_MS);
      if (!reserved) return true;
      this.dedupStore.commitDedup([key], nowMs, DEDUP_TTL_MS);
      return false;
    }
    if (this.seenDedupKeys.has(key)) return true;
    if (this.seenDedupKeys.size >= MAX_INMEM_DEDUP) {
      const oldest = this.seenDedupKeys.values().next().value;
      if (oldest !== undefined) this.seenDedupKeys.delete(oldest);
    }
    this.seenDedupKeys.add(key);
    return false;
  }

  async start(ctx: ImAdapterContext): Promise<void> {
    if (this.started) return;
    if (ctx.connectorScope && !this.connectorScope) {
      this.connectorScope = ctx.connectorScope;
    }
    this.ctx = ctx;

    if (this.usesPairing) {
      const dbPath = this.config.stateDbPath;
      this.pairingHandler = prepareDingTalkPairing(this.config, dbPath, (staffId, conversationId) => {
        this.lastDmConversationId = conversationId;
        setBoundedMap(this.dmStaffByConversation, conversationId, staffId, MAX_KNOWN_CONVERSATIONS);
      });
    }

    this.started = true;
    this.lastError = null;
    const ac = new AbortController();
    this.abortController = ac;

    this.streamTask = runDingTalkStreamLoop(
      {
        config: this.config,
        apiClient: this.apiClient,
        onCallback: (frame) => this.handleStreamCallback(frame),
        onStatus: ({ connected, error }) => {
          this.connected = connected;
          this.lastError = error;
          if (connected) {
            this.lastEventAt = this.config.now();
          }
        },
      },
      ac.signal,
    ).catch((err: unknown) => {
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
    });
  }

  async stop(): Promise<void> {
    this.started = false;
    this.connected = false;
    const ac = this.abortController;
    this.abortController = null;
    ac?.abort();
    const task = this.streamTask;
    this.streamTask = null;
    if (task) {
      await task.catch(() => {});
    }
    this.ctx = null;
  }

  async reload(ctx: ImAdapterContext): Promise<void> {
    await this.stop();
    await this.start(ctx);
  }

  health(): ImAdapterHealth {
    if (!this.started) {
      return { channel: this.channel, status: 'stopped', detail: 'DingTalk Stream adapter stopped' };
    }
    if (this.connected && !this.lastError) {
      return {
        channel: this.channel,
        status: 'ready',
        detail: 'DingTalk Stream WebSocket connected',
        ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
      };
    }
    return {
      channel: this.channel,
      status: 'degraded',
      detail: this.lastError ?? 'Connecting to DingTalk Stream...',
      ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
    };
  }

  healthSnapshot(): ImAdapterHealth {
    return this.health();
  }

  async testProbe(): Promise<ChannelProbeResult> {
    return this.apiClient.probeCredentials(this.config.requestTimeoutMs);
  }

  getPairingState(): ImAdapterPairingState {
    if (!this.usesPairing) {
      return {
        required: false,
        paired: true,
        ...(this.config.ownerStaffId ? { ownerHint: maskDingTalkOwnerId(this.config.ownerStaffId) } : {}),
      };
    }
    if (this.config.ownerStaffId) {
      return {
        required: true,
        paired: true,
        ownerHint: maskDingTalkOwnerId(this.config.ownerStaffId),
      };
    }
    const token = readDingTalkPairingToken(this.config, this.config.stateDbPath);
    return {
      required: true,
      paired: false,
      ...(token ? { command: `/pair ${token}` } : {}),
    };
  }

  getLastConversationId(): string | null {
    return this.lastDmConversationId;
  }

  getDefaultConversationId(): string | null {
    if (this.config.defaultConversationId) return this.config.defaultConversationId;
    if (this.lastDmConversationId) return this.lastDmConversationId;
    if (this.config.ownerStaffId) return `staff:${this.config.ownerStaffId}`;
    return null;
  }

  isKnownGroupConversationId(conversationId: string): boolean {
    return this.knownGroupIds.has(conversationId);
  }

  getConversationWaitError(
    conversationId: string | null,
  ): { code: string; message: string; retryable: true } | null {
    if (conversationId) return null;
    if (this.getDefaultConversationId()) return null;
    return {
      code: this.usesPairing ? 'OWNER_PAIRING_REQUIRED' : 'NO_TARGET_CONVERSATION',
      message: this.usesPairing
        ? 'Waiting for DingTalk Owner /pair DM before outbound delivery'
        : 'Waiting for first DingTalk conversation',
      retryable: true,
    };
  }

  async handleStreamCallback(frame: DingTalkStreamFrame): Promise<void> {
    const topic = trimString(frame.headers?.topic);
    if (topic && topic !== DINGTALK_TOPIC_ROBOT) return;

    const protocolId = trimString(frame.headers?.messageId);
    if (protocolId && this.isDuplicate(`proto:${protocolId}`)) return;

    if (typeof frame.data !== 'string' || !frame.data.trim()) return;
    let payload: DingTalkBotMessagePayload;
    try {
      const parsed = JSON.parse(frame.data);
      if (!isRecord(parsed)) return;
      payload = parsed as DingTalkBotMessagePayload;
    } catch {
      return;
    }

    const msgId = trimString(payload.msgId) || protocolId;
    if (!msgId) return;
    if (payload.msgId && this.isDuplicate(`msg:${msgId}`)) return;

    const conversationId = trimString(payload.conversationId);
    if (!conversationId) return;

    const isGroup = trimString(payload.conversationType) === '2';
    const senderStaffId = trimString(payload.senderStaffId);
    const senderId = senderStaffId || trimString(payload.senderId);
    if (!senderId) return;

    const senderName = trimString(payload.senderNick) || senderId;
    const text = extractDingTalkMessageText(payload);
    if (!text) return;

    this.lastEventAt = this.config.now();

    const sessionWebhook = trimString(payload.sessionWebhook);
    const webhookExpiry =
      typeof payload.sessionWebhookExpiredTime === 'number' && Number.isFinite(payload.sessionWebhookExpiredTime)
        ? payload.sessionWebhookExpiredTime
        : this.config.now() + 15 * 60_000;
    if (sessionWebhook) {
      setBoundedMap(
        this.webhooksByConversation,
        conversationId,
        { url: sessionWebhook, expiresAt: webhookExpiry },
        MAX_KNOWN_CONVERSATIONS,
      );
    }

    if (isGroup) {
      this.knownGroupIds.add(conversationId);
      // Group messages must mention the bot and come from the bound Owner.
      if (payload.isInAtList === false) return;
      if (!this.config.ownerStaffId || !timingSafeEqualStr(senderId, this.config.ownerStaffId)) {
        return;
      }
    } else {
      // Direct message: run single-Owner pairing gate when pairing is enabled.
      if (this.pairingHandler) {
        const pairingReply = this.pairingHandler(senderId, conversationId, text);
        if (pairingReply !== null) {
          if (pairingReply.length > 0) {
            await this.replyPairingMessage(conversationId, senderStaffId || senderId, sessionWebhook, pairingReply);
          }
          return;
        }
      }
      if (this.config.ownerStaffId && !timingSafeEqualStr(senderId, this.config.ownerStaffId)) {
        return;
      }
      this.lastDmConversationId = conversationId;
      if (senderStaffId) {
        setBoundedMap(this.dmStaffByConversation, conversationId, senderStaffId, MAX_KNOWN_CONVERSATIONS);
      }
    }

    const activeCtx = this.ctx;
    if (!activeCtx) return;

    const explicitIssueMatch = EXPLICIT_ISSUE_REF_RE.exec(text);
    const explicitIssueId = explicitIssueMatch ? explicitIssueMatch[1]!.toUpperCase() : null;

    const inbound: ImInboundMessage = {
      channel: this.channel,
      externalMessageId: msgId,
      conversationId,
      senderId,
      senderName,
      text,
      receivedAt: this.config.now(),
      ...(typeof payload.createAt === 'number' && Number.isFinite(payload.createAt) && payload.createAt > 0
        ? { sourceCreatedAt: Math.floor(payload.createAt) }
        : {}),
      ...(explicitIssueId
        ? {
            routeHint: {
              targetActorId: 'root',
              issueId: explicitIssueId,
              readUrgency: 'now',
            },
          }
        : {}),
      ...(this.connectorScope ? { connectorInstanceId: this.connectorScope.instanceId } : {}),
      channelMeta: {
        conversationType: isGroup ? 'group' : 'dm',
        ...(senderStaffId ? { senderStaffId } : {}),
        ...(payload.robotCode ? { robotCode: payload.robotCode } : {}),
      },
    };

    await activeCtx.onInbound(inbound);
  }

  private async replyPairingMessage(
    conversationId: string,
    staffId: string,
    sessionWebhook: string,
    text: string,
  ): Promise<void> {
    try {
      if (sessionWebhook) {
        await this.apiClient.sendSessionWebhook(sessionWebhook, text, { preferPlainText: true });
        return;
      }
      if (staffId) {
        await this.apiClient.sendDirectMessage(staffId, text, { preferPlainText: true });
      }
    } catch (err: unknown) {
      this.config.log?.('warn', 'dingtalk.pairing.reply_failed', {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async deliverChunk(params: {
    readonly conversationId: string;
    readonly chunk: string;
    readonly isGroup: boolean;
    readonly mappedStaff: string;
    readonly cachedWebhook?: { readonly url: string; readonly expiresAt: number };
    readonly preferSessionWebhook: boolean;
  }): Promise<DingTalkSendResponse | null> {
    const { conversationId, chunk, isGroup, mappedStaff, cachedWebhook, preferSessionWebhook } = params;
    const sendViaOpenApi = async (): Promise<DingTalkSendResponse | null> => {
      if (isGroup) return this.apiClient.sendGroupMessage(conversationId, chunk);
      if (mappedStaff) return this.apiClient.sendDirectMessage(mappedStaff, chunk);
      return null;
    };

    if (preferSessionWebhook && cachedWebhook) {
      try {
        return await this.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
      } catch (err: unknown) {
        if (!isGroup && !mappedStaff) throw err;
        this.config.log?.('warn', 'dingtalk.outbound.session_webhook_fallback', {
          conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
        const fallback = await sendViaOpenApi();
        if (fallback) return fallback;
        throw err;
      }
    }

    if (isGroup || mappedStaff) {
      try {
        const res = await sendViaOpenApi();
        if (res) return res;
      } catch (err: unknown) {
        if (!cachedWebhook) throw err;
        this.config.log?.('warn', 'dingtalk.outbound.openapi_fallback_webhook', {
          conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
        return this.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
      }
    }

    if (cachedWebhook) {
      return this.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
    }
    return null;
  }

  async send(message: ImOutboundMessage): Promise<ImDeliveryReceipt> {
    const requestedInstance = message.connectorInstanceId?.trim();
    if (this.connectorScope && requestedInstance && requestedInstance !== this.connectorScope.instanceId) {
      return {
        ok: false,
        channel: this.channel,
        deliveredAt: this.config.now(),
        error: {
          code: 'CONNECTOR_SCOPE_MISMATCH',
          message: 'Outbound message connector scope does not match this instance',
          retryable: false,
        },
      };
    }

    const conversationId = trimString(message.conversationId) || this.getDefaultConversationId() || '';
    if (!conversationId) {
      return {
        ok: false,
        channel: this.channel,
        deliveredAt: this.config.now(),
        error: {
          code: this.usesPairing ? 'OWNER_PAIRING_REQUIRED' : 'NO_TARGET_CONVERSATION',
          message: 'No DingTalk target conversation available',
          retryable: true,
        },
      };
    }

    const chunks = splitDingTalkMarkdown(message.text);
    if (chunks.length === 0) {
      return {
        ok: true,
        channel: this.channel,
        deliveredAt: this.config.now(),
      };
    }

    const isGroup = this.knownGroupIds.has(conversationId);
    const explicitStaff = conversationId.startsWith('staff:') ? conversationId.slice('staff:'.length).trim() : '';
    const mappedStaff = explicitStaff || this.dmStaffByConversation.get(conversationId) || this.config.ownerStaffId || '';
    const cachedWebhook = this.webhooksByConversation.get(conversationId);
    const freshWebhook =
      cachedWebhook && cachedWebhook.expiresAt > this.config.now() + WEBHOOK_EXPIRY_MARGIN_MS
        ? cachedWebhook
        : undefined;
    const preferSessionWebhook = Boolean(trimString(message.replyToExternalId));
    const baseIdempotencyKey = trimString(message.idempotencyKey);

    let lastQueryKey: string | undefined;
    try {
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!;
        const chunkKey = baseIdempotencyKey
          ? chunks.length === 1
            ? baseIdempotencyKey
            : `${baseIdempotencyKey}:p${i + 1}/${chunks.length}`
          : '';
        if (chunkKey && this.hasDeliveredKey(chunkKey)) {
          continue;
        }
        const res = await this.deliverChunk({
          conversationId,
          chunk,
          isGroup,
          mappedStaff,
          cachedWebhook: freshWebhook,
          preferSessionWebhook,
        });
        if (res === null) {
          return {
            ok: false,
            channel: this.channel,
            deliveredAt: this.config.now(),
            error: {
              code: 'NO_TARGET_STAFF_ID',
              message: 'No DingTalk staffId or active sessionWebhook available for direct delivery',
              retryable: true,
            },
          };
        }
        if (res.processQueryKey) lastQueryKey = res.processQueryKey;
        if (chunkKey) {
          this.recordDeliveredKey(chunkKey, this.config.now());
        }
      }

      return {
        ok: true,
        channel: this.channel,
        ...(lastQueryKey ? { externalMessageId: lastQueryKey } : {}),
        deliveredAt: this.config.now(),
      };
    } catch (err: unknown) {
      const apiErr = err instanceof DingTalkApiError ? err : null;
      return {
        ok: false,
        channel: this.channel,
        deliveredAt: this.config.now(),
        error: {
          code: apiErr?.code ?? (apiErr?.httpStatus ? `HTTP_${apiErr.httpStatus}` : 'DINGTALK_SEND_FAILED'),
          message: err instanceof Error ? err.message : String(err),
          retryable: apiErr ? apiErr.retryable : true,
        },
      };
    }
  }
}
