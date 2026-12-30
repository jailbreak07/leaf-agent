import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import {
  uiSnapshot, getRuntimeStateFileSignature, type DisconnectReason,
  resolveDataDirFromSqliteDb,
  runTimedCachedSend,
} from '../../../../platform/src/index.ts';
import {
  queryEarliestActorRuntimeRetryAt,
  queryRunningActorIds,
  RUNNING_ACTORS_SQL,
  type WireFeedItem,
  type WireSyncAction,
} from '../../../../store/src/index.ts';
import { parseNonNegativeIntEnv, parsePositiveIntEnv, resolveClientIp, sendError } from '../../auth.ts';
import type { GatewayRoStore } from '../../ro-store.ts';
import { checkAuth, parseOptionalInt, type RouteContext, type RouteRequest } from '../context.ts';
import {
  clearResponseCache,
  getResponseCacheEntryCount,
  invalidateResponseCacheDomain,
  observeResponseCacheDataVersion,
  sendCachedJson,
} from '../response-cache.ts';
import { sseMetrics } from '../telemetry-rum.ts';
import { clearMonitorSpendCache } from '../monitor-spend.ts';
import { isOnboardingCompletedForContext } from '../onboarding.ts';
import { isManagedRuntimeMode, readManagedQuotaStatusForContext, redactManagedActorRecord } from '../../managed-runtime.ts';
import {
  buildCompatBootstrap, buildCompatSyncResponse, checkSyncResetRequired, getSyncEpoch, getSyncMinSeq,
  clearSyncProjectionCache, getSyncProjectionExpiresAt, normalizeLiveEvent, resetSyncEpoch,
  SyncEpochChangedError, toCompatSyncActions, type SyncLiveEvent,
} from '../sync-vnext-compat.ts';
import {
  ActorWorkBasisBatch,
  fenceActorWorkBasisEpoch,
  getCachedWorkBasisValue,
  isReleaseCanaryActorId,
  isReleaseCanaryFeedItem,
  registerWorkBasisChangeListener,
  RELEASE_CANARY_ACTOR_ID,
  scheduleTrackedWorkBasisDirsRefresh,
  type TrackedWorkBasisDir,
  type WorkBasisProbeUpdate,
} from '../sync-vnext-mappers.ts';


