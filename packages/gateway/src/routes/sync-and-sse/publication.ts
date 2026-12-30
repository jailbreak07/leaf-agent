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
import { readSyncPage, syncCatchupBytes, writeSyncBatch, flushSyncSubscribers, computeIdlePollStride, tickSyncWithDv, runSharedObserverTick, pokeStoreSyncHub, ensureHubTimers, maybeStopHubTimers } from './sync-poll.ts';
import { openSseStream, isOnboardingDone, getTrackedProjectionBasisMap, prepareSyncResponseProjection, handleSyncAndSse } from './route.ts';

export function currentUi(ctx: RouteContext) {
  return uiSnapshot({ ...ctx.settingsStore?.readAll(), ...Object.fromEntries(ctx.settingsOverlay) });
}

export const sseFrame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export function publishSyncFrame(store: GatewayRoStore, event: string, data: unknown): void {
  const hub = hubsByStore.get(store);
  if (!hub) return;
  const currentDbEpoch = resolveCachedHubDbEpoch(store, hub);
  const frame = { disposable: false, buf: Buffer.from(sseFrame(event, data)) };
  for (const sub of hub.syncSubs) deliverLiveFrameToSubscriber(store, hub, sub, frame, currentDbEpoch);
}

export function publishUiPrefs(ctx: RouteContext): void {
  publishSyncFrame(ctx.store, 'ui_prefs', currentUi(ctx));
}

export function publishSettingsUpdated(ctx: RouteContext, keys?: readonly string[]): void {
  publishSyncFrame(ctx.store, 'settings_updated', {
    updatedAt: Date.now(),
    ...(keys && keys.length > 0 ? { keys } : {}),
  });
}

export function publishAutopilotUpdated(
  ctx: RouteContext,
  payload: { ok: true; mode: string; autopilotUntil: number | null; remainingMs: number | null; inboxSeq?: number },
): void {
  publishSyncFrame(ctx.store, 'autopilot_updated', payload);
}

export const dbEpochFrame = (dbEpoch: string) => sseFrame('db_epoch', { dbEpoch });

export function purgeStoreSyncHistoryCache(store: GatewayRoStore): void {
  const hub = hubsByStore.get(store);
  if (!hub) return;
  // Detach in-flight serializers and clear ring/frame caches so permanently
  // deleted history entries can never be replayed from memory.
  hub.syncFrameCache = new SseCache(MAX_SYNC_FRAME_CACHE);
  hub.recentSyncActions = new SseCache(MAX_SYNC_FRAME_CACHE);
  hub.lastLoadedSyncSeq = -1;
  hub.lastSyncDv = -1;
}

export function resetWorkspaceSync(store: GatewayRoStore): string {
  resetSyncEpoch(store);
  trackedProjectionBasisByStore.delete(store);
  fenceActorWorkBasisEpoch();
  detachStoreWorkBasisTracker(store);
  getRuntimeStateFileSignature({ dataDir: resolveDataDirFromSqliteDb(store.db), invalidate: true });
  clearResponseCache(store);
  clearMonitorSpendCache(store.db);
  const { dbEpoch } = getSyncEpoch(store);
  const hub = hubsByStore.get(store);
  if (hub) {
    // Detach cached frames and pending serializers even if the new seq matches the old cursor.
    hubsByStore.delete(store);
    const frame = dbEpochFrame(dbEpoch);
    for (const sub of hub.syncSubs) {
      if (sub.partialSync) { abortSlowSubscriber(sub); continue; }
      sub.disconnect = 'sync_reset';
      writeSseChunk(sub, frame);
      sub.cleanup();
    }
    maybeStopHubTimers(hub);
  }
  return dbEpoch;
}

