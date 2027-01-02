import type {
  GatewayRoStore,
  ImAdapterContext,
  ImAttachment,
  ImDeliveryReceipt,
  WireSyncAction,
} from '../../gateway/src/index.ts';
import type { FeishuApiClient } from './api-client.ts';
import { FeishuApiError, isFeishuInvalidTokenResponse } from './http-timeout.ts';
import {
  buildRoutedFeishuInboundMessage,
  normalizeFeishuIssueId,
  resolveFeishuIssueReplyTargetActor,
} from './issue-routing.ts';
import { buildIssueReminderCard, type FeishuOwnerRequestCardContext } from './markdown.ts';
import {
  isBotMentionedInMessage,
  parseFeishuCreateTime,
} from './message-parser/post-and-mentions.ts';
import { prependQuotedContextToText } from './message-parser/summary.ts';
import type {
  FeishuBotIdentity,
  FeishuInboundContext,
  FeishuInteractiveCard,
  FeishuSendOptions,
  ResolvedFeishuConfig,
} from './types.ts';
import { resolveInboundChatQueue, type ChatSerialQueue } from './webhook.ts';
import {
  extractFeishuSenderIds,
  inspectFeishuInboundSender,
  logFeishuSecurityWarn,
  notifyBudgetBlock,
  verifyFeishuOwnerIdentity,
  type EventDeduplicator,
  type FeishuOwnerVerifyResult,
} from './webhook-security.ts';

export {
  extractFeishuSenderIds,
  verifyFeishuOwnerIdentity,
  type FeishuOwnerVerifyResult,
};

export interface FeishuInboundPollContext extends FeishuInboundContext {
  channel: 'feishu';
  apiClient: FeishuApiClient;
  dedup: EventDeduplicator;
  chatQueue?: ChatSerialQueue;
  adapterCtx: ImAdapterContext;
  getInboundStartTimeSec: () => number;
  setInboundStartTimeSec: (sec: number) => void;
  getPollChatId?: () => string | null;
  buildInboundContent: (
    messageId: string,
    messageType: string,
    rawContent: string,
    mentions: unknown,
    botIdentity?: FeishuBotIdentity,
    opts?: { signal?: AbortSignal },
  ) => Promise<{ text: string; routingText?: string; attachments: ImAttachment[] }>;
  resolveBotIdentity?: (
    mentions: unknown,
    messageType: string,
    rawContent: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<FeishuBotIdentity>;
  resolveChatType?: (
    chatId: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<string | null>;
  onInboundSuccess: () => void;
  onInboundError: (detail: string) => void;
  signal?: AbortSignal;
}

export interface FeishuSyncPollContext {
  config: ResolvedFeishuConfig;
  roStore: GatewayRoStore;
  getSyncCursor: () => number;
  advanceSyncCursor: (seq: number) => void;
  isIssueNotified: (issueId: string) => boolean;
  markIssueNotified: (issueId: string) => void;
  clearIssueNotified: (issueId: string) => void;
  sendCard: (
    receiveId: string,
    card: FeishuInteractiveCard,
    opts?: FeishuSendOptions,
  ) => Promise<ImDeliveryReceipt>;
  recordIssueMessage?: (messageId: string, issueId: string) => void;
  isInboxSeqAlreadyDelivered?: (inboxSeq: number) => boolean | Promise<boolean>;
  onOwnerRequestDelivered?: (inboxSeq: number, deliveredAtMs: number) => void;
  resolveTargetChatId?: () => string | null;
  onSyncSuccess?: (info: { pushed: number }) => void;
  onSyncRetryableFailure?: (info: { detail?: string; retryAfterMs?: number }) => void;
  onSyncWaitingForTarget?: (issueId: string) => void;
  onErrorDetail: (detail: string | undefined) => void;
  signal?: AbortSignal;
}

function parseOptionalEditTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.trunc(raw * 1000) : Math.trunc(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n < 1e11 ? Math.trunc(n * 1000) : Math.trunc(n);
      }
    }
  }
  return null;
}

/**
 * Poll Feishu Open API `GET /im/v1/messages` once for NAT-friendly inbound reception
 * without requiring a public webhook ingress.
 */