import { MAX_TRACKED_PROJECTION_BASIS_KEYS, MAX_TRACKED_WORK_BASIS_DIRS, MAX_TRACKED_WORK_BASIS_ACTORS_PER_DIR, trackedProjectionBasisByStore, invalidateSyncReadDomains, MAX_ACTIVE_LIVE_ACTORS, MAX_ACTIVE_LIVE_EVENTS_PER_ACTOR, RUNNING_SNAPSHOT_MS, LIVE_TURN_ROOM_REFRESH_COOLDOWN_MS, ACTIVE_LIVE_TURN_TTL_MS, TERMINAL_LIVE_STATUSES, MAX_PENDING_CATCHUP_FRAMES, MAX_PENDING_CATCHUP_BYTES, MAX_SSE_CACHE_BYTES, MAX_SYNC_BATCH_BYTES, MAX_SYNC_BATCH_FRAMES, SYNC_HYDRATE_CHUNK_SIZE, SYNC_HYDRATE_YIELD_MS, SYNC_GROUP_FLUSH_YIELD_MS, SSE_DRAIN_TIMEOUT_MS, yieldEventLoopTurn, DEFAULT_MAX_SSE_BACKPRESSURE_BYTES, DEFAULT_SSE_LIVE_SHED_HIGH_WATER_BYTES, DEFAULT_MAX_ACTIVE_SSE_CONNECTIONS, DEFAULT_OWNER_RESERVED_SSE_CONNECTIONS, DEFAULT_MAX_SSE_PER_SESSION, DEFAULT_MAX_SSE_PER_IP, BOOTSTRAP_RESPONSE_CACHE_MAX_BYTES, SSE_HEADERS, LIVE_BATCH_MS, filterCanaryFeed, resolveMaxSseConnections, resolveOwnerReservedSseConnections, resolveMaxSsePerSession, resolveMaxSsePerIp, sseQuotaByPool, getSseQuotaState, resolveMaxSseBackpressureBytes, resolveSseLiveShedHighWaterBytes, abortSlowSubscriber, clearDrainTimeout, watchDrain, writeSseChunk, cancelCatchupDrain, scheduleCatchupContinuation, evaluateSyncReset, sendResetAndClose } from './foundation.ts';
import type { TrackedProjectionBasisEntry, SseSubscriberBase, BufferedLiveFrame, LiveBatch, SyncBatch, SyncSubscriber, CachedSyncFrame, ActiveLiveTurnBuffer, StoreSyncHub, SseQuotaState } from './foundation.ts';
import { sendSyncResetResponse, fenceSyncSubscriberEpoch, enqueuePendingFrame, shouldShedLiveDisposableFrame, deliverLiveFrameToSubscriber, runningActors, makeLiveTurnRoom, isRunningStatusKeepalive, isInternalWorklogTokenEvent, MERGE_LIVE_META_KEYS, hasMergeMetaKeys, canMergeLiveDelta, mergeLiveDelta, LazyLiveFrame, estimateLiveEventBytes, serializeLiveFrame, flushLiveBatch, liveBatchEvent, queueLiveDelta } from './live-queue.ts';
import { MAX_SYNC_FRAME_CACHE, hubsByStore, SseCache, getHub, enableManagedRuntimeHub, resolveCachedHubSyncEpoch, resolveCachedHubDbEpoch, syncActionCacheKey, reconcileSyncHubEpoch, workBasisTrackerByStore, dirStoreObservers, detachStoreWorkBasisTracker, registerStoreWorkBasisDirs, scheduleStoreWorkBasisSsePush, handleWorkBasisProbeUpdate } from './hub.ts';
import type { StoreWorkBasisTracker } from './hub.ts';
import { currentUi, sseFrame, publishSyncFrame, publishUiPrefs, publishSettingsUpdated, publishAutopilotUpdated, dbEpochFrame, purgeStoreSyncHistoryCache, resetWorkspaceSync, getSyncResponseCacheStats, publishLiveEvent, redactManagedLiveEvent, SYNC_SEPARATOR, SYNC_BATCH_END, classifySyncFrameCoalescing, getCoalescedSyncFrame, coalesceContiguousSegment, encodeSyncFrames, serializeSyncBatch } from './publication.ts';
import { readSyncPage, syncCatchupBytes, writeSyncBatch, flushSyncSubscribers, computeIdlePollStride, tickSyncWithDv, runSharedObserverTick, pokeStoreSyncHub, ensureHubTimers, maybeStopHubTimers } from './sync-poll.ts';
import { openSseStream, isOnboardingDone, getTrackedProjectionBasisMap, prepareSyncResponseProjection, handleSyncAndSse } from './route.ts';

