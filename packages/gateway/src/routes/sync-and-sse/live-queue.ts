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
import { recordActiveLiveFrame, evictOneActiveLiveFrame, snapshotActiveLiveTurns, materializeReplayEvent, MAX_LIVE_CATCHUP_BATCH_EVENTS, STANDALONE_LIVE_CHUNK_CHARS, drainLiveCatchup } from './live-replay.ts';
import type { ActiveLiveTurnSnapshot } from './live-replay.ts';
import { MAX_SYNC_FRAME_CACHE, hubsByStore, SseCache, getHub, enableManagedRuntimeHub, resolveCachedHubSyncEpoch, resolveCachedHubDbEpoch, syncActionCacheKey, reconcileSyncHubEpoch, workBasisTrackerByStore, dirStoreObservers, detachStoreWorkBasisTracker, registerStoreWorkBasisDirs, scheduleStoreWorkBasisSsePush, handleWorkBasisProbeUpdate } from './hub.ts';
import type { StoreWorkBasisTracker } from './hub.ts';
import { currentUi, sseFrame, publishSyncFrame, publishUiPrefs, publishSettingsUpdated, publishAutopilotUpdated, dbEpochFrame, purgeStoreSyncHistoryCache, resetWorkspaceSync, getSyncResponseCacheStats, publishLiveEvent, redactManagedLiveEvent, SYNC_SEPARATOR, SYNC_BATCH_END, classifySyncFrameCoalescing, getCoalescedSyncFrame, coalesceContiguousSegment, encodeSyncFrames, serializeSyncBatch } from './publication.ts';
import { readSyncPage, syncCatchupBytes, writeSyncBatch, flushSyncSubscribers, computeIdlePollStride, tickSyncWithDv, runSharedObserverTick, pokeStoreSyncHub, ensureHubTimers, maybeStopHubTimers } from './sync-poll.ts';
import { openSseStream, isOnboardingDone, getTrackedProjectionBasisMap, prepareSyncResponseProjection, handleSyncAndSse } from './route.ts';

