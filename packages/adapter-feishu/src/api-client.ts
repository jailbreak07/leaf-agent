import crypto from 'node:crypto';
import path from 'node:path';
import type { ImAttachment, ImDeliveryReceipt } from '../../gateway/src/index.ts';
import { createFeishuAbortError } from './http-timeout.ts';
import {
  DEFAULT_ACK_REACTION_EMOJI,
  type FeishuApiMessageItem,
  type FeishuReceiveIdType,
  type FeishuImageType,
  type FeishuRequestOptions,
  type FeishuSendOptions,
  type FeishuUploadFileType,
  type ResolvedFeishuConfig,
} from './types.ts';
import type { FeishuTransport, InflightEntry } from './api-client/transport.ts';
import type { FeishuMessages } from './api-client/messages.ts';

export { FeishuMediaValidationError } from './api-media/errors.ts';
export { FeishuApiError } from './http-timeout.ts';

const FILE_EXT_TO_FEISHU_TYPE: Readonly<Record<string, FeishuUploadFileType>> = {
  '.opus': 'opus', '.mp4': 'mp4', '.pdf': 'pdf',
  '.doc': 'doc', '.docx': 'doc', '.xls': 'xls', '.xlsx': 'xls', '.ppt': 'ppt', '.pptx': 'ppt',
};

export function inferFeishuFileType(fileName: string): FeishuUploadFileType {
  const ext = path.extname(fileName).toLowerCase();
  return FILE_EXT_TO_FEISHU_TYPE[ext] ?? 'stream';
}

const MAX_FEISHU_UUID_LEN = 50;
const EMAIL_RECEIVE_ID_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Infer the exact Feishu `receive_id_type` from well-known Feishu ID prefixes (`oc_`, `ou_`, `on_`)
 * and email format so inbound-learned `oc_*` chat IDs never fail with HTTP 400 when
 * `LEAF_FEISHU_RECEIVE_ID_TYPE` is set to a non-`chat_id` value.
 */
export function inferFeishuReceiveIdType(
  receiveId: string,
  fallback: FeishuReceiveIdType = 'chat_id',
): FeishuReceiveIdType {
  const trimmed = receiveId.trim();
  if (trimmed.startsWith('oc_')) return 'chat_id';
  if (trimmed.startsWith('ou_')) return 'open_id';
  if (trimmed.startsWith('on_')) return 'union_id';
  if (EMAIL_RECEIVE_ID_RE.test(trimmed)) return 'email';
  return fallback;
}

/**
 * Formats an idempotency key to satisfy Feishu Open API's 50-char `uuid` limit
 * without silently truncating distinguishing suffixes (`:text`, `:att:<digest>`, `:p2/3`).
 * Keys within 50 ASCII chars/bytes are preserved verbatim; longer keys use a deterministic
 * readable prefix + 24-hex SHA-256 digest of the full key (total <= 50 chars/bytes).
 */
export function formatFeishuIdempotencyUuid(idempotencyKey: string): string {
  if (
    idempotencyKey.length <= MAX_FEISHU_UUID_LEN &&
    Buffer.byteLength(idempotencyKey, 'utf8') <= MAX_FEISHU_UUID_LEN
  ) {
    return idempotencyKey;
  }
  const hash = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24);
  const maxPrefixLen = MAX_FEISHU_UUID_LEN - 1 - hash.length;
  const asciiPrefix = idempotencyKey.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, maxPrefixLen);
  return asciiPrefix ? `${asciiPrefix}:${hash}` : hash;
}

export interface FeishuMessagesPageResponse {
  res: Response;
  data: {
    code?: number;
    msg?: string;
    data?: {
      items?: unknown[];
      has_more?: boolean;
      page_token?: string;
    };
  };
}

const MAX_CACHED_CHAT_MODES = 512;
const MAX_CACHED_USER_OPEN_IDS = 128;

type FeishuBotInfoResult = { openId: string | null; appName: string | null };

// Only constructors are shared. Token and message state belong to each client.
let Transport: typeof FeishuTransport | undefined;
let Messages: typeof FeishuMessages | undefined;

export class FeishuApiClient {
  private readonly config: ResolvedFeishuConfig;
  private activeTransport?: FeishuTransport;
  private activeMessages?: FeishuMessages;
  private cachedBotInfo: FeishuBotInfoResult | null = null;
  private botInfoNegativeUntilMs = 0;
  private inflightBotInfo: InflightEntry<FeishuBotInfoResult> | null = null;
  private readonly cachedChatModes = new Map<string, string>();
  private readonly chatModeNegativeUntilMs = new Map<string, number>();
  private readonly inflightChatModes = new Map<string, InflightEntry<string | null>>();
  private readonly cachedOpenIdsByUserId = new Map<string, string>();
  private readonly userIdNegativeUntilMs = new Map<string, number>();
  private readonly inflightOpenIdsByUserId = new Map<string, InflightEntry<string | null>>();