export function recordActiveLiveFrame(
  store: GatewayRoStore,
  hub: StoreSyncHub,
  ev: SyncLiveEvent,
  hasSubscribers: boolean,
): BufferedLiveFrame | null {
  const now = Date.now();
  if (now >= hub.nextLiveSweep) {
    hub.nextLiveSweep = now + 60_000;
    // Map order follows last activity. Keep sequence watermarks for quiet running turns.
    for (const [actorId, buf] of hub.activeLiveTurns) {
      if (now - buf.updatedAt <= ACTIVE_LIVE_TURN_TTL_MS) break;
      const running = runningActors(store, hub, now);
      if (!running) break;
      if (!running.has(actorId)) hub.activeLiveTurns.delete(actorId);
    }
  }
  // Kernel announces the stop immediately. A trailing runner flush or
  // terminal event for that turn must not reopen or settle the stream again.
  if (ev.turnId && hub.interruptedTurns.size > 0 && hub.interruptedTurns.get(ev.actorId) === ev.turnId) return null;
  if (ev.turnId && ev.kind === 'status' && ev.text === 'interrupted' && ev.meta?.controlOp === 'actor.interrupt') {
    hub.interruptedTurns.set(ev.actorId, ev.turnId, Buffer.byteLength(ev.actorId) + Buffer.byteLength(ev.turnId));
  }
  let entry = hub.activeLiveTurns.get(ev.actorId);
  if (ev.kind === 'status' && TERMINAL_LIVE_STATUSES.has((ev.text ?? '').trim().toLowerCase())) {
    const liveSeq = entry && (!entry.turnId || !ev.turnId || entry.turnId === ev.turnId) ? entry.nextLiveSeq : 1;
    hub.activeLiveTurns.delete(ev.actorId);
    hub.runningSnapshot?.ids.delete(ev.actorId);
    return hasSubscribers ? serializeLiveFrame(ev, liveSeq, false, true) : null;
  }
  const keepalive = isRunningStatusKeepalive(ev);
  if (keepalive) {
    const running = runningActors(store, hub, now);
    if (!running) return null;
    if (!running.has(ev.actorId)) {
      // An actor may have started since the shared snapshot was taken.
      let status;
      try { status = store.getAgent(ev.actorId)?.status; } catch { return null; }
      if (status !== 'running') {
        hub.activeLiveTurns.delete(ev.actorId);
        return null;
      }
      running.add(ev.actorId);
    }
  }
  if (entry) {
    if (entry.turnId && ev.turnId && entry.turnId !== ev.turnId) {
      entry.turnId = ev.turnId; entry.nextLiveSeq = 1; entry.textEnd = 0; entry.frames.length = 0; entry.lastFrameKeepalive = false; entry.truncatedStepsCount = 0;
    } else if (!entry.turnId && ev.turnId) {
      entry.turnId = ev.turnId;
    }
    const prevUpdatedAt = entry.updatedAt;
    entry.updatedAt = now;
    // Refresh Map LRU order when at hard capacity or after >=1s quiet so token
    // bursts below the 2048-actor cap do not thrash Map delete/set on every delta.
    if (hub.activeLiveTurns.size >= MAX_ACTIVE_LIVE_ACTORS || now - prevUpdatedAt >= 1000) {
      hub.activeLiveTurns.delete(ev.actorId);
      hub.activeLiveTurns.set(ev.actorId, entry);
    }
  } else {
    if (!makeLiveTurnRoom(store, hub, ev.actorId, now)) return null;
    entry = { turnId: ev.turnId ?? null, nextLiveSeq: 1, textEnd: 0, updatedAt: now, frames: [], lastFrameKeepalive: false, truncatedStepsCount: 0 };
    hub.activeLiveTurns.set(ev.actorId, entry);
  }
  if (ev.meta && (ev.meta.liveSeqStart !== undefined || ev.meta.liveChunkStart !== undefined || ev.meta.liveTextEnd !== undefined)) {
    // Only the gateway can declare a range of consecutive wire sequences.
    ev.meta = { ...ev.meta };
    delete ev.meta.liveSeqStart;
    delete ev.meta.liveChunkStart;
    delete ev.meta.liveTextEnd;
  }
  const liveSeq = entry.nextLiveSeq++;
  const disposable = keepalive || ev.kind === 'token' || ev.kind === 'thinking' || ev.kind === 'tool_stdout';
  ev.liveSeq = liveSeq;
  let textEnd: number | undefined;
  let chunkStart: number | undefined;
  if (disposable && !keepalive && ev.text) {
    textEnd = entry.textEnd += ev.text.length;
    chunkStart = liveSeq;
  }
  if (isInternalWorklogTokenEvent(ev)) {
    return hasSubscribers ? new LazyLiveFrame(disposable, ev, chunkStart, textEnd) : null;
  }
  if (keepalive && entry.frames.length > 0) {
    const frame = new LazyLiveFrame(disposable, ev, chunkStart, textEnd);
    if (entry.lastFrameKeepalive) entry.frames[entry.frames.length - 1] = frame;
    else if (entry.frames.length < MAX_ACTIVE_LIVE_EVENTS_PER_ACTOR) {
      entry.frames.push(frame);
      entry.lastFrameKeepalive = true;
    }
    return hasSubscribers ? frame : null;
  }
  const lastFrame = entry.frames.length > 0 ? entry.frames[entry.frames.length - 1] : undefined;
  const lastSimpleMeta = lastFrame instanceof LazyLiveFrame ? lastFrame.simpleMeta : false;
  if (lastFrame && canMergeLiveDelta(lastFrame.event, ev, lastSimpleMeta)) {
    const mergedChunkStart = lastFrame.chunkStart;
    if (lastFrame instanceof LazyLiveFrame && !lastFrame.snapshotted && !lastFrame.hasBuf) {
      // Exclusive un-snapshotted tail frame: merge in place to avoid per-token wrapper allocations.
      const tailEvent = lastFrame.event;
      const prevSeq = tailEvent.liveSeq!;
      tailEvent.text = tailEvent.text! + ev.text!;
      tailEvent.liveSeq = liveSeq;
      tailEvent.ts = ev.ts;
      if (ev.exitCode !== undefined) tailEvent.exitCode = ev.exitCode;
      if (!tailEvent.meta) {
        tailEvent.meta = ev.meta ? { ...ev.meta, liveSeqStart: prevSeq } : { liveSeqStart: prevSeq };
      } else if (ev.meta) {
        tailEvent.meta = { ...ev.meta, liveSeqStart: tailEvent.meta.liveSeqStart ?? prevSeq };
      } else if (tailEvent.meta.liveSeqStart === undefined) {
        tailEvent.meta.liveSeqStart = prevSeq;
      }
      lastFrame.textEnd = textEnd;
    } else {
      const merged = mergeLiveDelta(lastFrame.event, ev)!;
      entry.frames[entry.frames.length - 1] = new LazyLiveFrame(true, merged, mergedChunkStart, textEnd, lastSimpleMeta && !ev.meta);
    }
    entry.lastFrameKeepalive = keepalive;
    return hasSubscribers ? new LazyLiveFrame(disposable, ev, mergedChunkStart, textEnd, !ev.meta) : null;
  }
  const frame = new LazyLiveFrame(disposable, ev, chunkStart, textEnd);
  if (entry.frames.length >= MAX_ACTIVE_LIVE_EVENTS_PER_ACTOR) {
    evictOneActiveLiveFrame(entry);
  }
  entry.frames.push(frame);
  entry.lastFrameKeepalive = keepalive;
  return hasSubscribers ? frame : null;
}

