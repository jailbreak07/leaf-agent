import { sanitizeFileToken } from '../message-parser/attachments.ts';
import { prepareFeishuPairing, type PairingHandler } from '../pairing.ts';
import { processFeishuEvent } from '../webhook.ts';
import { runFeishuWebSocket } from '../websocket.ts';
import { buildWebhookEventDeps } from './inbound-events.ts';
import { executeWsBackfillOnce, type FeishuPollRunnerContext } from './poll-runner.ts';

const WS_FAST_ACK_STAGE_PREFIX = 'ws_fast_ack_stage:';
const WS_FAST_ACK_STAGE_TTL_MS = 24 * 60 * 60 * 1_000;
const STAGED_WS_REPLAY_DEFAULT_BASE_MS = 1_000;
const STAGED_WS_REPLAY_MAX_MS = 30_000;

export interface FeishuWsTransportContext extends FeishuPollRunnerContext {
  readonly usesPairing: boolean;
  getWsError(): string | null;
  setWsError(error: string | null): void;
}

export class FeishuWsStagingController {
  private wsFastAckStageSeq = 0;
  private readonly activeWsStageKeys = new Set<string>();
  private readonly activeStagedReplayPromises = new Set<Promise<void>>();
  private stagedReplayTimer: ReturnType<typeof setTimeout> | null = null;
  private stagedReplayBackoffMs = 0;
  private wsLoop: Promise<void> | null = null;

  hasWsLoop(): boolean {
    return this.wsLoop !== null;
  }

  resetBackoff(): void {
    this.stagedReplayBackoffMs = 0;
  }

  clearTimer(): void {
    if (this.stagedReplayTimer) {
      clearTimeout(this.stagedReplayTimer);
      this.stagedReplayTimer = null;
    }
  }

  getInFlightPromises(): Array<Promise<unknown>> {
    const list: Array<Promise<unknown>> = [...this.activeStagedReplayPromises];
    if (this.wsLoop) list.push(this.wsLoop);
    return list;
  }

  resetOnStop(): void {
    this.activeWsStageKeys.clear();
    this.activeStagedReplayPromises.clear();
    this.stagedReplayBackoffMs = 0;
    this.wsLoop = null;
  }

  stageEvent(
    ctx: FeishuWsTransportContext,
    messageId: string,
    rawEvent: Record<string, unknown>,
    dedupIds: readonly string[],
    nowMs: number,
  ): string | null {
    const store = ctx.state.activeStore();
    if (!store || typeof store.setPluginKv !== 'function') return null;
    const seq = ++this.wsFastAckStageSeq;
    const safeId = sanitizeFileToken(messageId) || 'msg';
    const key = `${WS_FAST_ACK_STAGE_PREFIX}${String(Math.max(0, Math.floor(nowMs))).padStart(15, '0')}:${String(seq).padStart(6, '0')}:${safeId}`;
    store.setPluginKv(
      ctx.channel,
      key,
      {
        event: rawEvent,
        dedupIds: [...dedupIds],
        messageId,
        stagedAt: nowMs,
      },
      WS_FAST_ACK_STAGE_TTL_MS,
      nowMs,
    );
    this.activeWsStageKeys.add(key);
    return key;
  }

  clearStagedEvent(ctx: FeishuWsTransportContext, stageKey: string): void {
    const store = ctx.state.activeStore();
    if (!store || typeof store.deletePluginKv !== 'function') return;
    store.deletePluginKv(ctx.channel, stageKey);
  }

  private nextReplayDelayMs(ctx: FeishuWsTransportContext): number {
    const maxCap = Math.max(50, Math.min(STAGED_WS_REPLAY_MAX_MS, ctx.config.inboundMaxBackoffMs));
    const base = Math.min(STAGED_WS_REPLAY_DEFAULT_BASE_MS, maxCap);
    const delayMs = this.stagedReplayBackoffMs > 0
      ? Math.min(this.stagedReplayBackoffMs * 2, maxCap)
      : base;
    this.stagedReplayBackoffMs = delayMs;
    return delayMs;
  }