export function sendSyncResetResponse(
  store: GatewayRoStore,
  res: ServerResponse,
  reason = 'db_epoch_mismatch',
): void {
  const current = getSyncEpoch(store);
  const minSeq = getSyncMinSeq(store);
  const body = JSON.stringify({
    ok: false,
    code: 'reset_required',
    epoch: current.epoch,
    dbEpoch: current.dbEpoch,
    minSeq,
    reason,
    error: reason === 'cursor_ahead_of_latest'
      ? 'sync cursor ahead of latest seq (snapshot rollback); re-fetch /api/bootstrap'
      : 'sync snapshot crossed a workspace reset; re-fetch /api/bootstrap',
  });
  res.writeHead(410, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function fenceSyncSubscriberEpoch(
  store: GatewayRoStore,
  hub: StoreSyncHub,
  sub: SyncSubscriber,
  knownEpoch?: { epoch: string; dbEpoch: string },
): boolean {
  if (sub.closed) return false;
  const current = knownEpoch ?? resolveCachedHubSyncEpoch(store, hub);
  if (sub.closed) return false;
  if (sub.dbEpoch === current.dbEpoch && hub.dbEpoch === current.dbEpoch) return true;
  // Drop queued live frames before reconciliation. A partial sync frame has
  // already written an incomplete JSON event and can never safely receive a
  // reset event, so the response must be destroyed instead of ended.
  sub.pendingFrames.clear();
  sub.pendingBytes = 0;
  if (sub.partialSync) {
    abortSlowSubscriber(sub);
    return false;
  }
  reconcileSyncHubEpoch(store, hub, current.dbEpoch, current.epoch);
  if (!sub.closed) {
    sendResetAndClose(sub, {
      epoch: current.epoch,
      dbEpoch: current.dbEpoch,
      minSeq: getSyncMinSeq(store),
      reason: 'db_epoch_mismatch',
    });
  }
  return false;
}

export function enqueuePendingFrame(store: GatewayRoStore, hub: StoreSyncHub, sub: SyncSubscriber, frame: BufferedLiveFrame): boolean {
  if (sub.closed) return false;
  if (sub.sheddingDeltas && frame.disposable) {
    sub.droppedLiveFrames += 1;
    hub.droppedLiveFrames += 1;
    return false;
  }
  const full = () => sub.pendingFrames.size >= MAX_PENDING_CATCHUP_FRAMES ||
    sub.pendingBytes + frame.buf.byteLength > MAX_PENDING_CATCHUP_BYTES;
  if (full()) {
    // Once saturated, let this catch-up drain even under sustained token traffic.
    sub.sheddingDeltas = true;
    if (frame.disposable) {
      sub.droppedLiveFrames += 1;
      hub.droppedLiveFrames += 1;
      return false;
    }
    // Preserve control ordering and reclaim lossy deltas before considering a reset.
    for (const pending of sub.pendingFrames) {
      if (!pending.disposable) continue;
      sub.pendingBytes -= pending.buf.byteLength;
      sub.pendingFrames.delete(pending);
      sub.droppedLiveFrames += 1;
      hub.droppedLiveFrames += 1;
    }
  }
  if (full()) {
    const meta = checkSyncResetRequired(store, sub.cursor, null);
    sendResetAndClose(sub, { epoch: meta.epoch, minSeq: meta.minSeq, reason: 'catchup_buffer_overflow' });
    return false;
  }
  sub.pendingFrames.add(frame);
  sub.pendingBytes += frame.buf.byteLength;
  return true;
}

export function shouldShedLiveDisposableFrame(sub: SyncSubscriber, frameBytes: number): boolean {
  const bufferedBytes = sub.res.writableLength ?? 0;
  const lowWaterBytes = Math.floor(sub.liveShedHighWaterBytes / 2);
  if (sub.liveShedding) {
    if (bufferedBytes <= lowWaterBytes && !sub.backpressured) {
      sub.liveShedding = false;
      return false;
    }
    return true;
  }
  if (bufferedBytes <= 0 && !sub.backpressured) return false;
  if (bufferedBytes >= sub.liveShedHighWaterBytes || bufferedBytes + frameBytes > sub.liveShedHighWaterBytes) {
    sub.liveShedding = true;
    return true;
  }
  return false;
}

export function deliverLiveFrameToSubscriber(
  store: GatewayRoStore,
  hub: StoreSyncHub,
  sub: SyncSubscriber,
  frame: BufferedLiveFrame,
  knownDbEpoch?: string,
): boolean {
  if (sub.closed) return false;
  if (sub.dbEpoch !== (knownDbEpoch ?? getSyncEpoch(store).dbEpoch)) {
    fenceSyncSubscriberEpoch(store, hub, sub);
    return false;
  }
  if (sub.catchingUp || (sub.liveBatch && (sub.backpressured || sub.pendingFrames.size))) {
    return enqueuePendingFrame(store, hub, sub, frame);
  }
  if (frame.disposable) {
    const res = sub.res;
    if (res.destroyed || res.writableEnded) {
      abortSlowSubscriber(sub);
      return false;
    }
    if (shouldShedLiveDisposableFrame(sub, frame.event ? estimateLiveEventBytes(frame.event) : frame.buf.byteLength)) {
      sub.droppedLiveFrames += 1;
      hub.droppedLiveFrames += 1;
      return false;
    }
  }
  const wrote = writeSseChunk(sub, frame.buf);
  if (wrote && sub.liveBatch) {
    sub.liveBatch.lastFlushAt = Date.now();
  }
  return wrote;
}

export function runningActors(store: GatewayRoStore, hub: StoreSyncHub, now: number, fresh = false): Set<string> | null {
  const snapshot = hub.runningSnapshot;
  if (!fresh && snapshot && now >= snapshot.at && now - snapshot.at < RUNNING_SNAPSHOT_MS) return snapshot.ids;
  const ids = queryRunningActorIds(store.db);
  if (!ids) {
    // A failed read cannot establish that existing turns have stopped.
    hub.runningSnapshot = undefined;
    return null;
  }
  hub.runningSnapshot = { at: now, ids };
  return ids;
}

export function makeLiveTurnRoom(store: GatewayRoStore, hub: StoreSyncHub, actorId: string, now: number): boolean {
  const turns = hub.activeLiveTurns;
  if (turns.size < MAX_ACTIVE_LIVE_ACTORS) return true;
  const snapshot = hub.runningSnapshot;
  const needFresh = !snapshot || now < snapshot.at || now - snapshot.at >= LIVE_TURN_ROOM_REFRESH_COOLDOWN_MS;
  const running = runningActors(store, hub, now, needFresh);
  if (!running) return false;
  for (const id of turns.keys()) {
    if (!running.has(id)) turns.delete(id);
  }
  if (turns.size < MAX_ACTIVE_LIVE_ACTORS) return true;
  // Only another verified running actor can displace a running turn at the hard cap.
  if (!running.has(actorId)) return false;
  const oldest = turns.keys().next().value;
  if (oldest !== undefined) turns.delete(oldest);
  return true;
}

export function isRunningStatusKeepalive(ev: SyncLiveEvent): boolean {
  if (ev.kind !== 'status' || (ev.text ?? '').trim().toLowerCase() !== 'running' || ev.toolName) return false;
  return !(typeof ev.meta?.detail === 'string' && ev.meta.detail.trim().length > 0);
}

export function isInternalWorklogTokenEvent(ev: SyncLiveEvent): boolean {
  return ev.kind === 'token' && (ev.meta?.internal === true || ev.meta?.channel === 'worklog');
}

export const MERGE_LIVE_META_KEYS = [
  'channel', 'internal', 'issueId', 'issue_id', 'refId', 'ref_id',
  'itemId', 'item_id', 'messageId', 'message_id', 'callId', 'mainInputSeq', 'main_input_seq',
] as const;

export function hasMergeMetaKeys(meta: Record<string, unknown> | undefined): boolean {
  if (!meta) return false;
  for (let i = 0; i < MERGE_LIVE_META_KEYS.length; i += 1) {
    if (meta[MERGE_LIVE_META_KEYS[i]!] !== undefined) return true;
  }
  return false;
}

export function canMergeLiveDelta(a: SyncLiveEvent | undefined, b: SyncLiveEvent, aSimpleMeta = false): boolean {
  if (!a || a.kind !== b.kind || (b.kind !== 'token' && b.kind !== 'thinking' && b.kind !== 'tool_stdout') ||
      a.turnId !== b.turnId || a.toolName !== b.toolName || !a.text || !b.text ||
      (b.kind === 'thinking' && b.ts - a.ts > 2_000) ||
      a.liveSeq === undefined || b.liveSeq !== a.liveSeq + 1 || a.text.length + b.text.length > 64 * 1024) return false;
  const bMeta = b.meta;
  if (aSimpleMeta && !bMeta) return true;
  const aMeta = a.meta;
  if (aMeta !== bMeta) {
    for (let i = 0; i < MERGE_LIVE_META_KEYS.length; i += 1) {
      const key = MERGE_LIVE_META_KEYS[i]!;
      if (aMeta?.[key] !== bMeta?.[key]) return false;
    }
  }
  return true;
}

export function mergeLiveDelta(a: SyncLiveEvent | undefined, b: SyncLiveEvent): SyncLiveEvent | undefined {
  if (!canMergeLiveDelta(a, b)) return;
  const prev = a!;
  const liveSeqStart = prev.meta?.liveSeqStart ?? prev.liveSeq;
  const meta = b.meta ? { ...b.meta, liveSeqStart } : { liveSeqStart };
  const merged: SyncLiveEvent = {
    actorId: b.actorId,
    kind: b.kind,
    ts: b.ts,
    liveSeq: b.liveSeq,
    text: prev.text! + b.text!,
    meta,
  };
  if (b.turnId !== undefined) merged.turnId = b.turnId;
  if (b.toolName !== undefined) merged.toolName = b.toolName;
  if (b.exitCode !== undefined) merged.exitCode = b.exitCode;
  return merged;
}

export class LazyLiveFrame implements BufferedLiveFrame {
  readonly disposable: boolean;
  readonly event: SyncLiveEvent;
  readonly simpleMeta: boolean;
  chunkStart?: number;
  textEnd?: number;
  snapshotted = false;
  private _buf?: Buffer;

  constructor(disposable: boolean, event: SyncLiveEvent, chunkStart?: number, textEnd?: number, simpleMeta?: boolean) {
    this.disposable = disposable;
    this.event = event;
    this.chunkStart = chunkStart;
    this.textEnd = textEnd;
    this.simpleMeta = simpleMeta ?? !hasMergeMetaKeys(event.meta);
  }

  get hasBuf(): boolean {
    return this._buf !== undefined;
  }

  get buf(): Buffer {
    return (this._buf ??= Buffer.from(`event: live\ndata: ${JSON.stringify(this.event)}\n\n`));
  }
}

// Lightweight UTF-8 wire-size estimate that avoids eagerly triggering lazy
// single-frame JSON.stringify + Buffer allocation on batched or shed frames.
export function estimateLiveEventBytes(ev: SyncLiveEvent): number {
  let bytes = 112 + ev.actorId.length;
  if (ev.turnId) bytes += ev.turnId.length;
  if (ev.toolName) bytes += ev.toolName.length;
  if (ev.text) bytes += Buffer.byteLength(ev.text, 'utf8');
  if (ev.meta) {
    for (const k in ev.meta) {
      if (!Object.prototype.hasOwnProperty.call(ev.meta, k)) continue;
      const v = ev.meta[k];
      bytes += k.length + 6;
      if (typeof v === 'string') bytes += Buffer.byteLength(v, 'utf8');
      else if (typeof v === 'number' || typeof v === 'boolean') bytes += 16;
      else if (v !== null && v !== undefined) bytes += 64;
    }
  }
  return bytes;
}

// Serialize a growing snapshot only when it actually has a reader.
export function serializeLiveFrame(ev: SyncLiveEvent, liveSeq: number, keepalive = false, ownedEvent = false): LazyLiveFrame {
  const disposable = keepalive || ev.kind === 'token' || ev.kind === 'thinking' || ev.kind === 'tool_stdout';
  const event = ownedEvent ? (ev.liveSeq = liveSeq, ev) : { ...ev, liveSeq };
  return new LazyLiveFrame(disposable, event);
}

export function flushLiveBatch(
  store: GatewayRoStore,
  hub: StoreSyncHub,
  sub: SyncSubscriber,
  knownEpoch?: { epoch: string; dbEpoch: string },
): boolean {
  const batch = sub.liveBatch;
  if (!batch || !batch.events.length) return false;
  if (batch.timer) clearTimeout(batch.timer);
  batch.timer = undefined;
  const events = batch.events;
  batch.events = [];
  batch.lastFlushAt = Date.now();
  batch.lastByActor.clear();
  batch.bytes = 0;
  if (sub.closed || !fenceSyncSubscriberEpoch(store, hub, sub, knownEpoch)) return false;
  const payload = events.length === 1 ? sseFrame('live', events[0]) : sseFrame('live_batch', events);
  // Preserve complete text across a drain. The bounded catch-up queue will reset
  // a stalled subscriber if necessary instead of punching holes in a reply.
  return deliverLiveFrameToSubscriber(store, hub, sub, { buf: Buffer.from(payload), disposable: false }, sub.dbEpoch);
}

// Sequence numbers count deltas, not characters. A turn-relative UTF-16 offset
// lets clients trim an overlap even when the deltas have unequal or repeated text.
export function liveBatchEvent(frame: BufferedLiveFrame): SyncLiveEvent {
  const event = frame.event!;
  return frame.chunkStart === undefined ? event : {
    ...event, meta: { ...event.meta, liveChunkStart: frame.chunkStart, liveTextEnd: frame.textEnd },
  };
}

export function queueLiveDelta(
  store: GatewayRoStore,
  hub: StoreSyncHub,
  sub: SyncSubscriber,
  frame: BufferedLiveFrame,
  resolveEpoch: () => { epoch: string; dbEpoch: string },
): boolean {
  const batch = sub.liveBatch!, event = liveBatchEvent(frame);
  const index = batch.lastByActor.get(event.actorId);
  // A live batch must never straddle two replay chunks. Otherwise a later
  // 64 KiB replay could overlap the middle of a chunk already on screen.
  const merged = index === undefined || frame.chunkStart !== batch.events[index]?.meta?.liveChunkStart
    ? undefined : mergeLiveDelta(batch.events[index], event);
  if (merged) {
    batch.events[index!] = merged;
    batch.bytes += event.text ? Buffer.byteLength(event.text, 'utf8') : 0;
  } else {
    batch.lastByActor.set(event.actorId, batch.events.length);
    batch.events.push(event);
    batch.bytes += estimateLiveEventBytes(event);
  }
  if (batch.bytes >= Math.min(128 * 1024, sub.liveShedHighWaterBytes)) {
    return flushLiveBatch(store, hub, sub, resolveEpoch());
  }
  if (!batch.timer) {
    const last = batch.lastFlushAt;
    const elapsed = last === undefined ? LIVE_BATCH_MS : Date.now() - last;
    if (elapsed >= LIVE_BATCH_MS || elapsed < 0) return flushLiveBatch(store, hub, sub, resolveEpoch());
    batch.timer = setTimeout(() => { flushLiveBatch(store, hub, sub); }, LIVE_BATCH_MS - elapsed);
    batch.timer.unref?.();
  }
  return !sub.closed;
}