  constructor(config: ResolvedFeishuConfig) {
    this.config = config;
    if (Transport) this.activeTransport = new Transport(config);
    if (Messages && this.activeTransport) this.activeMessages = new Messages(this.activeTransport);
  }

  private async transport(): Promise<FeishuTransport> {
    Transport ??= (await import('./api-client/transport.ts')).FeishuTransport;
    return this.activeTransport ??= new Transport(this.config);
  }

  private metadata() {
    return Promise.all([import('./api-client/metadata.ts'), this.transport()]);
  }

  private async messages(): Promise<FeishuMessages> {
    Messages ??= (await import('./api-client/messages.ts')).FeishuMessages;
    const transport = this.activeTransport ?? await this.transport();
    return this.activeMessages ??= new Messages(transport);
  }

  async getTenantAccessToken(forceRefresh = false, opts: FeishuRequestOptions = {}): Promise<string> {
    // Once loaded, join or start the shared request before a caller can abort.
    const transport = this.activeTransport ?? await this.transport();
    return transport.getTenantAccessToken(forceRefresh, opts);
  }

  async warmTenantAccessToken(opts: FeishuRequestOptions = {}): Promise<void> {
    const transport = this.activeTransport ?? await this.transport();
    return transport.warmTenantAccessToken(opts);
  }

