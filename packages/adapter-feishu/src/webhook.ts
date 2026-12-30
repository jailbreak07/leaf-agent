import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  ImAdapterContext,
  ImAttachment,
  ImInboundMessage,
} from '../../gateway/src/index.ts';
import { createFeishuAbortError, FeishuApiError } from './http-timeout.ts';
import { buildRoutedFeishuInboundMessage } from './issue-routing.ts';
import {
  extractFeishuResources,
  isBotMentionedInMessage,
  parseFeishuCreateTime,
} from './message-parser/post-and-mentions.ts';
import { prependQuotedContextToText } from './message-parser/summary.ts';
import type { PairingHandler } from './pairing.ts';
import type {
  FeishuBotIdentity,
  FeishuInboundContext,
  FeishuWebhookResult,
} from './types.ts';
import {
  computeFeishuSignature,
  decryptFeishuPayload,
  EventDeduplicator,
  inspectFeishuInboundSender,
  logFeishuSecurityWarn,
  notifyBudgetBlock,
  verifyAndUnwrapFeishuEnvelope,
  verifyFeishuOwnerIdentity,
} from './webhook-security.ts';

export { computeFeishuSignature, decryptFeishuPayload, EventDeduplicator };

export const DEFAULT_MAX_CHAT_QUEUE_DEPTH = 128;

export class ChatQueueOverflowError extends Error {
  readonly code = 'CHAT_QUEUE_OVERFLOW';
  readonly chatId: string;
  readonly depth: number;
  readonly maxDepth: number;

  constructor(chatId: string, depth: number, maxDepth: number) {
    super(`Feishu per-chat inbound queue limit (${maxDepth}) exceeded for ${chatId}`);
    this.name = 'ChatQueueOverflowError';
    this.chatId = chatId;
    this.depth = depth;
    this.maxDepth = maxDepth;
  }
}

/**
 * Per-chat FIFO serial queue so inbound events for the same conversation
 * download attachments and dispatch to `onInbound` in arrival order, while
 * independent chats proceed concurrently, a single failure never blocks
 * subsequent messages, and per-chat queue depth is bounded (`maxDepthPerChat`).
 */
export class ChatSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly depths = new Map<string, number>();
  readonly maxDepthPerChat: number;

  constructor(maxDepthPerChat = DEFAULT_MAX_CHAT_QUEUE_DEPTH) {
    this.maxDepthPerChat = Math.max(1, Math.floor(maxDepthPerChat));
  }

  getDepth(chatId: string): number {
    return this.depths.get(chatId) ?? 0;
  }

  canAccept(chatId: string): boolean {
    return this.getDepth(chatId) < this.maxDepthPerChat;
  }

  run<T>(chatId: string, task: () => Promise<T>): Promise<T> {
    const curDepth = this.depths.get(chatId) ?? 0;
    if (curDepth >= this.maxDepthPerChat) {
      return Promise.reject(new ChatQueueOverflowError(chatId, curDepth, this.maxDepthPerChat));
    }
    this.depths.set(chatId, curDepth + 1);
    const previous = this.tails.get(chatId);
    let current: Promise<T>;
    if (previous) {
      current = previous.then(task, task);
    } else {
      try {
        current = Promise.resolve(task());
      } catch (err) {
        current = Promise.reject(err);
      }
    }
    let settled!: Promise<void>;
    const cleanup = (): void => {
      const nextDepth = (this.depths.get(chatId) ?? 1) - 1;
      if (nextDepth <= 0) {
        this.depths.delete(chatId);
      } else {
        this.depths.set(chatId, nextDepth);
      }
      if (this.tails.get(chatId) === settled) {
        this.tails.delete(chatId);
      }
    };
    settled = current.then(cleanup, cleanup);
    this.tails.set(chatId, settled);
    return current;
  }

  async drain(): Promise<void> {
    while (this.tails.size > 0) {
      await Promise.allSettled([...this.tails.values()]);
    }
  }
}

const defaultDedupChatQueues = new WeakMap<EventDeduplicator, ChatSerialQueue>();

