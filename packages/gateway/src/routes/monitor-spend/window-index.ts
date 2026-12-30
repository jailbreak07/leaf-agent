import {
  budgetDay,
  deletedReplySpendPrefix,
  type MonitorSpendReadOnlyQueries,
  type ProviderSpendAccountingRow,
  type SpendFreshnessWatermark,
  type SpendMessageRow,
} from '../../../../store/src/index.ts';
import {
  createMessageAccumState,
  finalizeMonitorSpend,
  foldTurnIntoWindowAccum,
  unfoldTurnFromWindowAccum,
  type MonitorSpendPayload,
} from './attribution-rollup.ts';
import { SpendTurnTable } from './turn-table.ts';
import {
  BEFORE_FIRST_ROWID,
  SPEND_CHUNK_LIMIT,
  SPEND_DAY_MS,
  SPEND_HOUR_MS,
  SPEND_HOURS_PER_DAY,
  createScratchTurn,
  spendHourId,
  spendHourStart,
  sumCents,
  type IndexedProviderCharge,
  type ParsedSpendTurn,
  type PreparedActorsContext,
  type SpendHourBucket,
  type SpendMessageAccumState,
  type SpendWindowSpec,
} from './types.ts';

export interface CachedWindowResult {
  asOf: number;
  cutoff: number | null;
  dayStart: number;
  days: number;
  earliestAt: number;
  minIncludedTurnAt: number;
  minFutureSubAt: number;
  latestUpdatedAt: number;
  accum: SpendMessageAccumState;
  byActorRuns: Map<string, number>;
  dirty: boolean;
  payload: MonitorSpendPayload;
}

export interface SpendIndexCacheEntry {
  dv: number;
  sv: number;
  tc: number;
  actorsCtx: PreparedActorsContext;
  maxMsgAt: number | null;
  watermark: SpendFreshnessWatermark;
  coveredAll: boolean;
  coveredFromAt: number;
  minHourId: number;
  maxHourId: number;
  minFutureSubLookupMaxAt: number;
  turns: SpendTurnTable;
  providerById: Map<string, IndexedProviderCharge>;
  providerByTurn: Map<string, Set<IndexedProviderCharge>>;
  frozenModels: Map<string, string>;
  hourBuckets: Map<number, SpendHourBucket>;
  windowResults: Map<SpendWindowSpec['id'], CachedWindowResult>;
}

export function createEmptySpendIndex(
  actors: PreparedActorsContext,
  watermark: SpendFreshnessWatermark,
): SpendIndexCacheEntry {
  return {
    dv: -1,
    sv: -1,
    tc: -1,
    actorsCtx: actors,
    maxMsgAt: null,
    watermark,
    coveredAll: false,
    coveredFromAt: Number.POSITIVE_INFINITY,
    minHourId: Number.POSITIVE_INFINITY,
    maxHourId: Number.NEGATIVE_INFINITY,
    minFutureSubLookupMaxAt: Number.NEGATIVE_INFINITY,
    turns: new SpendTurnTable(),
    providerById: new Map(),
    providerByTurn: new Map(),
    frozenModels: new Map(),
    hourBuckets: new Map(),
    windowResults: new Map(),
  };
}

// Use the same turn key for normal replies and preserved deleted replies.
// Only visible checkpoints in the covered interval can be superseded.
export function trackProviderCharge(
  idx: SpendIndexCacheEntry,
  row: SpendMessageRow & ProviderSpendAccountingRow,
  turnIndex: number,
  hourId: number,
): void {
  const prefix = deletedReplySpendPrefix(row.actor_id, row.turn_id);
  const charge: IndexedProviderCharge = { row, turnIndex, hourId, prefix };
  idx.providerById.set(row.accounting_id, charge);
  const group = idx.providerByTurn.get(prefix) ?? new Set<IndexedProviderCharge>();
  group.add(charge);
  idx.providerByTurn.set(prefix, group);
}

