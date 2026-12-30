import type { ImDeliveryReceipt } from '../../../gateway/src/index.ts';
import { parseRetryAfterMs } from '../api-media.ts';
import {
  FeishuApiError, createFeishuAbortError, isFeishuInvalidTokenResponse, isFeishuRateLimitCode,
  resolvePositiveTimeoutMs,
} from '../http-timeout.ts';
import {
  DEFAULT_ACK_REACTION_EMOJI, DEFAULT_REACTION_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS,
  type FeishuImageType, type FeishuUploadFileType,
  type FeishuApiMessageItem, type FeishuRequestOptions, type FeishuSendOptions,
} from '../types.ts';
import {
  formatFeishuIdempotencyUuid, inferFeishuReceiveIdType, type FeishuMessagesPageResponse,
} from '../api-client.ts';
import { asRecord, type FeishuTransport } from './transport.ts';
import { uploadFeishuFile, uploadFeishuImage } from '../api-media/upload.ts';

const REPLY_TARGET_UNAVAILABLE_CODES = new Set<number>([230011, 230001, 230013]);

function parseApiResponse<T>(res: Response, json: { parsedOk: boolean; value: unknown }) {
  const raw = json.value;
  const parsedOk = json.parsedOk && asRecord(raw) !== null;
  const data = (parsedOk ? raw : {}) as { code?: number; msg?: string; data?: T };
  return { res, data, parsedOk };
}

export class FeishuMessages {
  private readonly transport: FeishuTransport;

  constructor(transport: FeishuTransport) {
    this.transport = transport;
  }

