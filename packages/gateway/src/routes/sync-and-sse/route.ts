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
import { parseNonNegativeIntEnv, parsePositiveIntEnv, resolveClientIp, sendError, sendJson } from '../../auth.ts';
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
import { readSyncPage, syncCatchupBytes, writeSyncBatch, flushSyncSubscribers, computeIdlePollStride, tickSyncWithDv, runSharedObserverTick, pokeStoreSyncHub, ensureHubTimers, maybeStopHubTimers } from './sync-poll.ts';

export async function openSseStream(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  expectedDbEpoch?: string,
): Promise<void> {
  const maxSseConnections = resolveMaxSseConnections(ctx.env);
  if (ctx.activeSseCloseFns.size >= maxSseConnections) {
    res.setHeader('Retry-After', '5');
    sendError(res, 429, 'SSE_CONNECTION_LIMIT', 'Too many active SSE connections', {
      maxConnections: maxSseConnections,
    });
    return;
  }
  const inspected = ctx.auth.inspectDetailed(req, ctx.env);
  const isOwner = inspected.session.role === 'owner' || inspected.session.role === 'local';
  const sessionTokenId = inspected.sessionTokenId;
  const quotaState = getSseQuotaState(ctx.activeSseCloseFns);
  const ownerReserved = resolveOwnerReservedSseConnections(maxSseConnections, ctx.env);
  if (!isOwner && quotaState.nonOwnerActive >= maxSseConnections - ownerReserved) {
    res.setHeader('Retry-After', '5');
    sendError(res, 429, 'SSE_CONNECTION_LIMIT', 'Too many active non-owner SSE connections', {
      maxConnections: maxSseConnections,
      ownerReserved,
    });
    return;
  }
  const maxPerSession = resolveMaxSsePerSession(maxSseConnections, ctx.env);
  if (sessionTokenId && (quotaState.bySession.get(sessionTokenId) ?? 0) >= maxPerSession) {
    res.setHeader('Retry-After', '5');
    sendError(res, 429, 'SSE_CONNECTION_LIMIT', 'Too many active SSE connections for this session', {
      maxConnections: maxSseConnections,
      maxPerSession,
    });
    return;
  }
  const clientIp = resolveClientIp(req, ctx.config.trustProxy);
  const roleIpKey = `${isOwner ? 'owner' : 'user'}:${clientIp}`;
  const maxPerIp = resolveMaxSsePerIp(maxSseConnections, ctx.env);
  if ((quotaState.byRoleIp.get(roleIpKey) ?? 0) >= maxPerIp) {
    res.setHeader('Retry-After', '5');
    sendError(res, 429, 'SSE_CONNECTION_LIMIT', 'Too many active SSE connections from this client IP', {
      maxConnections: maxSseConnections,
      maxPerIp,
    });
    return;
  }

  let quotaRegistered = false;
  const registerActiveQuota = () => {
    if (quotaRegistered) return;
    quotaRegistered = true;
    if (!isOwner) {
      quotaState.nonOwnerActive += 1;
    }
    if (sessionTokenId) {
      quotaState.bySession.set(sessionTokenId, (quotaState.bySession.get(sessionTokenId) ?? 0) + 1);
    }
    quotaState.byRoleIp.set(roleIpKey, (quotaState.byRoleIp.get(roleIpKey) ?? 0) + 1);
  };
  const unregisterActiveQuota = () => {
    if (!quotaRegistered) return;
    quotaRegistered = false;
    if (!isOwner) {
      quotaState.nonOwnerActive = Math.max(0, quotaState.nonOwnerActive - 1);
    }
    if (sessionTokenId) {
      const next = (quotaState.bySession.get(sessionTokenId) ?? 0) - 1;
      if (next > 0) quotaState.bySession.set(sessionTokenId, next);
      else quotaState.bySession.delete(sessionTokenId);
    }
    const nextIp = (quotaState.byRoleIp.get(roleIpKey) ?? 0) - 1;
    if (nextIp > 0) quotaState.byRoleIp.set(roleIpKey, nextIp);
    else quotaState.byRoleIp.delete(roleIpKey);
  };

  const hadHub = hubsByStore.has(ctx.store);
  const hub = getHub(ctx.store);
  const managedRuntime = isManagedRuntimeMode(ctx.env ?? process.env);
  if (managedRuntime) enableManagedRuntimeHub(hub);
  // Refresh the hub before taking any live-turn snapshot. Without this early
  // fence, a publish between workspace reset and reconnect could leave
  // pre-reset live frames in the new subscriber's catch-up snapshot.
  const currentEpoch = hadHub
    ? resolveCachedHubSyncEpoch(ctx.store, hub, {
        force: Boolean(expectedDbEpoch && hub.dbEpoch !== expectedDbEpoch),
      })
    : { epoch: hub.epoch, dbEpoch: hub.dbEpoch };
  const currentDbEpoch = currentEpoch.dbEpoch;
  if (expectedDbEpoch && currentDbEpoch !== expectedDbEpoch) {
    sendSyncResetResponse(ctx.store, res);
    return;
  }
  reconcileSyncHubEpoch(ctx.store, hub, currentDbEpoch, currentEpoch.epoch);
  if (ctx.config.workPathAliases) hub.workPathAliases = ctx.config.workPathAliases;
  const lastEventHeader = req.headers['last-event-id'];
  const maxBackpressureBytes = resolveMaxSseBackpressureBytes(undefined, ctx.env);
  const metrics = sseMetrics(ctx.store);
  const tag = url.searchParams.get('streamTag') ?? '';
  const streamTag = /^[a-z0-9]{6,12}$/.test(tag) ? tag : undefined;
  const bindSseLifecycle = <T extends SseSubscriberBase>(
    sub: T,
    subSet: Set<T>,
    onCleanupExtra?: () => void,
  ): boolean => {
    metrics.open();
    // SSE gaps come from the browser's monotonic clock, including across
    // Gateway restarts. Keep the close record until the RUM batch arrives.
    const drain = () => {
      sub.disconnect = 'server_drain';
      if (streamTag && !sub.backpressured && !sub.closed && !('partialSync' in sub && sub.partialSync)) {
        writeSseChunk(sub, 'event: server_drain\ndata: {}\n\n');
      }
      sub.cleanup();
    };
    const close = (reason: DisconnectReason) => { sub.disconnect = reason; sub.cleanup(); };
    let unregisterSessionClose: (() => void) | null = null;
    sub.cleanup = () => {
      if (sub.closed) return;
      sub.closed = true;
      const unreg = unregisterSessionClose;
      unregisterSessionClose = null;
      unreg?.();
      clearDrainTimeout(sub);
      cancelCatchupDrain(sub);
      onCleanupExtra?.();
      subSet.delete(sub);
      ctx.activeSseCloseFns.delete(drain);
      metrics.close(sub.disconnect ?? 'server_error', streamTag);
      unregisterActiveQuota();
      maybeStopHubTimers(hub);
      if (!res.writableEnded && !res.destroyed) res.end();
    };
    if (sessionTokenId) {
      unregisterSessionClose = ctx.auth.registerSessionCloseHook(sessionTokenId, () => {
        close('auth_rejected');
        if (!res.destroyed && res.writableLength > 0) res.destroy();
      });
      if (sub.closed) return false;
    }
    ctx.activeSseCloseFns.add(drain);
    req.on('close', () => close('client_abort'));
    res.on('close', () => close('client_abort'));
    res.on('error', () => close('socket_error'));
    return true;
  };

  const querySince = parseOptionalInt(url.searchParams.get('since')) ?? 0;
  const headerSince = typeof lastEventHeader === 'string' ? parseOptionalInt(lastEventHeader) ?? 0 : 0;
  const cursor = Math.max(querySince, headerSince);
  const dbEpoch = currentDbEpoch;
  req.socket?.setNoDelay?.(true);
  res.writeHead(200, { ...SSE_HEADERS, 'X-Leaf-DB-Epoch': dbEpoch });
  res.flushHeaders();
  const sub: SyncSubscriber = {
    batch: url.searchParams.get('batch') === '1',
    liveBatch: url.searchParams.get('liveBatch') === '1' ? { events: [], lastByActor: new Map(), lastFlushAt: undefined, bytes: 0 } : undefined,
    workBasisEvents: url.searchParams.get('workBasis') === '1',
    res, cursor, dbEpoch, catchingUp: true, sheddingDeltas: false, pendingBytes: 0, pendingFrames: new Set(),
    liveShedHighWaterBytes: resolveSseLiveShedHighWaterBytes(maxBackpressureBytes, undefined, ctx.env),
    liveShedding: false,
    droppedLiveFrames: 0,
    closed: false, backpressured: false, maxBackpressureBytes,
    cleanup: () => {},
  };
  if (!bindSseLifecycle(sub, hub.syncSubs, () => {
    if (sub.liveBatch?.timer) clearTimeout(sub.liveBatch.timer);
    sub.liveBatch = undefined;
    sub.partialSync = undefined;
    sub.pendingFrames.clear();
    sub.pendingBytes = 0;
  })) return;
  res.on('drain', () => {
    clearDrainTimeout(sub);
    sub.backpressured = false;
    // A reset may have happened while the kernel was draining a large
    // response. Never resume a partial JSON event or queued pre-reset live
    // frame. Reconciliation destroys partial responses safely. Check the hub
    // epoch as well as the subscriber's copy because another callback may
    // already have rotated the hub before this drain event runs.
    if (!sub.closed && !fenceSyncSubscriberEpoch(ctx.store, hub, sub)) return;
    if ((sub.res.writableLength ?? 0) <= Math.floor(sub.liveShedHighWaterBytes / 2)) {
      sub.liveShedding = false;
    }
    if (!sub.closed && !sub.catchingUp) {
      for (const frame of sub.pendingFrames) {
        sub.pendingFrames.delete(frame);
        sub.pendingBytes -= frame.buf.byteLength;
        if (!writeSseChunk(sub, frame.buf) || sub.backpressured) return;
      }
      try {
        if (sub.cursor < ctx.store.getLatestSyncSeq()) {
          pokeStoreSyncHub(ctx.store, true);
        }
      } catch {
        // Ignore if store closed concurrently
      }
    }
  });

  // Snapshot active-turn live frames before registering `sub` so live events during catch-up only queue in `pendingFrames`.
  const activeLiveSnapshot = snapshotActiveLiveTurns(hub);
  hub.syncSubs.add(sub);
  registerActiveQuota();
  ensureHubTimers(ctx, hub);

  const resetCheck = evaluateSyncReset(ctx.store, cursor, url.searchParams.get('epoch'), currentEpoch.epoch);
  const ui = !resetCheck.required ? currentUi(ctx) : null;
  const hello = (url.searchParams.has('dbEpoch') ? dbEpochFrame(dbEpoch) : '') + (ui?.uiPrefsUpdatedAt ? sseFrame('ui_prefs', ui) : '');
  if (writeSseChunk(sub, `: connected seq=${cursor}\n\n${hello}`)) {
    if (resetCheck.required) {
      sendResetAndClose(sub, {
        epoch: resetCheck.epoch, minSeq: resetCheck.minSeq, reason: resetCheck.reason ?? 'reset_required',
      });
    } else {
      const runCatchup = (): Promise<void> => catchUpPage().catch(sub.cleanup);
      const catchUpPage = async () => {
        if (sub.closed) return;
        if (!fenceSyncSubscriberEpoch(ctx.store, hub, sub)) return;
        if (sub.backpressured) return scheduleCatchupContinuation(sub, runCatchup);
        const prevCursor = sub.cursor;
        let hasMore = false;
        if (sub.partialSync) {
          if (!fenceSyncSubscriberEpoch(ctx.store, hub, sub)) return;
          if (!writeSyncBatch(sub, sub.partialSync, syncCatchupBytes(sub))) return;
        } else {
          hasMore = await flushSyncSubscribers(ctx.store, hub, [sub], true);
        }
        if (sub.closed) return;
        if (!fenceSyncSubscriberEpoch(ctx.store, hub, sub)) return;
        if (sub.partialSync || (sub.cursor > prevCursor && (hasMore || sub.cursor < ctx.store.getLatestSyncSeq()))) {
          return scheduleCatchupContinuation(sub, runCatchup);
        }
        drainLiveCatchup(ctx.store, hub, sub, activeLiveSnapshot);
      };
      await runCatchup();
    }
  }
}

