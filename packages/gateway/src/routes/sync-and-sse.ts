import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import {
  uiSnapshot, getRuntimeStateFileSignature, type DisconnectReason,
  resolveDataDirFromSqliteDb,
  runTimedCachedSend,
} from '../../../platform/src/index.ts';
import {
  queryEarliestActorRuntimeRetryAt,
  queryRunningActorIds,
  RUNNING_ACTORS_SQL,
  type WireFeedItem,
  type WireSyncAction,
} from '../../../store/src/index.ts';
import { parseNonNegativeIntEnv, parsePositiveIntEnv, resolveClientIp, sendError } from '../auth.ts';
import type { GatewayRoStore } from '../ro-store.ts';
import { checkAuth, parseOptionalInt, type RouteContext, type RouteRequest } from './context.ts';
import {
  clearResponseCache,
  getResponseCacheEntryCount,
  invalidateResponseCacheDomain,
  observeResponseCacheDataVersion,
  sendCachedJson,
} from './response-cache.ts';
import { sseMetrics } from './telemetry-rum.ts';
import { clearMonitorSpendCache } from './monitor-spend.ts';
import { isOnboardingCompletedForContext } from './onboarding.ts';
import { isManagedRuntimeMode, readManagedQuotaStatusForContext, redactManagedActorRecord } from '../managed-runtime.ts';
import {
  buildCompatBootstrap, buildCompatSyncResponse, checkSyncResetRequired, getSyncEpoch, getSyncMinSeq,
  clearSyncProjectionCache, getSyncProjectionExpiresAt, normalizeLiveEvent, resetSyncEpoch,
  SyncEpochChangedError, toCompatSyncActions, type SyncLiveEvent,
} from './sync-vnext-compat.ts';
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
} from './sync-vnext-mappers.ts';

const MAX_TRACKED_PROJECTION_BASIS_KEYS = 64;
const MAX_TRACKED_WORK_BASIS_DIRS = 256;
const MAX_TRACKED_WORK_BASIS_ACTORS_PER_DIR = 512;
interface TrackedProjectionBasisEntry {
  rtSig: string;
  dirs: TrackedWorkBasisDir[];
}
const trackedProjectionBasisByStore = new WeakMap<GatewayRoStore, Map<string, TrackedProjectionBasisEntry>>();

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
const RUNNING_SNAPSHOT_MS = 1000;
export const LIVE_TURN_ROOM_REFRESH_COOLDOWN_MS = 250;
export { RUNNING_ACTORS_SQL };
const ACTIVE_LIVE_TURN_TTL_MS = 30 * 60 * 1000;
const TERMINAL_LIVE_STATUSES = new Set([
  'idle', 'completed', 'done', 'exited', 'killed', 'held', 'closed',
  'error', 'failed', 'interrupted', 'aborted', 'cancelled', 'canceled',
  'blocked', 'stopped', 'timeout', 'timed_out',
  'cooldown', 'at_capacity', 'retrying', 'backoff', 'waiting', 'queued',
]);

export const MAX_PENDING_CATCHUP_FRAMES = 4096;
export const MAX_PENDING_CATCHUP_BYTES = 4 * 1024 * 1024;
export const MAX_SSE_CACHE_BYTES = 4 * 1024 * 1024;
export const MAX_SYNC_BATCH_BYTES = 1024 * 1024;
const MAX_SYNC_BATCH_FRAMES = 500;
const SYNC_HYDRATE_CHUNK_SIZE = 64;
const SYNC_HYDRATE_YIELD_MS = 6;
const SYNC_GROUP_FLUSH_YIELD_MS = 8;
export const SSE_DRAIN_TIMEOUT_MS = 30_000;

function yieldEventLoopTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
export const DEFAULT_MAX_SSE_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_SSE_LIVE_SHED_HIGH_WATER_BYTES = 256 * 1024;
export const DEFAULT_MAX_ACTIVE_SSE_CONNECTIONS = 128;
export const DEFAULT_OWNER_RESERVED_SSE_CONNECTIONS = 16;
export const DEFAULT_MAX_SSE_PER_SESSION = 16;
export const DEFAULT_MAX_SSE_PER_IP = 24;
export const BOOTSTRAP_RESPONSE_CACHE_MAX_BYTES = 8 * 1024 * 1024;

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

interface SseSubscriberBase {
  disconnect?: DisconnectReason;
  res: ServerResponse; closed: boolean; backpressured: boolean;
  drainTimer?: ReturnType<typeof setTimeout>;
  maxBackpressureBytes: number; catchupDrainCleanup?: (() => void) | null; cleanup: () => void;
}
interface BufferedLiveFrame { disposable: boolean; buf: Buffer; event?: SyncLiveEvent; chunkStart?: number; textEnd?: number }
const LIVE_BATCH_MS = 16;
interface LiveBatch {
  lastFlushAt: number | undefined;
  events: SyncLiveEvent[];
  lastByActor: Map<string, number>;
  bytes: number;
  timer?: ReturnType<typeof setTimeout>;
}
interface SyncBatch { buf: Buffer; nextCursor: number }
interface SyncSubscriber extends SseSubscriberBase {
  batch: boolean;
  liveBatch?: LiveBatch;
  workBasisEvents: boolean;
  cursor: number; dbEpoch: string; catchingUp: boolean; sheddingDeltas: boolean; pendingBytes: number; pendingFrames: Set<BufferedLiveFrame>;
  partialSync?: SyncBatch; nextPageLimit?: number;
  liveShedHighWaterBytes: number; liveShedding: boolean; droppedLiveFrames: number;
}
interface CachedSyncFrame {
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
interface ActiveLiveTurnBuffer {
  textEnd: number;
  turnId: string | null; nextLiveSeq: number; updatedAt: number; frames: BufferedLiveFrame[]; lastFrameKeepalive: boolean;
  truncatedStepsCount: number;
}
interface StoreSyncHub {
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

function filterCanaryFeed<T extends { feed: WireFeedItem[] }>(delta: T): T {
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

interface SseQuotaState {
  nonOwnerActive: number;
  bySession: Map<string, number>;
  byRoleIp: Map<string, number>;
}

const sseQuotaByPool = new WeakMap<Set<() => void>, SseQuotaState>();

function getSseQuotaState(pool: Set<() => void>): SseQuotaState {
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

function abortSlowSubscriber(sub: SseSubscriberBase): void {
  sub.disconnect ??= sub.res.destroyed ? 'socket_error' : 'backpressure';
  sub.cleanup();
  if (!sub.res.destroyed && typeof sub.res.destroy === 'function') sub.res.destroy();
}

function clearDrainTimeout(sub: SseSubscriberBase): void {
  clearTimeout(sub.drainTimer);
  sub.drainTimer = undefined;
}

function watchDrain(sub: SseSubscriberBase): void {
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

function cancelCatchupDrain(sub: SseSubscriberBase): void {
  sub.catchupDrainCleanup?.();
  sub.catchupDrainCleanup = null;
}

function scheduleCatchupContinuation(sub: SseSubscriberBase, onResume: () => void): void {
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

function evaluateSyncReset(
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

function sendResetAndClose(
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

function sendSyncResetResponse(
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

function fenceSyncSubscriberEpoch(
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

function enqueuePendingFrame(store: GatewayRoStore, hub: StoreSyncHub, sub: SyncSubscriber, frame: BufferedLiveFrame): boolean {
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

function shouldShedLiveDisposableFrame(sub: SyncSubscriber, frameBytes: number): boolean {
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

function deliverLiveFrameToSubscriber(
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

function runningActors(store: GatewayRoStore, hub: StoreSyncHub, now: number, fresh = false): Set<string> | null {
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

function makeLiveTurnRoom(store: GatewayRoStore, hub: StoreSyncHub, actorId: string, now: number): boolean {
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

function isRunningStatusKeepalive(ev: SyncLiveEvent): boolean {
  if (ev.kind !== 'status' || (ev.text ?? '').trim().toLowerCase() !== 'running' || ev.toolName) return false;
  return !(typeof ev.meta?.detail === 'string' && ev.meta.detail.trim().length > 0);
}

function isInternalWorklogTokenEvent(ev: SyncLiveEvent): boolean {
  return ev.kind === 'token' && (ev.meta?.internal === true || ev.meta?.channel === 'worklog');
}

const MERGE_LIVE_META_KEYS = [
  'channel', 'internal', 'issueId', 'issue_id', 'refId', 'ref_id',
  'itemId', 'item_id', 'messageId', 'message_id', 'callId', 'mainInputSeq', 'main_input_seq',
] as const;

function hasMergeMetaKeys(meta: Record<string, unknown> | undefined): boolean {
  if (!meta) return false;
  for (let i = 0; i < MERGE_LIVE_META_KEYS.length; i += 1) {
    if (meta[MERGE_LIVE_META_KEYS[i]!] !== undefined) return true;
  }
  return false;
}

function canMergeLiveDelta(a: SyncLiveEvent | undefined, b: SyncLiveEvent, aSimpleMeta = false): boolean {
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

function mergeLiveDelta(a: SyncLiveEvent | undefined, b: SyncLiveEvent): SyncLiveEvent | undefined {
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

class LazyLiveFrame implements BufferedLiveFrame {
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
function estimateLiveEventBytes(ev: SyncLiveEvent): number {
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
function serializeLiveFrame(ev: SyncLiveEvent, liveSeq: number, keepalive = false, ownedEvent = false): LazyLiveFrame {
  const disposable = keepalive || ev.kind === 'token' || ev.kind === 'thinking' || ev.kind === 'tool_stdout';
  const event = ownedEvent ? (ev.liveSeq = liveSeq, ev) : { ...ev, liveSeq };
  return new LazyLiveFrame(disposable, event);
}

function flushLiveBatch(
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
function liveBatchEvent(frame: BufferedLiveFrame): SyncLiveEvent {
  const event = frame.event!;
  return frame.chunkStart === undefined ? event : {
    ...event, meta: { ...event.meta, liveChunkStart: frame.chunkStart, liveTextEnd: frame.textEnd },
  };
}

function queueLiveDelta(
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

function recordActiveLiveFrame(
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

function evictOneActiveLiveFrame(entry: ActiveLiveTurnBuffer): void {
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

interface ActiveLiveTurnSnapshot {
  actorId: string;
  turnId: string | null;
  truncatedStepsCount: number;
  frames: BufferedLiveFrame[];
}

function snapshotActiveLiveTurns(hub: StoreSyncHub): ActiveLiveTurnSnapshot[] {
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

function materializeReplayEvent(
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

const MAX_LIVE_CATCHUP_BATCH_EVENTS = 256;
const STANDALONE_LIVE_CHUNK_CHARS = 4096;

function drainLiveCatchup(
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

const MAX_SYNC_FRAME_CACHE = 8192;
const hubsByStore = new WeakMap<GatewayRoStore, StoreSyncHub>();

// Keep byte accounting with the entries so an in-flight projection from a
// previous database epoch cannot charge its buffers to the new cache.
class SseCache<K, V> {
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

function getHub(store: GatewayRoStore): StoreSyncHub {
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

function enableManagedRuntimeHub(hub: StoreSyncHub): void {
  if (hub.managedRuntime) return;
  hub.managedRuntime = true;
  hub.activeLiveTurns.clear();
  hub.syncFrameCache.clear();
  hub.recentSyncActions.clear();
}

function resolveCachedHubSyncEpoch(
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

function resolveCachedHubDbEpoch(store: GatewayRoStore, hub: StoreSyncHub): string {
  return resolveCachedHubSyncEpoch(store, hub).dbEpoch;
}

function syncActionCacheKey(hub: StoreSyncHub, seq: number): string {
  return `${hub.dbEpoch}:${seq}`;
}

function reconcileSyncHubEpoch(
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

interface StoreWorkBasisTracker {
  storeRef: WeakRef<GatewayRoStore>;
  actorsByDir: Map<string, Map<string, Readonly<Record<string, unknown>>>>;
  pendingChangedDirs: Map<string, boolean>;
  flushScheduled: boolean;
}

const workBasisTrackerByStore = new WeakMap<GatewayRoStore, StoreWorkBasisTracker>();
const dirStoreObservers = new Map<string, Set<WeakRef<GatewayRoStore>>>();

function detachStoreWorkBasisTracker(store: GatewayRoStore): void {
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

function registerStoreWorkBasisDirs(store: GatewayRoStore, dirs: readonly TrackedWorkBasisDir[]): void {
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

function scheduleStoreWorkBasisSsePush(store: GatewayRoStore, tracker: StoreWorkBasisTracker): void {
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

function handleWorkBasisProbeUpdate(update: WorkBasisProbeUpdate): void {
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

function currentUi(ctx: RouteContext) {
  return uiSnapshot({ ...ctx.settingsStore?.readAll(), ...Object.fromEntries(ctx.settingsOverlay) });
}

const sseFrame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function publishSyncFrame(store: GatewayRoStore, event: string, data: unknown): void {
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

const dbEpochFrame = (dbEpoch: string) => sseFrame('db_epoch', { dbEpoch });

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

const SYNC_SEPARATOR = Buffer.from(',');
const SYNC_BATCH_END = Buffer.from(']\n\n');

function classifySyncFrameCoalescing(compat: Record<string, unknown> | undefined): {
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

function getCoalescedSyncFrame(frame: CachedSyncFrame): CachedSyncFrame {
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

function coalesceContiguousSegment(frames: readonly CachedSyncFrame[], start: number, end: number): CachedSyncFrame[] {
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

function encodeSyncFrames(frames: CachedSyncFrame[], batch: boolean): Buffer {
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

async function serializeSyncBatch(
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

function readSyncPage(store: GatewayRoStore, hub: StoreSyncHub, cursor: number, latest: number, limit: number) {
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

function syncCatchupBytes(sub: SyncSubscriber): number {
  // Shorter events expose progress to EventSource on slow links. A single
  // oversized action is still written atomically with respect to pings.
  return Math.min(sub.maxBackpressureBytes || MAX_SYNC_BATCH_BYTES, sub.liveBatch ? 128 * 1024 : MAX_SYNC_BATCH_BYTES);
}

function writeSyncBatch(sub: SyncSubscriber, batch: SyncBatch, maxBytes: number): boolean {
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

async function flushSyncSubscribers(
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

function computeIdlePollStride(hub: StoreSyncHub): number {
  if (hub.activeLiveTurns.size > 0 || hub.hasDeferredSync) return 1;
  if (hub.idlePollTicks < 16) return 1;
  if (hub.idlePollTicks < 32 || hub.pollMs < 40) return 2;
  return 4;
}

async function tickSyncWithDv(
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

function runSharedObserverTick(store: GatewayRoStore, hub: StoreSyncHub, immediate: boolean): void {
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

function pokeStoreSyncHub(store: GatewayRoStore, forceSync = false): void {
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

function ensureHubTimers(ctx: RouteContext, hub: StoreSyncHub): void {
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

function maybeStopHubTimers(hub: StoreSyncHub): void {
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

async function openSseStream(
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

function isOnboardingDone(ctx: RouteContext): boolean {
  return isOnboardingCompletedForContext(ctx);
}

function getTrackedProjectionBasisMap(store: GatewayRoStore): Map<string, TrackedProjectionBasisEntry> {
  let map = trackedProjectionBasisByStore.get(store);
  if (!map) {
    map = new Map();
    trackedProjectionBasisByStore.set(store, map);
  }
  return map;
}

function prepareSyncResponseProjection(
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
    const limit = parseOptionalInt(url.searchParams.get('limit'));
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