  async fetchMessagesPage(
    chatId: string,
    startTimeSec: number,
    forceRefresh: boolean,
    pageToken?: string,
    opts: FeishuRequestOptions = {},
  ): Promise<FeishuMessagesPageResponse> {
    const containerType = inferFeishuReceiveIdType(chatId, this.transport.config.defaultReceiveIdType);
    if (containerType !== 'chat_id') {
      throw new FeishuApiError(
        'FEISHU_INVALID_POLL_CONTAINER_ID',
        `Feishu GET /im/v1/messages (container_id_type=chat) requires a chat_id (oc_*), got receive_id_type=${containerType}`,
        { retryable: false },
      );
    }
    const timeoutMs = resolvePositiveTimeoutMs(
      opts.timeoutMs,
      this.transport.config.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const params = new URLSearchParams({
      container_id_type: 'chat',
      container_id: chatId,
      sort_type: 'ByCreateTimeAsc',
      page_size: '20',
      start_time: String(startTimeSec),
    });
    if (pageToken) params.set('page_token', pageToken);
    const { res, json } = await this.transport.fetchScopedJson({
      label: 'fetchMessagesPage',
      method: 'GET',
      url: `${this.transport.config.apiBase}/im/v1/messages?${params.toString()}`,
      forceRefresh,
      timeoutMs,
      signal: opts.signal,
    });
    const parsedObj = json.parsedOk ? asRecord(json.value) : null;
    const data: FeishuMessagesPageResponse['data'] = parsedObj
      ? (parsedObj as FeishuMessagesPageResponse['data'])
      : {
          code: -1,
          msg: json.parsedOk
            ? `Feishu fetchMessagesPage returned non-object JSON (HTTP ${res.status})`
            : `Feishu fetchMessagesPage returned non-JSON response (HTTP ${res.status})`,
        };
    return { res, data };
  }

  async uploadImage(
    filePath: string,
    imageType: FeishuImageType = 'message',
    opts: FeishuRequestOptions = {},
  ): Promise<string> {
    return uploadFeishuImage(
      this.transport.config,
      (forceRefresh, reqOpts) => this.transport.getTenantAccessToken(forceRefresh, reqOpts),
      filePath,
      imageType,
      opts,
    );
  }

  async uploadFile(
    filePath: string,
    fileType?: FeishuUploadFileType,
    fileName?: string,
    opts: FeishuRequestOptions = {},
  ): Promise<string> {
    return uploadFeishuFile(
      this.transport.config,
      (forceRefresh, reqOpts) => this.transport.getTenantAccessToken(forceRefresh, reqOpts),
      filePath,
      fileType,
      fileName,
      opts,
    );
  }

  async postMessage(
    receiveId: string,
    msgType: 'text' | 'post' | 'interactive' | 'image' | 'file',
    content: string,
    opts: FeishuSendOptions = {},
    onDelivered?: (atMs: number) => void,
  ): Promise<ImDeliveryReceipt> {
    const timeoutMs = resolvePositiveTimeoutMs(
      opts.timeoutMs,
      this.transport.config.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const isReply = Boolean(opts.replyToExternalId);
    const trimmedReceiveId = receiveId.trim();
    const effectiveReceiveIdType =
      opts.receiveIdType ?? inferFeishuReceiveIdType(receiveId, this.transport.config.defaultReceiveIdType);
    const directUrl = `${this.transport.config.apiBase}/im/v1/messages?receive_id_type=${encodeURIComponent(effectiveReceiveIdType)}`;
    const url = isReply
      ? `${this.transport.config.apiBase}/im/v1/messages/${encodeURIComponent(opts.replyToExternalId!)}/reply`
      : directUrl;
    const feishuUuid = opts.idempotencyKey
      ? formatFeishuIdempotencyUuid(opts.idempotencyKey)
      : undefined;
    const payload = {
      ...(!isReply ? { receive_id: receiveId } : {}),
      msg_type: msgType,
      content,
      ...(feishuUuid ? { uuid: feishuUuid } : {}),
    };
    const attemptSend = async (
      targetUrl: string,
      targetBody: Record<string, unknown>,
      forceRefresh: boolean,
    ) => {
      const { res, json } = await this.transport.fetchScopedJson({
        label: 'postMessage',
        method: 'POST',
        url: targetUrl,
        body: targetBody,
        forceRefresh,
        timeoutMs,
        signal: opts.signal,
      });
      return parseApiResponse<{ message_id?: string }>(res, json);
    };

    try {
      let { res, data, parsedOk } = await attemptSend(url, payload, false);
      // Retry once with fresh token on token expiry / invalidation
      if (isFeishuInvalidTokenResponse(res.status, data.code)) {
        ({ res, data, parsedOk } = await attemptSend(url, payload, true));
      }

      // E2E-04: If replying to an original message that was recalled/deleted (`230011`, `230001`, `230013`),
      // fall back once to sending directly to the conversation `receiveId` so the reply is not dead-lettered.
      if (
        isReply &&
        trimmedReceiveId &&
        parsedOk &&
        typeof data.code === 'number' &&
        REPLY_TARGET_UNAVAILABLE_CODES.has(data.code)
      ) {
        this.transport.logWarn('feishu.post_message.reply_target_unavailable_fallback', {
          replyToExternalId: opts.replyToExternalId,
          receiveId: trimmedReceiveId,
          feishuCode: data.code,
          httpStatus: res.status,
        });
        const fallbackUuid = opts.idempotencyKey
          ? formatFeishuIdempotencyUuid(`${opts.idempotencyKey}:direct_fb`)
          : undefined;
        const directPayload: Record<string, unknown> = {
          receive_id: receiveId,
          msg_type: msgType,
          content,
          ...(fallbackUuid ? { uuid: fallbackUuid } : {}),
        };
        ({ res, data, parsedOk } = await attemptSend(directUrl, directPayload, false));
        if (isFeishuInvalidTokenResponse(res.status, data.code)) {
          ({ res, data, parsedOk } = await attemptSend(directUrl, directPayload, true));
        }
      }

      const messageId =
        typeof data.data?.message_id === 'string' && data.data.message_id.trim()
          ? data.data.message_id.trim()
          : undefined;
      if (!res.ok || !parsedOk || data.code !== 0 || !messageId) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        const isMalformedSuccess =
          res.ok && (!parsedOk || data.code === undefined || (data.code === 0 && !messageId));
        const errCode = !parsedOk
          ? 'FEISHU_INVALID_JSON'
          : data.code === undefined
            ? 'FEISHU_MISSING_CODE'
            : data.code === 0 && !messageId
              ? 'FEISHU_MISSING_MESSAGE_ID'
              : `FEISHU_${data.code ?? res.status}`;
        const errMsg =
          data.msg ??
          (!parsedOk
            ? `Feishu API returned non-JSON response (HTTP ${res.status})`
            : data.code === undefined
              ? `Feishu API response missing code (HTTP ${res.status})`
              : data.code === 0 && !messageId
                ? `Feishu API response missing message_id (HTTP ${res.status})`
                : `Feishu API HTTP ${res.status}`);
        const errorObj: ImDeliveryReceipt['error'] = {
          code: errCode,
          message: errMsg,
          retryable:
            res.status >= 500 ||
            res.status === 408 ||
            res.status === 429 ||
            isFeishuRateLimitCode(data.code) ||
            isMalformedSuccess,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        };
        return {
          ok: false,
          channel: 'feishu',
          deliveredAt: this.transport.config.now(),
          error: errorObj,
        };
      }

      const deliveredAt = this.transport.config.now();
      onDelivered?.(deliveredAt);
      return {
        ok: true,
        channel: 'feishu',
        externalMessageId: messageId,
        deliveredAt,
      };
    } catch (err) {
      const isTimeout = err instanceof FeishuApiError && err.code === 'FEISHU_TIMEOUT';
      const isAborted = err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED';
      return {
        ok: false,
        channel: 'feishu',
        deliveredAt: this.transport.config.now(),
        error: {
          code: isTimeout ? 'FEISHU_TIMEOUT' : isAborted ? 'FEISHU_ABORTED' : 'FEISHU_NETWORK_ERROR',
          message: err instanceof Error ? err.message : String(err),
          retryable: !isAborted,
        },
      };
    }
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    endpoint: string,
    body: Record<string, unknown> | undefined,
    label: string,
    opts: FeishuRequestOptions = {},
  ): Promise<T | undefined> {
    const timeoutMs = resolvePositiveTimeoutMs(
      opts.timeoutMs,
      this.transport.config.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const attempt = async (forceRefresh: boolean) => {
      try {
        const { res, json } = await this.transport.fetchScopedJson({
          label,
          method,
          url: `${this.transport.config.apiBase}${endpoint}`,
          body,
          forceRefresh,
          timeoutMs,
          signal: opts.signal,
        });
        return parseApiResponse<T>(res, json);
      } catch (err) {
        if (err instanceof FeishuApiError) throw err;
        throw new FeishuApiError(
          'FEISHU_NETWORK_ERROR',
          `Feishu ${label} failed: ${err instanceof Error ? err.message : String(err)}`,
          { retryable: true },
        );
      }
    };

    let { res, data, parsedOk } = await attempt(false);
    if (isFeishuInvalidTokenResponse(res.status, data.code)) {
      ({ res, data, parsedOk } = await attempt(true));
    }
    if (!res.ok || !parsedOk || data.code !== 0) {
      const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
      const isMalformedSuccess = res.ok && (!parsedOk || data.code === undefined);
      const errCode = !parsedOk
        ? 'FEISHU_INVALID_JSON'
        : data.code === undefined
          ? 'FEISHU_MISSING_CODE'
          : `FEISHU_${data.code ?? res.status}`;
      throw new FeishuApiError(
        errCode,
        data.msg ??
          (!parsedOk
            ? `Feishu ${label} returned non-JSON response (http=${res.status})`
            : `Feishu ${label} failed (http=${res.status}, code=${String(data.code)})`),
        {
          httpStatus: res.status,
          ...(data.code !== undefined ? { feishuCode: data.code } : {}),
          retryable:
            res.status >= 500 ||
            res.status === 408 ||
            res.status === 429 ||
            isFeishuRateLimitCode(data.code) ||
            isMalformedSuccess,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        },
      );
    }
    return data.data;
  }

  /**
   * Fetch a message (and, for `merge_forward` messages, its child messages) via
   * `GET /im/v1/messages/:message_id`.
   */
  async getMessageItems(
    messageId: string,
    opts: FeishuRequestOptions = {},
  ): Promise<FeishuApiMessageItem[]> {
    if (opts.signal?.aborted) {
      throw createFeishuAbortError('getMessageItems', opts.signal.reason);
    }
    const trimmedId = typeof messageId === 'string' ? messageId.trim() : '';
    if (!trimmedId || !this.transport.config.appId || !this.transport.config.appSecret) {
      return [];
    }
    const data = await this.requestJson<{ items?: unknown[] } & Record<string, unknown>>(
      'GET',
      `/im/v1/messages/${encodeURIComponent(trimmedId)}`,
      undefined,
      'getMessageItems',
      opts,
    );
    if (!data) return [];
    if (Array.isArray(data.items)) {
      return data.items
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => item !== null) as FeishuApiMessageItem[];
    }
    if (
      typeof data.msg_type === 'string' ||
      typeof data.message_type === 'string' ||
      asRecord(data.body) !== null ||
      typeof data.content === 'string'
    ) {
      return [data as FeishuApiMessageItem];
    }
    return [];
  }

  async addMessageReaction(
    messageId: string,
    emojiType: string = DEFAULT_ACK_REACTION_EMOJI,
    opts: FeishuRequestOptions = {},
  ): Promise<{ reactionId?: string }> {
    const trimmedId = typeof messageId === 'string' ? messageId.trim() : '';
    const trimmedEmoji = typeof emojiType === 'string' ? emojiType.trim() : '';
    if (!trimmedId || !trimmedEmoji) {
      throw new FeishuApiError(
        'FEISHU_INVALID_ARGUMENT',
        'addMessageReaction requires non-empty messageId and emojiType',
      );
    }
    const timeoutMs = opts.timeoutMs ?? this.transport.config.ackReactionTimeoutMs ?? DEFAULT_REACTION_TIMEOUT_MS;
    const data = await this.requestJson<{ reaction_id?: string }>(
      'POST',
      `/im/v1/messages/${encodeURIComponent(trimmedId)}/reactions`,
      { reaction_type: { emoji_type: trimmedEmoji } },
      'addMessageReaction',
      { timeoutMs, signal: opts.signal },
    );
    return data?.reaction_id ? { reactionId: data.reaction_id } : {};
  }

  async deleteMessageReaction(
    messageId: string,
    reactionId: string,
    opts: FeishuRequestOptions = {},
  ): Promise<void> {
    const trimmedId = typeof messageId === 'string' ? messageId.trim() : '';
    const trimmedReactionId = typeof reactionId === 'string' ? reactionId.trim() : '';
    if (!trimmedId || !trimmedReactionId) {
      throw new FeishuApiError(
        'FEISHU_INVALID_ARGUMENT',
        'deleteMessageReaction requires non-empty messageId and reactionId',
      );
    }
    const timeoutMs = opts.timeoutMs ?? this.transport.config.ackReactionTimeoutMs ?? DEFAULT_REACTION_TIMEOUT_MS;
    await this.requestJson<unknown>(
      'DELETE',
      `/im/v1/messages/${encodeURIComponent(trimmedId)}/reactions/${encodeURIComponent(trimmedReactionId)}`,
      undefined,
      'deleteMessageReaction',
      { timeoutMs, signal: opts.signal },
    );
  }
}