export function* reconcileProviderCharges(
  idx: SpendIndexCacheEntry,
  queries: MonitorSpendReadOnlyQueries,
  next: SpendFreshnessWatermark,
) {
  if (!idx.providerById.size) return;
  const affected = new Set<IndexedProviderCharge>();
  const removed = new Set<IndexedProviderCharge>();
  for (const source of ['messages', 'api'] as const) {
    let cursor = idx.watermark[source].last ?? BEFORE_FIRST_ROWID;
    const end = next[source].last;
    while (end !== null && cursor < end) {
      const rows = queries.readProviderCoverageChunk(source, cursor, end, SPEND_CHUNK_LIMIT);
      for (const row of rows) {
        if (row.accounting_id !== null) {
          const mirror = idx.providerById.get(row.accounting_id);
          if (mirror) removed.add(mirror);
        }
        const prefix = row.turn_id !== null
          ? deletedReplySpendPrefix(row.actor_id, row.turn_id)
          : /^deleted-reply:[a-f0-9]{64}:/.exec(row.accounting_id ?? '')?.[0];
        if (!prefix) continue;
        const charges = idx.providerByTurn.get(prefix);
        if (charges) for (const charge of charges) affected.add(charge);
      }
      if (rows.length < SPEND_CHUNK_LIMIT) break;
      cursor = rows.at(-1)!.rowid;
      yield;
    }
  }
  // Reuse the budget's exact step, delegate and discarded-attempt rules.
  if (affected.size) {
    const visible = new Set(queries.filterProviderRows(Array.from(affected, c => c.row)));
    for (const charge of affected) if (!visible.has(charge.row)) removed.add(charge);
  }
  if (!removed.size) return;
  const hours = new Set<number>();
  for (const charge of removed) {
    idx.providerById.delete(charge.row.accounting_id);
    const group = idx.providerByTurn.get(charge.prefix)!;
    group.delete(charge);
    if (!group.size) idx.providerByTurn.delete(charge.prefix);
    idx.turns.markDeleted(charge.turnIndex);
    hours.add(charge.hourId);
  }
  const scratch = createScratchTurn();
  for (const hour of hours) {
    const bucket = idx.hourBuckets.get(hour);
    if (!bucket) continue;
    let newHead = -1;
    let newTail = -1;
    let count = 0;
    let minTurnAt = Number.POSITIVE_INFINITY;
    let maxTurnAt = Number.NEGATIVE_INFINITY;
    let hasSubscriptionTurns = false;
    let subscriptionEstimatedCents = 0;
    let subscriptionInputTokens = 0;
    let subscriptionOutputTokens = 0;

    let cur = bucket.head;
    while (cur !== -1) {
      const nextIdx = idx.turns.getNextInHour(cur);
      if (idx.turns.readInto(cur, scratch)) {
        if (newHead === -1) newHead = cur;
        else idx.turns.setNextInHour(newTail, cur);
        idx.turns.setNextInHour(cur, -1);
        newTail = cur;
        count += 1;
        if (scratch.createdAt < minTurnAt) minTurnAt = scratch.createdAt;
        if (scratch.createdAt > maxTurnAt) maxTurnAt = scratch.createdAt;
        if (!scratch.ignored && scratch.rowKind === 'subscription_estimated') {
          hasSubscriptionTurns = true;
          subscriptionEstimatedCents = sumCents(subscriptionEstimatedCents, scratch.subEstCents);
          subscriptionInputTokens += scratch.promptTokens;
          subscriptionOutputTokens += scratch.outputTokens;
        }
      }
      cur = nextIdx;
    }

    if (count === 0) {
      idx.hourBuckets.delete(hour);
    } else {
      bucket.head = newHead;
      bucket.tail = newTail;
      bucket.count = count;
      bucket.minTurnAt = minTurnAt;
      bucket.maxTurnAt = maxTurnAt;
      bucket.hasSubscriptionTurns = hasSubscriptionTurns;
      bucket.subscriptionEstimatedCents = subscriptionEstimatedCents;
      bucket.subscriptionInputTokens = subscriptionInputTokens;
      bucket.subscriptionOutputTokens = subscriptionOutputTokens;
    }
  }
  idx.windowResults.clear();
}

