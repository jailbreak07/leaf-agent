import { SseCache } from './hub.ts';
import { pokeStoreSyncHub } from './sync-poll.ts';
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

export const MAX_TRACKED_PROJECTION_BASIS_KEYS = 64;
export const MAX_TRACKED_WORK_BASIS_DIRS = 256;
export const MAX_TRACKED_WORK_BASIS_ACTORS_PER_DIR = 512;
export interface TrackedProjectionBasisEntry {
  rtSig: string;
  dirs: TrackedWorkBasisDir[];
}
export const trackedProjectionBasisByStore = new WeakMap<GatewayRoStore, Map<string, TrackedProjectionBasisEntry>>();

export function invalidateSyncReadDomains(store: GatewayRoStore, force = false): void {
  trackedProjectionBasisByStore.delete(store);
  clearSyncProjectionCache(store);
  getRuntimeStateFileSignature({ dataDir: resolveDataDirFromSqliteDb(store.db), invalidate: true });
  invalidateResponseCacheDomain(store, 'bootstrap', force);
  invalidateResponseCacheDomain(store, 'sync', force);
  invalidateResponseCacheDomain(store, 'feed', force);
  pokeStoreSyncHub(store);
}

export {
  invalidateResponseCacheDomain,
  RELEASE_CANARY_ACTOR_ID,
  sendCachedJson,
};
export type { SyncLiveEvent };

export const MAX_ACTIVE_LIVE_ACTORS = 2048;
export const MAX_ACTIVE_LIVE_EVENTS_PER_ACTOR = 512;
export const RUNNING_SNAPSHOT_MS = 1000;
export const LIVE_TURN_ROOM_REFRESH_COOLDOWN_MS = 250;
export { RUNNING_ACTORS_SQL };
export const ACTIVE_LIVE_TURN_TTL_MS = 30 * 60 * 1000;
export const TERMINAL_LIVE_STATUSES = new Set([
  'idle', 'completed', 'done', 'exited', 'killed', 'held', 'closed',
  'error', 'failed', 'interrupted', 'aborted', 'cancelled', 'canceled',
  'blocked', 'stopped', 'timeout', 'timed_out',
  'cooldown', 'at_capacity', 'retrying', 'backoff', 'waiting', 'queued',
]);

export const MAX_PENDING_CATCHUP_FRAMES = 4096;
export const MAX_PENDING_CATCHUP_BYTES = 4 * 1024 * 1024;
export const MAX_SSE_CACHE_BYTES = 4 * 1024 * 1024;
export const MAX_SYNC_BATCH_BYTES = 1024 * 1024;
export const MAX_SYNC_BATCH_FRAMES = 500;
export const SYNC_HYDRATE_CHUNK_SIZE = 64;
export const SYNC_HYDRATE_YIELD_MS = 6;
export const SYNC_GROUP_FLUSH_YIELD_MS = 8;
export const SSE_DRAIN_TIMEOUT_MS = 30_000;

export function yieldEventLoopTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
export const DEFAULT_MAX_SSE_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_SSE_LIVE_SHED_HIGH_WATER_BYTES = 256 * 1024;
export const DEFAULT_MAX_ACTIVE_SSE_CONNECTIONS = 128;
export const DEFAULT_OWNER_RESERVED_SSE_CONNECTIONS = 16;
export const DEFAULT_MAX_SSE_PER_SESSION = 16;
export const DEFAULT_MAX_SSE_PER_IP = 24;
export const BOOTSTRAP_RESPONSE_CACHE_MAX_BYTES = 8 * 1024 * 1024;

export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

