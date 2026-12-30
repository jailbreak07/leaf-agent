import type { ImAttachment } from '../../../gateway/src/index.ts';
import { FeishuApiClient, FeishuApiError } from '../api-client.ts';
import { createFeishuAbortError, createRequestAbortScope } from '../http-timeout.ts';
import {
  appendInboundAttachmentsToText,
  extractFeishuMergeForwardFromRawContent,
  extractFeishuMessageSummary,
  extractFeishuMessageText,
  extractFeishuResources,
  extractFeishuRoutingText,
  findFeishuMessageItemById,
  formatFeishuMergeForwardSummary,
  formatFeishuQuotedContext,
  needsBotOpenIdResolution,
} from '../message-parser.ts';
import {
  DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  type FeishuBotIdentity,
  type FeishuQuotedContextResult,
  type ResolvedFeishuConfig,
} from '../types.ts';
import { addBoundedSetEntry, type FeishuAdapterState } from './state.ts';

export interface FeishuInboundContentContext {
  readonly config: ResolvedFeishuConfig;
  readonly apiClient: FeishuApiClient;
  readonly state: FeishuAdapterState;
  getLifecycleSignal(): AbortSignal | undefined;
  setLastErrorDetail(detail: string | undefined): void;
  logWarn(event: string, data: Record<string, unknown>): void;
  downloadMessageResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    fileName?: string,
    onError?: (detail: string, retryable: boolean) => void,
    opts?: { signal?: AbortSignal; backgroundRetry?: boolean },
  ): Promise<ImAttachment | null>;
}

export async function downloadFeishuMessageResource(
  ctx: Omit<FeishuInboundContentContext, 'downloadMessageResource'>,
  messageId: string,
  fileKey: string,
  type: 'image' | 'file',
  fileName?: string,
  onError?: (detail: string, retryable: boolean) => void,
  opts?: { signal?: AbortSignal; backgroundRetry?: boolean },
): Promise<ImAttachment | null> {
  const signal = opts?.signal ?? ctx.getLifecycleSignal();
  return ctx.apiClient.downloadMessageResource(
    messageId,
    fileKey,
    type,
    fileName,
    (detail, retryable) => {
      ctx.setLastErrorDetail(detail);
      onError?.(detail, retryable);
    },
    {
      ...(signal ? { signal } : {}),
      ...(opts?.backgroundRetry !== undefined ? { backgroundRetry: opts.backgroundRetry } : {}),
    },
  );
}

export async function resolveFeishuChatType(
  ctx: FeishuInboundContentContext,
  chatId: string,
  opts?: { signal?: AbortSignal },
): Promise<string | null> {
  const trimmed = chatId.trim();
  if (!trimmed) return null;
  if (ctx.state.knownGroupChatIds.has(trimmed)) return 'group';
  if (ctx.state.knownP2pChatIds.has(trimmed)) return 'p2p';
  if (!ctx.config.appId || !ctx.config.appSecret) return null;
  const mode = await ctx.apiClient.getChatMode(trimmed, {
    signal: opts?.signal ?? ctx.getLifecycleSignal(),
  });
  if (mode === 'p2p') {
    if (ctx.state.knownGroupChatIds.has(trimmed)) return 'group';
    addBoundedSetEntry(ctx.state.knownP2pChatIds, trimmed, 512);
    return 'p2p';
  }
  if (mode) {
    ctx.state.recordGroupChatId(trimmed);
    return mode;
  }
  return null;
}

export async function resolveFeishuBotIdentity(
  ctx: FeishuInboundContentContext,
  mentions: unknown,
  messageType: string,
  rawContent: string,
  opts?: { signal?: AbortSignal },
): Promise<FeishuBotIdentity> {
  const base: FeishuBotIdentity = {
    botOpenId: ctx.config.botOpenId,
    appId: ctx.config.appId,
  };
  if (
    ctx.config.appId &&
    ctx.config.appSecret &&
    needsBotOpenIdResolution(mentions, messageType, rawContent, base, ctx.config.ownerOpenId)
  ) {
    const info = await ctx.apiClient.getBotInfo({
      signal: opts?.signal ?? ctx.getLifecycleSignal(),
    });
    return {
      botOpenId: info.openId ?? ctx.config.botOpenId,
      appId: ctx.config.appId,
      botName: info.appName,
    };
  }
  return base;
}

export async function buildFeishuInboundContent(
  ctx: FeishuInboundContentContext,
  messageId: string,
  messageType: string,
  rawContent: string,
  mentions: unknown,
  botIdentity?: FeishuBotIdentity,
  opts?: { signal?: AbortSignal; allowRetryableThrow?: boolean; backgroundRetry?: boolean },
): Promise<{ text: string; routingText: string; attachments: ImAttachment[] }> {
  const signal = opts?.signal ?? ctx.getLifecycleSignal();
  const inlineImages = new Map<string, ImAttachment>();
  const trailing: ImAttachment[] = [];
  const attachments: ImAttachment[] = [];
  const failedNotices: string[] = [];
  const effectiveBotIdentity = botIdentity ?? {
    botOpenId: ctx.config.botOpenId,
    appId: ctx.config.appId,
  };

  if (messageType === 'merge_forward') {
    let expanded = extractFeishuMergeForwardFromRawContent(rawContent, effectiveBotIdentity);
    if (!expanded && ctx.config.appId && ctx.config.appSecret) {
      const timeoutMs = Math.min(
        ctx.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
      );
      try {
        const items = await ctx.apiClient.getMessageItems(messageId, {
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
        ctx.logWarn('feishu.inbound_merge_forward.fetch_failed', {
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
    const downloaded = await ctx.downloadMessageResource(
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
      ctx.logWarn('feishu.inbound_attachment.download_failed', {
        messageId,
        retryable,
        fileKey: ref.fileKey,
        type: ref.type,
        ...(ref.fileName ? { fileName: ref.fileName } : {}),
        ...(downloadErr ? { error: downloadErr } : {}),
      });
      if (retryable && opts?.allowRetryableThrow !== false) {
        throw new FeishuApiError('FEISHU_RESOURCE_UNAVAILABLE', downloadErr ?? 'Feishu resource unavailable', {
          retryable,
        });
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

export async function resolveFeishuQuotedContext(
  ctx: FeishuInboundContentContext,
  parentMessageId: string,
  botIdentity?: FeishuBotIdentity,
  opts?: { signal?: AbortSignal },
): Promise<FeishuQuotedContextResult | null> {
  const trimmedId = parentMessageId.trim();
  if (!trimmedId || !ctx.config.appId || !ctx.config.appSecret) return null;
  const signal = opts?.signal ?? ctx.getLifecycleSignal();
  if (signal?.aborted) {
    throw createFeishuAbortError('resolveQuotedContext', signal.reason);
  }
  const timeoutMs = Math.min(
    ctx.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
  );
  let items;
  try {
    items = await ctx.apiClient.getMessageItems(trimmedId, {
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted || (err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED')) {
      throw err;
    }
    ctx.logWarn('feishu.inbound_quote.fetch_failed', {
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
    botOpenId: ctx.config.botOpenId,
    appId: ctx.config.appId,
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
          ctx.config.resourceDownloadTimeoutMs ?? DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
          DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
        ),
        signal,
      });
      try {
        let downloadErr: string | undefined;
        const downloaded = await ctx.apiClient.downloadMessageResource(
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
          ctx.logWarn('feishu.inbound_quote.resource_download_failed', {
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
        ctx.logWarn('feishu.inbound_quote.resource_download_failed', {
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
