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
import { currentUi, sseFrame, publishSyncFrame, publishUiPrefs, publishSettingsUpdated, publishAutopilotUpdated, dbEpochFrame, purgeStoreSyncHistoryCache, resetWorkspaceSync, getSyncResponseCacheStats, publishLiveEvent, redactManagedLiveEvent, SYNC_SEPARATOR, SYNC_BATCH_END, classifySyncFrameCoalescing, getCoalescedSyncFrame, coalesceContiguousSegment, encodeSyncFrames, serializeSyncBatch } from './publication.ts';
import { readSyncPage, syncCatchupBytes, writeSyncBatch, flushSyncSubscribers, computeIdlePollStride, tickSyncWithDv, runSharedObserverTick, pokeStoreSyncHub, ensureHubTimers, maybeStopHubTimers } from './sync-poll.ts';
import { openSseStream, isOnboardingDone, getTrackedProjectionBasisMap, prepareSyncResponseProjection, handleSyncAndSse } from './route.ts';

export const MAX_SYNC_FRAME_CACHE = 8192;
export const hubsByStore = new WeakMap<GatewayRoStore, StoreSyncHub>();

// Keep byte accounting with the entries so an in-flight projection from a
// previous database epoch cannot charge its buffers to the new cache.
export class SseCache<K, V> {
  private readonly entries = new Map<K, { value: V; bytes: number }>();
  private readonly limit: number;
  bytes = 0;

  constructor(limit: number) { this.limit = limit; }
  get size(): number { return this.entries.size; }
  get(key: K): V | undefined { return this.entries.get(key)?.value; }
  clear(): void { this.entries.clear(); this.bytes = 0; }

  set(key: K, value: V, bytes: number): boolean {
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.bytes -= previous.bytes;
    }
    if (bytes > MAX_SSE_CACHE_BYTES) return false;
    for (const [oldest, entry] of this.entries) {
      if (this.size < this.limit && this.bytes + bytes <= MAX_SSE_CACHE_BYTES) break;
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
    return true;
  }
}

export function getHub(store: GatewayRoStore): StoreSyncHub {
  let hub = hubsByStore.get(store);
  if (!hub) {
    const dv = store.getDataVersion();
    const { epoch, dbEpoch } = getSyncEpoch(store);
    hub = {
      syncFrameCache: new SseCache(MAX_SYNC_FRAME_CACHE), nextLiveSweep: 0,
      recentSyncActions: new SseCache(MAX_SYNC_FRAME_CACHE), lastLoadedSyncSeq: -1,
      activeLiveTurns: new Map(),
      interruptedTurns: new SseCache(MAX_ACTIVE_LIVE_ACTORS),
      syncSubs: new Set(), lastSyncDv: -1, lastEpochCheckDv: dv,
      pollTimer: null, pollMs: 0, heartbeatTimer: null, syncActionsUnsub: null,
      syncPolling: false, hasDeferredSync: false,
      pendingSyncPoke: false, pendingForceSync: false, wakeScheduled: false,
      idlePollTicks: 0, pollTickCounter: 0,
      workBasisRev: 0, epoch, dbEpoch, syncGeneration: 0,
      droppedLiveFrames: 0,
      managedRuntime: false,
    };
    hubsByStore.set(store, hub);
  }
  return hub;
}

export function enableManagedRuntimeHub(hub: StoreSyncHub): void {
  if (hub.managedRuntime) return;
  hub.managedRuntime = true;
  hub.activeLiveTurns.clear();
  hub.syncFrameCache.clear();
  hub.recentSyncActions.clear();
}

export function resolveCachedHubSyncEpoch(
  store: GatewayRoStore,
  hub: StoreSyncHub,
  opts?: { force?: boolean; knownDv?: number },
): { epoch: string; dbEpoch: string } {
  const dv = opts?.knownDv ?? store.getDataVersion();
  if (!opts?.force && dv === hub.lastEpochCheckDv) {
    return { epoch: hub.epoch, dbEpoch: hub.dbEpoch };
  }
  const current = { ...getSyncEpoch(store) };
  hub.epoch = current.epoch;
  hub.lastEpochCheckDv = dv;
  reconcileSyncHubEpoch(store, hub, current.dbEpoch, current.epoch);
  return current;
}

export function resolveCachedHubDbEpoch(store: GatewayRoStore, hub: StoreSyncHub): string {
  return resolveCachedHubSyncEpoch(store, hub).dbEpoch;
}