export interface SseSubscriberBase {
  disconnect?: DisconnectReason;
  res: ServerResponse; closed: boolean; backpressured: boolean;
  drainTimer?: ReturnType<typeof setTimeout>;
  maxBackpressureBytes: number; catchupDrainCleanup?: (() => void) | null; cleanup: () => void;
}
export interface BufferedLiveFrame { disposable: boolean; buf: Buffer; event?: SyncLiveEvent; chunkStart?: number; textEnd?: number }
export const LIVE_BATCH_MS = 16;
export interface LiveBatch {
  lastFlushAt: number | undefined;
  events: SyncLiveEvent[];
  lastByActor: Map<string, number>;
  bytes: number;
  timer?: ReturnType<typeof setTimeout>;
}
export interface SyncBatch { buf: Buffer; nextCursor: number }
export interface SyncSubscriber extends SseSubscriberBase {
  batch: boolean;
  liveBatch?: LiveBatch;
  workBasisEvents: boolean;
  cursor: number; dbEpoch: string; catchingUp: boolean; sheddingDeltas: boolean; pendingBytes: number; pendingFrames: Set<BufferedLiveFrame>;
  partialSync?: SyncBatch; nextPageLimit?: number;
  liveShedHighWaterBytes: number; liveShedding: boolean; droppedLiveFrames: number;
}
export interface CachedSyncFrame {
  seq: number;
  ts: number;
  buf: Buffer;
  dataStart: number;
  dv: number | null;
  wbRev: number | null;
  expiresAt: number;
  coalesceKey: string | null;
  coalesceVariant: string;
  barrierKey: string | null;
  clientMutationId?: string;
  coalescedFrame?: CachedSyncFrame;
}
export interface ActiveLiveTurnBuffer {
  textEnd: number;
  turnId: string | null; nextLiveSeq: number; updatedAt: number; frames: BufferedLiveFrame[]; lastFrameKeepalive: boolean;
  truncatedStepsCount: number;
}
export interface StoreSyncHub {
  syncFrameCache: SseCache<string, CachedSyncFrame>; recentSyncActions: SseCache<string, WireSyncAction>;
  runningSnapshot?: { at: number; ids: Set<string> };
  nextLiveSweep: number;
  lastLoadedSyncSeq: number;
  activeLiveTurns: Map<string, ActiveLiveTurnBuffer>;
  interruptedTurns: SseCache<string, string>;
  syncSubs: Set<SyncSubscriber>; lastSyncDv: number; lastEpochCheckDv: number;
  pollTimer: ReturnType<typeof setInterval> | null; pollMs: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  syncActionsUnsub: (() => void) | null;
  syncPolling: boolean; hasDeferredSync: boolean;
  pendingSyncPoke: boolean; pendingForceSync: boolean; wakeScheduled: boolean;
  idlePollTicks: number; pollTickCounter: number;
  workBasisRev: number; epoch: string; dbEpoch: string; syncGeneration: number;
  droppedLiveFrames: number;
  workPathAliases?: Readonly<Record<string, string>>;
  managedRuntime: boolean;
}

export function filterCanaryFeed<T extends { feed: WireFeedItem[] }>(delta: T): T {
  if (!delta.feed.some(isReleaseCanaryFeedItem)) return delta;
  return { ...delta, feed: delta.feed.filter((item) => !isReleaseCanaryFeedItem(item)) };
}

export function resolveMaxSseConnections(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LEAF_SSE_MAX_CONNECTIONS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 1) return parsed;
  }
  return DEFAULT_MAX_ACTIVE_SSE_CONNECTIONS;
}

export function resolveOwnerReservedSseConnections(
  maxConnections: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (maxConnections <= 1) return 0;
  const raw = env.LEAF_SSE_OWNER_RESERVED_CONNECTIONS?.trim();
  if (raw) {
    const parsed = parseNonNegativeIntEnv(env, 'LEAF_SSE_OWNER_RESERVED_CONNECTIONS', 0);
    return Math.min(maxConnections, parsed);
  }
  return Math.min(DEFAULT_OWNER_RESERVED_SSE_CONNECTIONS, Math.max(1, Math.floor(maxConnections / 4)));
}

export function resolveMaxSsePerSession(
  maxConnections: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  return Math.min(
    maxConnections,
    parsePositiveIntEnv(env, 'LEAF_SSE_MAX_PER_SESSION', DEFAULT_MAX_SSE_PER_SESSION),
  );
}

export function resolveMaxSsePerIp(
  maxConnections: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  return Math.min(
    maxConnections,
    parsePositiveIntEnv(env, 'LEAF_SSE_MAX_PER_IP', DEFAULT_MAX_SSE_PER_IP),
  );
}

export interface SseQuotaState {
  nonOwnerActive: number;
  bySession: Map<string, number>;
  byRoleIp: Map<string, number>;
}

export const sseQuotaByPool = new WeakMap<Set<() => void>, SseQuotaState>();

export function getSseQuotaState(pool: Set<() => void>): SseQuotaState {
  let state = sseQuotaByPool.get(pool);
  if (!state) {
    state = { nonOwnerActive: 0, bySession: new Map(), byRoleIp: new Map() };
    sseQuotaByPool.set(pool, state);
  }
  return state;
}

export function resolveMaxSseBackpressureBytes(overrideBytes?: number, env: NodeJS.ProcessEnv = process.env): number {
  if (overrideBytes !== undefined && Number.isFinite(overrideBytes) && overrideBytes >= 0) return overrideBytes;
  const raw = env.LEAF_SSE_MAX_BACKPRESSURE_BYTES?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_MAX_SSE_BACKPRESSURE_BYTES;
}

