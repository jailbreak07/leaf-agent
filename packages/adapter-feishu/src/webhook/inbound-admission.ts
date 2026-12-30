import type {
  ImAdapterContext,
  ImAttachment,
  ImInboundMessage,
} from '../../../gateway/src/index.ts';
import type { PairingHandler } from '../pairing.ts';
import type {
  FeishuBotIdentity,
  FeishuInboundContext,
  FeishuWebhookResult,
} from '../types.ts';
import {
  inspectFeishuInboundSender,
  logFeishuSecurityWarn,
  verifyFeishuOwnerIdentity,
  type EventDeduplicator,
} from '../webhook-security.ts';

export interface FeishuInboundChatQueue {
  readonly maxDepthPerChat: number;
  getDepth(chatId: string): number;
  canAccept(chatId: string): boolean;
  run<T>(chatId: string, task: () => Promise<T>): Promise<T>;
  drain(): Promise<void>;
}

export interface WebhookProcessDepsBase extends FeishuInboundContext {
  pairing?: PairingHandler;
  dedup: EventDeduplicator;
  chatQueue?: FeishuInboundChatQueue;
  signal?: AbortSignal;
  adapterCtx: ImAdapterContext | null;
  buildInboundContent: (
    messageId: string,
    messageType: string,
    rawContent: string,
    mentions: unknown,
    botIdentity?: FeishuBotIdentity,
    opts?: { signal?: AbortSignal; allowRetryableThrow?: boolean; backgroundRetry?: boolean },
  ) => Promise<{ text: string; routingText?: string; attachments: ImAttachment[] }>;
  resolveBotIdentity?: (
    mentions: unknown,
    messageType: string,
    rawContent: string,
  ) => Promise<FeishuBotIdentity>;
  getInboundStartTimeSec?: () => number;
  setInboundStartTimeSec?: (sec: number) => void;
  onDispatchError?: (err: unknown, inbound: ImInboundMessage) => void;
  onVerifiedOwnerIds?: (userId: string, openId: string) => void;
  stageInboundEvent?: (
    messageId: string,
    rawEvent: Record<string, unknown>,
    dedupIds: readonly string[],
    nowMs: number,
  ) => string | null;
  clearStagedInboundEvent?: (stageKey: string) => void;
  onStagedInboundSettled?: (stageKey: string, info: { committed: boolean }) => void;
  registerInboundAbortSignal?: (messageId: string, meta: { conversationId: string; senderId: string }) => AbortSignal;
  markInboundMessageDispatched?: (
    messageId: string,
    meta: { conversationId: string; senderId: string; targetActorId: string; issueId?: string | null },
  ) => void;
  isMessageRecalled?: (messageId: string) => boolean;
  onMessageRecalled?: (params: {
    recalledMessageId: string;
    chatId: string;
    recallTimeMs: number | null;
    source: 'webhook' | 'ws';
  }) => Promise<void>;
}

export interface FeishuWsEventContext {
  shouldFastAck: boolean;
  onFastAck: () => void;
  isFastAckInFlight: (messageId: string) => boolean;
  canEnqueueChat?: (chatId: string) => boolean;
  existingStageKey?: string | null;
  runSerialized: <T>(chatId: string, fn: () => Promise<T>) => Promise<T>;
}

export interface WebhookClaimControls {
  readonly commitClaim: (atMs: number, meta?: { inboxSeq?: number; syncSeq?: number }) => void;
  readonly releaseClaim: () => void;
  readonly commitIgnored: (body: Record<string, unknown>, code?: string) => FeishuWebhookResult;
  readonly notifyStageSettled: () => void;
}

export interface AdmittedInboundMessage {
  readonly message: Record<string, unknown>;
  readonly messageId: string | null;
  readonly messageType: string;
  readonly rawContent: string;
  readonly explicitChatType: string | null;
  readonly knownGroup: boolean;
  readonly chatType: string;
  readonly isGroupChat: boolean;
  readonly isConfirmedP2p: boolean;
  readonly sender: Record<string, unknown>;
  readonly senderId: string;
  readonly externalMessageId: string;
  readonly conversationId: string;
}

