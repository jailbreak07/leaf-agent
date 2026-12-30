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
import { recordActiveLiveFrame, evictOneActiveLiveFrame, snapshotActiveLiveTurns, materializeReplayEvent, MAX_LIVE_CATCHUP_BATCH_EVENTS, STANDALONE_LIVE_CHUNK_CHARS, drainLiveCatchup } from './live-replay.ts';
import type { ActiveLiveTurnSnapshot } from './live-replay.ts';
import { MAX_SYNC_FRAME_CACHE, hubsByStore, SseCache, getHub, enableManagedRuntimeHub, resolveCachedHubSyncEpoch, resolveCachedHubDbEpoch, syncActionCacheKey, reconcileSyncHubEpoch, workBasisTrackerByStore, dirStoreObservers, detachStoreWorkBasisTracker, registerStoreWorkBasisDirs, scheduleStoreWorkBasisSsePush, handleWorkBasisProbeUpdate } from './hub.ts';
import type { StoreWorkBasisTracker } from './hub.ts';
import { currentUi, sseFrame, publishSyncFrame, publishUiPrefs, publishSettingsUpdated, publishAutopilotUpdated, dbEpochFrame, purgeStoreSyncHistoryCache, resetWorkspaceSync, getSyncResponseCacheStats, publishLiveEvent, redactManagedLiveEvent, SYNC_SEPARATOR, SYNC_BATCH_END, classifySyncFrameCoalescing, getCoalescedSyncFrame, coalesceContiguousSegment, encodeSyncFrames, serializeSyncBatch } from './publication.ts';
import { openSseStream, isOnboardingDone, getTrackedProjectionBasisMap, prepareSyncResponseProjection, handleSyncAndSse } from './route.ts';

export function readSyncPage(store: GatewayRoStore, hub: StoreSyncHub, cursor: number, latest: number, limit: number) {
  const ring = hub.recentSyncActions;
  const beforeRing = hub.lastLoadedSyncSeq - ring.size;
  if (cursor >= beforeRing && cursor < hub.lastLoadedSyncSeq) {
    const count = Math.min(limit, hub.lastLoadedSyncSeq - cursor);
    const actions = Array.from({ length: count }, (_, i) => ring.get(syncActionCacheKey(hub, cursor + i + 1))!);
    return { actions, hasMore: cursor + count < latest };
  }
  // A lagging subscriber only needs the missing prefix. Use the page directly
  // even if it is too large to retain in the ring.
  const page = store.getSync(cursor, cursor < beforeRing ? Math.min(limit, beforeRing - cursor) : limit);
  for (const action of page.actions) {
    if (action.seq <= hub.lastLoadedSyncSeq) continue;
    // Raw actions and their hydrated projections can have very different sizes.
    // Dropping an oversized action must discard the prefix on its far side too.
    // A permanent history deletion tombstone also physically removes earlier sync_actions rows,
    // invalidating any cached pre-deletion prefix in the ring and frame cache.
    const purgesPriorHistory =
      action.op === 'delete' &&
      (action.entity_type === 'issue' ||
        action.entity_type === 'inbox' ||
        action.entity_type === 'message');
    const bytes = Buffer.byteLength(JSON.stringify(action));
    if (purgesPriorHistory) {
      ring.clear();
      hub.syncFrameCache = new SseCache(MAX_SYNC_FRAME_CACHE);
    } else if (action.seq !== hub.lastLoadedSyncSeq + 1) {
      ring.clear();
    }
    hub.lastLoadedSyncSeq = action.seq;
    if (!ring.set(syncActionCacheKey(hub, action.seq), action, bytes)) ring.clear();
  }
  return page;
}

export function syncCatchupBytes(sub: SyncSubscriber): number {
  // Shorter events expose progress to EventSource on slow links. A single
  // oversized action is still written atomically with respect to pings.
  return Math.min(sub.maxBackpressureBytes || MAX_SYNC_BATCH_BYTES, sub.liveBatch ? 128 * 1024 : MAX_SYNC_BATCH_BYTES);
}

export function writeSyncBatch(sub: SyncSubscriber, batch: SyncBatch, maxBytes: number): boolean {
  const { buf, nextCursor } = batch;
  // Only catch-up owns the stream exclusively. No live events or heartbeats
  // can interleave with the pieces of a large event while we wait for drain.
  if (sub.catchingUp && buf.byteLength > maxBytes) {
    if (!writeSseChunk(sub, buf.subarray(0, maxBytes))) return false;
    sub.partialSync = { buf: buf.subarray(maxBytes), nextCursor };
  } else {
    if (buf.byteLength && !writeSseChunk(sub, buf)) return false;
    sub.partialSync = undefined;
    sub.cursor = nextCursor;
  }
  return true;
}