export function resolveSseLiveShedHighWaterBytes(
  maxBackpressureBytes: number,
  overrideBytes?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const maxCap = Number.isFinite(maxBackpressureBytes) && maxBackpressureBytes > 0 ? maxBackpressureBytes : 0;
  if (overrideBytes !== undefined && Number.isFinite(overrideBytes) && overrideBytes >= 0) {
    return Math.min(overrideBytes, maxCap);
  }
  const raw = env.LEAF_SSE_LIVE_SHED_BYTES?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(parsed, maxCap);
  }
  return Math.min(DEFAULT_SSE_LIVE_SHED_HIGH_WATER_BYTES, Math.floor(maxCap / 2));
}

export function abortSlowSubscriber(sub: SseSubscriberBase): void {
  sub.disconnect ??= sub.res.destroyed ? 'socket_error' : 'backpressure';
  sub.cleanup();
  if (!sub.res.destroyed && typeof sub.res.destroy === 'function') sub.res.destroy();
}

export function clearDrainTimeout(sub: SseSubscriberBase): void {
  clearTimeout(sub.drainTimer);
  sub.drainTimer = undefined;
}

export function watchDrain(sub: SseSubscriberBase): void {
  // Further writes (including pings) don't buy a stalled socket more time.
  if (sub.drainTimer || sub.closed) return;
  const pending = sub.res.writableLength;
  sub.drainTimer = setTimeout(() => {
    sub.drainTimer = undefined;
    if (sub.closed) return;
    if (sub.res.writableLength < pending) watchDrain(sub);
    else abortSlowSubscriber(sub);
  }, SSE_DRAIN_TIMEOUT_MS);
  sub.drainTimer.unref();
}

export function writeSseChunk(
  sub: SseSubscriberBase,
  chunk: Buffer | string,
  maxBackpressureBytes: number = sub.maxBackpressureBytes,
): boolean {
  if (sub.closed) return false;
  const res = sub.res;
  const writableLen = res.writableLength ?? 0;
  if (res.destroyed || res.writableEnded || writableLen > maxBackpressureBytes) {
    abortSlowSubscriber(sub);
    return false;
  }
  const wasBackpressured = sub.backpressured;
  if (wasBackpressured) {
    const chunkBytes = typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.byteLength;
    if (writableLen + chunkBytes > maxBackpressureBytes) {
      abortSlowSubscriber(sub);
      return false;
    }
  }
  try {
    const ok = res.write(chunk);
    sub.backpressured = !ok;
    if (wasBackpressured && !ok && (res.writableLength ?? 0) > maxBackpressureBytes) {
      abortSlowSubscriber(sub);
      return false;
    }
    if (!ok) watchDrain(sub);
    return true;
  } catch {
    sub.disconnect = 'socket_error';
    abortSlowSubscriber(sub);
    return false;
  }
}

export function cancelCatchupDrain(sub: SseSubscriberBase): void {
  sub.catchupDrainCleanup?.();
  sub.catchupDrainCleanup = null;
}

export function scheduleCatchupContinuation(sub: SseSubscriberBase, onResume: () => void): void {
  if (sub.closed) return;
  if (sub.backpressured) {
    cancelCatchupDrain(sub);
    const onDrain = () => {
      sub.catchupDrainCleanup = null;
      if (!sub.closed) setImmediate(onResume);
    };
    sub.catchupDrainCleanup = () => sub.res.off('drain', onDrain);
    sub.res.once('drain', onDrain);
    return;
  }
  setImmediate(onResume);
}

export function evaluateSyncReset(
  store: GatewayRoStore,
  since: number,
  requestedEpoch: string | null,
  knownEpoch?: string,
): { required: boolean; epoch: string; minSeq: number; reason?: string } {
  const check = checkSyncResetRequired(store, since, requestedEpoch, knownEpoch);
  if (check.required) return check;
  const effectiveLatestSeq = Math.max(store.getLatestSyncSeq(), check.minSeq > 0 ? check.minSeq - 1 : 0);
  if (since > effectiveLatestSeq) {
    return { required: true, epoch: check.epoch, minSeq: check.minSeq, reason: 'cursor_ahead_of_latest' };
  }
  return check;
}

export function sendResetAndClose(
  sub: SyncSubscriber,
  payload: { epoch: string; minSeq: number; reason: string; dbEpoch?: string },
): void {
  // A reset would become part of the unfinished event. Reconnect at the last complete id.
  if (sub.partialSync) return abortSlowSubscriber(sub);
  sub.disconnect = 'sync_reset';
  sub.catchingUp = false;
  sub.pendingFrames.clear();
  sub.pendingBytes = 0;
  writeSseChunk(sub, `event: reset\ndata: ${JSON.stringify(payload)}\n\n`);
  sub.cleanup();
}