  hasPendingStagedEvents(ctx: FeishuWsTransportContext): boolean {
    const store = ctx.state.activeStore();
    if (!store) return false;
    if (typeof store.countPluginKvByPrefix === 'function') {
      return store.countPluginKvByPrefix(ctx.channel, WS_FAST_ACK_STAGE_PREFIX) > 0;
    }
    if (typeof store.listPluginKvKeysByPrefix === 'function') {
      return store.listPluginKvKeysByPrefix(ctx.channel, WS_FAST_ACK_STAGE_PREFIX, 1).length > 0;
    }
    return false;
  }

  scheduleReplay(ctx: FeishuWsTransportContext, delayMsOverride?: number): void {
    const signal = ctx.getLifecycleSignal();
    if (ctx.getStatus() === 'stopped' || !signal || signal.aborted) return;
    if (ctx.usesPairing && !ctx.config.ownerOpenId) return;
    if (!this.hasPendingStagedEvents(ctx)) return;
    if (this.stagedReplayTimer) return;
    const waitMs =
      delayMsOverride !== undefined ? Math.max(0, Math.floor(delayMsOverride)) : this.nextReplayDelayMs(ctx);
    this.stagedReplayTimer = setTimeout(() => {
      this.stagedReplayTimer = null;
      const activeSignal = ctx.getLifecycleSignal();
      if (ctx.getStatus() === 'stopped' || !activeSignal || activeSignal.aborted) return;
      this.replayStagedEvents(ctx, activeSignal);
    }, waitMs);
    this.stagedReplayTimer.unref?.();
  }

  handleStagedEventSettled(
    ctx: FeishuWsTransportContext,
    stageKey: string,
    info: { committed: boolean },
  ): void {
    this.activeWsStageKeys.delete(stageKey);
    if (info.committed) {
      this.stagedReplayBackoffMs = 0;
      return;
    }
    const signal = ctx.getLifecycleSignal();
    if (ctx.getStatus() !== 'stopped' && signal && !signal.aborted) {
      this.scheduleReplay(ctx);
    }
  }