export function syncActionCacheKey(hub: StoreSyncHub, seq: number): string {
  return `${hub.dbEpoch}:${seq}`;
}

export function reconcileSyncHubEpoch(
  store: GatewayRoStore,
  hub: StoreSyncHub,
  dbEpoch: string,
  knownEpoch?: string,
): boolean {
  if (hub.dbEpoch === dbEpoch) {
    if (knownEpoch) hub.epoch = knownEpoch;
    return false;
  }
  // A data_version change is not sufficient here. Workspace reset can reuse
  // seq=1, so every in-memory sync artifact must carry the database epoch and
  // in-flight serializers must be fenced before they can publish old frames.
  hub.dbEpoch = dbEpoch;
  hub.syncGeneration += 1;
  hub.syncFrameCache = new SseCache(MAX_SYNC_FRAME_CACHE);
  hub.recentSyncActions = new SseCache(MAX_SYNC_FRAME_CACHE);
  hub.activeLiveTurns.clear();
  hub.interruptedTurns.clear();
  hub.lastLoadedSyncSeq = -1;
  hub.lastSyncDv = -1;
  hub.workBasisRev += 1;
  fenceActorWorkBasisEpoch();
  detachStoreWorkBasisTracker(store);
  clearSyncProjectionCache(store);
  // Subscribers may still hold a partial old-epoch frame or queued live
  // deltas. Drop those buffers before closing them so a drain callback cannot
  // write stale bytes after the reset. New subscribers created after this
  // reconciliation keep the current epoch and are left open.
  const epoch = knownEpoch ?? getSyncEpoch(store).epoch;
  hub.epoch = epoch;
  const minSeq = getSyncMinSeq(store);
  for (const sub of hub.syncSubs) {
    if (sub.closed || sub.dbEpoch === dbEpoch) continue;
    sub.pendingFrames.clear();
    sub.pendingBytes = 0;
    if (sub.partialSync) {
      abortSlowSubscriber(sub);
      continue;
    }
    sendResetAndClose(sub, { epoch, dbEpoch, minSeq, reason: 'db_epoch_mismatch' });
  }
  return true;
}

export interface StoreWorkBasisTracker {
  storeRef: WeakRef<GatewayRoStore>;
  actorsByDir: Map<string, Map<string, Readonly<Record<string, unknown>>>>;
  pendingChangedDirs: Map<string, boolean>;
  flushScheduled: boolean;
}

export const workBasisTrackerByStore = new WeakMap<GatewayRoStore, StoreWorkBasisTracker>();
export const dirStoreObservers = new Map<string, Set<WeakRef<GatewayRoStore>>>();

export function detachStoreWorkBasisTracker(store: GatewayRoStore): void {
  const tracker = workBasisTrackerByStore.get(store);
  if (tracker) {
    tracker.pendingChangedDirs.clear();
    tracker.actorsByDir.clear();
    workBasisTrackerByStore.delete(store);
  }
  for (const [dir, observers] of dirStoreObservers) {
    for (const ref of [...observers]) {
      if (ref.deref() === store) observers.delete(ref);
    }
    if (observers.size === 0) dirStoreObservers.delete(dir);
  }
}

export function registerStoreWorkBasisDirs(store: GatewayRoStore, dirs: readonly TrackedWorkBasisDir[]): void {
  if (dirs.length === 0) return;
  let tracker = workBasisTrackerByStore.get(store);
  if (!tracker) {
    tracker = {
      storeRef: new WeakRef(store),
      actorsByDir: new Map(),
      pendingChangedDirs: new Map(),
      flushScheduled: false,
    };
    workBasisTrackerByStore.set(store, tracker);
  }
  for (const item of dirs) {
    let observers = dirStoreObservers.get(item.dir);
    if (!observers) {
      if (dirStoreObservers.size >= MAX_TRACKED_WORK_BASIS_DIRS) {
        const oldestDir = dirStoreObservers.keys().next().value;
        if (oldestDir !== undefined) dirStoreObservers.delete(oldestDir);
      }
      observers = new Set();
      dirStoreObservers.set(item.dir, observers);
    } else {
      dirStoreObservers.delete(item.dir);
      dirStoreObservers.set(item.dir, observers);
    }
    observers.add(tracker.storeRef);

    if (item.actors && item.actors.length > 0) {
      let actorMap = tracker.actorsByDir.get(item.dir);
      if (!actorMap) {
        if (tracker.actorsByDir.size >= MAX_TRACKED_WORK_BASIS_DIRS) {
          const oldest = tracker.actorsByDir.keys().next().value;
          if (oldest !== undefined) tracker.actorsByDir.delete(oldest);
        }
        actorMap = new Map();
        tracker.actorsByDir.set(item.dir, actorMap);
      }
      for (const actor of item.actors) {
        actorMap.delete(actor.id);
        if (actorMap.size >= MAX_TRACKED_WORK_BASIS_ACTORS_PER_DIR) {
          const oldestActor = actorMap.keys().next().value;
          if (oldestActor !== undefined) actorMap.delete(oldestActor);
        }
        actorMap.set(actor.id, actor.baseMeta);
      }
    }
  }
}

