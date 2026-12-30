/** Outbound DingTalk chunking, sessionWebhook/OpenAPI fallback, and attachment delivery. */
import { createHash } from 'node:crypto';
import path from 'node:path';
import type {
  ChannelConnectorScope,
  ImAttachment,
  ImDeliveryReceipt,
  ImOutboundMessage,
} from '../../../../gateway/src/index.ts';
import { UploadSecurityError, readFileSafelyForUpload } from '../../../../platform/src/index.ts';
import {
  DingTalkApiError,
  type DingTalkApiClient,
  type DingTalkSendResponse,
} from '../../api-client.ts';
import type { ResolvedDingTalkConfig } from '../../types.ts';
import { splitDingTalkMarkdown, trimString } from '../config.ts';
import {
  formatDingTalkDeliverableRefs,
  isImageAttachment,
  sniffMimeFromBytes,
} from '../media.ts';
import { resolveDingTalkAllowedUploadRoots } from './inbound-media.ts';
import type { DingTalkAdapterState, DingTalkCachedWebhook } from './state.ts';

export interface DingTalkOutboundDeps {
  readonly channel: string;
  readonly config: ResolvedDingTalkConfig;
  readonly apiClient: DingTalkApiClient;
  readonly state: DingTalkAdapterState;
  readonly usesPairing: boolean;
  readonly getConnectorScope: () => ChannelConnectorScope | undefined;
  readonly getDefaultConversationId: () => string | null;
}