export function ingestSpendTurn(idx: SpendIndexCacheEntry, t: ParsedSpendTurn, isForwardDelta = false): number {
  const h = spendHourId(t.createdAt);
  if (h < idx.minHourId) idx.minHourId = h;
  if (h > idx.maxHourId) idx.maxHourId = h;
  const isSub = !t.ignored && t.rowKind === 'subscription_estimated';
  if (isSub && t.createdAt > idx.minFutureSubLookupMaxAt) {
    idx.minFutureSubLookupMaxAt = t.createdAt;
  }
  const turnIndex = idx.turns.append(t);
  let hb = idx.hourBuckets.get(h);
  if (!hb) {
    hb = {
      head: turnIndex,
      tail: turnIndex,
      count: 1,
      minTurnAt: t.createdAt,
      maxTurnAt: t.createdAt,
      hasSubscriptionTurns: isSub,
      subscriptionEstimatedCents: isSub ? t.subEstCents : 0,
      subscriptionInputTokens: isSub ? t.promptTokens : 0,
      subscriptionOutputTokens: isSub ? t.outputTokens : 0,
    };
    idx.hourBuckets.set(h, hb);
  } else {
    idx.turns.setNextInHour(hb.tail, turnIndex);
    hb.tail = turnIndex;
    hb.count += 1;
    if (t.createdAt < hb.minTurnAt) hb.minTurnAt = t.createdAt;
    if (t.createdAt > hb.maxTurnAt) hb.maxTurnAt = t.createdAt;
    if (isSub) {
      hb.hasSubscriptionTurns = true;
      hb.subscriptionEstimatedCents = sumCents(hb.subscriptionEstimatedCents, t.subEstCents);
      hb.subscriptionInputTokens += t.promptTokens;
      hb.subscriptionOutputTokens += t.outputTokens;
    }
  }

  if (isForwardDelta && idx.windowResults.size > 0) {
    for (const [winId, cw] of idx.windowResults) {
      if (cw.cutoff === null || t.createdAt >= cw.cutoff) {
        if (t.createdAt < cw.minIncludedTurnAt) cw.minIncludedTurnAt = t.createdAt;
        if (!t.ignored && t.createdAt > 0 && t.createdAt < cw.earliestAt) cw.earliestAt = t.createdAt;
        if (isSub && t.createdAt > cw.asOf) {
          if (t.createdAt < cw.minFutureSubAt) cw.minFutureSubAt = t.createdAt;
        }
        foldTurnIntoWindowAccum(cw.accum, cw.byActorRuns, t);
        cw.dirty = true;
      } else if (winId === 'all') {
        idx.windowResults.delete(winId);
      }
    }
  } else {
    idx.windowResults.clear();
  }
  return turnIndex;
}

function computeSubscriptionTodayFromIndex(
  idx: SpendIndexCacheEntry,
  now: number,
  dayStart: number,
): { estimatedCents: number; inputTokens: number; outputTokens: number } {
  const todayDayId = Math.floor(spendHourId(now) / SPEND_HOURS_PER_DAY);
  let estimatedCents = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const baseHour = todayDayId * SPEND_HOURS_PER_DAY;
  let scratch: ParsedSpendTurn | null = null;
  for (let offset = 0; offset < SPEND_HOURS_PER_DAY; offset += 1) {
    const hb = idx.hourBuckets.get(baseHour + offset);
    if (!hb || !hb.hasSubscriptionTurns || hb.minTurnAt > now) continue;
    if (hb.maxTurnAt <= now) {
      estimatedCents = sumCents(estimatedCents, hb.subscriptionEstimatedCents);
      inputTokens += hb.subscriptionInputTokens;
      outputTokens += hb.subscriptionOutputTokens;
    } else {
      scratch ??= createScratchTurn();
      let cur = hb.head;
      while (cur !== -1) {
        const nextIdx = idx.turns.getNextInHour(cur);
        if (
          idx.turns.readInto(cur, scratch) &&
          !scratch.ignored &&
          scratch.rowKind === 'subscription_estimated' &&
          scratch.createdAt >= dayStart &&
          scratch.createdAt <= now
        ) {
          estimatedCents = sumCents(estimatedCents, scratch.subEstCents);
          inputTokens += scratch.promptTokens;
          outputTokens += scratch.outputTokens;
        }
        cur = nextIdx;
      }
    }
  }
  return { estimatedCents, inputTokens, outputTokens };
}