export function isOnboardingDone(ctx: RouteContext): boolean {
  return isOnboardingCompletedForContext(ctx);
}

export function getTrackedProjectionBasisMap(store: GatewayRoStore): Map<string, TrackedProjectionBasisEntry> {
  let map = trackedProjectionBasisByStore.get(store);
  if (!map) {
    map = new Map();
    trackedProjectionBasisByStore.set(store, map);
  }
  return map;
}

export function prepareSyncResponseProjection(
  store: GatewayRoStore,
  cacheKey: string,
  rtSig: string,
  build: (workBasis: ActorWorkBasisBatch) => Record<string, unknown>,
  expectedDbEpoch?: string,
) {
  const trackedMap = getTrackedProjectionBasisMap(store);
  const tracked = trackedMap.get(cacheKey);
  let preFreshnessToken = rtSig;
  // Validate the cached projection's Git inputs independently of SQLite.
  // sendCachedJson decides whether a data_version change requires a new projection.
  if (tracked && tracked.rtSig === rtSig) {
    registerStoreWorkBasisDirs(store, tracked.dirs);
    const wbSig = scheduleTrackedWorkBasisDirsRefresh(tracked.dirs);
    preFreshnessToken = `${rtSig}|wb:${wbSig}`;
  }
  let expiresAt = Infinity;
  let postFreshnessToken = preFreshnessToken;
  return {
    freshnessToken: preFreshnessToken,
    getPostComputeFreshnessToken: () => postFreshnessToken,
    async compute() {
      // Capture scheduled deadlines with the SQLite snapshot. A delivery or retry
      // may become due while Git runs without any change to data_version.
      const now = Date.now();
      const nextDeliver = store.getNextScheduledOwnerInboxDeliverAt(now);
      const nextRetry = queryEarliestActorRuntimeRetryAt(store.db, now);
      const workBasis = new ActorWorkBasisBatch({
        allowStaleWhileRevalidate: true,
        nonBlockingCold: true,
      });
      const value = build(workBasis);
      const trackedDirs = workBasis.getTrackedDirs();
      registerStoreWorkBasisDirs(store, trackedDirs);
      await workBasis.resolve();
      const postWorkBasisEpoch = expectedDbEpoch ? { ...getSyncEpoch(store) } : undefined;
      if (postWorkBasisEpoch && postWorkBasisEpoch.dbEpoch !== expectedDbEpoch) {
        clearSyncProjectionCache(store);
        throw new SyncEpochChangedError(postWorkBasisEpoch);
      }
      expiresAt = Math.min(nextDeliver ?? Infinity, nextRetry ?? Infinity);
      const wbSig = workBasis.getSignature();
      postFreshnessToken = `${rtSig}|wb:${wbSig}`;
      trackedMap.delete(cacheKey);
      if (trackedMap.size >= MAX_TRACKED_PROJECTION_BASIS_KEYS) {
        const oldest = trackedMap.keys().next().value;
        if (oldest !== undefined) trackedMap.delete(oldest);
      }
      trackedMap.set(cacheKey, { rtSig, dirs: trackedDirs });
      return value;
    },
    getExpiresAt: () => expiresAt,
  };
}