export function evictOneActiveLiveFrame(entry: ActiveLiveTurnBuffer): void {
  const { frames } = entry;
  // Priority 1: bare running keepalive
  let drop = frames.findIndex((f) => Boolean(f.event && isRunningStatusKeepalive(f.event)));
  // Priority 2: oldest tool_stdout delta
  if (drop < 0) drop = frames.findIndex((f) => f.event?.kind === 'tool_stdout');
  // Priority 3: oldest thinking delta
  if (drop < 0) drop = frames.findIndex((f) => f.event?.kind === 'thinking');
  // Priority 4: oldest non-latest token delta (preserve the latest streaming reply chunk)
  if (drop < 0) {
    let lastTokenIdx = -1;
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      if (frames[i]!.event?.kind === 'token') { lastTokenIdx = i; break; }
    }
    drop = frames.findIndex((f, i) => f.event?.kind === 'token' && i < lastTokenIdx);
  }
  // Priority 5: oldest tool_start whose matching tool_end is already buffered (preserves step skeleton)
  if (drop < 0) {
    const endedCallIds = new Set<string>();
    for (const f of frames) {
      if (f.event?.kind === 'tool_end' && typeof f.event.meta?.callId === 'string' && f.event.meta.callId) {
        endedCallIds.add(f.event.meta.callId);
      }
    }
    if (endedCallIds.size > 0) {
      drop = frames.findIndex(
        (f) => f.event?.kind === 'tool_start' && typeof f.event.meta?.callId === 'string' && endedCallIds.has(f.event.meta.callId),
      );
    }
  }
  // Priority 6: any remaining disposable frame
  if (drop < 0) drop = frames.findIndex((f) => f.disposable);
  if (drop >= 0) {
    frames.splice(drop, 1);
    return;
  }
  // Extreme fallback: drop oldest non-disposable step and record explicit truncation count.
  frames.splice(0, 1);
  entry.truncatedStepsCount += 1;
}

export interface ActiveLiveTurnSnapshot {
  actorId: string;
  turnId: string | null;
  truncatedStepsCount: number;
  frames: BufferedLiveFrame[];
}

export function snapshotActiveLiveTurns(hub: StoreSyncHub): ActiveLiveTurnSnapshot[] {
  const out: ActiveLiveTurnSnapshot[] = [];
  for (const [actorId, buf] of hub.activeLiveTurns) {
    if (buf.frames.length > 0) {
      // Mark the tail frame snapshotted so subsequent in-place merges allocate a
      // fresh LazyLiveFrame instead of mutating an active catch-up snapshot.
      const tail = buf.frames[buf.frames.length - 1];
      if (tail instanceof LazyLiveFrame) tail.snapshotted = true;
      out.push({
        actorId,
        turnId: buf.turnId,
        truncatedStepsCount: buf.truncatedStepsCount,
        frames: buf.frames.slice(),
      });
    }
  }
  return out;
}

export function materializeReplayEvent(
  frame: BufferedLiveFrame,
  index: number,
  truncatedStepsCount: number,
  liveBatch: boolean,
): SyncLiveEvent {
  const needsBatchMeta = liveBatch && frame.chunkStart !== undefined;
  const needsTruncatedMeta = index === 0 && truncatedStepsCount > 0;
  const base = needsBatchMeta ? liveBatchEvent(frame) : frame.event!;
  return needsTruncatedMeta
    ? { ...base, meta: { ...base.meta, truncatedStepsCount } }
    : base;
}

export const MAX_LIVE_CATCHUP_BATCH_EVENTS = 256;
export const STANDALONE_LIVE_CHUNK_CHARS = 4096;