export async function flushSyncSubscribers(
  store: GatewayRoStore,
  hub: StoreSyncHub,
  targets: Iterable<SyncSubscriber>,
  isCatchup = false,
  knownDv?: number,
): Promise<boolean> {
  // Resolve against the hub's data_version-keyed epoch cache so catch-up and
  // poll ticks reuse the verified epoch when SQLite has not advanced.
  const syncEpoch = resolveCachedHubSyncEpoch(store, hub, { knownDv });
  const latestSyncSeq = store.getLatestSyncSeq();
  // The sync epoch is scoped to the store instance, just like this hub.
  if (latestSyncSeq < hub.lastLoadedSyncSeq) {
    // Detach batches still resolving Git data from the previous epoch.
    hub.syncFrameCache = new SseCache(MAX_SYNC_FRAME_CACHE);
    hub.recentSyncActions.clear();
    hub.lastLoadedSyncSeq = -1;
    clearSyncProjectionCache(store);
  }
  const groups = new Map<number, SyncSubscriber[]>();
  const resetChecks = new Map<number, ReturnType<typeof evaluateSyncReset>>();
  for (const sub of targets) {
    if (sub.closed || (!isCatchup && sub.catchingUp)) continue;
    if (sub.dbEpoch !== syncEpoch.dbEpoch) {
      sendResetAndClose(sub, {
        epoch: syncEpoch.epoch,
        dbEpoch: syncEpoch.dbEpoch,
        minSeq: getSyncMinSeq(store),
        reason: 'db_epoch_mismatch',
      });
      continue;
    }
    if (sub.cursor !== latestSyncSeq) {
      let check = resetChecks.get(sub.cursor);
      if (!check) {
        check = evaluateSyncReset(store, sub.cursor, null);
        resetChecks.set(sub.cursor, check);
      }
      if (check.required) {
        sendResetAndClose(sub, {
          epoch: check.epoch,
          minSeq: check.minSeq,
          reason: check.reason ?? 'sync_reset_required',
        });
        continue;
      }
    }
    if (sub.cursor >= latestSyncSeq) continue;
    let list = groups.get(sub.cursor);
    if (!list) { list = []; groups.set(sub.cursor, list); }
    list.push(sub);
  }
  if (groups.size === 0) {
    if (!isCatchup) hub.hasDeferredSync = false;
    return false;
  }

  let anyHasMore = false;
  let anyDeferredCold = false;
  // Process front-of-stream (highest cursor) groups first sequentially:
  // 1) Healthy clients never experience head-of-line blocking from lagging/paused subscribers.
  // 2) Healthy clients populate `hub.syncFrameCache` before lagging cursor groups run,
  //    eliminating duplicate SQLite hydration and JSON serialization for overlapping seq ranges.
  const orderedGroups = Array.from(groups.entries()).sort((a, b) => b[0] - a[0]);
  let flushSliceT0 = performance.now();
  for (let gIdx = 0; gIdx < orderedGroups.length; gIdx += 1) {
    if (gIdx > 0 && performance.now() - flushSliceT0 >= SYNC_GROUP_FLUSH_YIELD_MS) {
      await yieldEventLoopTurn();
      flushSliceT0 = performance.now();
    }
    const [cursor, subs] = orderedGroups[gIdx]!;
    const activeSubs = subs.filter((s) => !s.closed);
    if (activeSubs.length === 0) continue;
    const limit = activeSubs[0]!.nextPageLimit ?? MAX_SYNC_BATCH_FRAMES;
    let page: ReturnType<typeof readSyncPage>;
    try { page = readSyncPage(store, hub, cursor, latestSyncSeq, limit); }
    catch { for (const sub of activeSubs) sub.cleanup(); continue; }
    if (!page.actions.length || page.actions[0]!.seq > cursor + 1) {
      const postCheck = evaluateSyncReset(store, cursor, null);
      if (postCheck.required) {
        for (const sub of activeSubs) {
          if (!sub.closed) {
            sendResetAndClose(sub, {
              epoch: postCheck.epoch,
              minSeq: postCheck.minSeq,
              reason: postCheck.reason ?? 'sync_actions_compacted',
            });
          }
        }
        continue;
      }
      if (!page.actions.length) continue;
    }
    const maxBytes = isCatchup ? syncCatchupBytes(activeSubs[0]!) : MAX_SYNC_BATCH_BYTES;
    const allBatched = activeSubs.every((s) => s.batch);
    const batch = await serializeSyncBatch(store, hub, page.actions, maxBytes, isCatchup, knownDv, allBatched);
    if (batch.stale) {
      // The epoch fence invalidated this serializer while it was awaiting
      // probes. Leave subscriber cursors untouched and let the next poll emit
      // the reset/new-epoch path.
      const currentEpoch = getSyncEpoch(store);
      if (currentEpoch.dbEpoch !== syncEpoch.dbEpoch) {
        for (const sub of activeSubs) {
          if (!sub.closed) {
            sendResetAndClose(sub, {
              epoch: currentEpoch.epoch,
              dbEpoch: currentEpoch.dbEpoch,
              minSeq: getSyncMinSeq(store),
              reason: 'db_epoch_mismatch',
            });
          }
        }
      }
      continue;
    }
    if (batch.deferredColdProbe || batch.count === 0) {
      anyDeferredCold = true;
      continue;
    }
    if (batch.splitBeforeAsync) {
      anyDeferredCold = true;
    }
    const trimmed = batch.count < page.actions.length;
    const trimmedByBytes = trimmed && !batch.splitBeforeAsync;
    const groupHasMore = page.hasMore || trimmedByBytes;
    // A large page can evict its own prefix. Avoid rereading and hydrating
    // hundreds of rows per write, while allowing smaller frames to ramp back up.
    const nextLimit = Math.min(MAX_SYNC_BATCH_FRAMES, (trimmedByBytes ? batch.count : limit) * 2);
    let singles: Buffer | undefined, coalesced: Buffer | undefined;
    for (const sub of activeSubs) {
      if (sub.closed) continue;
      if (!isCatchup && sub.liveBatch) {
        flushLiveBatch(store, hub, sub, syncEpoch);
        if (sub.closed || sub.backpressured || sub.pendingFrames.size) continue;
      }
      const buf = sub.batch
        ? (coalesced ??= encodeSyncFrames(batch.frames, true))
        : (singles ??= encodeSyncFrames(batch.frames, false));
      if (!writeSyncBatch(sub, { buf, nextCursor: batch.nextCursor }, maxBytes)) continue;
      sub.nextPageLimit = groupHasMore ? nextLimit : undefined;
      if (groupHasMore) anyHasMore = true;
    }
  }
  if (!isCatchup) {
    hub.hasDeferredSync = anyDeferredCold;
  }
  return anyHasMore;
}