  replayStagedEvents(
    ctx: FeishuWsTransportContext,
    signal: AbortSignal,
    opts?: { isStartup?: boolean },
  ): void {
    if (ctx.getStatus() === 'stopped' || signal.aborted) return;
    if (ctx.usesPairing && !ctx.config.ownerOpenId) return;
    const store = ctx.state.activeStore();
    if (
      !store ||
      typeof store.listPluginKvKeysByPrefix !== 'function' ||
      typeof store.getPluginKv !== 'function' ||
      typeof store.deletePluginKv !== 'function'
    ) {
      return;
    }
    const entries = store
      .listPluginKvKeysByPrefix(ctx.channel, WS_FAST_ACK_STAGE_PREFIX, 1024)
      .sort((a, b) => a.key.localeCompare(b.key));
    if (entries.length === 0) {
      this.stagedReplayBackoffMs = 0;
      return;
    }

    const now = ctx.config.now();
    let hasDeferredInFlight = false;
    for (const { key } of entries) {
      if (signal.aborted) break;
      if (this.activeWsStageKeys.has(key)) {
        hasDeferredInFlight = true;
        continue;
      }
      const rec = store.getPluginKv<{
        event?: Record<string, unknown>;
        dedupIds?: unknown;
        messageId?: unknown;
      }>(ctx.channel, key, now);
      if (!rec || !rec.event || typeof rec.event !== 'object' || Array.isArray(rec.event)) {
        store.deletePluginKv(ctx.channel, key);
        continue;
      }
      const dedupIds = Array.isArray(rec.dedupIds)
        ? rec.dedupIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      if (dedupIds.length > 0) {
        const state = ctx.dedup.getConflictState(dedupIds, now);
        if (state.status === 'committed') {
          store.deletePluginKv(ctx.channel, key);
          continue;
        }
        if (state.status === 'in_flight') {
          if (opts?.isStartup) {
            // Release any uncommitted in-flight lease left over from the prior session before replay.
            ctx.dedup.release(dedupIds);
          } else {
            hasDeferredInFlight = true;
            continue;
          }
        }
      }
      this.activeWsStageKeys.add(key);
      let replayTask!: Promise<void>;
      replayTask = processFeishuEvent(buildWebhookEventDeps(ctx, ctx.tracker, 'ws', signal), rec.event, 'ws', true, {
        shouldFastAck: true,
        onFastAck: () => {},
        isFastAckInFlight: () => true,
        canEnqueueChat: (cid) => ctx.inboundChatQueue.canAccept(cid),
        existingStageKey: key,
        runSerialized: <T>(cid: string, fn: () => Promise<T>) => ctx.inboundChatQueue.run(cid, fn),
      })
        .then(() => {})
        .catch((err) => {
          if (!signal.aborted) {
            ctx.logWarn('feishu.ws.staged_replay_failed', {
              stageKey: key,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })
        .finally(() => {
          this.activeWsStageKeys.delete(key);
          this.activeStagedReplayPromises.delete(replayTask);
          if (!signal.aborted && ctx.getStatus() !== 'stopped') {
            const active = ctx.state.activeStore();
            if (
              active &&
              typeof active.getPluginKv === 'function' &&
              active.getPluginKv(ctx.channel, key, ctx.config.now()) !== null
            ) {
              this.scheduleReplay(ctx);
            }
          }
        });
      this.activeStagedReplayPromises.add(replayTask);
    }
    if (hasDeferredInFlight && !signal.aborted) {
      this.scheduleReplay(ctx);
    }
  }

  startWebSocket(ctx: FeishuWsTransportContext, signal: AbortSignal): void {
    if (!ctx.config.appId.trim() || !ctx.config.appSecret.trim()) {
      ctx.setWsError('飞书长连接需要 App ID 和 App Secret');
      ctx.logWarn('feishu.ws.credentials_missing', {});
      return;
    }
    let pairing: PairingHandler | undefined;
    if (ctx.usesPairing) {
      ctx.config.ownerOpenId = null;
      ctx.state.lastConversationId = null;
      try {
        pairing = prepareFeishuPairing(ctx.config, ctx.state.stateStore?.dbPath, (chatId) => {
          ctx.onP2pConversationId(chatId);
          if (!signal.aborted && ctx.getStatus() !== 'stopped') {
            this.stagedReplayBackoffMs = 0;
            this.replayStagedEvents(ctx, signal);
          }
        });
      } catch {
        ctx.setWsError('无法读取或创建飞书配对文件，请检查数据目录及权限');
        ctx.logWarn('feishu.pairing.unavailable', {});
        return;
      }
    }
    ctx.setWsError('正在连接飞书');
    this.wsLoop = runFeishuWebSocket(
      ctx.config,
      signal,
      (event, wsCtx) =>
        processFeishuEvent({ ...buildWebhookEventDeps(ctx, ctx.tracker, 'ws', signal), pairing }, event, 'ws', true, wsCtx),
      (error) => {
        const wasDisconnected = ctx.getWsError() !== null;
        ctx.setWsError(error);
        if (error === null && wasDisconnected && !signal.aborted) {
          this.stagedReplayBackoffMs = 0;
          this.replayStagedEvents(ctx, signal);
          void executeWsBackfillOnce(ctx, signal).catch(() => {});
        }
      },
      ctx.inboundChatQueue,
    ).catch(() => {
      if (!signal.aborted) {
        ctx.setWsError('飞书长连接异常退出');
        ctx.logWarn('feishu.ws.stopped', {});
      }
    });
  }
}
