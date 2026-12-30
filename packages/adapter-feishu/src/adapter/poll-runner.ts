import type { ImDeliveryReceipt } from '../../../gateway/src/index.ts';
import { extractAndStripEmbeddedLocalMedia } from '../message-parser/local-media.ts';
import { runFeishuInboundPollOnce, runFeishuSyncPollOnce } from '../poller.ts';
import type { FeishuInteractiveCard, FeishuSendOptions } from '../types.ts';
import {
  buildSharedInboundHooks,
  type FeishuInboundEventsContext,
  type FeishuInboundTracker,
} from './inbound-events.ts';
import { addBoundedSetEntry, setBoundedMapEntry, type FeishuAdapterState } from './state.ts';

const MAX_NOTIFIED_ISSUES_CACHE = 10_000;
const MAX_NOTIFIED_ISSUE_PARENTS = 4_096;
const NOTIFIED_SUBKEYS_KV_PREFIX = 'notified_subkeys:';
const NOTIFIED_SUBKEYS_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

export interface FeishuPollRunnerContext extends FeishuInboundEventsContext {
  readonly tracker: FeishuInboundTracker;
  isWsBackfillEnabled(): boolean;
  isInboundPolling(): boolean;
  setInboundPolling(active: boolean): void;
  getActiveInboundPollPromise(): Promise<number> | null;
  setActiveInboundPollPromise(promise: Promise<number> | null): void;
  onInboundPollSuccess(): void;
  onInboundPollError(detail: string): void;
  onSyncWaitingForTarget(issueId: string): void;
  onSyncRetryableFailure(info: { detail?: string; retryAfterMs?: number }): void;
  onSyncSuccess(info: { pushed: number }): void;
}

function isIssueNotified(state: FeishuAdapterState, issueId: string): boolean {
  if (state.notifiedUserIssues.has(issueId)) return true;
  if (state.stateStore?.hasNotifiedIssue(state.channel, issueId)) {
    addBoundedSetEntry(state.notifiedUserIssues, issueId, MAX_NOTIFIED_ISSUES_CACHE);
    return true;
  }
  return false;
}

function markIssueNotified(state: FeishuAdapterState, issueId: string): void {
  addBoundedSetEntry(state.notifiedUserIssues, issueId, MAX_NOTIFIED_ISSUES_CACHE);
  state.stateStore?.addNotifiedIssue(state.channel, issueId);
  const hashIdx = issueId.indexOf('#');
  if (hashIdx > 0) {
    const baseIssueId = issueId.slice(0, hashIdx);
    let subSet = state.notifiedSubkeysByIssue.get(baseIssueId);
    if (!subSet) {
      const store = state.activeStore();
      const saved =
        store && typeof store.getPluginKv === 'function'
          ? store.getPluginKv<unknown>(
              state.channel,
              `${NOTIFIED_SUBKEYS_KV_PREFIX}${baseIssueId}`,
              state.config.now(),
            )
          : null;
      subSet = new Set<string>(
        Array.isArray(saved) ? saved.filter((s): s is string => typeof s === 'string' && s.length > 0) : [],
      );
    }
    if (!subSet.has(issueId)) {
      addBoundedSetEntry(subSet, issueId, 128);
      setBoundedMapEntry(state.notifiedSubkeysByIssue, baseIssueId, subSet, MAX_NOTIFIED_ISSUE_PARENTS);
      const store = state.activeStore();
      if (store && typeof store.setPluginKv === 'function') {
        store.setPluginKv(
          state.channel,
          `${NOTIFIED_SUBKEYS_KV_PREFIX}${baseIssueId}`,
          [...subSet],
          NOTIFIED_SUBKEYS_TTL_MS,
          state.config.now(),
        );
      }
    }
  }
}

function clearIssueNotified(state: FeishuAdapterState, issueId: string): void {
  state.notifiedUserIssues.delete(issueId);
  state.stateStore?.deleteNotifiedIssue(state.channel, issueId);
  if (!issueId.includes('#')) {
    const prefix = `${issueId}#`;
    const toClear = new Set<string>();
    for (const cachedKey of state.notifiedUserIssues) {
      if (cachedKey.startsWith(prefix)) toClear.add(cachedKey);
    }
    const memSubkeys = state.notifiedSubkeysByIssue.get(issueId);
    if (memSubkeys) {
      for (const k of memSubkeys) toClear.add(k);
      state.notifiedSubkeysByIssue.delete(issueId);
    }
    const store = state.activeStore();
    if (store && typeof store.getPluginKv === 'function') {
      const saved = store.getPluginKv<unknown>(
        state.channel,
        `${NOTIFIED_SUBKEYS_KV_PREFIX}${issueId}`,
        state.config.now(),
      );
      if (Array.isArray(saved)) {
        for (const k of saved) {
          if (typeof k === 'string' && k.startsWith(prefix)) toClear.add(k);
        }
      }
      if (typeof store.deletePluginKv === 'function') {
        store.deletePluginKv(state.channel, `${NOTIFIED_SUBKEYS_KV_PREFIX}${issueId}`);
      }
    }
    for (const subKey of toClear) {
      state.notifiedUserIssues.delete(subKey);
      state.stateStore?.deleteNotifiedIssue(state.channel, subKey);
    }
  }
}