export async function runFeishuInboundPollOnce(
  ctx: FeishuInboundPollContext,
): Promise<number> {
  let delivered = 0;
  const chatId = ctx.getPollChatId ? ctx.getPollChatId() : ctx.config.defaultChatId;
  if (!chatId) {
    return 0;
  }
  const maxPages = 5;

  if (!ctx.config.ownerOpenId?.trim() && !ctx.config.ownerUserId?.trim()) {
    const detail = 'Feishu inbound requires ownerOpenId or ownerUserId to be configured';
    logFeishuSecurityWarn(ctx.config, 'feishu.inbound.owner_not_configured', {
      source: 'poll',
      chatId,
    });
    ctx.onInboundError(detail);
    return 0;
  }

  let commitsChanged = false;
  let failed = false;
  try {
    let pageToken: string | undefined;
    // Keep start_time immutable across all pages of this pagination sequence so page_token remains valid.
    const queryStartTimeSec = ctx.getInboundStartTimeSec();
    const commits = ctx.dedup.getPollCommits(chatId);
    const chatQueue = resolveInboundChatQueue(ctx);
    let maxProcessedSec = queryStartTimeSec;
    let committedPageMaxSec = queryStartTimeSec;
    let watermarkBlocked = false;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
      if (ctx.signal?.aborted) {
        failed = true;
        watermarkBlocked = true;
        break;
      }
      const fetchOpts = ctx.signal ? { signal: ctx.signal } : undefined;
      let { res, data } = await ctx.apiClient.fetchMessagesPage(
        chatId,
        queryStartTimeSec,
        false,
        pageToken,
        fetchOpts,
      );
      // Retry once with fresh token on token expiry / invalidation
      if (isFeishuInvalidTokenResponse(res.status, data.code)) {
        ({ res, data } = await ctx.apiClient.fetchMessagesPage(
          chatId,
          queryStartTimeSec,
          true,
          pageToken,
          fetchOpts,
        ));
      }

      if (!res.ok || data.code !== 0) {
        ctx.onInboundError(data.msg ?? `Feishu poll HTTP ${res.status} (code=${String(data.code)})`);
        failed = true;
        watermarkBlocked = true;
        break;
      }

      const items = Array.isArray(data.data?.items) ? data.data!.items : [];
      const now = ctx.config.now();

      let abortedMidPage = false;
      const abortPage = (releaseIds?: string[]): void => {
        if (releaseIds) ctx.dedup.release(releaseIds);
        abortedMidPage = true;
        failed = true;
        watermarkBlocked = true;
      };
      for (const rawItem of items) {
        if (ctx.signal?.aborted) {
          abortPage();
          break;
        }
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        const messageId =
          typeof item.message_id === 'string' ? item.message_id : '';
        if (!messageId) continue;

        const { feishuCreatedAtMs, receivedAt } = parseFeishuCreateTime(item.create_time, now);
        const itemSec = Math.floor(receivedAt / 1000);

        if (item.deleted === true) {
          if (!watermarkBlocked) maxProcessedSec = Math.max(maxProcessedSec, itemSec);
          continue;
        }

        const { senderIds: extractedSenderIds, rawSenderId, isValidUserSender } =
          inspectFeishuInboundSender(item.sender, ctx.config.appId);

        // Ignore bot's own messages and any non-user sender_type (e.g. 'app', 'anonymous')
        if (!isValidUserSender) {
          if (!watermarkBlocked) maxProcessedSec = Math.max(maxProcessedSec, itemSec);
          continue;
        }

        const editTimeMs = parseOptionalEditTimestampMs(item.update_time);
        const isEditedItem =
          editTimeMs !== null && feishuCreatedAtMs !== null && editTimeMs > feishuCreatedAtMs;
        const editVersionKey = isEditedItem ? `${messageId}:edit:${editTimeMs}` : null;
        const editItemSec =
          editTimeMs !== null ? Math.max(itemSec, Math.floor(editTimeMs / 1000)) : itemSec;
        const hasBaseCommitted = commits.has(messageId) || ctx.dedup.isSeen(messageId, now);

        if (!isEditedItem) {
          if (commits.has(messageId)) {
            if (!watermarkBlocked) maxProcessedSec = Math.max(maxProcessedSec, itemSec);
            continue;
          }
        } else if (editVersionKey && commits.has(editVersionKey)) {
          if (!watermarkBlocked) maxProcessedSec = Math.max(maxProcessedSec, itemSec);
          continue;
        }

        let ownerCheck = verifyFeishuOwnerIdentity(ctx.config, extractedSenderIds);
        if (
          !ownerCheck.ok &&
          ownerCheck.code === 'FORBIDDEN' &&
          !ctx.config.ownerOpenId?.trim() &&
          Boolean(ctx.config.ownerUserId?.trim()) &&
          !extractedSenderIds.userId &&
          Boolean(extractedSenderIds.openId && /^ou_[A-Za-z0-9_-]+$/.test(extractedSenderIds.openId))
        ) {
          const configuredOwnerUserId = ctx.config.ownerUserId!.trim();
          let resolvedOwnerOpenId: string | null = null;
          try {
            resolvedOwnerOpenId = await ctx.apiClient.resolveOpenIdByUserId(
              configuredOwnerUserId,
              ctx.signal ? { signal: ctx.signal } : undefined,
            );
          } catch (resolveErr) {
            if (!ctx.signal?.aborted) {
              ctx.onInboundError(resolveErr instanceof Error ? resolveErr.message : String(resolveErr));
            }
            failed = true;
            watermarkBlocked = true;
            break;
          }
          if (resolvedOwnerOpenId) {
            ownerCheck = verifyFeishuOwnerIdentity(
              { ...ctx.config, ownerOpenId: resolvedOwnerOpenId },
              extractedSenderIds,
            );
            if (ownerCheck.ok) {
              ownerCheck = { ok: true, operatorIdentity: configuredOwnerUserId };
            }
          } else if (ctx.config.inboundMode === 'poll') {
            ctx.onInboundError(
              'Feishu poll mode with ownerUserId-only requires contact:user.base:readonly permission or LEAF_FEISHU_OWNER_OPEN_ID',
            );
          }
        }
        if (!ownerCheck.ok) {
          if (ownerCheck.code === 'OWNER_NOT_CONFIGURED') {
            const detail = 'Feishu inbound requires ownerOpenId or ownerUserId to be configured';
            logFeishuSecurityWarn(ctx.config, 'feishu.inbound.owner_not_configured', {
              source: 'poll',
              chatId,
              messageId,
            });
            ctx.onInboundError(detail);
            failed = true;
            watermarkBlocked = true;
            break;
          }
          // Track poll-side rejections under a poll-only key so a subsequent webhook carrying
          // fuller sender identity (e.g. user_id matching ownerUserId) is not falsely deduplicated.
          const pollRejectKey = `poll_rejected:${messageId}`;
          if (!ctx.dedup.isSeen(messageId, now) && !ctx.dedup.isSeen(pollRejectKey, now)) {
            logFeishuSecurityWarn(ctx.config, 'feishu.inbound.non_owner_rejected', {
              source: 'poll',
              messageId,
              chatId: (typeof item.chat_id === 'string' && item.chat_id) || chatId,
              senderId: rawSenderId,
            });
            ctx.dedup.commit([pollRejectKey], now);
          }
          if (!watermarkBlocked) maxProcessedSec = Math.max(maxProcessedSec, itemSec);
          continue;
        }

        const senderId = ownerCheck.operatorIdentity;
        const isEditRedelivery = Boolean(editVersionKey && hasBaseCommitted);
        const effectiveMessageId = isEditRedelivery ? editVersionKey! : messageId;
        const dedupIds =
          !isEditRedelivery && editVersionKey
            ? [messageId, editVersionKey]
            : [effectiveMessageId];
        if (!ctx.dedup.claim(dedupIds, now)) {
          const conflict = ctx.dedup.getConflictState(dedupIds, now);
          if (conflict.status === 'committed') {
            commits.set(messageId, itemSec);
            if (editVersionKey) commits.set(editVersionKey, editItemSec);
            commitsChanged = true;
            if (!watermarkBlocked) maxProcessedSec = Math.max(maxProcessedSec, itemSec);
          } else {
            // In-flight conflict: do NOT advance poll cursor past this message so a subsequent
            // poll can re-process it if the concurrent handler fails and releases its claim.
            watermarkBlocked = true;
          }
          continue;
        }
        const conversationId =
          (typeof item.chat_id === 'string' && item.chat_id) || chatId;
        // Claim first so duplicates can return immediately. Queue before the first
        // async lookup so neither transport can overtake the other in this chat.
        await chatQueue.run(conversationId, async () => {
          if (ctx.signal?.aborted) {
            return abortPage(dedupIds);
          }
          const explicitChatType =
            typeof item.chat_type === 'string' && item.chat_type.trim()
              ? item.chat_type.trim().toLowerCase()
              : null;
          const alreadyKnownGroup = Boolean(conversationId && ctx.isKnownGroupChatId?.(conversationId));

          let itemChatType: string;
          let isGroupChat: boolean;
          let isConfirmedP2p = false;

          if (explicitChatType !== null) {
            if (alreadyKnownGroup) {
              itemChatType = explicitChatType !== 'p2p' ? explicitChatType : 'group';
              isGroupChat = true;
            } else if (explicitChatType === 'p2p') {
              itemChatType = 'p2p';
              isGroupChat = false;
              isConfirmedP2p = true;
            } else {
              itemChatType = explicitChatType;
              isGroupChat = true;
              if (conversationId) {
                ctx.onGroupChatId?.(conversationId);
              }
            }
          } else if (alreadyKnownGroup) {
            itemChatType = 'group';
            isGroupChat = true;
          } else if (conversationId && ctx.resolveChatType) {
            let resolvedMode: string | null = null;
            try {
              resolvedMode = await ctx.resolveChatType(
                conversationId,
                ctx.signal ? { signal: ctx.signal } : undefined,
              );
            } catch (err) {
              if (!ctx.signal?.aborted) {
                ctx.onInboundError(err instanceof Error ? err.message : String(err));
              }
              return abortPage(dedupIds);
            }
            if (ctx.signal?.aborted) {
              return abortPage(dedupIds);
            }
            const normalizedMode = typeof resolvedMode === 'string' ? resolvedMode.trim().toLowerCase() : '';
            if (normalizedMode === 'p2p' && !ctx.isKnownGroupChatId?.(conversationId)) {
              itemChatType = 'p2p';
              isGroupChat = false;
              isConfirmedP2p = true;
            } else if (normalizedMode && normalizedMode !== 'p2p') {
              itemChatType = normalizedMode;
              isGroupChat = true;
              ctx.onGroupChatId?.(conversationId);
            } else {
              // Fail closed when chat_type is missing and cannot be verified as p2p.
              itemChatType = 'unknown';
              isGroupChat = true;
            }
          } else {
            // Fail closed when chat_type is missing and no resolver is available.
            itemChatType = 'unknown';
            isGroupChat = true;
          }

          const messageType =
            (typeof item.msg_type === 'string' && item.msg_type) ||
            (typeof item.message_type === 'string' && item.message_type) ||
            'text';
          const bodyObj =
            item.body && typeof item.body === 'object'
              ? (item.body as Record<string, unknown>)
              : null;
          const rawContent =
            (typeof bodyObj?.content === 'string' && bodyObj.content) ||
            (typeof item.content === 'string' && item.content) ||
            '{}';

          let botIdentity: FeishuBotIdentity = { botOpenId: ctx.config.botOpenId, appId: ctx.config.appId };
          if (ctx.resolveBotIdentity) {
            try {
              botIdentity = await ctx.resolveBotIdentity(
                item.mentions,
                messageType,
                rawContent,
                ctx.signal ? { signal: ctx.signal } : undefined,
              );
            } catch (err) {
              if (ctx.signal?.aborted) {
                return abortPage(dedupIds);
              }
              if (isGroupChat) {
                ctx.onInboundError(err instanceof Error ? err.message : String(err));
                return abortPage(dedupIds);
              }
              // In confirmed p2p chat, botIdentity is only used for optional @bot mention stripping.
            }
          }

          if (ctx.signal?.aborted) {
            return abortPage(dedupIds);
          }

          if (isGroupChat && !isBotMentionedInMessage(item.mentions, messageType, rawContent, botIdentity)) {
            ctx.dedup.commit(dedupIds, now);
            commits.set(messageId, itemSec);
            if (editVersionKey) commits.set(editVersionKey, editItemSec);
            commitsChanged = true;
            if (!watermarkBlocked) maxProcessedSec = Math.max(maxProcessedSec, itemSec);
            return;
          }

          const acceptedAtMs = ctx.config.now();
          ctx.onAcceptedUserMessage?.(effectiveMessageId, {
            conversationId,
            feishuCreatedAtMs,
            acceptedAtMs,
          });

          try {
            const { text: builtText, routingText, attachments } = await ctx.buildInboundContent(
              messageId,
              messageType,
              rawContent,
              item.mentions,
              botIdentity,
              ctx.signal ? { signal: ctx.signal } : undefined,
            );
            if (ctx.signal?.aborted) {
              throw new Error('Feishu inbound poll aborted');
            }
            const text = isEditRedelivery
              ? (builtText ? `[消息已编辑] ${builtText}` : '[消息已编辑]')
              : builtText;

            const inbound = buildRoutedFeishuInboundMessage({
              channel: ctx.channel,
              rawMessage: item,
              externalMessageId: effectiveMessageId,
              conversationId,
              senderId,
              senderName: `user:${senderId}`,
              text,
              ...(routingText !== undefined ? { routingText } : {}),
              attachments,
              receivedAt: isEditRedelivery && editTimeMs !== null ? editTimeMs : receivedAt,
              feishuCreatedAtMs,
              channelMeta: {
                source: 'poll',
                chatType: itemChatType,
                messageType,
                isOwner: true,
                ...(isEditRedelivery
                  ? { editedMessageId: messageId, editedAtMs: editTimeMs }
                  : {}),
              },
              defaultTargetActorId: ctx.config.defaultTargetActorId,
              lookupIssueByMessageId: ctx.lookupIssueByMessageId,
              lookupInboxSeqByMessageId: ctx.lookupInboxSeqByMessageId,
              roStore: ctx.roStore,
              onStaleIssueRef: ctx.onStaleIssueRef,
              onAmbiguousIssueRef: ctx.onAmbiguousIssueRef,
            });
            const { routeHint } = inbound;
            if (!routeHint.issueId && isEditRedelivery && ctx.lookupIssueByMessageId) {
              const mappedOrigIssue = ctx.lookupIssueByMessageId(messageId);
              if (mappedOrigIssue) {
                const existingIssue = ctx.roStore?.getIssueById?.(mappedOrigIssue) ?? null;
                const editTargetActorId = existingIssue
                  ? resolveFeishuIssueReplyTargetActor(
                      ctx.roStore,
                      existingIssue,
                      ctx.config.defaultTargetActorId,
                    )
                  : routeHint.targetActorId;
                inbound.routeHint = {
                  ...routeHint,
                  targetActorId: editTargetActorId,
                  issueId: mappedOrigIssue,
                  issueReplyRoute: 'assignee',
                };
              }
            }

            if (
              inbound.replyToExternalId &&
              ctx.resolveQuotedContext
            ) {
              try {
                const quoted = await ctx.resolveQuotedContext(
                  inbound.replyToExternalId,
                  botIdentity,
                  ctx.signal ? { signal: ctx.signal } : undefined,
                );
                if (ctx.signal?.aborted) {
                  throw new Error('Feishu inbound poll aborted');
                }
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
                if (ctx.signal?.aborted || (err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED')) {
                  throw err;
                }
                logFeishuSecurityWarn(ctx.config, 'feishu.inbound_quote.enrich_failed', {
                  source: 'poll',
                  messageId,
                  parentMessageId: inbound.replyToExternalId,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }

            const reason = ctx.adapterCtx.workspaceBudgetBlock?.();
            if (reason) {
              await notifyBudgetBlock(ctx.sendText, inbound, reason);
              ctx.onInboundAborted?.(effectiveMessageId);
            } else {
              await ctx.adapterCtx.onInbound(inbound);
              const finalIssueId = inbound.routeHint?.issueId ?? routeHint.issueId;
              if (finalIssueId) {
                ctx.recordIssueMessage?.(messageId, finalIssueId);
                if (effectiveMessageId !== messageId) {
                  ctx.recordIssueMessage?.(effectiveMessageId, finalIssueId);
                }
              }
              if (isConfirmedP2p && conversationId) ctx.onConversationId(conversationId);
              ctx.onInboundDispatched?.(effectiveMessageId, ctx.config.now());
              delivered += 1;
            }
            const dispatchedAt = ctx.config.now();
            ctx.dedup.commit(dedupIds, dispatchedAt);
            commits.set(messageId, itemSec);
            if (editVersionKey) commits.set(editVersionKey, editItemSec);
            commitsChanged = true;
            ctx.onEventAt(dispatchedAt);
            if (!watermarkBlocked) maxProcessedSec = Math.max(maxProcessedSec, itemSec);
          } catch (err) {
            ctx.onInboundAborted?.(effectiveMessageId);
            ctx.dedup.release(dedupIds);
            throw err;
          }
        });
        if (abortedMidPage) break;
      }

      if (abortedMidPage) {
        break;
      }

      if (data.data?.has_more) {
        const nextToken =
          typeof data.data.page_token === 'string' ? data.data.page_token.trim() : '';
        if (!nextToken) {
          ctx.onInboundError('Feishu poll response had has_more=true without a valid page_token');
          failed = true;
          watermarkBlocked = true;
          break;
        }
        committedPageMaxSec = maxProcessedSec;
        if (ctx.signal?.aborted) {
          failed = true;
          watermarkBlocked = true;
          break;
        }
        pageToken = nextToken;
      } else {
        committedPageMaxSec = maxProcessedSec;
        break;
      }
    }

    if (committedPageMaxSec > ctx.getInboundStartTimeSec()) {
      ctx.setInboundStartTimeSec(committedPageMaxSec);
      commitsChanged = true;
    }
  } catch (err) {
    failed = true;
    if (!ctx.signal?.aborted) {
      ctx.onInboundError(err instanceof Error ? err.message : String(err));
    }
  }

  // A later dispatch can fail after earlier messages in the same page succeeded.
  try {
    if (commitsChanged) ctx.dedup.savePollCommits(chatId, ctx.getInboundStartTimeSec());
    if (!failed) ctx.onInboundSuccess();
  } catch (err) {
    ctx.onInboundError(err instanceof Error ? err.message : String(err));
  }

  return delivered;
}

interface FeishuOpenOwnerRequest extends FeishuOwnerRequestCardContext {
  readonly inboxSeq: number;
  readonly requestRef: string;
}

function isClosedIssueStatus(status: string | null | undefined): boolean {
  return (
    status === 'done' ||
    status === 'cancelled' ||
    status === 'closed' ||
    status === 'not_planned'
  );
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function extractIssueIdForSyncAction(action: WireSyncAction): string | null {
  if (
    action.entity_type === 'issue' &&
    (action.op === 'upsert' ||
      action.op === 'create' ||
      action.op === 'update' ||
      action.op === 'event' ||
      action.op === 'owner_requests_resolved')
  ) {
    return normalizeFeishuIssueId(action.entity_id);
  }
  if (action.entity_type === 'inbox' && action.op === 'upsert') {
    const payload = asRecord(action.payload);
    if (!payload) return null;
    const isNeedsReply =
      payload.needsReply === true ||
      payload.needs_reply === true ||
      (typeof payload.requestRef === 'string' && payload.requestRef.trim().length > 0) ||
      (typeof payload.request_ref === 'string' && payload.request_ref.trim().length > 0);
    if (!isNeedsReply) {
      return null;
    }
    return normalizeFeishuIssueId(payload.refId ?? payload.ref_id);
  }
  if (action.entity_type === 'owner_request') {
    const payload = asRecord(action.payload);
    return normalizeFeishuIssueId(payload?.issueId ?? payload?.issue_id ?? action.entity_id);
  }
  return null;
}

function extractFallbackRequestFromAction(action: WireSyncAction): FeishuOpenOwnerRequest | null {
  if (action.entity_type !== 'inbox' || action.op !== 'upsert') return null;
  const payload = asRecord(action.payload);
  if (!payload) return null;
  const rawRef =
    (typeof payload.requestRef === 'string' && payload.requestRef.trim()) ||
    (typeof payload.request_ref === 'string' && payload.request_ref.trim()) ||
    '';
  const isNeedsReply = payload.needsReply === true || payload.needs_reply === true || Boolean(rawRef);
  if (!isNeedsReply) return null;
  const rawSeq = Number(payload.seq ?? action.entity_id);
  const inboxSeq = Number.isFinite(rawSeq) && rawSeq > 0 ? Math.trunc(rawSeq) : action.seq;
  return {
    inboxSeq,
    requestRef: rawRef || 'Q',
    senderId: typeof payload.senderId === 'string' ? payload.senderId : null,
    summary:
      typeof payload.summary === 'string'
        ? payload.summary
        : typeof payload.text === 'string'
          ? payload.text
          : null,
  };
}

export function buildOwnerRequestDedupKey(
  issueId: string,
  req: Pick<FeishuOpenOwnerRequest, 'inboxSeq' | 'requestRef' | 'requestNum'>,
): string {
  const ref =
    req.requestRef?.trim() ||
    (typeof req.requestNum === 'number' && Number.isFinite(req.requestNum) && req.requestNum > 0
      ? `Q${Math.trunc(req.requestNum)}`
      : 'Q');
  return `${issueId}#req:${ref}:${req.inboxSeq}`;
}

/**
 * Poll `sync_actions` once and push interactive reminder cards exclusively for open
 * `owner_requests` (`Q1`...), deduplicated per request so follow-up questions on the
 * same issue are never dropped or re-spammed.
 */
export async function runFeishuSyncPollOnce(
  ctx: FeishuSyncPollContext,
): Promise<number> {
  let pushed = 0;
  const resolveTargetChatId = (): string | null => {
    const raw = ctx.resolveTargetChatId ? ctx.resolveTargetChatId() : ctx.config.defaultChatId;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  };
  let hadAnyError = false;
  try {
    let hasMore = true;
    while (hasMore) {
      if (ctx.signal?.aborted) return pushed;
      const page = ctx.roStore.getSync(ctx.getSyncCursor(), 200);
      for (const action of page.actions) {
        if (ctx.signal?.aborted) return pushed;
        const issueId = extractIssueIdForSyncAction(action);
        if (!issueId) {
          ctx.advanceSyncCursor(action.seq);
          continue;
        }

        const issue = ctx.roStore.getIssueById(issueId);
        if (!issue) {
          ctx.advanceSyncCursor(action.seq);
          continue;
        }

        if (isClosedIssueStatus(issue.status) || issue.state === 'closed') {
          ctx.clearIssueNotified(issue.id);
          ctx.advanceSyncCursor(action.seq);
          continue;
        }

        const hasOwnerRequestQuery = typeof ctx.roStore.listIssueOwnerRequests === 'function';
        const openRequests: FeishuOpenOwnerRequest[] = hasOwnerRequestQuery
          ? ctx.roStore.listIssueOwnerRequests(issue.id, { openOnly: true, nowMs: ctx.config.now() })
          : (() => {
              const fallback = extractFallbackRequestFromAction(action);
              return fallback ? [fallback] : [];
            })();

        if (openRequests.length === 0) {
          ctx.clearIssueNotified(issue.id);
          ctx.advanceSyncCursor(action.seq);
          continue;
        }

        for (const req of openRequests) {
          if (ctx.signal?.aborted) return pushed;
          const key = buildOwnerRequestDedupKey(issue.id, req);
          if (ctx.isIssueNotified(key)) continue;
          if (ctx.isInboxSeqAlreadyDelivered && (await ctx.isInboxSeqAlreadyDelivered(req.inboxSeq))) {
            ctx.markIssueNotified(key);
            continue;
          }
          const targetChatId = resolveTargetChatId();
          if (!targetChatId) {
            ctx.onSyncWaitingForTarget?.(issue.id);
            return pushed;
          }
          const card = buildIssueReminderCard(issue, ctx.config.consoleBaseUrl, req);
          const idempotencyKey = `issue-remind:${issue.id}:req:${req.inboxSeq}`;
          const receipt = await ctx.sendCard(targetChatId, card, {
            idempotencyKey,
            issueId: issue.id,
            ...(req.inboxSeq > 0 ? { inboxSeq: req.inboxSeq } : {}),
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
          if (receipt.ok) {
            if (receipt.externalMessageId) {
              ctx.recordIssueMessage?.(receipt.externalMessageId, issue.id);
            }
            if (req.inboxSeq > 0) {
              ctx.onOwnerRequestDelivered?.(req.inboxSeq, receipt.deliveredAt);
            }
            ctx.markIssueNotified(key);
            pushed += 1;
            continue;
          }
          if (ctx.signal?.aborted || receipt.error?.code === 'FEISHU_ABORTED') return pushed;
          hadAnyError = true;
          ctx.onErrorDetail(receipt.error?.message);
          if (receipt.error?.retryable !== false) {
            const retryAfterMs = receipt.error?.retryAfterMs;
            ctx.onSyncRetryableFailure?.({ detail: receipt.error?.message, retryAfterMs });
            return pushed; // Preserve the cursor for retry.
          }
        }

        ctx.advanceSyncCursor(action.seq);
      }
      hasMore = page.hasMore && page.actions.length > 0;
    }
    if (!hadAnyError) {
      ctx.onSyncSuccess?.({ pushed });
    }
  } catch (err) {
    if (!ctx.signal?.aborted) {
      const detail = err instanceof Error ? err.message : String(err);
      ctx.onErrorDetail(detail);
      ctx.onSyncRetryableFailure?.({ detail });
    }
  }
  return pushed;
}