  private setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
    if (map.size >= maxEntries && !map.has(key)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  /**
   * Lazily fetch and cache the bot's own `open_id` and `app_name` via `GET /bot/v3/info`
   * so group chat mention gating can distinguish `@bot` from colleague `@mentions`.
   */
  async getBotInfo(
    opts: FeishuRequestOptions = {},
  ): Promise<FeishuBotInfoResult> {
    if (opts.signal?.aborted) {
      throw createFeishuAbortError('getBotInfo', opts.signal.reason);
    }
    if (this.cachedBotInfo) return this.cachedBotInfo;
    const now = this.config.now();
    if (this.botInfoNegativeUntilMs > now) {
      return { openId: null, appName: null };
    }
    if (!this.config.appId || !this.config.appSecret) {
      return { openId: null, appName: null };
    }

    const [{ runSingleFlightMetadataGet, METADATA_PERMANENT_NEGATIVE_CACHE_MS, asRecord }, transport] =
      await this.metadata();
    return runSingleFlightMetadataGet<FeishuBotInfoResult>(transport, {
      label: 'getBotInfo',
      logEvent: 'feishu.bot_info.fetch_failed',
      endpoint: '/bot/v3/info',
      opts,
      getInflight: () => this.inflightBotInfo,
      setInflight: (entry) => {
        this.inflightBotInfo = entry;
      },
      parseSuccess: (data) => {
        const nestedData = asRecord(data.data);
        const botObj = asRecord(data.bot) ?? asRecord(nestedData?.bot) ?? nestedData;
        const openId =
          typeof botObj?.open_id === 'string' && botObj.open_id.trim()
            ? botObj.open_id.trim()
            : null;
        const appName =
          typeof botObj?.app_name === 'string' && botObj.app_name.trim()
            ? botObj.app_name.trim()
            : null;
        if (!openId && !appName) return null;
        this.cachedBotInfo = { openId, appName };
        this.botInfoNegativeUntilMs = 0;
        return this.cachedBotInfo;
      },
      onPermanentFailure: () => {
        this.botInfoNegativeUntilMs = this.config.now() + METADATA_PERMANENT_NEGATIVE_CACHE_MS;
        return { openId: null, appName: null };
      },
    });
  }

  /**
   * Lazily fetch and cache a Feishu chat's `chat_mode` (`p2p`, `group`, `topic`, etc.) via
   * `GET /im/v1/chats/:chat_id` so inbound polling (whose message list omits `chat_type`)
   * can classify chats accurately and fail closed when unverified.
   */
  async getChatMode(
    chatId: string,
    opts: FeishuRequestOptions = {},
  ): Promise<string | null> {
    if (opts.signal?.aborted) {
      throw createFeishuAbortError('getChatMode', opts.signal.reason);
    }
    const trimmed = typeof chatId === 'string' ? chatId.trim() : '';
    if (!trimmed) return null;
    const cached = this.cachedChatModes.get(trimmed);
    if (cached !== undefined) return cached;
    const now = this.config.now();
    const negUntil = this.chatModeNegativeUntilMs.get(trimmed) ?? 0;
    if (negUntil > now) {
      return null;
    }
    if (!this.config.appId || !this.config.appSecret) {
      return null;
    }

    const [{ runSingleFlightMetadataGet, METADATA_PERMANENT_NEGATIVE_CACHE_MS, asRecord }, transport] =
      await this.metadata();
    return runSingleFlightMetadataGet<string | null>(transport, {
      label: 'getChatMode',
      logEvent: 'feishu.chat_mode.fetch_failed',
      logContext: { chatId: trimmed },
      endpoint: `/im/v1/chats/${encodeURIComponent(trimmed)}`,
      opts,
      getInflight: () => this.inflightChatModes.get(trimmed) ?? null,
      setInflight: (entry) => {
        if (entry) {
          this.inflightChatModes.set(trimmed, entry);
        } else {
          this.inflightChatModes.delete(trimmed);
        }
      },
      parseSuccess: (data) => {
        const nestedData = asRecord(data.data);
        const rawMode =
          typeof nestedData?.chat_mode === 'string' && nestedData.chat_mode.trim()
            ? nestedData.chat_mode.trim().toLowerCase()
            : null;
        // Note: in /im/v1/chats/:chat_id, `chat_type` is group visibility ('private'|'public'), NOT p2p vs group.
        // Only fall back to `chat_type` if it explicitly carries 'p2p', 'group', or 'topic_group'.
        const rawFallbackType =
          !rawMode && typeof nestedData?.chat_type === 'string' && nestedData.chat_type.trim()
            ? nestedData.chat_type.trim().toLowerCase()
            : null;
        const mode =
          rawMode ??
          (rawFallbackType === 'p2p' || rawFallbackType === 'group' || rawFallbackType === 'topic_group'
            ? rawFallbackType
            : null);
        if (!mode) return null;
        this.setBoundedMapEntry(this.cachedChatModes, trimmed, mode, MAX_CACHED_CHAT_MODES);
        this.chatModeNegativeUntilMs.delete(trimmed);
        return mode;
      },
      onPermanentFailure: () => {
        this.setBoundedMapEntry(
          this.chatModeNegativeUntilMs,
          trimmed,
          this.config.now() + METADATA_PERMANENT_NEGATIVE_CACHE_MS,
          MAX_CACHED_CHAT_MODES,
        );
        return null;
      },
    });
  }

  /**
   * Record a verified `(user_id -> open_id)` mapping learned from signed inbound webhooks
   * so poll-mode Owner verification works without an extra `/contact/v3/users` roundtrip.
   */
  learnOwnerOpenIdForUserId(userId: string, openId: string): void {
    const trimmedUser = typeof userId === 'string' ? userId.trim() : '';
    const trimmedOpen = typeof openId === 'string' ? openId.trim() : '';
    if (!trimmedUser || !/^ou_[A-Za-z0-9_-]+$/.test(trimmedOpen)) return;
    this.setBoundedMapEntry(this.cachedOpenIdsByUserId, trimmedUser, trimmedOpen, MAX_CACHED_USER_OPEN_IDS);
    this.userIdNegativeUntilMs.delete(trimmedUser);
  }

  /**
   * Lazily resolve an employee `user_id` into its Feishu `open_id` (`ou_*`) via
   * `GET /contact/v3/users/:user_id?user_id_type=user_id` when `ownerUserId` is configured
   * without `ownerOpenId` and inbound polling receives `open_id`-only message items.
   */
  async resolveOpenIdByUserId(
    userId: string,
    opts: FeishuRequestOptions = {},
  ): Promise<string | null> {
    if (opts.signal?.aborted) {
      throw createFeishuAbortError('resolveOpenIdByUserId', opts.signal.reason);
    }
    const trimmed = typeof userId === 'string' ? userId.trim() : '';
    if (!trimmed) return null;
    const cached = this.cachedOpenIdsByUserId.get(trimmed);
    if (cached !== undefined) return cached;
    const now = this.config.now();
    const negUntil = this.userIdNegativeUntilMs.get(trimmed) ?? 0;
    if (negUntil > now) {
      return null;
    }
    if (!this.config.appId || !this.config.appSecret) {
      return null;
    }

    const [{ runSingleFlightMetadataGet, METADATA_PERMANENT_NEGATIVE_CACHE_MS, asRecord }, transport] =
      await this.metadata();
    return runSingleFlightMetadataGet<string | null>(transport, {
      label: 'resolveOpenIdByUserId',
      logEvent: 'feishu.owner_open_id.resolve_failed',
      logContext: { userId: trimmed },
      endpoint: `/contact/v3/users/${encodeURIComponent(trimmed)}?user_id_type=user_id`,
      opts,
      getInflight: () => this.inflightOpenIdsByUserId.get(trimmed) ?? null,
      setInflight: (entry) => {
        if (entry) {
          this.inflightOpenIdsByUserId.set(trimmed, entry);
        } else {
          this.inflightOpenIdsByUserId.delete(trimmed);
        }
      },
      parseSuccess: (data) => {
        const nestedData = asRecord(data.data);
        const userObj = asRecord(nestedData?.user) ?? nestedData;
        const openId =
          typeof userObj?.open_id === 'string' && userObj.open_id.trim()
            ? userObj.open_id.trim()
            : '';
        if (!/^ou_[A-Za-z0-9_-]+$/.test(openId)) return null;
        const returnedUserId =
          typeof userObj?.user_id === 'string' && userObj.user_id.trim()
            ? userObj.user_id.trim()
            : '';
        if (returnedUserId && returnedUserId !== trimmed) return null;
        this.setBoundedMapEntry(this.cachedOpenIdsByUserId, trimmed, openId, MAX_CACHED_USER_OPEN_IDS);
        this.userIdNegativeUntilMs.delete(trimmed);
        return openId;
      },
      onPermanentFailure: () => {
        this.setBoundedMapEntry(
          this.userIdNegativeUntilMs,
          trimmed,
          this.config.now() + METADATA_PERMANENT_NEGATIVE_CACHE_MS,
          MAX_CACHED_USER_OPEN_IDS,
        );
        return null;
      },
    });
  }

  /**
   * Download an image or file resource from Feishu Open API
   * `GET /im/v1/messages/{message_id}/resources/{file_key}?type=image|file`
   * and persist it locally under `LEAF_ATTACHMENTS_DIR`.
   */
  async downloadMessageResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    fileName?: string,
    onError?: (detail: string, retryable: boolean) => void,
    opts: { signal?: AbortSignal; backgroundRetry?: boolean } = {},
  ): Promise<ImAttachment | null> {
    const { downloadFeishuMessageResource } = await import('./api-media.ts');
    const { resolveDefaultAttachmentsDir } = await import('./message-parser/attachments.ts');
    return downloadFeishuMessageResource({
      config: this.config,
      getTenantAccessToken: (forceRefresh, reqOpts) => this.getTenantAccessToken(forceRefresh, reqOpts),
      getAttachmentsDir: () => this.config.attachmentsDir || resolveDefaultAttachmentsDir({ dataDir: this.config.dataDir }),
      messageId,
      fileKey,
      type,
      fileName,
      onError,
      signal: opts.signal,
      backgroundRetry: opts.backgroundRetry,
    });
  }