function resolveSyncReminderTargetChatId(state: FeishuAdapterState): string | null {
  if (state.usesPairing && !state.config.ownerOpenId) return null;
  const last = state.lastConversationId?.trim();
  if (last && !state.knownGroupChatIds.has(last)) return last;
  const fromStore =
    typeof state.roStore?.getLatestInboundConversation === 'function'
      ? state.roStore.getLatestInboundConversation(state.channel)?.trim() || null
      : null;
  if (fromStore && !state.knownGroupChatIds.has(fromStore)) return fromStore;
  const def = state.config.defaultChatId?.trim();
  return def || null;
}

function inboxRowHasPotentialAttachments(state: FeishuAdapterState, inboxSeq: number): boolean {
  if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return false;
  const db = state.roStore?.db;
  if (!db || typeof db.prepare !== 'function') return false;
  let rawPayload: string | null = null;
  try {
    const row = db
      .prepare(`SELECT payload FROM inbox WHERE seq = ? LIMIT 1`)
      .get(inboxSeq) as { payload?: unknown } | undefined;
    if (typeof row?.payload === 'string') rawPayload = row.payload;
  } catch {
    return false;
  }
  if (!rawPayload) return false;
  let p: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawPayload) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    p = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  const hasNonEmptyString = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
  for (const val of [p.attachments, p.media]) {
    const items = Array.isArray(val) ? val : val && typeof val === 'object' ? [val] : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (
        hasNonEmptyString(r.localPath) ||
        hasNonEmptyString(r.filePath) ||
        hasNonEmptyString(r.path) ||
        hasNonEmptyString(r.fileKey) ||
        hasNonEmptyString(r.file_key) ||
        hasNonEmptyString(r.image_key)
      ) {
        return true;
      }
    }
  }
  if (hasNonEmptyString(p.imagePath) || hasNonEmptyString(p.filePath)) return true;
  const rawText =
    (typeof p.text === 'string' && p.text) ||
    (typeof p.body === 'string' && p.body) ||
    (typeof p.message === 'string' && p.message) ||
    (typeof p.content === 'string' && p.content) ||
    '';
  if (rawText) {
    const { attachments: embedded } = extractAndStripEmbeddedLocalMedia(rawText, {
      uploadRoots: state.config.uploadRoots,
      consoleBaseUrl: state.config.consoleBaseUrl,
    });
    if (embedded.length > 0) return true;
  }
  return false;
}

export async function executeInboundPollOnce(
  ctx: FeishuPollRunnerContext,
  lifecycleSignal?: AbortSignal,
): Promise<number> {
  const adapterCtx = ctx.getAdapterCtx();
  if (!adapterCtx) return 0;
  return runFeishuInboundPollOnce({
    channel: ctx.channel,
    config: ctx.config,
    apiClient: ctx.apiClient,
    dedup: ctx.dedup,
    adapterCtx,
    roStore: ctx.state.roStore,
    ...buildSharedInboundHooks(ctx, ctx.tracker, 'poll', lifecycleSignal),
    getPollChatId: () => ctx.state.resolvePollChatId(),
    getInboundStartTimeSec: () => ctx.state.inboundStartTimeSec,
    setInboundStartTimeSec: (sec) => {
      ctx.state.advanceInboundStartTimeSec(sec);
    },
    onInboundSuccess: () => {
      ctx.onInboundPollSuccess();
    },
    onInboundError: (detail) => {
      ctx.onInboundPollError(detail);
    },
    signal: lifecycleSignal,
  });
}