export function getSyncResponseCacheStats(store: GatewayRoStore) {
  const hub = hubsByStore.get(store);
  return {
    entries: getResponseCacheEntryCount(store),
    activeLiveTurns: hub?.activeLiveTurns.size ?? 0,
    syncFrameEntries: hub?.syncFrameCache.size ?? 0,
    syncFrameBytes: hub?.syncFrameCache.bytes ?? 0,
    recentSyncActionEntries: hub?.recentSyncActions.size ?? 0,
    recentSyncActionBytes: hub?.recentSyncActions.bytes ?? 0,
    syncSubscribers: hub?.syncSubs.size ?? 0,
    feedSubscribers: 0,
    droppedLiveFrames: hub?.droppedLiveFrames ?? 0,
  };
}

export function publishLiveEvent(store: GatewayRoStore, event: SyncLiveEvent): number {
  const hub = getHub(store);
  if (!event || typeof event.actorId !== 'string') return 0;

  // Fast path for steady-state 0-subscriber delta bursts: merge directly into an
  // exclusive un-snapshotted LazyLiveFrame tail with zero intermediate allocations
  // and zero SQLite PRAGMA data_version polling.
  if (
    hub.syncSubs.size === 0 &&
    !hub.managedRuntime &&
    !event.meta &&
    event.exitCode === undefined &&
    hub.interruptedTurns.size === 0 &&
    (event.kind === 'token' || event.kind === 'thinking' || event.kind === 'tool_stdout') &&
    typeof event.text === 'string' &&
    event.text.length > 0
  ) {
    const rawActorId = event.actorId;
    const actorId =
      rawActorId.length > 0 && rawActorId.charCodeAt(0) > 32 && rawActorId.charCodeAt(rawActorId.length - 1) > 32
        ? rawActorId
        : rawActorId.trim();
    if (!actorId || actorId === RELEASE_CANARY_ACTOR_ID) return 0;
    const entry = hub.activeLiveTurns.get(actorId);
    if (entry && entry.frames.length > 0) {
      const tail = entry.frames[entry.frames.length - 1];
      if (tail instanceof LazyLiveFrame && !tail.snapshotted && !tail.hasBuf && tail.simpleMeta) {
        const rawTurnId = event.turnId;
        const turnId =
          typeof rawTurnId === 'string'
            ? (rawTurnId.length > 0 && rawTurnId.charCodeAt(0) > 32 && rawTurnId.charCodeAt(rawTurnId.length - 1) > 32
                ? rawTurnId
                : rawTurnId.trim()) || undefined
            : undefined;
        const rawToolName = event.toolName;
        const toolName =
          typeof rawToolName === 'string'
            ? (rawToolName.length > 0 && rawToolName.charCodeAt(0) > 32 && rawToolName.charCodeAt(rawToolName.length - 1) > 32
                ? rawToolName
                : rawToolName.trim()) || undefined
            : undefined;
        const tailEvent = tail.event;
        const now = Date.now();
        const ts =
          typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts >= 0
            ? Math.floor(event.ts)
            : now;
        if (
          now < hub.nextLiveSweep &&
          hub.activeLiveTurns.size < MAX_ACTIVE_LIVE_ACTORS &&
          entry.turnId === (turnId ?? null) &&
          tailEvent.kind === event.kind &&
          tailEvent.turnId === turnId &&
          tailEvent.toolName === toolName &&
          tailEvent.text &&
          tailEvent.text.length + event.text.length <= 64 * 1024 &&
          (event.kind !== 'thinking' || ts - tailEvent.ts <= 2_000) &&
          tailEvent.liveSeq === entry.nextLiveSeq - 1
        ) {
          const prevSeq = tailEvent.liveSeq;
          const liveSeq = entry.nextLiveSeq++;
          tailEvent.text += event.text;
          tailEvent.liveSeq = liveSeq;
          tailEvent.ts = ts;
          if (!tailEvent.meta) {
            tailEvent.meta = { liveSeqStart: prevSeq };
          } else if (tailEvent.meta.liveSeqStart === undefined) {
            tailEvent.meta.liveSeqStart = prevSeq;
          }
          tail.textEnd = entry.textEnd += event.text.length;
          entry.updatedAt = now;
          entry.lastFrameKeepalive = false;
          return 0;
        }
      }
    }
  }

  const normalized = normalizeLiveEvent(event);
  if (!normalized || normalized.actorId === RELEASE_CANARY_ACTOR_ID) return 0;
  const safeEvent = hub.managedRuntime ? redactManagedLiveEvent(normalized) : normalized;
  const isDisposableDelta =
    safeEvent.kind === 'token' || safeEvent.kind === 'thinking' || safeEvent.kind === 'tool_stdout';
  let checkedEpoch: { epoch: string; dbEpoch: string } | undefined;
  const ensureCheckedEpoch = (): { epoch: string; dbEpoch: string } =>
    (checkedEpoch ??= resolveCachedHubSyncEpoch(store, hub));

  // Avoid per-token PRAGMA data_version polling when there are no active subscribers
  // or when all active subscribers buffer deltas via liveBatch (which fences on flush).
  if (!isDisposableDelta) {
    ensureCheckedEpoch();
  } else if (hub.syncSubs.size > 0) {
    for (const sub of hub.syncSubs) {
      if (!sub.closed && !sub.liveBatch) {
        ensureCheckedEpoch();
        break;
      }
    }
  }

  const hasSubscribers = hub.syncSubs.size > 0;
  const frame = recordActiveLiveFrame(store, hub, safeEvent, hasSubscribers);
  if (safeEvent.kind === 'status' && !isRunningStatusKeepalive(safeEvent)) {
    pokeStoreSyncHub(store);
  }
  if (!frame || !hasSubscribers) return 0;
  const currentDbEpoch = checkedEpoch?.dbEpoch ?? hub.dbEpoch;
  let delivered = 0;
  for (const sub of hub.syncSubs) {
    if (sub.liveBatch && !sub.closed && sub.dbEpoch === currentDbEpoch) {
      if (frame.disposable && safeEvent.kind !== 'status') {
        if (queueLiveDelta(store, hub, sub, frame, ensureCheckedEpoch)) delivered++;
        continue;
      }
      flushLiveBatch(store, hub, sub, ensureCheckedEpoch());
    }
    if (deliverLiveFrameToSubscriber(store, hub, sub, frame, ensureCheckedEpoch().dbEpoch)) delivered++;
  }
  return delivered;
}