async function deliverChunk(
  deps: DingTalkOutboundDeps,
  params: {
    readonly conversationId: string;
    readonly chunk: string;
    readonly isGroup: boolean;
    readonly mappedStaff: string;
    readonly cachedWebhook?: DingTalkCachedWebhook;
    readonly preferSessionWebhook: boolean;
  },
): Promise<DingTalkSendResponse | null> {
  const { conversationId, chunk, isGroup, mappedStaff, cachedWebhook, preferSessionWebhook } = params;
  const sendViaOpenApi = async (): Promise<DingTalkSendResponse | null> => {
    if (isGroup) return deps.apiClient.sendGroupMessage(conversationId, chunk);
    if (mappedStaff) return deps.apiClient.sendDirectMessage(mappedStaff, chunk);
    return null;
  };

  if (preferSessionWebhook && cachedWebhook) {
    try {
      return await deps.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
    } catch (err: unknown) {
      if (!isGroup && !mappedStaff) throw err;
      deps.config.log?.('warn', 'dingtalk.outbound.session_webhook_fallback', {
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
      deps.config.log?.('warn', 'dingtalk.outbound.openapi_fallback_webhook', {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
      return deps.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
    }
  }

  if (cachedWebhook) {
    return deps.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
  }
  return null;
}

async function deliverAttachment(
  deps: DingTalkOutboundDeps,
  params: {
    readonly conversationId: string;
    readonly attachment: ImAttachment;
    readonly isGroup: boolean;
    readonly mappedStaff: string;
    readonly cachedWebhook?: DingTalkCachedWebhook;
  },
): Promise<DingTalkSendResponse | null> {
  const { conversationId, attachment, isGroup, mappedStaff, cachedWebhook } = params;
  const isLink = attachment.kind === 'link' || attachment.type === 'link';
  if (isLink && attachment.url) {
    const label = (attachment.name || attachment.url).replace(/([[\]])/g, '\\$1');
    return deliverChunk(deps, {
      conversationId,
      chunk: `[${label}](${attachment.url})`,
      isGroup,
      mappedStaff,
      cachedWebhook,
      preferSessionWebhook: false,
    });
  }

  const isImg = isImageAttachment(attachment);
  const isAudio = attachment.kind === 'audio' || attachment.type === 'audio';
  let mediaId = trimString(attachment.fileKey);
  let fileName = trimString(attachment.name) || (attachment.localPath ? path.basename(attachment.localPath) : 'attachment');

  if (!mediaId) {
    const localPath = trimString(attachment.localPath);
    if (!localPath) {
      throw new DingTalkApiError('DingTalk outbound attachment requires localPath or fileKey', {
        code: 'DINGTALK_MEDIA_INVALID',
        retryable: false,
      });
    }
    const allowRoots = resolveDingTalkAllowedUploadRoots(deps.config);
    let buf: Buffer;
    let resolvedPath: string;
    try {
      const read = readFileSafelyForUpload(localPath, {
        maxBytes: deps.config.maxOutboundMediaBytes,
        ...(allowRoots ? { allowRoots } : {}),
      });
      buf = read.buffer;
      resolvedPath = read.realPath;
    } catch (err: unknown) {
      if (err instanceof UploadSecurityError) {
        throw new DingTalkApiError(err.message, {
          code: `DINGTALK_MEDIA_${err.code}`,
          retryable: false,
        });
      }
      throw new DingTalkApiError(err instanceof Error ? err.message : String(err), {
        code: 'DINGTALK_MEDIA_READ_FAILED',
        retryable: false,
      });
    }
    if (buf.byteLength <= 0) {
      throw new DingTalkApiError(`DingTalk outbound attachment is empty: ${fileName}`, {
        code: 'DINGTALK_MEDIA_EMPTY',
        retryable: false,
      });
    }
    if (!trimString(attachment.name)) {
      fileName = path.basename(resolvedPath);
    }
    const mimeType = sniffMimeFromBytes(
      buf,
      attachment.mimeType ?? attachment.mime ?? null,
      isImg ? 'image' : isAudio ? 'audio' : 'file',
      fileName,
    );
    mediaId = await deps.apiClient.uploadMedia({
      type: isImg ? 'image' : isAudio ? 'voice' : 'file',
      data: buf,
      fileName,
      mimeType,
    });
  }

  const msgKey = isImg ? 'sampleImageMsg' : 'sampleFile';
  const rawExt = path.extname(fileName).replace(/^\./, '').toLowerCase() || 'file';
  const msgParam = isImg
    ? JSON.stringify({ photoURL: mediaId })
    : JSON.stringify({ mediaId, fileName, fileType: rawExt });

  if (isGroup) {
    return deps.apiClient.sendGroupRobotMessage(conversationId, msgKey, msgParam);
  }
  if (mappedStaff) {
    return deps.apiClient.sendDirectRobotMessage(mappedStaff, msgKey, msgParam);
  }
  if (cachedWebhook) {
    const fallbackText = isImg ? `[图片: ${fileName}]` : `[文件: ${fileName}]`;
    return deps.apiClient.sendSessionWebhook(cachedWebhook.url, fallbackText);
  }
  return null;
}

export async function sendDingTalkOutboundMessage(
  deps: DingTalkOutboundDeps,
  message: ImOutboundMessage,
): Promise<ImDeliveryReceipt> {
  const connectorScope = deps.getConnectorScope();
  const requestedInstance = message.connectorInstanceId?.trim();
  if (connectorScope && requestedInstance && requestedInstance !== connectorScope.instanceId) {
    return {
      ok: false,
      channel: deps.channel,
      deliveredAt: deps.config.now(),
      error: {
        code: 'CONNECTOR_SCOPE_MISMATCH',
        message: 'Outbound message connector scope does not match this instance',
        retryable: false,
      },
    };
  }

  const conversationId = trimString(message.conversationId) || deps.getDefaultConversationId() || '';
  if (!conversationId) {
    return {
      ok: false,
      channel: deps.channel,
      deliveredAt: deps.config.now(),
      error: {
        code: deps.usesPairing ? 'OWNER_PAIRING_REQUIRED' : 'NO_TARGET_CONVERSATION',
        message: 'No DingTalk target conversation available',
        retryable: true,
      },
    };
  }

  const formattedText = formatDingTalkDeliverableRefs(message.text, deps.config.consoleBaseUrl);
  const chunks = splitDingTalkMarkdown(formattedText);
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  if (chunks.length === 0 && attachments.length === 0) {
    return {
      ok: true,
      channel: deps.channel,
      deliveredAt: deps.config.now(),
    };
  }

  const isGroup = deps.state.isKnownGroupConversationId(conversationId);
  const explicitStaff = conversationId.startsWith('staff:') ? conversationId.slice('staff:'.length).trim() : '';
  const mappedStaff =
    explicitStaff || deps.state.getMappedStaffForConversation(conversationId) || deps.config.ownerStaffId || '';
  const freshWebhook = deps.state.getFreshSessionWebhook(conversationId, deps.config.now());
  const preferSessionWebhook = Boolean(trimString(message.replyToExternalId));
  const baseIdempotencyKey = trimString(message.idempotencyKey);

  let lastQueryKey: string | undefined;
  try {
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      const chunkKey = baseIdempotencyKey
        ? chunks.length === 1 && attachments.length === 0
          ? baseIdempotencyKey
          : `${baseIdempotencyKey}:p${i + 1}/${chunks.length}`
        : '';
      if (chunkKey && deps.state.hasDeliveredKey(chunkKey)) {
        continue;
      }
      const res = await deliverChunk(deps, {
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
          channel: deps.channel,
          deliveredAt: deps.config.now(),
          error: {
            code: 'NO_TARGET_STAFF_ID',
            message: 'No DingTalk staffId or active sessionWebhook available for direct delivery',
            retryable: true,
          },
        };
      }
      if (res.processQueryKey) lastQueryKey = res.processQueryKey;
      if (chunkKey) {
        deps.state.recordDeliveredKey(chunkKey, deps.config.now());
      }
    }

    for (let i = 0; i < attachments.length; i += 1) {
      const att = attachments[i]!;
      const attDigest = createHash('sha256')
        .update(JSON.stringify([att.kind, att.name, att.localPath ?? '', att.fileKey ?? '', att.url ?? '']))
        .digest('hex')
        .slice(0, 16);
      const attKey = baseIdempotencyKey ? `${baseIdempotencyKey}:att:${i}:${attDigest}` : '';
      if (attKey && deps.state.hasDeliveredKey(attKey)) {
        continue;
      }
      const res = await deliverAttachment(deps, {
        conversationId,
        attachment: att,
        isGroup,
        mappedStaff,
        cachedWebhook: freshWebhook,
      });
      if (res === null) {
        return {
          ok: false,
          channel: deps.channel,
          deliveredAt: deps.config.now(),
          error: {
            code: 'NO_TARGET_STAFF_ID',
            message: 'No DingTalk staffId or active sessionWebhook available for attachment delivery',
            retryable: true,
          },
        };
      }
      if (res.processQueryKey) lastQueryKey = res.processQueryKey;
      if (attKey) {
        deps.state.recordDeliveredKey(attKey, deps.config.now());
      }
    }

    return {
      ok: true,
      channel: deps.channel,
      ...(lastQueryKey ? { externalMessageId: lastQueryKey } : {}),
      deliveredAt: deps.config.now(),
    };
  } catch (err: unknown) {
    const apiErr = err instanceof DingTalkApiError ? err : null;
    return {
      ok: false,
      channel: deps.channel,
      deliveredAt: deps.config.now(),
      error: {
        code: apiErr?.code ?? (apiErr?.httpStatus ? `HTTP_${apiErr.httpStatus}` : 'DINGTALK_SEND_FAILED'),
        message: err instanceof Error ? err.message : String(err),
        retryable: apiErr ? apiErr.retryable : true,
      },
    };
  }
}