export async function handleSyncAndSse(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;
  if (method === 'GET' && pathname === '/api/bootstrap') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const rawIncludeClosed = url.searchParams.get('includeClosed');
    const includeClosed = rawIncludeClosed === '1' || rawIncludeClosed === 'true';
    // Keep the first bootstrap window small enough for the rail and main chat
    // to become usable together. Explicit callers can still request a larger
    // page, while /api/sync remains the lossless incremental continuation.
    const requestedLimit = parseOptionalInt(url.searchParams.get('limit'));
    const limit = requestedLimit ?? 100;
    const onboardingDone = isOnboardingDone(ctx);
    const managedRuntime = isManagedRuntimeMode(ctx.env ?? process.env);
    if (managedRuntime) enableManagedRuntimeHub(getHub(ctx.store));
    const managedQuota = readManagedQuotaStatusForContext(ctx);
    const rtSig = getRuntimeStateFileSignature({ dataDir: resolveDataDirFromSqliteDb(ctx.store.db) });
    // Keep the response cache keyed by the live database epoch as well as
    // runtime-state files. Kernel can create or rotate db_epoch from a
    // separate WAL connection while the Gateway process stays up.
    const dbEpoch = getSyncEpoch(ctx.store).dbEpoch;
    const managedSig = `${managedRuntime ? 1 : 0}|${
      managedQuota
        ? `${managedQuota.dailyLimitTokens ?? ''}:${managedQuota.hourlyLimitTokens ?? ''}:${managedQuota.dailyUsedTokens}:${managedQuota.hourlyUsedTokens}`
        : ''
    }`;
    const cacheKey = `bootstrap|${includeClosed ? 1 : 0}|${limit ?? ''}|${onboardingDone ? 1 : 0}`;
    const projection = prepareSyncResponseProjection(ctx.store, cacheKey, `${rtSig}|dbEpoch:${dbEpoch}|m:${managedSig}`, workBasis => {
      const base = buildCompatBootstrap(ctx.store, {
        includeClosed,
        limit,
        workPathAliases: ctx.config.workPathAliases,
        workBasis,
        expectedDbEpoch: dbEpoch,
      });
      const actors = managedRuntime && Array.isArray(base.actors)
        ? base.actors.map((actor) => redactManagedActorRecord(actor))
        : base.actors;
      return {
        ...base,
        actors,
        onboardingDone,
        ...currentUi(ctx),
        ...(managedRuntime ? { managedRuntime: true } : {}),
        ...(managedQuota ? { managedQuota } : {}),
      };
    }, dbEpoch);
    try {
      await runTimedCachedSend(r.timings, res, projection.compute, (compute) =>
        sendCachedJson(ctx.store, res, cacheKey, compute, {
          req,
          domain: 'bootstrap',
          maxBytes: BOOTSTRAP_RESPONSE_CACHE_MAX_BYTES,
          freshnessToken: projection.freshnessToken,
          getPostComputeFreshnessToken: projection.getPostComputeFreshnessToken,
          getExpiresAt: projection.getExpiresAt,
        }),
      );
    } catch (error) {
      if (!(error instanceof SyncEpochChangedError) || res.headersSent || res.writableEnded || res.destroyed) throw error;
      sendSyncResetResponse(ctx.store, res);
    }
    return true;
  }
  if (method === 'GET' && (pathname === '/api/sync' || pathname === '/api/sync/stream')) {
    if (!checkAuth(ctx, req, res, 'read')) {
      if (pathname === '/api/sync/stream' && (res.statusCode === 401 || res.statusCode === 403)) sseMetrics(ctx.store).reject();
      return true;
    }
    const managedRuntime = isManagedRuntimeMode(ctx.env ?? process.env);
    if (managedRuntime) enableManagedRuntimeHub(getHub(ctx.store));
    const { epoch, dbEpoch } = getSyncEpoch(ctx.store);
    const requested = url.searchParams.get('dbEpoch');
    const mismatch = requested !== null && requested !== dbEpoch;
    // Reject a foreign database before opening SSE or replaying a cached page.
    // Older stream clients still receive their existing event: reset on log gaps.
    if (pathname === '/api/sync/stream' && !mismatch) {
      await openSseStream(ctx, req, res, url, dbEpoch);
      return true;
    }
    const since = parseOptionalInt(url.searchParams.get('since')) ?? 0;
    const limit = parseOptionalInt(url.searchParams.get('limit')) ?? 500;
    const resetCheck = mismatch
      ? { required: true, minSeq: getSyncMinSeq(ctx.store), reason: 'db_epoch_mismatch' }
      : evaluateSyncReset(ctx.store, since, url.searchParams.get('epoch'), epoch);
    if (resetCheck.required) {
      const body = JSON.stringify({
        ok: false, code: 'reset_required', epoch, dbEpoch, minSeq: resetCheck.minSeq,
        ...(resetCheck.reason ? { reason: resetCheck.reason } : {}),
        error: resetCheck.reason === 'cursor_ahead_of_latest'
          ? 'sync cursor ahead of latest seq (snapshot rollback); re-fetch /api/bootstrap'
          : 'sync cursor behind minSeq or epoch mismatch; re-fetch /api/bootstrap',
      });
      res.writeHead(410, {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return true;
    }
    const rtSig = getRuntimeStateFileSignature({ dataDir: resolveDataDirFromSqliteDb(ctx.store.db) });
    const hasPendingDelta = since > 0 && ctx.store.getLatestSyncSeq() > since;
    const syncCacheKey = `sync|${dbEpoch}|${since}|${limit}`;
    const projection = prepareSyncResponseProjection(
      ctx.store,
      syncCacheKey,
      `${rtSig}|dbEpoch:${dbEpoch}|d:${hasPendingDelta ? 1 : 0}`,
      workBasis => {
        const value = buildCompatSyncResponse(ctx.store, since, limit, {
          workPathAliases: ctx.config.workPathAliases,
          workBasis,
          readOnly: true,
        });
        if (value.dbEpoch !== dbEpoch) {
          throw new SyncEpochChangedError({ epoch, dbEpoch });
        }
        if (!managedRuntime || !Array.isArray(value.actions)) return value;
        let changed = false;
        const actions = value.actions.map((action) => {
          if (!action || typeof action !== 'object' || action.entityType !== 'actor') return action;
          const payload = action.payload;
          const redactedPayload = redactManagedActorRecord(payload);
          if (redactedPayload !== payload) changed = true;
          return redactedPayload === payload ? action : { ...action, payload: redactedPayload };
        });
        return changed ? { ...value, actions } : value;
      },
      dbEpoch,
    );
    try {
      await sendCachedJson(
        ctx.store,
        res,
        syncCacheKey,
        projection.compute,
        {
          req,
          domain: 'sync',
          freshnessToken: projection.freshnessToken,
          getPostComputeFreshnessToken: projection.getPostComputeFreshnessToken,
          getExpiresAt: projection.getExpiresAt,
        },
      );
    } catch (error) {
      if (!(error instanceof SyncEpochChangedError) || res.headersSent || res.writableEnded || res.destroyed) throw error;
      const current = getSyncEpoch(ctx.store);
      const minSeq = getSyncMinSeq(ctx.store);
      const body = JSON.stringify({
        ok: false,
        code: 'reset_required',
        epoch: current.epoch,
        dbEpoch: current.dbEpoch,
        minSeq,
        reason: 'db_epoch_mismatch',
        error: 'sync snapshot crossed a workspace reset; re-fetch /api/bootstrap',
      });
      res.writeHead(410, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    }
    return true;
  }
  if (method === 'GET' && pathname === '/api/turn-steps') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const ref = url.searchParams.get('ref'), actor = url.searchParams.get('actor');
    if (!ref || ref.length > 1024 || (actor !== null && (!actor || actor.length > 256))) {
      sendError(res, 400, 'BAD_REQUEST', 'Expected a report or round reference');
      return true;
    }
    const requestedEpoch = url.searchParams.get('dbEpoch');
    if (requestedEpoch !== null && requestedEpoch !== getSyncEpoch(ctx.store).dbEpoch) {
      sendSyncResetResponse(ctx.store, res);
      return true;
    }
    const report = actor ? null : ctx.store.getReportSteps(ref);
    const steps = actor ? (!isReleaseCanaryActorId(actor) && ctx.store.getRoundToolSteps(actor, ref))
      : report && !isReleaseCanaryFeedItem(report) && report.steps;
    if (steps && steps.length) sendJson(res, 200, { steps });
    else sendError(res, 404, 'NOT_FOUND', 'Step details unavailable');
    return true;
  }
  if (method === 'GET' && pathname === '/api/feed') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const after = parseOptionalInt(url.searchParams.get('after'));
    const before = parseOptionalInt(url.searchParams.get('before'));
    const limit = parseOptionalInt(url.searchParams.get('limit'));
    const includeSteps = url.searchParams.get('includeSteps') !== '0';
    const rawScope = url.searchParams.get('scope')?.trim().toLowerCase();
    const scope = rawScope === 'main' ? ('main' as const) : undefined;
    await sendCachedJson(
      ctx.store,
      res,
      `feed|${after ?? ''}|${before ?? ''}|${limit ?? ''}|${scope ?? ''}|${includeSteps ? 1 : 0}`,
      () => filterCanaryFeed(ctx.store.getFeed({ after, before, limit, scope, includeSteps })),
      {
        req,
        domain: 'feed',
        getExpiresAt: () => ctx.store.getNextScheduledOwnerInboxDeliverAt(Math.max(0, Date.now() - 5)),
      },
    );
    return true;
  }
  return false;
}