export function redactManagedLiveEvent(event: SyncLiveEvent): SyncLiveEvent {
  return redactManagedActorRecord(event);
}

export const SYNC_SEPARATOR = Buffer.from(',');
export const SYNC_BATCH_END = Buffer.from(']\n\n');

export function classifySyncFrameCoalescing(compat: Record<string, unknown> | undefined): {
  coalesceKey: string | null;
  coalesceVariant: string;
  barrierKey: string | null;
  clientMutationId?: string;
} {
  if (!compat) return { coalesceKey: null, coalesceVariant: '', barrierKey: null };
  const entityType = compat.entityType;
  const entityId = compat.entityId;
  const op = compat.op;
  const clientMutationId =
    typeof compat.clientMutationId === 'string' && compat.clientMutationId
      ? compat.clientMutationId
      : undefined;
  if (typeof entityId !== 'string' || !entityId || entityId.startsWith('internal:')) {
    return { coalesceKey: null, coalesceVariant: '', barrierKey: null, clientMutationId };
  }
  if (entityType === 'issue') {
    const key = `issue:${entityId}`;
    if (op === 'upsert') return { coalesceKey: key, coalesceVariant: '', barrierKey: null, clientMutationId };
    if (op === 'delete') return { coalesceKey: null, coalesceVariant: '', barrierKey: key, clientMutationId };
  } else if (entityType === 'actor') {
    const key = `actor:${entityId}`;
    if (op === 'upsert') {
      const payload = compat.payload as { status?: unknown } | null | undefined;
      const status = typeof payload?.status === 'string' ? payload.status : '';
      return { coalesceKey: key, coalesceVariant: status, barrierKey: null, clientMutationId };
    }
    if (op === 'delete') return { coalesceKey: null, coalesceVariant: '', barrierKey: key, clientMutationId };
  }
  return { coalesceKey: null, coalesceVariant: '', barrierKey: null, clientMutationId };
}

