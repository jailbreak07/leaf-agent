import { createHash, randomUUID } from 'node:crypto';
import { querySyncMinSeq, type WireSyncAction } from '../../../../store/src/index.ts';
import type { GatewayRoStore } from '../../ro-store.ts';
import type {
  CompatOptions,
  SharedSyncProjectionCache,
  SharedSyncProjectionEntry,
  SyncLiveEvent,
  SyncLiveEventKind,
} from './types.ts';

const MAX_SHARED_SYNC_PROJECTION_ENTRIES = 8_192;
const MAX_INCREMENTAL_SYNC_GAP = 10_000;

const VALID_LIVE_KINDS = new Set<SyncLiveEventKind>([
  'thinking', 'token', 'tool_start', 'tool_stdout', 'tool_end', 'status',
]);

const epochByStore = new WeakMap<GatewayRoStore, { epoch: string; dbEpoch: string }>();
const sharedSyncProjectionByStore = new WeakMap<GatewayRoStore, SharedSyncProjectionCache>();

export function resetSyncEpoch(store: GatewayRoStore) {
  epochByStore.delete(store);
  sharedSyncProjectionByStore.delete(store);
}

export function clearSyncProjectionCache(store: GatewayRoStore): void {
  sharedSyncProjectionByStore.delete(store);
}

export function getSyncEpoch(store: GatewayRoStore) {
  let epoch = epochByStore.get(store);
  // `db_epoch` is written by Kernel during startup migrations, which may happen
  // after this read-only Gateway connection has already served bootstrap. Keep
  // the generated fallback only while the persistent value is unavailable, and
  // adopt the live value as soon as it appears or rotates. The lookup is a
  // single indexed metadata-row read and does not scan any workspace data.
  const persistedDbEpoch = store.getDbEpoch();
  if (!epoch) {
    const digest = createHash('sha256').update(`${store.dbPath}|${store.buildId}`).digest('hex').slice(0, 12);
    // Legacy read-only databases cannot be upgraded here. Fail closed on
    // reconnect to another store until the kernel persists a database ID.
    epoch = { epoch: `ep-${digest}`, dbEpoch: persistedDbEpoch ?? randomUUID() };
    epochByStore.set(store, epoch);
  } else if (persistedDbEpoch && persistedDbEpoch !== epoch.dbEpoch) {
    epoch.dbEpoch = persistedDbEpoch;
  }
  return epoch;
}

export function getSyncMinSeq(store: GatewayRoStore): number {
  return typeof store.getSyncMinSeq === 'function' ? store.getSyncMinSeq() : querySyncMinSeq(store.db);
}

function getMaxIncrementalSyncGap(): number {
  const raw = Number(process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP);
  return Number.isInteger(raw) && raw > 0 ? raw : MAX_INCREMENTAL_SYNC_GAP;
}

function syncProjectionAliasesKey(opts?: CompatOptions): string {
  if (!opts?.workPathAliases) return '';
  try {
    return JSON.stringify(Object.entries(opts.workPathAliases).sort(([a], [b]) => a.localeCompare(b)));
  } catch {
    return '';
  }
}

export function cloneForCache<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array(len);
    for (let i = 0; i < len; i += 1) {
      const item = value[i];
      out[i] = item !== null && typeof item === 'object' ? cloneForCache(item) : item;
    }
    return out as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    try {
      return structuredClone(value);
    } catch {
      return value;
    }
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key in src) {
    if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
    const item = src[key];
    out[key] = item !== null && typeof item === 'object' ? cloneForCache(item) : item;
  }
  return out as T;
}

export function freezeDeep<T>(value: T, depth = 0, seen?: WeakSet<object>): T {
  if (!value || typeof value !== 'object') return value;
  const obj = value as unknown as object;
  if (Object.isFrozen(obj)) return value;
  if (depth >= 12) {
    const visited = seen ?? new WeakSet<object>();
    if (visited.has(obj)) return value;
    visited.add(obj);
    seen = visited;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (item && typeof item === 'object' && !Object.isFrozen(item)) {
        freezeDeep(item, depth + 1, seen);
      }
    }
  } else {
    const rec = value as Record<string, unknown>;
    for (const key in rec) {
      if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
      const item = rec[key];
      if (item && typeof item === 'object' && !Object.isFrozen(item)) {
        freezeDeep(item, depth + 1, seen);
      }
    }
  }
  return Object.freeze(value);
}