export function computeWindowFromSpendIndex(
  idx: SpendIndexCacheEntry,
  actors: PreparedActorsContext,
  winSpec: SpendWindowSpec,
  now: number,
  cacheResult: boolean,
): MonitorSpendPayload {
  const accum = createMessageAccumState(now);
  const byActorRuns = new Map<string, number>();
  const cutoff = winSpec.ms !== null ? Math.floor(now - winSpec.ms) : null;
  const minRelevantHour = cutoff !== null ? spendHourId(cutoff) : Number.NEGATIVE_INFINITY;
  let minIncludedTurnAt = Number.POSITIVE_INFINITY;
  let minFutureSubAt = Number.POSITIVE_INFINITY;

  if (idx.hourBuckets.size > 0) {
    const hours: number[] = [];
    for (const h of idx.hourBuckets.keys()) {
      if (h >= minRelevantHour) hours.push(h);
    }
    hours.sort((a, b) => a - b);
    const scratch = createScratchTurn();
    for (const h of hours) {
      const hb = idx.hourBuckets.get(h)!;
      if (cutoff !== null && hb.maxTurnAt < cutoff) continue;
      let cur = hb.head;
      while (cur !== -1) {
        const nextIdx = idx.turns.getNextInHour(cur);
        if (idx.turns.readInto(cur, scratch)) {
          if (cutoff === null || scratch.createdAt >= cutoff) {
            if (scratch.createdAt < minIncludedTurnAt) minIncludedTurnAt = scratch.createdAt;
            if (
              !scratch.ignored &&
              scratch.rowKind === 'subscription_estimated' &&
              scratch.createdAt > now &&
              scratch.createdAt < minFutureSubAt
            ) {
              minFutureSubAt = scratch.createdAt;
            }
            foldTurnIntoWindowAccum(accum, byActorRuns, scratch);
          }
        }
        cur = nextIdx;
      }
    }
  }

  const latestUpdatedAt = Math.max(
    actors.latestUpdatedAt,
    Number(idx.maxMsgAt ?? 0),
    accum.latestMsgCreatedAt,
  );
  const payload = finalizeMonitorSpend(actors, accum, winSpec, now, now, latestUpdatedAt);
  if (cacheResult) {
    const days =
      winSpec.ms !== null
        ? winSpec.days
        : Number.isFinite(accum.earliestAt)
          ? Math.max(1, Math.ceil((now - accum.earliestAt) / SPEND_DAY_MS))
          : 1;
    idx.windowResults.set(winSpec.id, {
      asOf: now,
      cutoff,
      dayStart: accum.dayStart,
      days,
      earliestAt: accum.earliestAt,
      minIncludedTurnAt,
      minFutureSubAt: idx.minFutureSubLookupMaxAt <= now ? Number.POSITIVE_INFINITY : minFutureSubAt,
      latestUpdatedAt,
      accum,
      byActorRuns,
      dirty: false,
      payload,
    });
  }
  return payload;
}