export function getCoalescedSyncFrame(frame: CachedSyncFrame): CachedSyncFrame {
  if (frame.coalescedFrame) return frame.coalescedFrame;
  const header = `id: ${frame.seq}\nevent: sync\ndata: `;
  const stub: Record<string, unknown> = {
    seq: frame.seq,
    ts: frame.ts,
    entityType: 'message',
    entityId: 'internal:coalesced',
    op: 'delete',
    payload: null,
    ...(frame.clientMutationId ? { clientMutationId: frame.clientMutationId } : {}),
  };
  const buf = Buffer.from(`${header}${JSON.stringify(stub)}\n\n`);
  const coalesced: CachedSyncFrame = {
    seq: frame.seq,
    ts: frame.ts,
    buf,
    dataStart: header.length,
    dv: frame.dv,
    wbRev: frame.wbRev,
    expiresAt: frame.expiresAt,
    coalesceKey: null,
    coalesceVariant: '',
    barrierKey: null,
    ...(frame.clientMutationId ? { clientMutationId: frame.clientMutationId } : {}),
  };
  frame.coalescedFrame = coalesced;
  return coalesced;
}

export function coalesceContiguousSegment(frames: readonly CachedSyncFrame[], start: number, end: number): CachedSyncFrame[] {
  const out: CachedSyncFrame[] = [];
  const lastCoalesceByKey = new Map<string, { outIdx: number; variant: string }>();
  for (let i = start; i <= end; i += 1) {
    const frame = frames[i]!;
    const prev = frame.coalesceKey ? lastCoalesceByKey.get(frame.coalesceKey) : undefined;
    if (prev && prev.variant === frame.coalesceVariant) {
      const prevFrame = out[prev.outIdx]!;
      const stub = getCoalescedSyncFrame(prevFrame);
      if (stub.buf.byteLength < prevFrame.buf.byteLength) {
        out[prev.outIdx] = stub;
      }
    }
    const nextIdx = out.length;
    out.push(frame);
    if (frame.coalesceKey) {
      lastCoalesceByKey.set(frame.coalesceKey, { outIdx: nextIdx, variant: frame.coalesceVariant });
    } else if (frame.barrierKey) {
      lastCoalesceByKey.delete(frame.barrierKey);
    }
  }
  return out;
}

export function encodeSyncFrames(frames: CachedSyncFrame[], batch: boolean): Buffer {
  if (frames.length === 1) return frames[0]!.buf;
  if (!batch) return Buffer.concat(frames.map(frame => frame.buf));
  // Only join contiguous visible actions. A filtered seq must still trigger
  // delta recovery, and Last-Event-ID must refer to the last complete action.
  const parts: Buffer[] = [];
  for (let start = 0; start < frames.length;) {
    let end = start;
    while (end + 1 < frames.length && frames[end + 1]!.seq === frames[end]!.seq + 1) end++;
    if (end === start) {
      parts.push(frames[start]!.buf);
    } else {
      const seg = coalesceContiguousSegment(frames, start, end);
      parts.push(Buffer.from(`id: ${seg[seg.length - 1]!.seq}\nevent: sync_batch\ndata: [`));
      for (let i = 0; i < seg.length; i++) {
        if (i > 0) parts.push(SYNC_SEPARATOR);
        const frame = seg[i]!;
        parts.push(frame.buf.subarray(frame.dataStart, -2)); // JSON without the trailing blank line
      }
      parts.push(SYNC_BATCH_END);
    }
    start = end + 1;
  }
  return Buffer.concat(parts);
}