export function freezeCacheValue<T>(value: T): T {
  return freezeDeep(cloneForCache(value));
}

export function sameSyncEpoch(a: { epoch: string; dbEpoch: string }, b: { epoch: string; dbEpoch: string }): boolean {
  return a.epoch === b.epoch && a.dbEpoch === b.dbEpoch;
}

export function snapshotSyncEpoch(store: GatewayRoStore): { epoch: string; dbEpoch: string } {
  // getSyncEpoch keeps a mutable per-store object so it can adopt a rotated
  // persisted db_epoch. A read transaction must copy the two scalar values or
  // the post-read lookup would mutate the very snapshot being compared.
  return { ...getSyncEpoch(store) };
}

/** Error used by the HTTP route to turn an unstable snapshot into reset_required. */
export class SyncEpochChangedError extends Error {
  readonly oldEpoch: string;
  readonly oldDbEpoch: string;

  constructor(snapshot: { epoch: string; dbEpoch: string }) {
    super('sync snapshot crossed a database epoch boundary');
    this.name = 'SyncEpochChangedError';
    this.oldEpoch = snapshot.epoch;
    this.oldDbEpoch = snapshot.dbEpoch;
  }
}

export function getSharedSyncProjectionCache(store: GatewayRoStore, opts?: CompatOptions): SharedSyncProjectionCache {
  // Read `data_version` before `db_epoch` so a single post-`data_version` epoch
  // read simultaneously fences a workspace reset occurring across either the
  // caller's page load or `store.getDataVersion()` before touching the cache.
  const dataVersion = store.getDataVersion();
  const aliasesKey = syncProjectionAliasesKey(opts);
  let state = sharedSyncProjectionByStore.get(store);
  if (
    state &&
    state.dataVersion === dataVersion &&
    state.aliasesKey === aliasesKey &&
    state.expiresAt > Date.now()
  ) {
    if (opts?.expectedDbEpoch && state.dbEpoch !== opts.expectedDbEpoch) {
      throw new SyncEpochChangedError(snapshotSyncEpoch(store));
    }
    return state;
  }
  const currentEpoch = snapshotSyncEpoch(store);
  if (opts?.expectedDbEpoch && currentEpoch.dbEpoch !== opts.expectedDbEpoch) {
    throw new SyncEpochChangedError(currentEpoch);
  }
  const dbEpoch = currentEpoch.dbEpoch;
  if (
    state &&
    state.dbEpoch === dbEpoch &&
    state.dataVersion === dataVersion &&
    state.aliasesKey === aliasesKey &&
    state.expiresAt <= Date.now()
  ) {
    state = undefined;
  }
  if (!state || state.dbEpoch !== dbEpoch || state.dataVersion !== dataVersion || state.aliasesKey !== aliasesKey) {
    state = {
      dbEpoch,
      dataVersion,
      aliasesKey,
      expiresAt: Infinity,
      entries: new Map(),
      actors: new Map(),
      actorRuntimeStates: new Map(),
    };
    sharedSyncProjectionByStore.set(store, state);
  }
  return state;
}

/**
 * Peeks at the inner projection deadline without creating a new cache state.
 * SSE frame caches use this to avoid replaying an inbox/cooldown projection
 * after its wall-clock state changes while `data_version` stays constant.
 */
export function getSyncProjectionExpiresAt(
  store: GatewayRoStore,
  opts?: CompatOptions,
  now = Date.now(),
): number {
  const state = sharedSyncProjectionByStore.get(store);
  if (!state) return Infinity;
  const dataVersion = store.getDataVersion();
  if (state.dataVersion !== dataVersion) return 0;
  const aliasesKey = syncProjectionAliasesKey(opts);
  if (state.aliasesKey !== aliasesKey) return 0;
  const dbEpoch = getSyncEpoch(store).dbEpoch;
  if (state.dbEpoch !== dbEpoch) return 0;
  return state.expiresAt <= now ? 0 : state.expiresAt;
}