export function computeIdlePollStride(hub: StoreSyncHub): number {
  if (hub.activeLiveTurns.size > 0 || hub.hasDeferredSync) return 1;
  if (hub.idlePollTicks < 16) return 1;
  if (hub.idlePollTicks < 32 || hub.pollMs < 40) return 2;
  return 4;
}

export async function tickSyncWithDv(
  store: GatewayRoStore,
  hub: StoreSyncHub,
  dv: number,
  force: boolean,
): Promise<void> {
  if (hub.syncSubs.size === 0 || hub.syncPolling) return;
  if (!force && dv === hub.lastSyncDv) return;
  // Only one poll can own the subscribers' cursors while a batch is pending.
  hub.syncPolling = true;
  try {
    hub.lastSyncDv = dv;
    if (await flushSyncSubscribers(store, hub, hub.syncSubs, false, dv)) {
      hub.pendingSyncPoke = true;
      hub.pendingForceSync = true;
    }
  } catch {
    for (const sub of hub.syncSubs) if (!sub.catchingUp) sub.cleanup();
  } finally {
    hub.syncPolling = false;
    if ((hub.pendingSyncPoke || hub.pendingForceSync) && hub.syncSubs.size > 0) {
      const nextForce = hub.pendingForceSync;
      hub.pendingSyncPoke = false;
      pokeStoreSyncHub(store, nextForce);
    }
  }
}

