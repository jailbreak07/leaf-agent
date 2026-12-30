import { setTimeout as delay } from 'node:timers/promises';
import { createFeishuAbortError, FeishuApiError } from '../http-timeout.ts';
import { buildRoutedFeishuInboundMessage } from '../issue-routing.ts';
import {
  isBotMentionedInMessage,
  parseFeishuCreateTime,
} from '../message-parser/post-and-mentions.ts';
import { prependQuotedContextToText } from '../message-parser/summary.ts';
import type { FeishuBotIdentity, FeishuWebhookResult } from '../types.ts';
import { logFeishuSecurityWarn, notifyBudgetBlock } from '../webhook-security.ts';
import {
  webhookError,
  type AdmittedInboundMessage,
  type WebhookClaimControls,
  type WebhookProcessDepsBase,
} from './inbound-admission.ts';

const FAST_ACK_INBOUND_RETRY_BACKOFF_MS = [100, 500, 2_000, 5_000] as const;

export interface ExecuteInboundDeliveryParams {
  readonly deps: WebhookProcessDepsBase;
  readonly source: 'webhook' | 'ws';
  readonly dispatch: boolean;
  readonly now: number;
  readonly eventId: string | null;
  readonly admitted: AdmittedInboundMessage;
  readonly effectiveSignal: AbortSignal | undefined;
  readonly fastAcked: boolean;
  readonly claims: WebhookClaimControls;
}

export async function executeInboundMessageDelivery(
  params: ExecuteInboundDeliveryParams,
): Promise<FeishuWebhookResult> {
  const { deps, source, dispatch, now, eventId, admitted, effectiveSignal, fastAcked, claims } = params;
  const { config, dedup, adapterCtx } = deps;
  const {
    message,
    messageId,
    messageType,
    rawContent,
    explicitChatType,
    knownGroup,
    sender,
    senderId,
    externalMessageId,
    conversationId,
  } = admitted;
  let chatType = admitted.chatType;
  let isGroupChat = admitted.isGroupChat;
  let isConfirmedP2p = admitted.isConfirmedP2p;

  let trackedInboundId: string | null = null;
  try {
    if (deps.isMessageRecalled?.(externalMessageId)) {
      return claims.commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
    }
    if (effectiveSignal?.aborted) {
      if (deps.isMessageRecalled?.(externalMessageId)) {
        return claims.commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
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
              return claims.commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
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
              return claims.commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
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
            return claims.commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
          }
          throw err;
        }
        if (isGroupChat) {
          claims.releaseClaim();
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
      return claims.commitIgnored({ ok: true, ignored: true, reason: 'group_not_mentioned', chatType });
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
      return claims.commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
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
      return claims.commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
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
          claims.commitClaim(config.now());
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
            return claims.commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
          }
          if (attempt > 0) {
            const backoffMs = FAST_ACK_INBOUND_RETRY_BACKOFF_MS[attempt - 1]!;
            await delay(backoffMs, undefined, { signal: effectiveSignal, ref: false }).catch(() => {});
            if (deps.isMessageRecalled?.(externalMessageId)) {
              if (trackedInboundId) {
                deps.onInboundAborted?.(trackedInboundId);
                trackedInboundId = null;
              }
              return claims.commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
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
        claims.commitClaim(dispatchedAt, {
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
        claims.releaseClaim();
        deps.onDispatchError?.(err, inbound);
        throw err;
      }
    }

    if (isConfirmedP2p && conversationId) {
      deps.onConversationId(conversationId);
    }
    claims.commitClaim(config.now());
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
      return claims.commitIgnored({ ok: true, ignored: true, reason: 'message_recalled', externalMessageId });
    }
    if (trackedInboundId) {
      deps.onInboundAborted?.(trackedInboundId);
      trackedInboundId = null;
    }
    claims.releaseClaim();
    if (err instanceof FeishuApiError && err.code === 'FEISHU_RESOURCE_UNAVAILABLE') {
      return webhookError(503, 'RESOURCE_UNAVAILABLE', 'Feishu attachment temporarily unavailable');
    }
    throw err;
  } finally {
    claims.notifyStageSettled();
  }
}