export function scheduleStoreWorkBasisSsePush(store: GatewayRoStore, tracker: StoreWorkBasisTracker): void {
  if (tracker.flushScheduled) return;
  tracker.flushScheduled = true;
  setImmediate(() => {
    tracker.flushScheduled = false;
    const entries = [...tracker.pendingChangedDirs.entries()];
    tracker.pendingChangedDirs.clear();
    if (entries.length === 0) return;
    const hub = hubsByStore.get(store);
    if (!hub || hub.syncSubs.size === 0) return;

    const warmByActor = new Map<string, Record<string, unknown>>();
    const allByActor = new Map<string, Record<string, unknown>>();
    for (const [dir, isWarmChange] of entries) {
      const actorMap = tracker.actorsByDir.get(dir);
      if (!actorMap || actorMap.size === 0) continue;
      const basisVal = getCachedWorkBasisValue(dir);
      for (const [actorId, baseMeta] of actorMap) {
        if (isReleaseCanaryActorId(actorId)) continue;
        const merged = { ...(basisVal ?? {}), ...baseMeta };
        allByActor.set(actorId, merged);
        if (isWarmChange) warmByActor.set(actorId, merged);
      }
    }
    if (allByActor.size === 0) return;
    const updatedAt = Date.now();
    const allFrame = {
      disposable: false,
      buf: Buffer.from(
        sseFrame('actor_work_basis', {
          actors: Array.from(allByActor, ([id, meta]) => ({ id, meta })),
          updatedAt,
        }),
      ),
    };
    const warmFrame =
      warmByActor.size === 0
        ? null
        : warmByActor.size === allByActor.size
          ? allFrame
          : {
              disposable: false,
              buf: Buffer.from(
                sseFrame('actor_work_basis', {
                  actors: Array.from(warmByActor, ([id, meta]) => ({ id, meta })),
                  updatedAt,
                }),
              ),
            };
    const currentDbEpoch = resolveCachedHubDbEpoch(store, hub);
    for (const sub of hub.syncSubs) {
      const frame = sub.batch || sub.workBasisEvents ? allFrame : warmFrame;
      if (frame) deliverLiveFrameToSubscriber(store, hub, sub, frame, currentDbEpoch);
    }
  });
}

export function handleWorkBasisProbeUpdate(update: WorkBasisProbeUpdate): void {
  const observers = dirStoreObservers.get(update.dir);
  if (!observers || observers.size === 0) return;
  for (const ref of [...observers]) {
    const store = ref.deref();
    if (!store || (store.db as { isOpen?: boolean }).isOpen === false) {
      observers.delete(ref);
      continue;
    }
    if (update.cacheSigChanged) {
      invalidateResponseCacheDomain(store, 'bootstrap');
      invalidateResponseCacheDomain(store, 'sync');
      const hub = hubsByStore.get(store);
      if (hub) hub.workBasisRev += 1;
    }
    if (update.summaryChanged) {
      const tracker = workBasisTrackerByStore.get(store);
      if (tracker) {
        const prevWarm = tracker.pendingChangedDirs.get(update.dir) === true;
        tracker.pendingChangedDirs.set(update.dir, prevWarm || update.hadPrevEntry);
        scheduleStoreWorkBasisSsePush(store, tracker);
      }
    }
    if (!update.hadPrevEntry) {
      pokeStoreSyncHub(store, true);
    }
  }
  if (observers.size === 0) {
    dirStoreObservers.delete(update.dir);
  }
}

registerWorkBasisChangeListener(handleWorkBasisProbeUpdate);