export function runSharedObserverTick(store: GatewayRoStore, hub: StoreSyncHub, immediate: boolean): void {
  if (hub.syncSubs.size === 0) return;
  const forceSync = hub.pendingForceSync;

  // Gate idle ticks BEFORE touching SQLite so skipped backoff ticks execute 0 queries.
  if (!immediate && !forceSync) {
    hub.pollTickCounter += 1;
    const stride = computeIdlePollStride(hub);
    if (stride > 1 && hub.pollTickCounter % stride !== 0) return;
  }

  let dv: number;
  try {
    dv = store.getDataVersion();
  } catch {
    for (const sub of hub.syncSubs) if (!sub.catchingUp) sub.cleanup();
    return;
  }

  let dvChanged = dv !== hub.lastSyncDv;
  // On a read-only SQLite connection, any external `db_epoch` rotation in `kernel_meta`
  // increments `PRAGMA data_version`. Only probe `db_epoch` when `data_version` changed
  // or when explicitly woken (`immediate` / `forceSync`).
  if (dvChanged || immediate || forceSync) {
    resolveCachedHubSyncEpoch(store, hub, { knownDv: dv });
    if (hub.syncSubs.size === 0) return;
    dvChanged = dv !== hub.lastSyncDv;
  }

  if (dvChanged) {
    observeResponseCacheDataVersion(store, dv);
    hub.idlePollTicks = 0;
    hub.pollTickCounter = 0;
  } else if (!immediate && !forceSync) {
    hub.idlePollTicks = Math.min(1024, hub.idlePollTicks + 1);
  }

  if (hub.syncSubs.size > 0) {
    if (hub.syncPolling) {
      if (forceSync || dv !== hub.lastSyncDv) hub.pendingSyncPoke = true;
    } else {
      const shouldFlushSync = forceSync || hub.hasDeferredSync || dv !== hub.lastSyncDv;
      hub.pendingForceSync = false;
      if (shouldFlushSync) {
        void tickSyncWithDv(store, hub, dv, forceSync || hub.hasDeferredSync);
      }
    }
  } else {
    hub.pendingForceSync = false;
  }
}

export function pokeStoreSyncHub(store: GatewayRoStore, forceSync = false): void {
  const hub = hubsByStore.get(store);
  if (!hub) return;
  hub.idlePollTicks = 0;
  hub.pollTickCounter = 0;
  if (forceSync) hub.pendingForceSync = true;
  if (hub.syncSubs.size === 0) return;
  if (hub.syncPolling) {
    hub.pendingSyncPoke = true;
  }
  if (hub.wakeScheduled) return;
  hub.wakeScheduled = true;
  setImmediate(() => {
    hub.wakeScheduled = false;
    runSharedObserverTick(store, hub, true);
  });
}

export function ensureHubTimers(ctx: RouteContext, hub: StoreSyncHub): void {
  if (hub.syncSubs.size === 0) return;
  hub.idlePollTicks = 0;
  hub.pollTickCounter = 0;
  if (!hub.syncActionsUnsub) {
    const subscribeSyncActions = (
      ctx.bridge as { subscribeSyncActions?: (cb: (actions: readonly unknown[]) => void) => () => void }
    ).subscribeSyncActions;
    if (typeof subscribeSyncActions === 'function') {
      hub.syncActionsUnsub = subscribeSyncActions.call(ctx.bridge, (actions) => {
        if (actions.length > 0) pokeStoreSyncHub(ctx.store);
      });
    }
  }
  const basePollMs = Math.max(1, ctx.config.ssePollMs);
  // In local-inline mode with live in-process sync_actions push, keep only a slow safety-net poll.
  const pollMs = hub.syncActionsUnsub ? Math.max(basePollMs, 5_000) : basePollMs;
  if (!hub.pollTimer || hub.pollMs !== pollMs) {
    if (hub.pollTimer) clearInterval(hub.pollTimer);
    hub.pollMs = pollMs;
    hub.pollTimer = setInterval(() => runSharedObserverTick(ctx.store, hub, false), pollMs);
  }
  if (!hub.heartbeatTimer) {
    hub.heartbeatTimer = setInterval(() => {
      const ts = Date.now();
      const ping = Buffer.from(`: ping ${ts}\nevent: ping\ndata: ${JSON.stringify({ ts })}\n\n`, 'utf8');
      // Catch-up may take longer than the client liveness window. Keep sending
      // a ping whenever the socket can accept bytes so a healthy slow download
      // is not mistaken for a dead EventSource.
      for (const sub of hub.syncSubs) if (!sub.closed && !sub.partialSync && !sub.backpressured) writeSseChunk(sub, ping);
    }, ctx.config.sseHeartbeatMs);
  }
}

export function maybeStopHubTimers(hub: StoreSyncHub): void {
  if (hub.syncSubs.size === 0) {
    if (hub.syncActionsUnsub) {
      const unsub = hub.syncActionsUnsub;
      hub.syncActionsUnsub = null;
      try { unsub(); } catch { /* ignore */ }
    }
    if (hub.pollTimer) { clearInterval(hub.pollTimer); hub.pollTimer = null; hub.pollMs = 0; }
    if (hub.heartbeatTimer) { clearInterval(hub.heartbeatTimer); hub.heartbeatTimer = null; }
    hub.pendingSyncPoke = false;
    hub.pendingForceSync = false;
    hub.hasDeferredSync = false;
  }
}