export function getSharedSyncProjectionEntry(
  state: SharedSyncProjectionCache,
  action: WireSyncAction,
): SharedSyncProjectionEntry | undefined {
  const key = action.seq;
  const entry = state.entries.get(key);
  if (!entry) return undefined;
  if (
    entry.rawEntityType !== action.entity_type ||
    entry.rawEntityId !== action.entity_id ||
    entry.rawOp !== action.op
  ) {
    state.entries.delete(key);
    return undefined;
  }
  // Only pay LRU map-reinsertion cost when the cache is actually at eviction capacity.
  if (state.entries.size >= MAX_SHARED_SYNC_PROJECTION_ENTRIES) {
    state.entries.delete(key);
    state.entries.set(key, entry);
  }
  return entry;
}

export function storeSharedSyncProjection(
  state: SharedSyncProjectionCache,
  action: WireSyncAction,
  entry: Omit<SharedSyncProjectionEntry, 'rawEntityType' | 'rawEntityId' | 'rawOp'>,
): void {
  const key = action.seq;
  const safeEntry: SharedSyncProjectionEntry = {
    rawEntityType: action.entity_type,
    rawEntityId: action.entity_id,
    rawOp: action.op,
    ...(entry.skipped ? { skipped: true } : {}),
    ...(entry.value !== undefined ? { value: freezeDeep(entry.value) } : {}),
    ...(entry.actor !== undefined ? { actor: freezeDeep(entry.actor) } : {}),
    ...(entry.actorRuntimeState !== undefined ? { actorRuntimeState: freezeDeep(entry.actorRuntimeState) } : {}),
    ...(entry.actorActiveTurnStartedAt !== undefined ? { actorActiveTurnStartedAt: entry.actorActiveTurnStartedAt } : {}),
    ...(entry.actorPayload !== undefined ? { actorPayload: freezeCacheValue(entry.actorPayload) } : {}),
    ...(entry.actorStaticValue !== undefined ? { actorStaticValue: freezeDeep(entry.actorStaticValue) } : {}),
  };
  state.entries.delete(key);
  state.entries.set(key, safeEntry);
  while (state.entries.size > MAX_SHARED_SYNC_PROJECTION_ENTRIES) {
    const oldest = state.entries.keys().next().value;
    if (oldest === undefined) break;
    state.entries.delete(oldest);
  }
}

export function checkSyncResetRequired(
  store: GatewayRoStore,
  since: number,
  requestedEpoch: string | null,
  knownEpoch?: string,
): { required: boolean; epoch: string; minSeq: number; reason?: string } {
  const epoch = knownEpoch ?? getSyncEpoch(store).epoch;
  const minSeq = getSyncMinSeq(store);
  if (requestedEpoch && requestedEpoch !== epoch) return { required: true, epoch, minSeq, reason: 'epoch_mismatch' };
  if (minSeq > 1 && since < minSeq - 1) return { required: true, epoch, minSeq, reason: 'sync_actions_compacted' };
  const latestSeq = store.getLatestSyncSeq();
  if (latestSeq - since > getMaxIncrementalSyncGap()) return { required: true, epoch, minSeq, reason: 'sync_gap_too_large' };
  return { required: false, epoch, minSeq };
}

function trimFast(s: string): string {
  const len = s.length;
  if (len === 0) return '';
  if (s.charCodeAt(0) > 32 && s.charCodeAt(len - 1) > 32) return s;
  return s.trim();
}

export function normalizeLiveEvent(input: SyncLiveEvent): SyncLiveEvent | null {
  if (!input || typeof input.actorId !== 'string') return null;
  const actorId = trimFast(input.actorId);
  if (!actorId) return null;
  const kind = input.kind;
  if (!VALID_LIVE_KINDS.has(kind)) return null;
  const ts =
    typeof input.ts === 'number' && Number.isFinite(input.ts) && input.ts >= 0
      ? Math.floor(input.ts)
      : Date.now();
  const out: SyncLiveEvent = { actorId, kind, ts };
  if (typeof input.turnId === 'string') {
    const turnId = trimFast(input.turnId);
    if (turnId) out.turnId = turnId;
  }
  if (typeof input.text === 'string') out.text = input.text;
  if (typeof input.toolName === 'string') {
    const toolName = trimFast(input.toolName);
    if (toolName) out.toolName = toolName;
  }
  if (typeof input.exitCode === 'number' && Number.isFinite(input.exitCode)) {
    out.exitCode = Math.trunc(input.exitCode);
  }
  if (input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta)) {
    out.meta = input.meta;
  }
  return out;
}
