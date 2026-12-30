import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  ImAdapterContext,
  ImDeliveryReceipt,
  ImInboundMessage,
  ImRouteTarget,
} from '../../../gateway/src/index.ts';
import type { FeishuAlertChannel } from '../alerts.ts';
import type { FeishuApiClient } from '../api-client.ts';
import { isStrictlyWithinDir } from '../api-media.ts';
import { resolveFeishuIssueReplyTargetActor } from '../issue-routing.ts';
import type { FeishuFirstReplyLatencyTracker, FeishuInboundSource } from '../latency-tracker.ts';
import { resolveDefaultAttachmentsDir, sanitizeFileToken } from '../message-parser/attachments.ts';
import type {
  FeishuBotIdentity,
  FeishuInteractiveCard,
  FeishuSendOptions,
  FeishuWebhookResult,
  ResolvedFeishuConfig,
} from '../types.ts';
import {
  type ChatSerialQueue,
  type EventDeduplicator,
  processFeishuWebhook,
  type ProcessWebhookDeps,
} from '../webhook.ts';
import {
  buildFeishuInboundContent,
  type FeishuInboundContentContext,
  resolveFeishuBotIdentity,
  resolveFeishuChatType,
  resolveFeishuQuotedContext,
} from './inbound-content.ts';
import { setBoundedMapEntry, type FeishuAdapterState } from './state.ts';

const MAX_TRACKED_INBOUND_MESSAGES = 2_048;
const MAX_TRACKED_ACK_REACTIONS = 1_024;

export interface TrackedInboundMessageState {
  conversationId: string;
  senderId: string;
  targetActorId: string;
  issueId: string | null;
  dispatched: boolean;
  recalled: boolean;
  controller: AbortController;
}

export interface TrackedAckReactionState {
  promise: Promise<string | null>;
  reactionId: string | null;
  revoked: boolean;
}

export interface FeishuInboundEventsContext extends FeishuInboundContentContext {
  readonly channel: 'feishu';
  readonly alertChannel: FeishuAlertChannel;
  readonly dedup: EventDeduplicator;
  readonly inboundChatQueue: ChatSerialQueue;
  readonly latencyTracker: FeishuFirstReplyLatencyTracker;
  getAdapterCtx(): ImAdapterContext | null;
  getStatus(): 'ready' | 'degraded' | 'stopped';
  setStatus(status: 'ready' | 'degraded' | 'stopped'): void;
  getConsecutiveInboundErrors(): number;
  hasInvalidPollDefaultChatId(): boolean;
  setLastEventAt(atMs: number): void;
  markConversationActive(atMs?: number): void;
  onP2pConversationId(conversationId: string): void;
  onInboundDispatchedReplay(signal: AbortSignal): void;
  sendCard(receiveId: string, card: FeishuInteractiveCard, opts?: FeishuSendOptions): Promise<ImDeliveryReceipt>;
  sendText(receiveId: string, text: string, opts?: FeishuSendOptions): Promise<ImDeliveryReceipt>;
  stageWsFastAckEvent(
    messageId: string,
    rawEvent: Record<string, unknown>,
    dedupIds: readonly string[],
    nowMs: number,
  ): string | null;
  clearStagedWsFastAckEvent(stageKey: string): void;
  handleStagedWsEventSettled(stageKey: string, info: { committed: boolean }): void;
}

export class FeishuInboundTracker {
  private readonly inboundMessageStates = new Map<string, TrackedInboundMessageState>();
  private readonly inboundAckReactions = new Map<string, TrackedAckReactionState>();

  registerInboundMessageSignal(
    defaultTargetActorId: string,
    messageId: string,
    meta: { conversationId: string; senderId: string },
  ): AbortSignal {
    const existing = this.inboundMessageStates.get(messageId);
    if (existing) {
      existing.conversationId = meta.conversationId;
      existing.senderId = meta.senderId;
      if (existing.recalled && !existing.controller.signal.aborted) {
        existing.controller.abort(new Error(`Feishu message ${messageId} recalled`));
      }
      return existing.controller.signal;
    }
    const controller = new AbortController();
    const state: TrackedInboundMessageState = {
      conversationId: meta.conversationId,
      senderId: meta.senderId,
      targetActorId: defaultTargetActorId,
      issueId: null,
      dispatched: false,
      recalled: false,
      controller,
    };
    setBoundedMapEntry(this.inboundMessageStates, messageId, state, MAX_TRACKED_INBOUND_MESSAGES);
    return controller.signal;
  }