export async function serializeSyncBatch(
  store: GatewayRoStore,
  hub: StoreSyncHub,
  actions: readonly WireSyncAction[],
  maxBytes: number,
  isCatchup = false,
  knownDv?: number,
  coalesceDuplicates = false,
): Promise<{
  frames: CachedSyncFrame[];
  nextCursor: number;
  count: number;
  splitBeforeAsync?: boolean;
  deferredColdProbe?: boolean;
  stale?: boolean;
}> {
  const now = Date.now();
  const frameCache = hub.syncFrameCache;
  const startDbEpoch = hub.dbEpoch;
  const startSyncGeneration = hub.syncGeneration;
  const isCurrentEpoch = (): boolean =>
    hub.dbEpoch === startDbEpoch && hub.syncGeneration === startSyncGeneration;
  const dv = knownDv ?? store.getDataVersion();
  const wbRev = hub.workBasisRev;
  let projectionExpiresAt = getSyncProjectionExpiresAt(
    store,
    { workPathAliases: hub.workPathAliases },
    now,
  );
  const cachedFrames: (CachedSyncFrame | undefined)[] = [];
  const uncachedActions: WireSyncAction[] = [];
  for (const action of actions) {
    const cached = frameCache.get(syncActionCacheKey(hub, action.seq));
    // Immutable history frames are safe to replay across unrelated SQLite
    // writes. Mutable projections still honor the shared wall-clock deadline
    // for scheduled delivery and runtime cooldown expiry.
    const projectionStillFresh = cached?.dv === null || now < projectionExpiresAt;
    const valid =
      cached &&
      now < cached.expiresAt &&
      projectionStillFresh &&
      (cached.dv === null || cached.dv === dv) &&
      (cached.wbRev === null || cached.wbRev === wbRev);
    cachedFrames.push(valid ? cached : undefined);
    if (!valid) uncachedActions.push(action);
  }
  let compatBySeq: Map<number, Record<string, unknown>> | undefined;
  let workBasis: ActorWorkBasisBatch | undefined;
  let effectiveLength = actions.length;
  let splitBeforeAsync = false;
  if (uncachedActions.length > 0) {
    workBasis = new ActorWorkBasisBatch({ allowStaleWhileRevalidate: !isCatchup });
    compatBySeq = new Map<number, Record<string, unknown>>();
    if (uncachedActions.length <= SYNC_HYDRATE_CHUNK_SIZE) {
      if (!isCurrentEpoch()) {
        return { frames: [], nextCursor: actions[0]?.seq ? actions[0].seq - 1 : 0, count: 0, stale: true };
      }
      for (const c of toCompatSyncActions(store, uncachedActions, {
        workPathAliases: hub.workPathAliases,
        workBasis,
        expectedDbEpoch: startDbEpoch,
        readOnly: true,
      })) {
        compatBySeq.set(Number(c.seq), hub.managedRuntime && c.entityType === 'actor'
          ? { ...c, payload: redactManagedActorRecord(c.payload) }
          : c);
      }
    } else {
      let sliceT0 = performance.now();
      for (let offset = 0; offset < uncachedActions.length; offset += SYNC_HYDRATE_CHUNK_SIZE) {
        // The event loop may have crossed a workspace reset since the prior
        // slice. Check before mapping this slice, otherwise toCompatSyncActions
        // would publish OLD actions into the freshly-created projection cache.
        if (!isCurrentEpoch()) {
          return { frames: [], nextCursor: actions[0]?.seq ? actions[0].seq - 1 : 0, count: 0, stale: true };
        }
        const slice = uncachedActions.slice(offset, offset + SYNC_HYDRATE_CHUNK_SIZE);
        for (const c of toCompatSyncActions(store, slice, {
          workPathAliases: hub.workPathAliases,
          workBasis,
          expectedDbEpoch: startDbEpoch,
          readOnly: true,
        })) {
          compatBySeq.set(Number(c.seq), hub.managedRuntime && c.entityType === 'actor'
            ? { ...c, payload: redactManagedActorRecord(c.payload) }
            : c);
        }
        if (offset + SYNC_HYDRATE_CHUNK_SIZE < uncachedActions.length && performance.now() - sliceT0 >= SYNC_HYDRATE_YIELD_MS) {
          await yieldEventLoopTurn();
          if (!isCurrentEpoch()) {
            return { frames: [], nextCursor: actions[0]?.seq ? actions[0].seq - 1 : 0, count: 0, stale: true };
          }
          sliceT0 = performance.now();
        }
      }
    }
    if (!isCurrentEpoch()) {
      return { frames: [], nextCursor: actions[0]?.seq ? actions[0].seq - 1 : 0, count: 0, stale: true };
    }
    // Hydration creates or refreshes the shared projection state. Re-read its
    // wall-clock deadline after the cold pass so the first SSE frame records
    // scheduled-delivery or cooldown expiry instead of treating it as
    // permanently fresh. A zero deadline is meaningful and must remain zero.
    projectionExpiresAt = getSyncProjectionExpiresAt(
      store,
      { workPathAliases: hub.workPathAliases },
      Date.now(),
    );
    registerStoreWorkBasisDirs(store, workBasis.getTrackedDirs());
    let firstBlockingIdx = -1;
    for (let i = 0; i < actions.length; i += 1) {
      if (cachedFrames[i]) continue;
      const action = actions[i]!;
      if (action.entity_type !== 'actor' || action.op === 'delete') continue;
      const compat = compatBySeq.get(action.seq);
      if (compat && workBasis.targetNeedsBlockingProbe(compat.payload, now)) {
        firstBlockingIdx = i;
        break;
      }
    }
    if (!isCatchup && firstBlockingIdx === 0) {
      workBasis.prewarmBlockingProbes(now);
      return {
        frames: [],
        nextCursor: actions[0]!.seq - 1,
        count: 0,
        deferredColdProbe: true,
      };
    }
    if (firstBlockingIdx > 0) {
      effectiveLength = firstBlockingIdx;
      splitBeforeAsync = true;
      workBasis.prewarmBlockingProbes(now);
    }
    // Update running membership before yielding. Live turns may start during Git I/O.
    for (let i = 0; i < effectiveLength; i += 1) {
      if (cachedFrames[i]) continue;
      const action = actions[i]!;
      if (action.entity_type !== 'actor') continue;
      const compat = compatBySeq.get(action.seq);
      const status = (compat?.payload as { status?: unknown } | null)?.status;
      if (!compat || action.op === 'delete' || status !== 'running') {
        hub.activeLiveTurns.delete(action.entity_id);
        hub.runningSnapshot?.ids.delete(action.entity_id);
      } else {
        hub.runningSnapshot?.ids.add(action.entity_id);
      }
      if (splitBeforeAsync && compat?.payload) {
        workBasis.resolveTargetNonBlocking(compat.payload, now);
      }
    }
    if (!splitBeforeAsync) {
      await workBasis.resolve();
      if (!isCurrentEpoch()) {
        return { frames: [], nextCursor: actions[0]?.seq ? actions[0].seq - 1 : 0, count: 0, stale: true };
      }
      projectionExpiresAt = getSyncProjectionExpiresAt(
        store,
        { workPathAliases: hub.workPathAliases },
        Date.now(),
      );
    }
  }
  // A second Gateway can rotate db_epoch while the asynchronous Git probes
  // above are in flight. Never let that pre-reset batch write old frames into
  // the new epoch's cache or stream.
  const liveDbEpoch = resolveCachedHubDbEpoch(store, hub);
  if (liveDbEpoch !== hub.dbEpoch) reconcileSyncHubEpoch(store, hub, liveDbEpoch);
  if (!isCurrentEpoch()) {
    return {
      frames: [],
      nextCursor: actions[0]?.seq ? actions[0].seq - 1 : 0,
      count: 0,
      stale: true,
    };
  }
  const frames: CachedSyncFrame[] = [];
  const lastCoalesceByKey = new Map<string, { frameIdx: number; variant: string }>();
  let bytes = 0;
  let count = 0;
  for (let i = 0; i < effectiveLength; i += 1) {
    const action = actions[i]!;
    let frame = cachedFrames[i];
    if (!frame) {
      const compat = compatBySeq?.get(action.seq);
      const header = `id: ${action.seq}\nevent: sync\ndata: `;
      const buf = compat ? Buffer.from(`${header}${JSON.stringify(compat)}\n\n`) : Buffer.alloc(0);
      // Only these projections read mutable rows (including canary filtering).
      const mutable = action.entity_type === 'message' || action.entity_type === 'inbox' ||
        (action.op !== 'delete' && (action.entity_type === 'actor' || action.entity_type === 'issue'));
      const actorBasisTracked = action.entity_type === 'actor' && action.op !== 'delete';
      const mutableProjectionDeadline = mutable ? projectionExpiresAt : Infinity;
      const expiresAt =
        Math.min(
          action.entity_type === 'actor' && workBasis
            ? workBasis.getExpiresAtForTarget(compat?.payload, Infinity)
            : Infinity,
          mutableProjectionDeadline,
        );
      const coalesceMeta = classifySyncFrameCoalescing(compat);
      frame = {
        seq: action.seq,
        ts: action.ts,
        buf,
        dataStart: header.length,
        dv: mutable ? dv : null,
        wbRev: actorBasisTracked ? wbRev : null,
        expiresAt,
        coalesceKey: coalesceMeta.coalesceKey,
        coalesceVariant: coalesceMeta.coalesceVariant,
        barrierKey: coalesceMeta.barrierKey,
        ...(coalesceMeta.clientMutationId ? { clientMutationId: coalesceMeta.clientMutationId } : {}),
      };
      frameCache.set(syncActionCacheKey(hub, action.seq), frame, buf.byteLength);
    }
    if (frame.buf.byteLength === 0) {
      // A filtered frame splits contiguous sync_batch segments; clear coalescing state so each segment is self-contained.
      lastCoalesceByKey.clear();
      count++;
      continue;
    }
    const prevCoalesce =
      coalesceDuplicates && frame.coalesceKey ? lastCoalesceByKey.get(frame.coalesceKey) : undefined;
    let supersededIdx = -1;
    let supersededStub: CachedSyncFrame | undefined;
    let savedBytes = 0;
    if (prevCoalesce && prevCoalesce.variant === frame.coalesceVariant) {
      const prevFrame = frames[prevCoalesce.frameIdx]!;
      const stub = getCoalescedSyncFrame(prevFrame);
      const savings = prevFrame.buf.byteLength - stub.buf.byteLength;
      if (savings > 0) {
        supersededIdx = prevCoalesce.frameIdx;
        supersededStub = stub;
        savedBytes = savings;
      }
    }
    const netAddedBytes = frame.buf.byteLength - savedBytes;
    // Never concatenate a page just to slice it back down. Handle one
    // oversized event separately, and consume filtered events without a write.
    // A batch replaces at least two individual headers, so this bounds both formats.
    if (bytes && bytes + netAddedBytes > maxBytes) break;
    if (supersededIdx >= 0 && supersededStub) {
      frames[supersededIdx] = supersededStub;
      bytes -= savedBytes;
    }
    count++;
    const nextIdx = frames.length;
    frames.push(frame);
    bytes += frame.buf.byteLength;
    if (coalesceDuplicates) {
      if (frame.coalesceKey) {
        lastCoalesceByKey.set(frame.coalesceKey, { frameIdx: nextIdx, variant: frame.coalesceVariant });
      } else if (frame.barrierKey) {
        lastCoalesceByKey.delete(frame.barrierKey);
      }
    }
    if (bytes >= maxBytes) break;
  }
  return { frames, nextCursor: actions[count - 1]!.seq, count, ...(splitBeforeAsync ? { splitBeforeAsync: true } : {}) };
}