export function resolveInboundChatQueue(deps: {
  dedup: EventDeduplicator;
  chatQueue?: ChatSerialQueue;
}): ChatSerialQueue {
  if (deps.chatQueue) return deps.chatQueue;
  let queue = defaultDedupChatQueues.get(deps.dedup);
  if (!queue) {
    queue = new ChatSerialQueue();
    defaultDedupChatQueues.set(deps.dedup, queue);
  }
  return queue;
}

export interface ProcessWebhookDeps extends FeishuInboundContext {
  pairing?: PairingHandler;
  dedup: EventDeduplicator;
  chatQueue?: ChatSerialQueue;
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

export const FEISHU_RETIRED_CARD_TOAST = {
  type: 'info',
  content: '机器审批卡片已下线，请在 Console 工单对话中处理',
} as const;

const FAST_ACK_INBOUND_RETRY_BACKOFF_MS = [100, 500, 2_000, 5_000] as const;

export function shouldFastAckWsMessage(
  message: Record<string, unknown> | null | undefined,
): boolean {
  if (!message) return false;
  const messageType = typeof message.message_type === 'string' ? message.message_type : 'text';
  if (messageType === 'merge_forward') return true;
  if (typeof message.parent_id === 'string' && message.parent_id.trim().length > 0) return true;
  const rawContent = typeof message.content === 'string' ? message.content : '{}';
  return extractFeishuResources(messageType, rawContent).length > 0;
}

function webhookError(
  status: number,
  code: string,
  error: string,
  extraBody?: Record<string, unknown>,
): FeishuWebhookResult {
  return { ok: false, status, code, error, body: { ok: false, code, error, ...extraBody } };
}

/**
 * Verify signature/token, decrypt if needed, handle url_verification, deduplicate,
 * and normalize `im.message.receive_v1` events into `ImInboundMessage`.
 */
export async function processFeishuWebhook(
  deps: ProcessWebhookDeps,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  opts: { dispatch?: boolean } = {},
): Promise<FeishuWebhookResult> {
  const { config } = deps;
  if (config.inboundMode === 'ws') {
    return webhookError(404, 'WEBHOOK_DISABLED', 'Feishu WebSocket mode does not accept HTTP callbacks');
  }
  const now = config.now();

  const verified = verifyAndUnwrapFeishuEnvelope(config, headers, rawBody, now);
  if (!verified.ok) {
    return verified.result;
  }
  const { parsed } = verified;

  // Handle url_verification challenge
  if (parsed.type === 'url_verification') {
    const challenge = typeof parsed.challenge === 'string' ? parsed.challenge : '';
    deps.onEventAt(now);
    return {
      ok: true,
      status: 200,
      challenge,
      body: { challenge },
    };
  }

  return processFeishuEvent(deps, parsed, 'webhook', opts.dispatch);
}

/** Both transports authenticate before entering the shared claim/dispatch/commit path. */
export async function processFeishuEvent(
  deps: ProcessWebhookDeps,
  parsed: Record<string, unknown>,
  source: 'webhook' | 'ws',
  dispatch = true,
  wsCtx?: FeishuWsEventContext,
): Promise<FeishuWebhookResult> {
  const { config, dedup, adapterCtx } = deps;
  const now = config.now();
  const header =
    parsed.header && typeof parsed.header === 'object'
      ? (parsed.header as Record<string, unknown>)
      : {};
  const event =
    parsed.event && typeof parsed.event === 'object'
      ? (parsed.event as Record<string, unknown>)
      : {};

  const eventType =
    (typeof header.event_type === 'string' && header.event_type) ||
    (typeof event.type === 'string' && event.type) ||
    '';
  const isCardCallback =
    eventType === 'card.action.trigger' ||
    (Boolean(parsed.action) && typeof parsed.action === 'object' && !Array.isArray(parsed.action));
  const isRecallEvent = eventType === 'im.message.recalled_v1';

  const message =
    event.message && typeof event.message === 'object'
      ? (event.message as Record<string, unknown>)
      : null;

  const recalledMessageId = isRecallEvent
    ? (typeof event.message_id === 'string' && event.message_id.trim()
        ? event.message_id.trim()
        : typeof message?.message_id === 'string' && message.message_id.trim()
          ? message.message_id.trim()
          : null)
    : null;
  const recalledChatId = isRecallEvent
    ? (typeof event.chat_id === 'string' && event.chat_id.trim()
        ? event.chat_id.trim()
        : typeof message?.chat_id === 'string' && message.chat_id.trim()
          ? message.chat_id.trim()
          : '')
    : '';

  const messageId =
    typeof message?.message_id === 'string' && message.message_id.trim()
      ? message.message_id.trim()
      : null;
  const rawChatId =
    typeof message?.chat_id === 'string' && message.chat_id.trim()
      ? message.chat_id.trim()
      : '';
  if (
    source === 'ws' &&
    !isCardCallback &&
    !isRecallEvent &&
    (!messageId ||
      typeof message?.chat_type !== 'string' ||
      !message.chat_type.trim() ||
      !rawChatId ||
      !/^oc_\S+$/.test(rawChatId))
  ) {
    return { ok: true, status: 200, body: { ignored: true, reason: 'missing_message_context' } };
  }
  if (
    source === 'webhook' &&
    eventType === 'im.message.receive_v1' &&
    (!message || !messageId || !rawChatId)
  ) {
    logFeishuSecurityWarn(config, 'feishu.inbound.invalid_message_context', {
      source,
      hasMessage: Boolean(message),
      hasMessageId: Boolean(messageId),
      hasChatId: Boolean(rawChatId),
    });
    return webhookError(
      400,
      'INVALID_EVENT_PAYLOAD',
      'Feishu message event requires non-empty message_id and chat_id',
    );
  }
  const eventId =
    (typeof header.event_id === 'string' && header.event_id.trim() ? header.event_id.trim() : '') ||
    (typeof parsed.uuid === 'string' && parsed.uuid.trim() ? parsed.uuid.trim() : '') ||
    (isRecallEvent && recalledMessageId ? `recall:${recalledMessageId}` : '') ||
    messageId ||
    null;

  const dedupIds: string[] = [];
  if (eventId) dedupIds.push(eventId);
  if (!isRecallEvent && messageId && messageId !== eventId) dedupIds.push(messageId);
  if (dedupIds.length === 0) {
    const fallbackHash = createHash('sha256')
      .update(JSON.stringify(parsed))
      .digest('hex')
      .slice(0, 32);
    dedupIds.push(`sha256:${fallbackHash}`);
  }

  if (dedupIds.length > 0 && !dedup.claim(dedupIds, now)) {
    const state = dedup.getConflictState(dedupIds, now);
    if (isCardCallback) {
      return {
        ok: true,
        status: 200,
        deduplicated: true,
        code: 'APPROVAL_CARDS_RETIRED',
        body: { toast: FEISHU_RETIRED_CARD_TOAST },
      };
    }
    if (state.status !== 'committed') {
      if (source === 'ws' && messageId && wsCtx?.isFastAckInFlight(messageId)) {
        return {
          ok: true,
          status: 200,
          deduplicated: true,
          body: {
            ok: true,
            deduplicated: true,
            inFlightFastAck: true,
            eventId: eventId ?? messageId,
          },
        };
      }
      return webhookError(
        503,
        'EVENT_IN_FLIGHT',
        'Feishu event is currently in flight; retry shortly',
        { eventId: eventId ?? messageId },
      );
    }
    return {
      ok: true,
      status: 200,
      deduplicated: true,
      body: {
        ok: true,
        deduplicated: true,
        eventId: eventId ?? messageId,
        ...(state.inboxSeq !== undefined ? { inboxSeq: state.inboxSeq } : {}),
        ...(state.syncSeq !== undefined ? { syncSeq: state.syncSeq } : {}),
      },
    };
  }

  let stageKey: string | null = wsCtx?.existingStageKey ?? null;
  let trackedStageKey: string | null = stageKey;
  let stageSettledNotified = false;
  const notifyStageSettled = (): void => {
    if (stageSettledNotified || !trackedStageKey) return;
    stageSettledNotified = true;
    deps.onStagedInboundSettled?.(trackedStageKey, { committed: stageKey === null });
  };
  let claimSettled = false;
  const releaseClaim = (): void => {
    if (claimSettled) return;
    claimSettled = true;
    dedup.release(dedupIds);
  };
  const commitClaim = (atMs: number, meta?: { inboxSeq?: number; syncSeq?: number }): void => {
    claimSettled = true;
    dedup.commit(dedupIds, atMs, meta);
    if (stageKey) {
      deps.clearStagedInboundEvent?.(stageKey);
      stageKey = null;
    }
  };

  const commitIgnored = (
    body: Record<string, unknown>,
    code?: string,
  ): FeishuWebhookResult => {
    commitClaim(now);
    deps.onEventAt(now);
    return { ok: true, status: 200, ...(code ? { code } : {}), body };
  };

  if (isCardCallback) {
    return commitIgnored(
      { toast: FEISHU_RETIRED_CARD_TOAST },
      'APPROVAL_CARDS_RETIRED',
    );
  }

  if (isRecallEvent) {
    try {
      if (!recalledMessageId) {
        return commitIgnored({ ok: true, ignored: true, reason: 'missing_recalled_message_id' });
      }
      const rawRecallTime = event.recall_time;
      let recallTimeMs: number | null = null;
      if (typeof rawRecallTime === 'string' && /^\d+$/.test(rawRecallTime.trim())) {
        const n = Number(rawRecallTime.trim());
        if (Number.isFinite(n) && n > 0) recallTimeMs = n < 1e11 ? n * 1000 : n;
      }
      if (dispatch && deps.onMessageRecalled) {
        await deps.onMessageRecalled({
          recalledMessageId,
          chatId: recalledChatId,
          recallTimeMs,
          source,
        });
      }
      return commitIgnored({
        ok: true,
        recalled: true,
        recalledMessageId,
      });
    } catch (err) {
      releaseClaim();
      throw err;
    }
  }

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
      return commitIgnored({ ok: true, ignored: true, eventType });
    }