  markInboundDispatchedState(
    messageId: string,
    meta: { conversationId: string; senderId: string; targetActorId: string; issueId?: string | null },
  ): void {
    const existing = this.inboundMessageStates.get(messageId);
    if (existing) {
      existing.dispatched = true;
      existing.conversationId = meta.conversationId;
      existing.senderId = meta.senderId;
      existing.targetActorId = meta.targetActorId;
      existing.issueId = meta.issueId ?? existing.issueId;
      return;
    }
    const state: TrackedInboundMessageState = {
      conversationId: meta.conversationId,
      senderId: meta.senderId,
      targetActorId: meta.targetActorId,
      issueId: meta.issueId ?? null,
      dispatched: true,
      recalled: false,
      controller: new AbortController(),
    };
    setBoundedMapEntry(this.inboundMessageStates, messageId, state, MAX_TRACKED_INBOUND_MESSAGES);
  }

  isInboundMessageRecalled(messageId: string): boolean {
    return this.inboundMessageStates.get(messageId)?.recalled === true;
  }

  private resolveConfiguredAttachmentsDir(config: ResolvedFeishuConfig): string {
    return config.attachmentsDir || resolveDefaultAttachmentsDir({ dataDir: config.dataDir });
  }

  private async cleanupRecalledMessageAttachments(
    config: ResolvedFeishuConfig,
    messageId: string,
  ): Promise<void> {
    const safePrefix = `${sanitizeFileToken(messageId)}_`;
    if (!safePrefix || safePrefix === '_') return;
    const rawDir = this.resolveConfiguredAttachmentsDir(config);
    let realDir: string;
    try {
      const st = await fsp.lstat(rawDir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      realDir = await fsp.realpath(rawDir);
    } catch {
      return;
    }
    try {
      const entries = await fsp.readdir(realDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.name.startsWith(safePrefix)) continue;
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const targetPath = path.resolve(realDir, entry.name);
        if (!isStrictlyWithinDir(targetPath, realDir)) continue;
        let lst: fs.Stats;
        try {
          lst = await fsp.lstat(targetPath);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        await fsp.unlink(targetPath).catch(() => {});
      }
    } catch {
      /* best-effort cleanup */
    }
  }

  fireInboundAckReaction(ctx: FeishuInboundEventsContext, messageId: string): void {
    const emoji = ctx.config.ackReactionEmoji;
    if (!emoji || !messageId || !ctx.config.appId || !ctx.config.appSecret) return;
    if (this.isInboundMessageRecalled(messageId)) return;
    if (this.inboundAckReactions.has(messageId)) return;
    const lifecycleSignal = ctx.getLifecycleSignal();
    const state: TrackedAckReactionState = {
      promise: Promise.resolve(null),
      reactionId: null,
      revoked: false,
    };
    setBoundedMapEntry(this.inboundAckReactions, messageId, state, MAX_TRACKED_ACK_REACTIONS);
    state.promise = ctx.apiClient
      .addMessageReaction(messageId, emoji, {
        timeoutMs: ctx.config.ackReactionTimeoutMs,
        ...(lifecycleSignal ? { signal: lifecycleSignal } : {}),
      })
      .then((res) => {
        ctx.latencyTracker.recordAckReactionCompleted(messageId, ctx.config.now());
        const rid = typeof res.reactionId === 'string' && res.reactionId.trim() ? res.reactionId.trim() : null;
        state.reactionId = rid;
        if (state.revoked && rid) {
          this.inboundAckReactions.delete(messageId);
          void ctx.apiClient
            .deleteMessageReaction(messageId, rid, {
              timeoutMs: ctx.config.ackReactionTimeoutMs,
              ...(lifecycleSignal ? { signal: lifecycleSignal } : {}),
            })
            .catch(() => {});
        }
        return rid;
      })
      .catch((err) => {
        if (this.inboundAckReactions.get(messageId) === state) {
          this.inboundAckReactions.delete(messageId);
        }
        if (!lifecycleSignal?.aborted && ctx.getStatus() !== 'stopped') {
          ctx.logWarn('feishu.ack_reaction.failed', {
            messageId,
            emoji,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return null;
      });
  }

  revokeInboundAckReaction(ctx: FeishuInboundEventsContext, messageId: string): void {
    const state = this.inboundAckReactions.get(messageId);
    if (!state) return;
    state.revoked = true;
    this.inboundAckReactions.delete(messageId);
    if (!ctx.config.appId || !ctx.config.appSecret) return;
    const lifecycleSignal = ctx.getLifecycleSignal();
    if (ctx.getStatus() === 'stopped' || lifecycleSignal?.aborted) return;
    if (state.reactionId) {
      void ctx.apiClient
        .deleteMessageReaction(messageId, state.reactionId, {
          timeoutMs: ctx.config.ackReactionTimeoutMs,
          ...(lifecycleSignal ? { signal: lifecycleSignal } : {}),
        })
        .catch((err) => {
          if (!lifecycleSignal?.aborted && ctx.getStatus() !== 'stopped') {
            ctx.logWarn('feishu.ack_reaction.revoke_failed', {
              messageId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });
    }
  }

  handleAcceptedUserMessage(
    ctx: FeishuInboundEventsContext,
    messageId: string,
    source: FeishuInboundSource,
    meta?: { conversationId: string; feishuCreatedAtMs: number | null; acceptedAtMs: number },
  ): void {
    const acceptedAtMs = meta?.acceptedAtMs ?? ctx.config.now();
    const conversationId =
      meta?.conversationId ?? ctx.state.lastConversationId ?? ctx.config.defaultChatId ?? 'default';
    ctx.markConversationActive(acceptedAtMs);
    const lifecycleSignal = ctx.getLifecycleSignal();
    void ctx.apiClient.warmTenantAccessToken(lifecycleSignal ? { signal: lifecycleSignal } : undefined).catch(() => {});
    ctx.latencyTracker.recordInboundAccepted({
      externalMessageId: messageId,
      conversationId,
      source,
      feishuCreatedAtMs: meta?.feishuCreatedAtMs ?? null,
      acceptedAtMs,
    });
    if (!ctx.getAdapterCtx()?.workspaceBudgetBlock?.()) {
      this.fireInboundAckReaction(ctx, messageId);
    }
  }

  async handleMessageRecalled(
    ctx: FeishuInboundEventsContext,
    params: {
      recalledMessageId: string;
      chatId: string;
      recallTimeMs: number | null;
      source: 'webhook' | 'ws';
    },
  ): Promise<void> {
    const { recalledMessageId, chatId, recallTimeMs, source } = params;
    const tracked = this.inboundMessageStates.get(recalledMessageId);
    const mappedIssueId = tracked?.issueId ?? ctx.state.resolveIssueByMessageId(recalledMessageId);
    // Security gate: ignore recalls for messages that were never accepted from the verified Owner.
    if (!tracked && !mappedIssueId) {
      return;
    }

    const wasDispatched = Boolean(tracked?.dispatched || (!tracked && mappedIssueId));
    if (tracked) {
      tracked.recalled = true;
      if (!tracked.controller.signal.aborted) {
        tracked.controller.abort(new Error(`Feishu message ${recalledMessageId} recalled`));
      }
    }

    ctx.latencyTracker.cancelInbound(recalledMessageId);
    this.revokeInboundAckReaction(ctx, recalledMessageId);
    await this.cleanupRecalledMessageAttachments(ctx.config, recalledMessageId);

    const adapterCtx = ctx.getAdapterCtx();
    if (wasDispatched && adapterCtx) {
      const conversationId =
        tracked?.conversationId ||
        chatId ||
        ctx.state.lastConversationId ||
        ctx.config.defaultChatId ||
        'feishu-recall';
      const senderId =
        tracked?.senderId ||
        ctx.config.ownerOpenId ||
        ctx.config.ownerUserId ||
        'owner';
      const roStore = ctx.state.roStore;
      const resolvedTargetActorId =
        tracked?.targetActorId?.trim() ||
        (mappedIssueId && roStore && typeof roStore.getIssueById === 'function'
          ? (() => {
              const issue = roStore.getIssueById(mappedIssueId);
              return issue
                ? resolveFeishuIssueReplyTargetActor(roStore, issue, ctx.config.defaultTargetActorId)
                : ctx.config.defaultTargetActorId;
            })()
          : ctx.config.defaultTargetActorId);
      const rootId =
        typeof roStore?.getRootActorId === 'function' ? roStore.getRootActorId().trim() || null : null;
      const isRootTarget =
        resolvedTargetActorId === 'root' || (rootId !== null && resolvedTargetActorId === rootId);
      const coordinatorTarget = rootId ?? ctx.config.defaultTargetActorId;
      const noticeRouteHint: ImRouteTarget = {
        targetActorId: resolvedTargetActorId,
        readUrgency: 'now',
        ...(mappedIssueId
          ? {
              issueId: mappedIssueId,
              ...(!isRootTarget && coordinatorTarget !== resolvedTargetActorId
                ? {
                    fallbackTargetActorId: coordinatorTarget,
                    ccTargetActorId: coordinatorTarget,
                  }
                : {}),
            }
          : {}),
      };
      const issueClause = mappedIssueId ? `（关联工单 ${mappedIssueId}）` : '';
      const noticeText = `[系统通知：Owner 已在飞书撤回消息 ${recalledMessageId}${issueClause}，请停止基于该消息的未确认操作]`;
      const receivedAt = recallTimeMs ?? ctx.config.now();
      const noticeInbound: ImInboundMessage = {
        channel: ctx.channel,
        externalMessageId: `${recalledMessageId}:recalled`,
        conversationId,
        senderId,
        senderName: `user:${senderId}`,
        text: noticeText,
        receivedAt,
        routeHint: noticeRouteHint,
        channelMeta: {
          source,
          messageType: 'system_recall_notice',
          isOwner: true,
          recalledMessageId,
          ...(recallTimeMs !== null ? { recallTimeMs } : {}),
        },
      };
      await adapterCtx.onInbound(noticeInbound);
    }
  }
}

export function buildSharedInboundHooks(
  ctx: FeishuInboundEventsContext,
  tracker: FeishuInboundTracker,
  source: FeishuInboundSource,
  lifecycleSignal?: AbortSignal,
) {
  const resolveSignal = (explicit?: AbortSignal) => explicit ?? lifecycleSignal ?? ctx.getLifecycleSignal();
  return {
    chatQueue: ctx.inboundChatQueue,
    sendCard: (receiveId: string, card: FeishuInteractiveCard, o?: FeishuSendOptions) => {
      const signal = resolveSignal(o?.signal);
      return ctx.sendCard(receiveId, card, signal ? { ...o, signal } : o);
    },
    sendText: (receiveId: string, text: string, o?: FeishuSendOptions) => {
      const signal = resolveSignal(o?.signal);
      return ctx.sendText(receiveId, text, signal ? { ...o, signal } : o);
    },
    buildInboundContent: (
      messageId: string,
      messageType: string,
      rawContent: string,
      mentions: unknown,
      botIdentity?: FeishuBotIdentity,
      opts?: { signal?: AbortSignal; allowRetryableThrow?: boolean; backgroundRetry?: boolean },
    ) => {
      const signal = resolveSignal(opts?.signal);
      return buildFeishuInboundContent(ctx, messageId, messageType, rawContent, mentions, botIdentity, {
        ...(signal ? { signal } : {}),
        ...(opts?.allowRetryableThrow !== undefined ? { allowRetryableThrow: opts.allowRetryableThrow } : {}),
        ...(opts?.backgroundRetry !== undefined ? { backgroundRetry: opts.backgroundRetry } : {}),
      });
    },
    resolveQuotedContext: (
      parentMessageId: string,
      botIdentity?: FeishuBotIdentity,
      opts?: { signal?: AbortSignal },
    ) => {
      const signal = resolveSignal(opts?.signal);
      return resolveFeishuQuotedContext(ctx, parentMessageId, botIdentity, signal ? { signal } : undefined);
    },
    resolveBotIdentity: (
      mentions: unknown,
      messageType: string,
      rawContent: string,
      opts?: { signal?: AbortSignal },
    ) => {
      const signal = resolveSignal(opts?.signal);
      return resolveFeishuBotIdentity(ctx, mentions, messageType, rawContent, signal ? { signal } : undefined);
    },
    onConversationId: (conversationId: string) => {
      ctx.onP2pConversationId(conversationId);
    },
    onGroupChatId: (chatId: string) => {
      ctx.state.recordGroupChatId(chatId);
    },
    isKnownGroupChatId: (chatId: string) => ctx.state.knownGroupChatIds.has(chatId.trim()),
    resolveChatType: (chatId: string, opts?: { signal?: AbortSignal }) => {
      const signal = resolveSignal(opts?.signal);
      return resolveFeishuChatType(ctx, chatId, signal ? { signal } : undefined);
    },
    onAcceptedUserMessage: (
      messageId: string,
      meta?: { conversationId: string; feishuCreatedAtMs: number | null; acceptedAtMs: number },
    ) => {
      tracker.handleAcceptedUserMessage(ctx, messageId, source, meta);
    },
    onInboundDispatched: (messageId: string, dispatchedAtMs: number) => {
      ctx.latencyTracker.recordInboundDispatched(messageId, dispatchedAtMs);
      if (source !== 'poll') {
        ctx.setLastErrorDetail(undefined);
        if (
          ctx.getStatus() === 'degraded' &&
          ctx.getConsecutiveInboundErrors() < 3 &&
          !ctx.hasInvalidPollDefaultChatId()
        ) {
          ctx.setStatus('ready');
        }
      }
      const activeSignal = ctx.getLifecycleSignal();
      if (activeSignal && !activeSignal.aborted) {
        ctx.onInboundDispatchedReplay(activeSignal);
      }
    },
    onInboundAborted: (messageId: string) => {
      ctx.latencyTracker.cancelInbound(messageId);
      tracker.revokeInboundAckReaction(ctx, messageId);
    },
    lookupIssueByMessageId: (messageId: string) => ctx.state.resolveIssueByMessageId(messageId),
    lookupInboxSeqByMessageId: (messageId: string) => ctx.state.resolveInboxSeqByMessageId(messageId),
    recordIssueMessage: (messageId: string, issueId: string) => {
      ctx.state.recordMessageIssue(messageId, issueId);
    },
    onStaleIssueRef: (info: { issueId: string; source: 'quote' | 'text'; refMessageId: string | null }) => {
      ctx.logWarn('feishu.inbound.stale_issue_ref', {
        inboundSource: source,
        issueId: info.issueId,
        matchSource: info.source,
        ...(info.refMessageId ? { refMessageId: info.refMessageId } : {}),
      });
    },
    onAmbiguousIssueRef: (info: {
      issueId: string;
      otherIssueIds: string[];
      source: 'quote' | 'text';
      refMessageId: string | null;
    }) => {
      ctx.logWarn('feishu.inbound.ambiguous_issue_ref', {
        inboundSource: source,
        issueId: info.issueId,
        otherIssueIds: info.otherIssueIds,
        matchSource: info.source,
        ...(info.refMessageId ? { refMessageId: info.refMessageId } : {}),
      });
    },
    onEventAt: (atMs: number) => {
      ctx.setLastEventAt(atMs);
    },
  };
}

export function buildWebhookEventDeps(
  ctx: FeishuInboundEventsContext,
  tracker: FeishuInboundTracker,
  source: 'webhook' | 'ws',
  signal?: AbortSignal,
): ProcessWebhookDeps {
  return {
    config: ctx.config,
    dedup: ctx.dedup,
    ...(signal ? { signal } : {}),
    adapterCtx: ctx.getAdapterCtx(),
    roStore: ctx.state.roStore,
    getInboundStartTimeSec: () => ctx.state.inboundStartTimeSec,
    setInboundStartTimeSec: (sec) => {
      if (sec > ctx.state.inboundStartTimeSec) {
        ctx.state.advanceInboundStartTimeSec(sec);
      }
    },
    ...buildSharedInboundHooks(ctx, tracker, source, signal),
    onVerifiedOwnerIds: (userId, openId) => {
      ctx.apiClient.learnOwnerOpenIdForUserId(userId, openId);
    },
    stageInboundEvent: (messageId, rawEvent, dedupIds, nowMs) =>
      ctx.stageWsFastAckEvent(messageId, rawEvent, dedupIds, nowMs),
    clearStagedInboundEvent: (stageKey) => {
      ctx.clearStagedWsFastAckEvent(stageKey);
    },
    onStagedInboundSettled: (stageKey, info) => {
      ctx.handleStagedWsEventSettled(stageKey, info);
    },
    registerInboundAbortSignal: (messageId, meta) =>
      tracker.registerInboundMessageSignal(ctx.config.defaultTargetActorId, messageId, meta),
    markInboundMessageDispatched: (messageId, meta) => {
      tracker.markInboundDispatchedState(messageId, meta);
    },
    isMessageRecalled: (messageId) => tracker.isInboundMessageRecalled(messageId),
    onMessageRecalled: (params) => tracker.handleMessageRecalled(ctx, params),
    onDispatchError: (err) => {
      const detail = err instanceof Error ? err.message : String(err);
      ctx.setLastErrorDetail(detail);
      void ctx.alertChannel
        .send({
          severity: 'error',
          source: `feishu-${source}`,
          title: '飞书消息接收暂时中断',
          detail,
          dedupKey: 'feishu-inbound-kernel-unreachable',
        })
        .catch((alertErr) => {
          ctx.logWarn('feishu.alert_send.failed', {
            error: alertErr instanceof Error ? alertErr.message : String(alertErr),
          });
        });
    },
  };
}

export function executeFeishuWebhook(
  ctx: FeishuInboundEventsContext,
  tracker: FeishuInboundTracker,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  opts: { dispatch?: boolean } = {},
  signal?: AbortSignal,
): Promise<FeishuWebhookResult> {
  return processFeishuWebhook(
    buildWebhookEventDeps(ctx, tracker, 'webhook', signal ?? ctx.getLifecycleSignal()),
    headers,
    rawBody,
    opts,
  );
}
