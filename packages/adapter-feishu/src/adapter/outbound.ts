import { createHash } from 'node:crypto';
import path from 'node:path';
import type {
  ImAttachment,
  ImDeliveryReceipt,
  ImOutboundMessage,
  ImStateStore,
} from '../../../gateway/src/index.ts';
import {
  type FeishuApiClient,
  FeishuApiError,
  FeishuMediaValidationError,
} from '../api-client.ts';
import type { FeishuFirstReplyLatencyTracker } from '../latency-tracker.ts';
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
} from '../markdown.ts';
import {
  extractAndStripEmbeddedLocalMedia,
  isImageFilePath,
} from '../message-parser/local-media.ts';
import type {
  FeishuInteractiveCard,
  FeishuRequestOptions,
  FeishuSendOptions,
  FeishuUploadFileType,
  ResolvedFeishuConfig,
} from '../types.ts';
import type { FeishuAdapterState } from './state.ts';

export interface FeishuOutboundContext {
  readonly channel: 'feishu';
  readonly config: ResolvedFeishuConfig;
  readonly apiClient: FeishuApiClient;
  readonly state: FeishuAdapterState;
  readonly latencyTracker: FeishuFirstReplyLatencyTracker;
  setLastEventAt(atMs: number): void;
  markConversationActive(atMs?: number): void;
  getConversationWaitError(conversationId: string | null): {
    code: string;
    message: string;
    retryable: true;
  } | null;
  logWarn(event: string, data: Record<string, unknown>): void;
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

function isRasterImageAttachment(att: ImAttachment): boolean {
  const wantsImage = att.kind === 'image' || att.type === 'image';
  if (!wantsImage) return false;
  if (att.fileKey || !att.localPath) return true;
  const ext = path.extname(att.localPath);
  return ext.length === 0 || isImageFilePath(att.localPath);
}

function mediaError(channel: 'feishu', err: unknown): ImDeliveryReceipt {
  const known = err instanceof FeishuMediaValidationError || err instanceof FeishuApiError;
  return {
    ok: false,
    channel,
    deliveredAt: Date.now(),
    error: {
      code: known ? err.code : 'FEISHU_MEDIA_UPLOAD_ERROR',
      message: err instanceof Error ? err.message : String(err),
      retryable: err instanceof FeishuApiError ? err.retryable : !known,
      ...(err instanceof FeishuApiError && err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
    },
  };
}

function extractUploadOpts(opts: FeishuSendOptions): FeishuRequestOptions | undefined {
  return opts.timeoutMs !== undefined || opts.signal !== undefined
    ? { timeoutMs: opts.timeoutMs, signal: opts.signal }
    : undefined;
}

export async function postFeishuMessage(
  ctx: FeishuOutboundContext,
  receiveId: string,
  msgType: 'text' | 'post' | 'interactive' | 'image' | 'file',
  content: string,
  opts: FeishuSendOptions = {},
): Promise<ImDeliveryReceipt> {
  const sendStartedAtMs = ctx.config.now();
  const receipt = await ctx.apiClient.postMessage(receiveId, msgType, content, opts, (atMs) => {
    ctx.setLastEventAt(atMs);
  });
  if (receipt.ok && receipt.externalMessageId && opts.issueId) {
    ctx.state.recordMessageIssue(receipt.externalMessageId, opts.issueId);
  }
  if (
    receipt.ok &&
    receipt.externalMessageId &&
    typeof opts.inboxSeq === 'number' &&
    Number.isSafeInteger(opts.inboxSeq) &&
    opts.inboxSeq > 0
  ) {
    ctx.state.recordMessageInboxSeq(receipt.externalMessageId, opts.inboxSeq);
  }
  if (receipt.ok && !opts.isBackgroundNotification) {
    const deliveredAtMs = ctx.config.now();
    ctx.markConversationActive(deliveredAtMs);
    const sample = ctx.latencyTracker.recordOutboundDelivered({
      conversationId: receiveId,
      replyToExternalId: opts.replyToExternalId,
      outboundExternalMessageId: receipt.externalMessageId ?? null,
      sendStartedAtMs,
      deliveredAtMs,
      isBackgroundNotification: opts.isBackgroundNotification,
    });
    if (sample) {
      ctx.config.log?.('info', 'feishu.first_reply.latency', sample as unknown as Record<string, unknown>);
    }
  }
  return receipt;
}

export async function sendFeishuImage(
  ctx: FeishuOutboundContext,
  receiveId: string,
  src: { filePath?: string; imageKey?: string },
  opts: FeishuSendOptions = {},
): Promise<ImDeliveryReceipt> {
  try {
    const key =
      src.imageKey?.trim() ||
      (src.filePath ? await ctx.apiClient.uploadImage(src.filePath, 'message', extractUploadOpts(opts)) : '');
    if (!key) throw new FeishuMediaValidationError('FEISHU_MEDIA_INVALID', 'Missing image source');
    return postFeishuMessage(ctx, receiveId, 'image', JSON.stringify({ image_key: key }), opts);
  } catch (err) {
    return mediaError(ctx.channel, err);
  }
}

export async function sendFeishuFile(
  ctx: FeishuOutboundContext,
  receiveId: string,
  src: { filePath?: string; fileKey?: string; fileType?: FeishuUploadFileType; fileName?: string },
  opts: FeishuSendOptions = {},
): Promise<ImDeliveryReceipt> {
  try {
    const key =
      src.fileKey?.trim() ||
      (src.filePath
        ? await ctx.apiClient.uploadFile(src.filePath, src.fileType, src.fileName, extractUploadOpts(opts))
        : '');
    if (!key) throw new FeishuMediaValidationError('FEISHU_MEDIA_INVALID', 'Missing file source');
    return postFeishuMessage(ctx, receiveId, 'file', JSON.stringify({ file_key: key }), opts);
  } catch (err) {
    return mediaError(ctx.channel, err);
  }
}

export async function sendFeishuText(
  ctx: FeishuOutboundContext,
  receiveId: string,
  text: string,
  opts: FeishuSendOptions = {},
): Promise<ImDeliveryReceipt> {
  return postFeishuMessage(ctx, receiveId, 'text', JSON.stringify({ text }), opts);
}

export interface FeishuMarkdownSendTarget {
  readonly channel?: 'feishu';
  readonly config?: Partial<Pick<ResolvedFeishuConfig, 'consoleBaseUrl' | 'now'>>;
  readonly stateStore?: ImStateStore | null;
  postMessage(
    receiveId: string,
    msgType: 'text' | 'post' | 'interactive' | 'image' | 'file',
    content: string,
    opts?: FeishuSendOptions,
  ): Promise<ImDeliveryReceipt>;
}

export async function sendFeishuMarkdown(
  target: FeishuMarkdownSendTarget,
  receiveId: string,
  markdown: string,
  opts: FeishuSendOptions = {},
): Promise<ImDeliveryReceipt> {
  const channel = target.channel ?? 'feishu';
  const now = () => (typeof target.config?.now === 'function' ? target.config.now() : Date.now());
  const linkified = linkifyFeishuIssueRefs(literalTildes(markdown), target.config?.consoleBaseUrl);
  if (hasGfmPipeTable(linkified)) {
    const cardV2Json = buildFeishuMarkdownCardV2Content(linkified);
    if (Buffer.byteLength(cardV2Json, 'utf8') <= FEISHU_CARD_V2_TABLE_MAX_BYTES) {
      return target.postMessage(receiveId, 'interactive', cardV2Json, opts);
    }
    const cardChunks = splitFeishuCardV2Markdown(linkified, FEISHU_CARD_V2_TABLE_MAX_BYTES);
    if (cardChunks.length === 1) {
      return target.postMessage(receiveId, 'interactive', buildFeishuMarkdownCardV2Content(cardChunks[0]!), opts);
    }
    let lastCardReceipt: ImDeliveryReceipt | null = null;
    for (let i = 0; i < cardChunks.length; i += 1) {
      const chunkKey = opts.idempotencyKey ? `${opts.idempotencyKey}:p${i + 1}/${cardChunks.length}` : undefined;
      if (chunkKey && target.stateStore?.hasDeliveryKey(channel, chunkKey)) {
        lastCardReceipt = { ok: true, channel, deliveredAt: now() };
        continue;
      }
      const receipt = await target.postMessage(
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
        target.stateStore?.recordDeliveryKey(channel, chunkKey, receipt.deliveredAt);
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
  if (chunks.length === 1) return target.postMessage(receiveId, 'post', toPost(chunks[0]!), opts);

  let lastReceipt: ImDeliveryReceipt | null = null;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunkKey = opts.idempotencyKey ? `${opts.idempotencyKey}:p${i + 1}/${chunks.length}` : undefined;
    if (chunkKey && target.stateStore?.hasDeliveryKey(channel, chunkKey)) {
      lastReceipt = { ok: true, channel, deliveredAt: now() };
      continue;
    }
    const receipt = await target.postMessage(receiveId, 'post', toPost(chunks[i]!), {
      ...opts,
      idempotencyKey: chunkKey,
      isBackgroundNotification: Boolean(opts.isBackgroundNotification) || i > 0,
    });
    if (!receipt.ok) return receipt;
    if (chunkKey) {
      target.stateStore?.recordDeliveryKey(channel, chunkKey, receipt.deliveredAt);
    }
    lastReceipt = receipt;
  }
  return lastReceipt!;
}

export async function sendFeishuCard(
  ctx: FeishuOutboundContext,
  receiveId: string,
  card: FeishuInteractiveCard,
  opts: FeishuSendOptions = {},
): Promise<ImDeliveryReceipt> {
  const { json } = enforceFeishuCardByteLimit(card, FEISHU_CARD_MAX_BYTES);
  return postFeishuMessage(ctx, receiveId, 'interactive', json, opts);
}

export async function sendFeishuOutboundMessage(
  ctx: FeishuOutboundContext,
  message: ImOutboundMessage,
): Promise<ImDeliveryReceipt> {
  const outboundInboxSeq =
    typeof message.inboxSeq === 'number' && Number.isSafeInteger(message.inboxSeq) && message.inboxSeq > 0
      ? message.inboxSeq
      : undefined;
  return ctx.state.withInFlightInboxSeqDelivery(outboundInboxSeq, async () => {
    if (outboundInboxSeq !== undefined && ctx.state.hasDeliveredInboxSeq(outboundInboxSeq)) {
      return { ok: true, channel: ctx.channel, deliveredAt: ctx.config.now() };
    }
    let receiveId = message.conversationId || ctx.state.lastConversationId || ctx.config.defaultChatId;
    const waiting = ctx.getConversationWaitError(receiveId);
    if (waiting) return { ok: false, channel: ctx.channel, deliveredAt: ctx.config.now(), error: waiting };
    try {
      if (
        receiveId &&
        !message.replyToExternalId &&
        ctx.state.knownGroupChatIds.has(receiveId) &&
        receiveId !== ctx.config.defaultChatId
      ) {
        const privateFallback =
          (ctx.state.lastConversationId && !ctx.state.knownGroupChatIds.has(ctx.state.lastConversationId)
            ? ctx.state.lastConversationId
            : null) ??
          (ctx.config.defaultChatId && !ctx.state.knownGroupChatIds.has(ctx.config.defaultChatId)
            ? ctx.config.defaultChatId
            : null);
        if (privateFallback) {
          ctx.logWarn('feishu.outbound.group_hijack_prevented', {
            blockedGroupChatId: receiveId,
            redirectedTo: privateFallback,
          });
          receiveId = privateFallback;
        } else if (message.idempotencyKey?.startsWith('outbound:user:')) {
          ctx.logWarn('feishu.outbound.group_hijack_blocked', {
            blockedGroupChatId: receiveId,
          });
          return {
            ok: false,
            channel: ctx.channel,
            deliveredAt: ctx.config.now(),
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
          channel: ctx.channel,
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
      const uploadRoots = ctx.config.uploadRoots;
      const attachments: ImAttachment[] = [...(message.attachments ?? [])];
      const seen = new Set(attachments.map((a) => a.localPath).filter(Boolean));
      const embeddedLocalPaths = new Set<string>();
      const preExistingImageCount = attachments.filter(isRasterImageAttachment).length;
      const {
        attachments: embeddedAttachments,
        cleanedText,
        extractedMetaByLocalPath,
      } = extractAndStripEmbeddedLocalMedia(message.text, {
        uploadRoots,
        consoleBaseUrl: ctx.config.consoleBaseUrl,
        imageAnchorStartIndex: preExistingImageCount + 1,
      });
      for (const emb of embeddedAttachments) {
        if (emb.localPath && !seen.has(emb.localPath)) {
          seen.add(emb.localPath);
          embeddedLocalPaths.add(emb.localPath);
          attachments.push(emb);
        }
      }

      const sendPart = async (key: string | undefined, fn: () => Promise<ImDeliveryReceipt>) => {
        if (key && ctx.state.stateStore?.hasDeliveryKey(ctx.channel, key)) {
          return { ok: true, channel: ctx.channel, deliveredAt: Date.now() } as ImDeliveryReceipt;
        }
        const receipt = await fn();
        if (receipt.ok && key) ctx.state.stateStore?.recordDeliveryKey(ctx.channel, key, receipt.deliveredAt);
        return receipt;
      };

      const markdownTarget: FeishuMarkdownSendTarget = {
        channel: ctx.channel,
        config: ctx.config,
        stateStore: ctx.state.stateStore,
        postMessage: (id, msgType, content, o) => postFeishuMessage(ctx, id, msgType, content, o),
      };
      const primaryAlreadyDelivered =
        outboundInboxSeq !== undefined && ctx.state.hasPrimaryPartDeliveredInboxSeq(outboundInboxSeq);
      let sentPrimaryPart = primaryAlreadyDelivered;
      let lastReceipt: ImDeliveryReceipt | null = null;
      if (!primaryAlreadyDelivered && (cleanedText.trim().length > 0 || attachments.length === 0)) {
        const textKey = baseKey && attachments.length > 0 ? `${baseKey}:text` : baseKey;
        lastReceipt = await sendPart(textKey, () =>
          sendFeishuMarkdown(markdownTarget, targetReceiveId, cleanedText, {
            replyToExternalId: message.replyToExternalId,
            idempotencyKey: textKey,
            ...(outboundIssueId ? { issueId: outboundIssueId } : {}),
            ...(outboundInboxSeq !== undefined ? { inboxSeq: outboundInboxSeq } : {}),
          }),
        );
        if (!lastReceipt.ok) return lastReceipt;
        sentPrimaryPart = true;
        if (outboundInboxSeq !== undefined && attachments.length > 0) {
          ctx.state.markInboxSeqDelivered(outboundInboxSeq, lastReceipt.deliveredAt, { confirmInStore: false });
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
            return sendFeishuFile(
              ctx,
              targetReceiveId,
              { filePath: att.localPath, fileKey: att.fileKey, fileName: att.name },
              sendOpts,
            );
          }
          const imgReceipt = await sendFeishuImage(
            ctx,
            targetReceiveId,
            { filePath: att.localPath, imageKey: att.fileKey },
            sendOpts,
          );
          if (
            !imgReceipt.ok &&
            imgReceipt.error?.code === 'FEISHU_MEDIA_INVALID_IMAGE' &&
            att.localPath &&
            !att.fileKey
          ) {
            return sendFeishuFile(ctx, targetReceiveId, { filePath: att.localPath, fileName: att.name }, sendOpts);
          }
          return imgReceipt;
        });
        if (lastReceipt.ok) continue;
        // Keep the row pending (including Retry-After) until recoverable parts have been sent.
        if (lastReceipt.error?.retryable !== false) return lastReceipt;
        if (lastReceipt.error.code.startsWith('FEISHU_MEDIA_')) {
          ctx.logWarn('feishu.outbound.attachment_failed', {
            code: lastReceipt.error.code,
            message: lastReceipt.error.message,
            attachmentIndex: i,
            ...(att.name ? { fileName: att.name } : {}),
            sentPrimaryPart,
          });
          // If an embedded attachment token was stripped from prose and permanently failed
          // (e.g. >30MB `FEISHU_MEDIA_TOO_LARGE`), emit a brief fallback notice (with Console URL
          // when available) so text + attachment never both vanish silently.
          if (att.localPath && embeddedLocalPaths.has(att.localPath)) {
            const meta = extractedMetaByLocalPath?.get(att.localPath);
            const rawLabel = (meta?.label || att.name || path.basename(att.localPath)).replace(/([[\]])/g, '\\$1');
            const cleanBase = ctx.config.consoleBaseUrl?.trim().replace(/\/+$/, '') || '';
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
              sendFeishuMarkdown(markdownTarget, targetReceiveId, fallbackNotice, {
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
        ({ ok: true, channel: ctx.channel, deliveredAt: ctx.config.now() } as ImDeliveryReceipt);
      if (finalReceipt.ok && outboundInboxSeq !== undefined) {
        ctx.state.markInboxSeqDelivered(outboundInboxSeq, finalReceipt.deliveredAt, { confirmInStore: true });
      }
      return finalReceipt;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      ctx.logWarn('feishu.outbound.send_exception', { error: detail });
      return {
        ok: false,
        channel: ctx.channel,
        deliveredAt: ctx.config.now(),
        error: {
          code: 'FEISHU_SEND_EXCEPTION',
          message: detail,
          retryable: true,
        },
      };
    }
  });
}