export function tryReadCachedWindowResult(
  idx: SpendIndexCacheEntry,
  winSpec: SpendWindowSpec,
  now: number,
): MonitorSpendPayload | undefined {
  const dayStart = budgetDay(now);
  const cutoff = winSpec.ms !== null ? Math.floor(now - winSpec.ms) : null;
  const neededFromAt = cutoff !== null ? Math.min(spendHourStart(spendHourId(cutoff)), dayStart) : null;
  const isCovered = idx.coveredAll || (neededFromAt !== null && idx.coveredFromAt <= neededFromAt);
  if (!isCovered) return undefined;

  const cachedWin = idx.windowResults.get(winSpec.id);
  if (cachedWin && now >= cachedWin.asOf) {
    if (
      !cachedWin.dirty &&
      dayStart === cachedWin.dayStart &&
      now < cachedWin.minFutureSubAt
    ) {
      if (winSpec.ms !== null) {
        if (cutoff! <= cachedWin.minIncludedTurnAt) {
          return cachedWin.latestUpdatedAt > 0
            ? cachedWin.payload
            : { ...cachedWin.payload, updatedAt: now };
        }
      } else {
        const days = Number.isFinite(cachedWin.earliestAt)
          ? Math.max(1, Math.ceil((now - cachedWin.earliestAt) / SPEND_DAY_MS))
          : 1;
        if (days === cachedWin.days) {
          return cachedWin.latestUpdatedAt > 0
            ? cachedWin.payload
            : { ...cachedWin.payload, updatedAt: now };
        }
      }
    }

    // Incremental sliding-window advance + re-finalization without rescanning interior buckets:
    if (
      winSpec.ms === null ||
      (cachedWin.cutoff !== null && cutoff! - cachedWin.cutoff <= 6 * SPEND_HOUR_MS)
    ) {
      if (winSpec.ms !== null && cutoff! > cachedWin.minIncludedTurnAt) {
        const prevCutoff = cachedWin.cutoff!;
        const startH = Math.max(idx.minHourId, spendHourId(prevCutoff));
        const endH = Math.min(idx.maxHourId, spendHourId(cutoff!));
        let nextMinAt = Number.POSITIVE_INFINITY;
        const scratch = createScratchTurn();
        for (let h = startH; h <= endH; h += 1) {
          const hb = idx.hourBuckets.get(h);
          if (!hb) continue;
          let cur = hb.head;
          while (cur !== -1) {
            const nextIdx = idx.turns.getNextInHour(cur);
            if (idx.turns.readInto(cur, scratch)) {
              if (scratch.createdAt >= prevCutoff && scratch.createdAt < cutoff!) {
                unfoldTurnFromWindowAccum(cachedWin.accum, cachedWin.byActorRuns, scratch);
              } else if (scratch.createdAt >= cutoff! && scratch.createdAt < nextMinAt) {
                nextMinAt = scratch.createdAt;
              }
            }
            cur = nextIdx;
          }
        }
        if (nextMinAt === Number.POSITIVE_INFINITY) {
          for (const [h, hb] of idx.hourBuckets) {
            if (h > endH && hb.minTurnAt < nextMinAt) {
              nextMinAt = hb.minTurnAt;
            }
          }
        }
        cachedWin.minIncludedTurnAt = nextMinAt;
        if (cachedWin.accum.latestMsgCreatedAt < cutoff!) {
          cachedWin.accum.latestMsgCreatedAt = 0;
        }
      }
      cachedWin.asOf = now;
      cachedWin.cutoff = cutoff;
      cachedWin.dayStart = dayStart;
      cachedWin.accum.asOf = now;
      cachedWin.accum.dayStart = dayStart;
      cachedWin.accum.subscriptionToday = computeSubscriptionTodayFromIndex(idx, now, dayStart);
      if (idx.minFutureSubLookupMaxAt <= now) {
        cachedWin.minFutureSubAt = Number.POSITIVE_INFINITY;
      }
      const latestUpdatedAt = Math.max(
        idx.actorsCtx.latestUpdatedAt,
        Number(idx.maxMsgAt ?? 0),
        cachedWin.accum.latestMsgCreatedAt,
      );
      const payload = finalizeMonitorSpend(idx.actorsCtx, cachedWin.accum, winSpec, now, now, latestUpdatedAt);
      cachedWin.latestUpdatedAt = latestUpdatedAt;
      cachedWin.days =
        winSpec.ms !== null
          ? winSpec.days
          : Number.isFinite(cachedWin.earliestAt)
            ? Math.max(1, Math.ceil((now - cachedWin.earliestAt) / SPEND_DAY_MS))
            : 1;
      cachedWin.dirty = false;
      cachedWin.payload = payload;
      return payload;
    }
  }
  return computeWindowFromSpendIndex(idx, idx.actorsCtx, winSpec, now, true);
}
