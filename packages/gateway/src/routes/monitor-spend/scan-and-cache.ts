import type { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import {
  budgetDay,
  getMonitorSpendQueries,
  readDbVersionSnapshot,
  readSpendFreshnessWatermark,
  type SpendMessageRow,
} from '../../../../store/src/index.ts';
import type { GatewayRoStore } from '../../ro-store.ts';
import { loadSpendActors } from './actors-ledger.ts';
import { accumulateLegacyActorsFallback, finalizeMonitorSpend } from './attribution-rollup.ts';
import { parseSpendMessageRow } from './parse-row.ts';
import {
  BEFORE_FIRST_ROWID,
  MAX_FROZEN_MODELS_CACHE,
  SPEND_CHUNK_LIMIT,
  SPEND_EVENT_LOOP_BUDGET_MS,
  SPEND_MESSAGE_KINDS,
  canExtendSpendIndex,
  sameSpendWatermarkPart,
  spendHourId,
  spendHourStart,
  type SpendActorsCacheEntry,
  type SpendWindowSpec,
} from './types.ts';
import {
  computeWindowFromSpendIndex,
  createEmptySpendIndex,
  ingestSpendTurn,
  reconcileProviderCharges,
  trackProviderCharge,
  tryReadCachedWindowResult,
  type SpendIndexCacheEntry,
} from './window-index.ts';

interface SpendFreshnessCacheEntry {
  dv: number;
  tc: number;
  token: string;
}

interface SpendCache {
  actors?: SpendActorsCacheEntry;
  index?: SpendIndexCacheEntry;
}

const spendCache = new WeakMap<DatabaseSync, SpendCache>();
const spendFreshnessCache = new WeakMap<DatabaseSync, SpendFreshnessCacheEntry>();
// Queue HTTP reads so concurrent windows can reuse each completed scan.
const spendBuildLocks = new WeakMap<DatabaseSync, Promise<void>>();

const yieldEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function clearMonitorSpendCache(db: DatabaseSync): void {
  spendCache.delete(db);
  spendFreshnessCache.delete(db);
}

/**
 * Lightweight spend-domain freshness token for HTTP response caching.
 * Unrelated writes to `inbox`, `sync_actions` (non-message), `worktree_leases`, etc. do not
 * perturb this token, preventing continuous cache invalidation during active agent turns.
 */
export function getMonitorSpendFreshnessToken(store: GatewayRoStore): string {
  const db = store.db;
  const dv = store.getDataVersion();
  const tc = readDbVersionSnapshot(db)?.totalChanges ?? -1;
  const prev = spendFreshnessCache.get(db);
  if (prev && prev.dv === dv && prev.tc === tc) return prev.token;

  const queries = getMonitorSpendQueries(db);
  const a = queries.readActorsWatermark();
  const token = JSON.stringify([a, readSpendFreshnessWatermark(db)]);
  spendFreshnessCache.set(db, { dv, tc, token });
  return token;
}

// Both callers consume the same bounded scans. The HTTP path yields between
// chunks, while synchronous callers drain the generator immediately.
function* spendChunks(store: GatewayRoStore, winSpec: SpendWindowSpec, now = Date.now()) {
  const db = store.db;
  const ver = readDbVersionSnapshot(db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 };
  const inTx = Boolean(db.isTransaction);

  const previous = inTx ? undefined : spendCache.get(db);
  let idx = previous?.index;
  // dataVersion catches writes from the kernel connection and totalChanges
  // catches writes made through this handle. Only read the full watermark
  // when this cheap probe misses.
  if (idx && idx.dv === ver.dataVersion && idx.sv === ver.schemaVersion && idx.tc === ver.totalChanges) {
    const fastHit = tryReadCachedWindowResult(idx, winSpec, now);
    if (fastHit !== undefined) return fastHit;
  }

  const spendWm = readSpendFreshnessWatermark(db);
  const apiWm = spendWm.api;
  const queries = getMonitorSpendQueries(db);

  // Take exclusive ownership of the old index before the first yield. This
  // keeps appends proportional to the delta without copying historical turns.
  // An exception leaves the index unpublished. A sync build or cache clear
  // during pagination detaches this slot, so we cannot overwrite its result.
  const slot: SpendCache = {};
  if (!inTx) spendCache.set(db, slot);
  slot.actors = yield* loadSpendActors(queries, ver, apiWm, spendWm.tombstones, previous?.actors);
  const actors = slot.actors.ctx;
  const maxMsgAt = queries.readMaxMessageCreatedAt();
  if (maxMsgAt == null && apiWm.last === null && (!queries.hasProviderSpend || spendWm.provider.last === null)) {
    const { accum, refNow } = accumulateLegacyActorsFallback(actors, winSpec, now);
    return finalizeMonitorSpend(actors, accum, winSpec, now, refNow, actors.latestUpdatedAt);
  }

  const maxMsgRowid = spendWm.messages.last;
  if (idx) {
    const prev = idx.watermark;
    if (
      idx.sv !== ver.schemaVersion ||
      !canExtendSpendIndex(prev.messages, spendWm.messages) ||
      !canExtendSpendIndex(prev.api, apiWm) ||
      !canExtendSpendIndex(prev.provider, spendWm.provider) ||
      !sameSpendWatermarkPart(prev.tombstones, spendWm.tombstones)
    ) {
      idx = undefined;
    } else {
      yield* reconcileProviderCharges(idx, queries, spendWm);
    }
  }

  const workingIdx = idx ?? createEmptySpendIndex(actors, spendWm);
  // The prefix hash includes the request model. An older session's first
  // message can predate the window. Never infer it from today's setting.
  const localMisses = new Set<string>();
  const frozenModel = (prefix: string) => {
    const hit = workingIdx.frozenModels.get(prefix);
    if (hit !== undefined) return hit;
    if (localMisses.has(prefix)) return '';
    const resolved = queries.readFrozenModelByPrefix(prefix);
    if (resolved) {
      if (workingIdx.frozenModels.size >= MAX_FROZEN_MODELS_CACHE) {
        const oldest = workingIdx.frozenModels.keys().next().value;
        if (oldest !== undefined) workingIdx.frozenModels.delete(oldest);
      }
      workingIdx.frozenModels.set(prefix, resolved);
    } else {
      localMisses.add(prefix);
    }
    return resolved;
  };

  const dayStart = budgetDay(now);
  const cutoff = winSpec.ms !== null ? Math.floor(now - winSpec.ms) : null;
  const targetFromAt =
    cutoff !== null ? Math.min(spendHourStart(spendHourId(cutoff)), dayStart) : null;

  // Advance cursors using the raw page, even if every provider row is
  // superseded by a reply. Filtering cannot decide when a page is exhausted.
  const ingestPage = (rows: SpendMessageRow[], provider: boolean, append = false) => {
    if (provider) {
      for (const row of queries.filterProviderRows(rows)) {
        if (append && row.created_at < workingIdx.coveredFromAt) continue;
        const turn = parseSpendMessageRow(row, frozenModel);
        const turnIndex = ingestSpendTurn(workingIdx, turn, append);
        trackProviderCharge(workingIdx, row, turnIndex, spendHourId(turn.createdAt));
      }
    } else {
      for (const row of rows) {
        if (append && row.created_at < workingIdx.coveredFromAt) continue;
        ingestSpendTurn(workingIdx, parseSpendMessageRow(row, frozenModel), append);
      }
    }
  };

  // Cold all-time reads and forward catch-up both seek by rowid.
  const cold = !idx;
  if (!cold || winSpec.ms === null) {
    const allStreams: ReadonlyArray<{
      readonly enabled: boolean;
      readonly provider: boolean;
      readonly start: number;
      readonly end: number | null;
      readonly read: (cursor: number, end: number, limit: number) => SpendMessageRow[];
    }> = [
      {
        enabled: true,
        provider: false,
        start: idx?.watermark.messages.last ?? BEFORE_FIRST_ROWID,
        end: maxMsgRowid,
        read: (cursor, end, limit) => queries.readMessagesAllChunk(cursor, end, limit),
      },
      {
        enabled: queries.hasApiSpend,
        provider: false,
        start: idx?.watermark.api.last ?? BEFORE_FIRST_ROWID,
        end: apiWm.last,
        read: (cursor, end, limit) => queries.readApiAllChunk(cursor, end, limit),
      },
      {
        enabled: queries.hasProviderSpend,
        provider: true,
        start: idx?.watermark.provider.last ?? BEFORE_FIRST_ROWID,
        end: spendWm.provider.last,
        read: (cursor, end, limit) => queries.readProviderAllChunk(cursor, end, limit),
      },
    ];
    for (const stream of allStreams) {
      if (!stream.enabled || stream.end === null || stream.start >= stream.end) continue;
      let cursor = stream.start;
      while (cursor < stream.end) {
        const rows = stream.read(cursor, stream.end, SPEND_CHUNK_LIMIT);
        ingestPage(rows, stream.provider, !cold);
        if (rows.length < SPEND_CHUNK_LIMIT) break;
        cursor = Number(rows.at(-1)!.rowid);
        yield;
      }
      for (const cw of workingIdx.windowResults.values()) cw.dirty = true;
    }
    if (cold) {
      workingIdx.coveredAll = true;
      workingIdx.coveredFromAt = Number.NEGATIVE_INFINITY;
    }
  }

  // Seek the initial window or just the missing, older interval.
  if (!workingIdx.coveredAll && (targetFromAt === null || targetFromAt < workingIdx.coveredFromAt)) {
    const fromAt = targetFromAt ?? Number.MIN_SAFE_INTEGER;
    const beforeAt = workingIdx.coveredFromAt;
    const windowStreams: ReadonlyArray<{
      readonly enabled: boolean;
      readonly provider: boolean;
      readonly end: number | null;
      readonly read: (curAt: number, curRowid: number, end: number, limit: number) => SpendMessageRow[];
    }> = [
      ...SPEND_MESSAGE_KINDS.map((kind) => ({
        enabled: true,
        provider: false,
        end: maxMsgRowid,
        read: (curAt: number, curRowid: number, end: number, limit: number) =>
          cold
            ? queries.readMessagesFromChunk(kind, curAt, curRowid, end, limit)
            : queries.readMessagesRangeChunk(kind, curAt, curRowid, beforeAt, end, limit),
      })),
      {
        enabled: queries.hasApiSpend,
        provider: false,
        end: apiWm.last,
        read: (curAt, curRowid, end, limit) =>
          cold
            ? queries.readApiFromChunk(curAt, curRowid, end, limit)
            : queries.readApiRangeChunk(curAt, curRowid, beforeAt, end, limit),
      },
      {
        enabled: queries.hasProviderSpend,
        provider: true,
        end: spendWm.provider.last,
        read: (curAt, curRowid, end, limit) =>
          cold
            ? queries.readProviderFromChunk(curAt, curRowid, end, limit)
            : queries.readProviderRangeChunk(curAt, curRowid, beforeAt, end, limit),
      },
    ];
    for (const stream of windowStreams) {
      if (!stream.enabled || stream.end === null) continue;
      let curAt = fromAt;
      let curRowid = BEFORE_FIRST_ROWID;
      while (true) {
        const rows = stream.read(curAt, curRowid, stream.end, SPEND_CHUNK_LIMIT);
        ingestPage(rows, stream.provider);
        if (rows.length < SPEND_CHUNK_LIMIT) break;
        const last = rows.at(-1)!;
        curAt = last.created_at;
        curRowid = Number(last.rowid);
        yield;
      }
    }
    workingIdx.coveredAll = targetFromAt === null;
    workingIdx.coveredFromAt = targetFromAt ?? Number.NEGATIVE_INFINITY;
  }

  workingIdx.watermark = spendWm;
  if (workingIdx.actorsCtx !== actors) {
    for (const cw of workingIdx.windowResults.values()) cw.dirty = true;
  }
  workingIdx.actorsCtx = actors;
  workingIdx.maxMsgAt = maxMsgAt !== null && maxMsgAt !== undefined ? Number(maxMsgAt) : null;
  workingIdx.dv = ver.dataVersion;
  workingIdx.sv = ver.schemaVersion;
  workingIdx.tc = ver.totalChanges;
  const hitAfterSync = !inTx ? tryReadCachedWindowResult(workingIdx, winSpec, now) : undefined;
  const result = hitAfterSync ?? computeWindowFromSpendIndex(workingIdx, actors, winSpec, now, !inTx);
  slot.index = workingIdx;
  return result;
}

export async function buildMonitorSpendAsync(store: GatewayRoStore, winSpec: SpendWindowSpec, now = Date.now()) {
  const db = store.db;
  const previous = spendBuildLocks.get(db) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const queued = previous.then(() => gate);
  spendBuildLocks.set(db, queued);
  await previous;
  try {
    const scan = spendChunks(store, winSpec, now);
    let sliceStart = performance.now();
    for (;;) {
      const result = scan.next();
      if (result.done) return result.value;
      if (performance.now() - sliceStart >= SPEND_EVENT_LOOP_BUDGET_MS) {
        await yieldEventLoop();
        sliceStart = performance.now();
      }
    }
  } finally {
    release();
    if (spendBuildLocks.get(db) === queued) spendBuildLocks.delete(db);
  }
}