    if (dispatch && !adapterCtx) {
      releaseClaim();
      return webhookError(503, 'ADAPTER_NOT_READY', 'Feishu adapter inbound context is not initialized');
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
      return commitIgnored({
        ok: true,
        ignored: true,
        reason: 'non_user_sender',
        senderType: senderType || 'unknown',
      });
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
        return commitIgnored({ ok: true, ignored: true, reason: 'pairing' });
      }
    }
    const ownerCheck = verifyFeishuOwnerIdentity(config, extractedSenderIds);
    if (!ownerCheck.ok) {
      const chatId = rawChatId || null;
      if (ownerCheck.code === 'OWNER_NOT_CONFIGURED') {
        if (source === 'ws') {
          if (wsCtx?.existingStageKey) {
            releaseClaim();
            logFeishuSecurityWarn(config, 'feishu.inbound.owner_not_configured', {
              source,
              messageId,
              chatId,
            });
            notifyStageSettled();
            return webhookError(
              503,
              'OWNER_NOT_CONFIGURED',
              'Feishu inbound requires ownerOpenId or ownerUserId to be configured',
            );
          }
          return commitIgnored({ ok: true, ignored: true, reason: 'unpaired' });
        }
        releaseClaim();
        const error = 'Feishu inbound requires ownerOpenId or ownerUserId to be configured';
        logFeishuSecurityWarn(config, 'feishu.inbound.owner_not_configured', {
          source,
          messageId,
          chatId,
        });
        return webhookError(503, 'OWNER_NOT_CONFIGURED', error);
      }
      logFeishuSecurityWarn(config, 'feishu.inbound.non_owner_rejected', {
        source,
        messageId,
        chatId,
        chatType,
        senderId: rawSenderId,
      });
      return commitIgnored(
        { ok: true, ignored: true, reason: 'non_owner_sender', code: 'FORBIDDEN' },
        'FORBIDDEN',
      );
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
    releaseClaim();
    notifyStageSettled();
    throw err;
  }

  const canQueueAccept =
    source === 'ws'
      ? (wsCtx?.canEnqueueChat ? wsCtx.canEnqueueChat(conversationId) : true)
      : resolveInboundChatQueue(deps).canAccept(conversationId);
  if (!canQueueAccept) {
    releaseClaim();
    notifyStageSettled();
    logFeishuSecurityWarn(config, 'feishu.inbound.chat_queue_overflow', {
      source,
      chatId: conversationId,
      messageId: externalMessageId,
    });
    return webhookError(
      503,
      'CHAT_QUEUE_OVERFLOW',
      `Feishu per-chat inbound queue is full for ${conversationId}`,
    );
  }

  const perMessageRecallSignal = dispatch
    ? deps.registerInboundAbortSignal?.(externalMessageId, { conversationId, senderId })
    : undefined;
  const effectiveSignal =
    deps.signal && perMessageRecallSignal
      ? AbortSignal.any([deps.signal, perMessageRecallSignal])
      : perMessageRecallSignal ?? deps.signal;

  let fastAcked = false;
  if (source === 'ws' && wsCtx?.shouldFastAck) {
    if (!stageKey && deps.stageInboundEvent) {
      stageKey = deps.stageInboundEvent(externalMessageId, parsed, dedupIds, now);
      if (stageKey) trackedStageKey = stageKey;
    }
    fastAcked = true;
    wsCtx.onFastAck();
  }

  const processMessage = async (): Promise<FeishuWebhookResult> => {
    let trackedInboundId: string | null = null;
    try {
      if (deps.isMessageRecalled?.(externalMessageId)) {
        return commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
      }
      if (effectiveSignal?.aborted) {
        if (deps.isMessageRecalled?.(externalMessageId)) {
          return commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
        }
        throw createFeishuAbortError(`Feishu ${source} inbound`, effectiveSignal.reason);
      }

      if (explicitChatType === null && !knownGroup && conversationId) {
        if (deps.isKnownGroupChatId?.(conversationId)) {
          chatType = 'group';
          isGroupChat = true;
          isConfirmedP2p = false;
        } else if (deps.resolveChatType) {
          try {
            const resolvedMode = await deps.resolveChatType(
              conversationId,
              effectiveSignal ? { signal: effectiveSignal } : undefined,
            );
            if (effectiveSignal?.aborted) {
              if (deps.isMessageRecalled?.(externalMessageId)) {
                return commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
              }
              throw createFeishuAbortError(`Feishu ${source} inbound`, effectiveSignal.reason);
            }
            const normalizedMode =
              typeof resolvedMode === 'string' ? resolvedMode.trim().toLowerCase() : '';
            if (normalizedMode === 'p2p' && !deps.isKnownGroupChatId?.(conversationId)) {
              chatType = 'p2p';
              isGroupChat = false;
              isConfirmedP2p = true;
            } else if (normalizedMode && normalizedMode !== 'p2p') {
              chatType = normalizedMode;
              isGroupChat = true;
              isConfirmedP2p = false;
              deps.onGroupChatId?.(conversationId);
            } else {
              chatType = 'unknown';
              isGroupChat = true;
              isConfirmedP2p = false;
            }
          } catch (err) {
            if (effectiveSignal?.aborted || (err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED')) {
              if (deps.isMessageRecalled?.(externalMessageId)) {
                return commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
              }
              throw err;
            }
            logFeishuSecurityWarn(config, 'feishu.inbound.chat_type_resolve_failed', {
              source,
              messageId: externalMessageId,
              chatId: conversationId,
              error: err instanceof Error ? err.message : String(err),
            });
            chatType = 'unknown';
            isGroupChat = true;
            isConfirmedP2p = false;
          }
        }
      }

      let botIdentity: FeishuBotIdentity = { botOpenId: config.botOpenId, appId: config.appId };
      if (deps.resolveBotIdentity) {
        try {
          botIdentity = await deps.resolveBotIdentity(message.mentions, messageType, rawContent);
        } catch (err) {
          if (effectiveSignal?.aborted || (err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED')) {
            if (deps.isMessageRecalled?.(externalMessageId)) {
              return commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
            }
            throw err;
          }
          if (isGroupChat) {
            releaseClaim();
            const error = err instanceof Error ? err.message : String(err);
            logFeishuSecurityWarn(config, 'feishu.inbound.bot_info_unavailable', {
              source,
              messageId,
              chatId: conversationId,
              error,
            });
            return webhookError(503, 'BOT_INFO_UNAVAILABLE', error);
          }
          // In p2p chat, botIdentity is only used for optional @bot mention stripping.
        }
      }

      if (isGroupChat && !isBotMentionedInMessage(message.mentions, messageType, rawContent, botIdentity)) {
        return commitIgnored({ ok: true, ignored: true, reason: 'group_not_mentioned', chatType });
      }

      const { feishuCreatedAtMs, receivedAt } = parseFeishuCreateTime(message.create_time, now);

      if (dispatch && messageId) {
        trackedInboundId = messageId;
        deps.onAcceptedUserMessage?.(messageId, {
          conversationId,
          feishuCreatedAtMs,
          acceptedAtMs: now,
        });
      }

      const { text, routingText, attachments } = await deps.buildInboundContent(
        externalMessageId,
        messageType,
        rawContent,
        message.mentions,
        botIdentity,
        {
          ...(effectiveSignal ? { signal: effectiveSignal } : {}),
          allowRetryableThrow: !fastAcked,
          backgroundRetry: fastAcked,
        },
      );

      if (deps.isMessageRecalled?.(externalMessageId)) {
        if (trackedInboundId) {
          deps.onInboundAborted?.(trackedInboundId);
          trackedInboundId = null;
        }
        return commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
      }

      const inbound = buildRoutedFeishuInboundMessage({
        channel: 'feishu',
        rawMessage: message,
        externalMessageId,
        conversationId,
        senderId,
        senderName:
          typeof sender.sender_type === 'string' ? `${sender.sender_type}:${senderId}` : senderId,
        text,
        ...(routingText !== undefined ? { routingText } : {}),
        attachments,
        receivedAt,
        feishuCreatedAtMs,
        channelMeta: { chatType, messageType, eventId, isOwner: true },
        defaultTargetActorId: config.defaultTargetActorId,
        lookupIssueByMessageId: deps.lookupIssueByMessageId,
        lookupInboxSeqByMessageId: deps.lookupInboxSeqByMessageId,
        roStore: deps.roStore,
        onStaleIssueRef: deps.onStaleIssueRef,
        onAmbiguousIssueRef: deps.onAmbiguousIssueRef,
      });
      const { routeHint } = inbound;

      if (
        inbound.replyToExternalId &&
        deps.resolveQuotedContext
      ) {
        try {
          const quoted = await deps.resolveQuotedContext(inbound.replyToExternalId, botIdentity);
          if (quoted) {
            inbound.text = prependQuotedContextToText(inbound.text, quoted.block);
            if (quoted.attachments.length > 0) {
              inbound.attachments = [...(inbound.attachments ?? []), ...quoted.attachments];
            }
            inbound.channelMeta = {
              ...inbound.channelMeta,
              quotedMessageId: inbound.replyToExternalId,
              ...(quoted.messageType ? { quotedMessageType: quoted.messageType } : {}),
            };
          }
        } catch (err) {
          if (err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED') throw err;
          logFeishuSecurityWarn(config, 'feishu.inbound_quote.enrich_failed', {
            source,
            messageId: externalMessageId,
            parentMessageId: inbound.replyToExternalId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (deps.isMessageRecalled?.(externalMessageId)) {
        if (trackedInboundId) {
          deps.onInboundAborted?.(trackedInboundId);
          trackedInboundId = null;
        }
        return commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
      }
      if (effectiveSignal?.aborted) {
        throw createFeishuAbortError(`Feishu ${source} inbound`, effectiveSignal.reason);
      }

      deps.onEventAt(now);

      if (dispatch && adapterCtx) {
        const recordWebhookPollCommit = (): void => {
          if (
            (config.inboundMode === 'poll' || config.inboundMode === 'both' || config.inboundMode === 'ws') &&
            messageId &&
            conversationId
          ) {
            const receivedSec = Math.floor(receivedAt / 1000);
            dedup.recordPollCommit(
              conversationId,
              messageId,
              receivedSec,
              deps.getInboundStartTimeSec?.(),
            );
            if (config.inboundMode === 'ws' && receivedSec > (deps.getInboundStartTimeSec?.() ?? 0)) {
              deps.setInboundStartTimeSec?.(receivedSec);
            }
          }
        };
        try {
          const reason = adapterCtx.workspaceBudgetBlock?.();
          if (reason) {
            await notifyBudgetBlock(deps.sendText, inbound, reason);
            if (trackedInboundId) {
              deps.onInboundAborted?.(trackedInboundId);
              trackedInboundId = null;
            }
            commitClaim(config.now());
            recordWebhookPollCommit();
            return { ok: true, status: 200, body: { blocked: true, reason, externalMessageId } };
          }
          let delivered: { inboxSeq: number; syncSeq: number } | undefined;
          let lastDispatchErr: unknown;
          const maxAttempts = fastAcked ? 1 + FAST_ACK_INBOUND_RETRY_BACKOFF_MS.length : 1;
          for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            if (deps.isMessageRecalled?.(externalMessageId)) {
              if (trackedInboundId) {
                deps.onInboundAborted?.(trackedInboundId);
                trackedInboundId = null;
              }
              return commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
            }
            if (attempt > 0) {
              const backoffMs = FAST_ACK_INBOUND_RETRY_BACKOFF_MS[attempt - 1]!;
              await delay(backoffMs, undefined, { signal: effectiveSignal, ref: false }).catch(() => {});
              if (deps.isMessageRecalled?.(externalMessageId)) {
                if (trackedInboundId) {
                  deps.onInboundAborted?.(trackedInboundId);
                  trackedInboundId = null;
                }
                return commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
              }
              if (effectiveSignal?.aborted) {
                throw createFeishuAbortError(`Feishu ${source} inbound`, effectiveSignal.reason);
              }
            }
            try {
              delivered = await adapterCtx.onInbound(inbound);
              break;
            } catch (dispatchErr) {
              lastDispatchErr = dispatchErr;
              if (!fastAcked || effectiveSignal?.aborted) throw dispatchErr;
            }
          }
          if (!delivered) {
            throw lastDispatchErr ?? new Error('Feishu inbound dispatch failed');
          }
          deps.markInboundMessageDispatched?.(externalMessageId, {
            conversationId,
            senderId,
            targetActorId: routeHint.targetActorId || config.defaultTargetActorId,
            issueId: routeHint.issueId,
          });
          if (routeHint.issueId) {
            deps.recordIssueMessage?.(externalMessageId, routeHint.issueId);
          }
          if (isConfirmedP2p && conversationId) {
            deps.onConversationId(conversationId);
          }
          const dispatchedAt = config.now();
          if (trackedInboundId) {
            deps.onInboundDispatched?.(trackedInboundId, dispatchedAt);
            trackedInboundId = null;
          }
          commitClaim(dispatchedAt, {
            inboxSeq: delivered.inboxSeq,
            syncSeq: delivered.syncSeq,
          });
          recordWebhookPollCommit();
          return {
            ok: true,
            status: 200,
            inbound,
            body: {
              ok: true,
              inboxSeq: delivered.inboxSeq,
              syncSeq: delivered.syncSeq,
              externalMessageId,
            },
          };
        } catch (err) {
          if (trackedInboundId) {
            deps.onInboundAborted?.(trackedInboundId);
            trackedInboundId = null;
          }
          releaseClaim();
          deps.onDispatchError?.(err, inbound);
          throw err;
        }
      }

      if (isConfirmedP2p && conversationId) {
        deps.onConversationId(conversationId);
      }
      commitClaim(config.now());
      return {
        ok: true,
        status: 200,
        inbound,
        body: { ok: true, externalMessageId },
      };
    } catch (err) {
      if (deps.isMessageRecalled?.(externalMessageId)) {
        if (trackedInboundId) {
          deps.onInboundAborted?.(trackedInboundId);
          trackedInboundId = null;
        }
        return commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
      }
      if (trackedInboundId) {
        deps.onInboundAborted?.(trackedInboundId);
        trackedInboundId = null;
      }
      releaseClaim();
      if (err instanceof FeishuApiError && err.code === 'FEISHU_RESOURCE_UNAVAILABLE') {
        return webhookError(503, 'RESOURCE_UNAVAILABLE', 'Feishu attachment temporarily unavailable');
      }
      throw err;
    } finally {
      notifyStageSettled();
    }
  };

  if (source === 'webhook') {
    return resolveInboundChatQueue(deps).run(conversationId, processMessage);
  }
  const runPromise =
    source === 'ws' && wsCtx?.runSerialized
      ? wsCtx.runSerialized(conversationId, processMessage)
      : processMessage();
  return trackedStageKey ? runPromise.finally(notifyStageSettled) : runPromise;
}