export type InboundAdmissionOutcome =
  | { readonly kind: 'handled'; readonly result: FeishuWebhookResult }
  | { readonly kind: 'admitted'; readonly admitted: AdmittedInboundMessage };

export function webhookError(
  status: number,
  code: string,
  error: string,
  extraBody?: Record<string, unknown>,
): FeishuWebhookResult {
  return { ok: false, status, code, error, body: { ok: false, code, error, ...extraBody } };
}

export async function admitInboundMessage(params: {
  deps: WebhookProcessDepsBase;
  source: 'webhook' | 'ws';
  dispatch: boolean;
  wsCtx?: FeishuWsEventContext;
  eventType: string;
  event: Record<string, unknown>;
  message: Record<string, unknown> | null;
  messageId: string | null;
  rawChatId: string;
  claims: WebhookClaimControls;
  resolveChatQueue: (deps: WebhookProcessDepsBase) => FeishuInboundChatQueue;
}): Promise<InboundAdmissionOutcome> {
  const {
    deps,
    source,
    dispatch,
    wsCtx,
    eventType,
    event,
    message,
    messageId,
    rawChatId,
    claims,
    resolveChatQueue,
  } = params;
  const { config, adapterCtx } = deps;

  let messageType: string;
  let rawContent: string;
  let explicitChatType: string | null;
  let knownGroup: boolean;
  let chatType: string;
  let isGroupChat: boolean;
  let isConfirmedP2p = false;
  let sender: Record<string, unknown>;
  let senderId: string;
  let externalMessageId: string;
  let conversationId: string;
  try {
    if (eventType !== 'im.message.receive_v1' || !message) {
      return { kind: 'handled', result: claims.commitIgnored({ ok: true, ignored: true, eventType }) };
    }

    if (dispatch && !adapterCtx) {
      claims.releaseClaim();
      return {
        kind: 'handled',
        result: webhookError(503, 'ADAPTER_NOT_READY', 'Feishu adapter inbound context is not initialized'),
      };
    }

    messageType = typeof message.message_type === 'string' ? message.message_type : 'text';
    rawContent = typeof message.content === 'string' ? message.content : '{}';
    explicitChatType =
      typeof message.chat_type === 'string' && message.chat_type.trim()
        ? message.chat_type.trim().toLowerCase()
        : null;
    knownGroup = Boolean(rawChatId && deps.isKnownGroupChatId?.(rawChatId));
    if (explicitChatType !== null) {
      if (knownGroup) {
        chatType = explicitChatType !== 'p2p' ? explicitChatType : 'group';
        isGroupChat = true;
      } else if (explicitChatType === 'p2p') {
        chatType = 'p2p';
        isGroupChat = false;
        isConfirmedP2p = true;
      } else {
        chatType = explicitChatType;
        isGroupChat = true;
      }
    } else {
      // Fail closed when chat_type is missing until resolveChatType confirms 'p2p'.
      chatType = knownGroup ? 'group' : 'unknown';
      isGroupChat = true;
    }

    const inspectedSender = inspectFeishuInboundSender(event.sender, config.appId);
    sender = inspectedSender.sender;
    const { senderType, senderIds: extractedSenderIds, rawSenderId, isValidUserSender } = inspectedSender;
    // WS events use sender_id. The poll API's flat id fallback is not a
    // substitute for an explicit sender identity during pairing.
    if (!isValidUserSender || (source === 'ws' && (!sender.sender_id || typeof sender.sender_id !== 'object'))) {
      return {
        kind: 'handled',
        result: claims.commitIgnored({
          ok: true,
          ignored: true,
          reason: 'non_user_sender',
          senderType: senderType || 'unknown',
        }),
      };
    }

    if (source === 'ws' && dispatch && deps.pairing && !isGroupChat && messageId) {
      let text = '';
      if (message.message_type === 'text') {
        try {
          const content = JSON.parse(rawContent);
          if (typeof content?.text === 'string') text = content.text.trim();
        } catch { /* malformed content cannot pair */ }
      }
      const senderIdObj = sender.sender_id as Record<string, unknown>;
      const openId = typeof senderIdObj.open_id === 'string' ? senderIdObj.open_id.trim() : '';
      const reply = deps.pairing(openId, rawChatId, text);
      if (reply !== null) {
        if (reply.length > 0) {
          try {
            const receipt = await deps.sendText?.(rawChatId, reply, {
              receiveIdType: 'chat_id', idempotencyKey: `pair:${messageId}`, isBackgroundNotification: true,
            });
            if (!receipt?.ok) {
              logFeishuSecurityWarn(config, 'feishu.pairing.reply_failed', {
                chatId: rawChatId,
                messageId,
                ...(receipt?.error?.code ? { code: receipt.error.code } : {}),
              });
            }
          } catch (pairErr) {
            logFeishuSecurityWarn(config, 'feishu.pairing.reply_failed', {
              chatId: rawChatId,
              messageId,
              error: pairErr instanceof Error ? pairErr.message : String(pairErr),
            });
          }
        }
        return {
          kind: 'handled',
          result: claims.commitIgnored({ ok: true, ignored: true, reason: 'pairing' }),
        };
      }
    }
    const ownerCheck = verifyFeishuOwnerIdentity(config, extractedSenderIds);
    if (!ownerCheck.ok) {
      const chatId = rawChatId || null;
      if (ownerCheck.code === 'OWNER_NOT_CONFIGURED') {
        if (source === 'ws') {
          if (wsCtx?.existingStageKey) {
            claims.releaseClaim();
            logFeishuSecurityWarn(config, 'feishu.inbound.owner_not_configured', {
              source,
              messageId,
              chatId,
            });
            claims.notifyStageSettled();
            return {
              kind: 'handled',
              result: webhookError(
                503,
                'OWNER_NOT_CONFIGURED',
                'Feishu inbound requires ownerOpenId or ownerUserId to be configured',
              ),
            };
          }
          return {
            kind: 'handled',
            result: claims.commitIgnored({ ok: true, ignored: true, reason: 'unpaired' }),
          };
        }
        claims.releaseClaim();
        const error = 'Feishu inbound requires ownerOpenId or ownerUserId to be configured';
        logFeishuSecurityWarn(config, 'feishu.inbound.owner_not_configured', {
          source,
          messageId,
          chatId,
        });
        return { kind: 'handled', result: webhookError(503, 'OWNER_NOT_CONFIGURED', error) };
      }
      logFeishuSecurityWarn(config, 'feishu.inbound.non_owner_rejected', {
        source,
        messageId,
        chatId,
        chatType,
        senderId: rawSenderId,
      });
      return {
        kind: 'handled',
        result: claims.commitIgnored(
          { ok: true, ignored: true, reason: 'non_owner_sender', code: 'FORBIDDEN' },
          'FORBIDDEN',
        ),
      };
    }

    if (extractedSenderIds.userId && extractedSenderIds.openId) {
      deps.onVerifiedOwnerIds?.(extractedSenderIds.userId, extractedSenderIds.openId);
    }

    senderId = ownerCheck.operatorIdentity;
    externalMessageId = messageId!;
    conversationId = rawChatId;

    if (explicitChatType !== null && isGroupChat && conversationId) {
      deps.onGroupChatId?.(conversationId);
    }
  } catch (err) {
    claims.releaseClaim();
    claims.notifyStageSettled();
    throw err;
  }

  const canQueueAccept =
    source === 'ws'
      ? (wsCtx?.canEnqueueChat ? wsCtx.canEnqueueChat(conversationId) : true)
      : resolveChatQueue(deps).canAccept(conversationId);
  if (!canQueueAccept) {
    claims.releaseClaim();
    claims.notifyStageSettled();
    logFeishuSecurityWarn(config, 'feishu.inbound.chat_queue_overflow', {
      source,
      chatId: conversationId,
      messageId: externalMessageId,
    });
    return {
      kind: 'handled',
      result: webhookError(
        503,
        'CHAT_QUEUE_OVERFLOW',
        `Feishu per-chat inbound queue is full for ${conversationId}`,
      ),
    };
  }

  return {
    kind: 'admitted',
    admitted: {
      message,
      messageId,
      messageType,
      rawContent,
      explicitChatType,
      knownGroup,
      chatType,
      isGroupChat,
      isConfirmedP2p,
      sender,
      senderId,
      externalMessageId,
      conversationId,
    },
  };
}