export async function executeWsBackfillOnce(
  ctx: FeishuPollRunnerContext,
  signal?: AbortSignal,
): Promise<number> {
  const effectiveSignal = signal ?? ctx.getLifecycleSignal();
  const adapterCtx = ctx.getAdapterCtx();
  if (ctx.getStatus() === 'stopped' || !adapterCtx || effectiveSignal?.aborted) return 0;
  if (!ctx.isWsBackfillEnabled() || ctx.isInboundPolling()) return 0;
  ctx.setInboundPolling(true);
  let pollPromise!: Promise<number>;
  pollPromise = (async () => {
    try {
      return await runFeishuInboundPollOnce({
        channel: ctx.channel,
        config: ctx.config,
        apiClient: ctx.apiClient,
        dedup: ctx.dedup,
        adapterCtx,
        roStore: ctx.state.roStore,
        ...buildSharedInboundHooks(ctx, ctx.tracker, 'poll', effectiveSignal),
        getPollChatId: () => ctx.state.resolvePollChatId(),
        getInboundStartTimeSec: () => ctx.state.inboundStartTimeSec,
        setInboundStartTimeSec: (sec) => {
          if (sec > ctx.state.inboundStartTimeSec) {
            ctx.state.advanceInboundStartTimeSec(sec);
          }
        },
        onInboundSuccess: () => {},
        onInboundError: (detail) => {
          if (ctx.getStatus() === 'stopped' || effectiveSignal?.aborted) return;
          ctx.logWarn('feishu.ws.backfill_failed', { error: detail });
        },
        signal: effectiveSignal,
      });
    } finally {
      ctx.setInboundPolling(false);
      if (ctx.getActiveInboundPollPromise() === pollPromise) {
        ctx.setActiveInboundPollPromise(null);
      }
    }
  })();
  ctx.setActiveInboundPollPromise(pollPromise);
  return pollPromise;
}

export async function executeSyncPollOnce(
  ctx: FeishuPollRunnerContext,
  lifecycleSignal?: AbortSignal,
): Promise<number> {
  const roStore = ctx.state.roStore;
  if (!roStore) return 0;
  return runFeishuSyncPollOnce({
    config: ctx.config,
    roStore,
    getSyncCursor: () => ctx.state.syncCursor,
    advanceSyncCursor: (seq) => {
      ctx.state.advanceSyncCursor(seq);
    },
    isIssueNotified: (issueId) => isIssueNotified(ctx.state, issueId),
    markIssueNotified: (issueId) => {
      markIssueNotified(ctx.state, issueId);
    },
    clearIssueNotified: (issueId) => {
      clearIssueNotified(ctx.state, issueId);
    },
    resolveTargetChatId: () => resolveSyncReminderTargetChatId(ctx.state),
    isInboxSeqAlreadyDelivered: (inboxSeq) => ctx.state.isInboxSeqAlreadyDelivered(inboxSeq),
    sendCard: (receiveId: string, card: FeishuInteractiveCard, opts?: FeishuSendOptions): Promise<ImDeliveryReceipt> => {
      const signal = opts?.signal ?? lifecycleSignal ?? ctx.getLifecycleSignal();
      const reqSeq =
        typeof opts?.inboxSeq === 'number' && Number.isSafeInteger(opts.inboxSeq) && opts.inboxSeq > 0
          ? opts.inboxSeq
          : undefined;
      return ctx.state.withInFlightInboxSeqDelivery(reqSeq, async () => {
        if (
          reqSeq !== undefined &&
          (ctx.state.hasDeliveredInboxSeq(reqSeq) || ctx.state.hasPrimaryPartDeliveredInboxSeq(reqSeq))
        ) {
          return { ok: true, channel: ctx.channel, deliveredAt: ctx.config.now() };
        }
        const receipt = await ctx.sendCard(receiveId, card, {
          ...opts,
          isBackgroundNotification: true,
          ...(signal ? { signal } : {}),
        });
        if (receipt.ok && reqSeq !== undefined) {
          const hasAttachments = inboxRowHasPotentialAttachments(ctx.state, reqSeq);
          ctx.state.markInboxSeqDelivered(reqSeq, receipt.deliveredAt, { confirmInStore: !hasAttachments });
        }
        return receipt;
      });
    },
    onOwnerRequestDelivered: (inboxSeq, deliveredAtMs) => {
      const hasAttachments = inboxRowHasPotentialAttachments(ctx.state, inboxSeq);
      ctx.state.markInboxSeqDelivered(inboxSeq, deliveredAtMs, { confirmInStore: !hasAttachments });
    },
    recordIssueMessage: (messageId, issueId) => {
      ctx.state.recordMessageIssue(messageId, issueId);
    },
    signal: lifecycleSignal,
    onSyncWaitingForTarget: (issueId) => {
      ctx.onSyncWaitingForTarget(issueId);
    },
    onSyncRetryableFailure: (info) => {
      ctx.onSyncRetryableFailure(info);
    },
    onSyncSuccess: (info) => {
      ctx.onSyncSuccess(info);
    },
    onErrorDetail: (detail) => {
      ctx.setLastErrorDetail(detail);
    },
  });
}