export function drainLiveCatchup(
  store: GatewayRoStore, hub: StoreSyncHub, sub: SyncSubscriber,
  snapshot: ActiveLiveTurnSnapshot[],
): void {
  const running = snapshot.length ? runningActors(store, hub, Date.now(), true) : null;
  const replay = snapshot.filter((snap) => {
    const current = hub.activeLiveTurns.get(snap.actorId);
    if (!current || (snap.turnId && current.turnId && current.turnId !== snap.turnId)) return false;
    if (!running) return false;
    if (running.has(snap.actorId)) return true;
    hub.activeLiveTurns.delete(snap.actorId);
    return false;
  });

  function* frames(): Generator<Buffer> {
    if (!sub.liveBatch) {
      for (const turn of replay) {
        for (let i = 0; i < turn.frames.length; i += 1) {
          const frame = turn.frames[i]!;
          if (i === 0 && turn.truncatedStepsCount > 0 && frame.event !== undefined) {
            yield Buffer.from(sseFrame('live', materializeReplayEvent(frame, i, turn.truncatedStepsCount, false)));
          } else {
            yield frame.buf;
          }
        }
      }
      // Set iteration stays in insertion order and sees frames added during drain waits.
      for (const pending of sub.pendingFrames) {
        sub.pendingFrames.delete(pending);
        sub.pendingBytes -= pending.buf.byteLength;
        yield pending.buf;
      }
      return;
    }

    const maxBatchBytes = Math.min(128 * 1024, syncCatchupBytes(sub));
    let batchEvents: SyncLiveEvent[] = [];
    let batchBytes = 0;
    const flushBatchChunk = (): Buffer | null => {
      if (batchEvents.length === 0) return null;
      const events = batchEvents;
      batchEvents = [];
      batchBytes = 0;
      return Buffer.from(events.length === 1 ? sseFrame('live', events[0]) : sseFrame('live_batch', events));
    };

    for (const turn of replay) {
      for (let i = 0; i < turn.frames.length; i += 1) {
        const frame = turn.frames[i]!;
        if (!frame.event) {
          const pendingChunk = flushBatchChunk();
          if (pendingChunk) yield pendingChunk;
          yield frame.buf;
          continue;
        }
        const ev = materializeReplayEvent(frame, i, turn.truncatedStepsCount, true);
        // Large already-coalesced text chunks stay standalone `event: live` frames
        // so chunk boundaries remain crisp without extra array wrapping.
        if (frame.chunkStart !== undefined && (ev.text?.length ?? 0) >= STANDALONE_LIVE_CHUNK_CHARS) {
          const pendingChunk = flushBatchChunk();
          if (pendingChunk) yield pendingChunk;
          yield Buffer.from(sseFrame('live', ev));
          continue;
        }
        const evBytes = estimateLiveEventBytes(ev);
        if (
          batchEvents.length > 0 &&
          (batchEvents.length >= MAX_LIVE_CATCHUP_BATCH_EVENTS || batchBytes + evBytes > maxBatchBytes)
        ) {
          const chunk = flushBatchChunk();
          if (chunk) yield chunk;
        }
        batchEvents.push(ev);
        batchBytes += evBytes;
        if (batchEvents.length >= MAX_LIVE_CATCHUP_BATCH_EVENTS || batchBytes >= maxBatchBytes) {
          const chunk = flushBatchChunk();
          if (chunk) yield chunk;
        }
      }
    }
    const tailChunk = flushBatchChunk();
    if (tailChunk) yield tailChunk;

    // Set iteration stays in insertion order and sees frames added during drain waits.
    for (const pending of sub.pendingFrames) {
      sub.pendingFrames.delete(pending);
      sub.pendingBytes -= pending.buf.byteLength;
      yield pending.buf;
    }
  }

  const iterator = frames();
  const resume = () => {
    if (sub.closed) return;
    // Fence once per synchronous drain turn (and again after every backpressure drain wait).
    if (!fenceSyncSubscriberEpoch(store, hub, sub)) return;
    while (!sub.backpressured) {
      const frame = iterator.next();
      if (frame.done) {
        sub.catchingUp = false;
        hub.lastSyncDv = -1; // A poll may have skipped this subscriber during drain.
        if (store.getLatestSyncSeq() > sub.cursor) {
          pokeStoreSyncHub(store, true);
        }
        return;
      }
      if (!writeSseChunk(sub, frame.value)) return;
    }
    scheduleCatchupContinuation(sub, resume);
  };
  resume();
}

