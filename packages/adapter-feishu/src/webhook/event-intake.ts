import { createHash } from 'node:crypto';
import type { FeishuWebhookResult } from '../types.ts';
import {
  logFeishuSecurityWarn,
  verifyAndUnwrapFeishuEnvelope,
} from '../webhook-security.ts';
import {
  admitInboundMessage,
  webhookError,
  type FeishuInboundChatQueue,
  type FeishuWsEventContext,
  type WebhookClaimControls,
  type WebhookProcessDepsBase,
} from './inbound-admission.ts';
import { executeInboundMessageDelivery } from './inbound-delivery.ts';

export interface WebhookIntakeRuntime {
  readonly retiredCardToast: { readonly type: 'info'; readonly content: string };
  readonly resolveChatQueue: (deps: WebhookProcessDepsBase) => FeishuInboundChatQueue;
}

/**
 * Verify signature/token, decrypt if needed, handle url_verification, deduplicate,
 * and normalize `im.message.receive_v1` events into `ImInboundMessage`.
 */
export async function processFeishuWebhookIntake(
  deps: WebhookProcessDepsBase,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  runtime: WebhookIntakeRuntime,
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

  return processFeishuEventIntake(deps, parsed, 'webhook', runtime, opts.dispatch);
}

/** Both transports authenticate before entering the shared claim/dispatch/commit path. */
export async function processFeishuEventIntake(
  deps: WebhookProcessDepsBase,
  parsed: Record<string, unknown>,
  source: 'webhook' | 'ws',
  runtime: WebhookIntakeRuntime,
  dispatch = true,
  wsCtx?: FeishuWsEventContext,
): Promise<FeishuWebhookResult> {
  const { config, dedup } = deps;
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
        body: { toast: runtime.retiredCardToast },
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
  const claims: WebhookClaimControls = {
    commitClaim,
    releaseClaim,
    commitIgnored,
    notifyStageSettled,
  };

  if (isCardCallback) {
    return commitIgnored(
      { toast: runtime.retiredCardToast },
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

  const admission = await admitInboundMessage({
    deps,
    source,
    dispatch,
    ...(wsCtx ? { wsCtx } : {}),
    eventType,
    event,
    message,
    messageId,
    rawChatId,
    claims,
    resolveChatQueue: runtime.resolveChatQueue,
  });
  if (admission.kind === 'handled') {
    return admission.result;
  }
  const { admitted } = admission;
  const { externalMessageId, conversationId, senderId } = admitted;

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

  const processMessage = (): Promise<FeishuWebhookResult> =>
    executeInboundMessageDelivery({
      deps,
      source,
      dispatch,
      now,
      eventId,
      admitted,
      effectiveSignal,
      fastAcked,
      claims,
    });

  if (source === 'webhook') {
    return runtime.resolveChatQueue(deps).run(conversationId, processMessage);
  }
  const runPromise =
    source === 'ws' && wsCtx?.runSerialized
      ? wsCtx.runSerialized(conversationId, processMessage)
      : processMessage();
  return trackedStageKey ? runPromise.finally(notifyStageSettled) : runPromise;
}