  async fetchMessagesPage(
    chatId: string,
    startTimeSec: number,
    forceRefresh: boolean,
    pageToken?: string,
    opts: FeishuRequestOptions = {},
  ): Promise<FeishuMessagesPageResponse> {
    return (this.activeMessages ?? await this.messages()).fetchMessagesPage(chatId, startTimeSec, forceRefresh, pageToken, opts);
  }

  async uploadImage(
    filePath: string,
    imageType: FeishuImageType = 'message',
    opts: FeishuRequestOptions = {},
  ): Promise<string> {
    return (this.activeMessages ?? await this.messages()).uploadImage(filePath, imageType, opts);
  }

  async uploadFile(
    filePath: string,
    fileType?: FeishuUploadFileType,
    fileName?: string,
    opts: FeishuRequestOptions = {},
  ): Promise<string> {
    return (this.activeMessages ?? await this.messages()).uploadFile(filePath, fileType, fileName, opts);
  }

  async postMessage(
    receiveId: string,
    msgType: 'text' | 'post' | 'interactive' | 'image' | 'file',
    content: string,
    opts: FeishuSendOptions = {},
    onDelivered?: (atMs: number) => void,
  ): Promise<ImDeliveryReceipt> {
    return (this.activeMessages ?? await this.messages()).postMessage(receiveId, msgType, content, opts, onDelivered);
  }

  async getMessageItems(
    messageId: string,
    opts: FeishuRequestOptions = {},
  ): Promise<FeishuApiMessageItem[]> {
    return (this.activeMessages ?? await this.messages()).getMessageItems(messageId, opts);
  }

  async addMessageReaction(
    messageId: string,
    emojiType: string = DEFAULT_ACK_REACTION_EMOJI,
    opts: FeishuRequestOptions = {},
  ): Promise<{ reactionId?: string }> {
    return (this.activeMessages ?? await this.messages()).addMessageReaction(messageId, emojiType, opts);
  }

  async deleteMessageReaction(
    messageId: string,
    reactionId: string,
    opts: FeishuRequestOptions = {},
  ): Promise<void> {
    return (this.activeMessages ?? await this.messages()).deleteMessageReaction(messageId, reactionId, opts);
  }
}
