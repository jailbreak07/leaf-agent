import { isCanonicalCliFamily, isLoopbackBaseUrl, parseCanonicalCliDriverName, parseCliPrefixFromModel } from '../../../platform/src/index.ts';
import { localModels } from '@leaf/platform/provider-descriptors';
import type { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import {
  budgetDay,
  classifyActorRole,
  deletedReplySpendPrefix,
  type ProviderSpendAccountingRow,
  DEFAULT_SENTINEL_BUDGET_CENTS,
  estimateEquivalentCostCents,
  extractPromptTokensFromTuple,
  getMonitorSpendQueries,
  isSentinelBudgetCents,
  MONITOR_SPEND_MSG_ALL_ROWID_CHUNK_SQL,
  MONITOR_SPEND_MSG_ALL_SQL,
  MONITOR_SPEND_MSG_WINDOW_CHUNK_SQL,
  MONITOR_SPEND_MSG_WINDOW_SQL,
  normalizeAttributedIssueId,
  parseExtractedJsonTuple,
  readSpendFreshnessWatermark,
  type SpendFreshnessWatermark,
  readDbVersionSnapshot,
  type DbVersionSnapshot,
  type MonitorSpendReadOnlyQueries,
  type SpendActorBaseRow,
  type SpendMessageRow,
  type SpendWatermarkPart,
  type TurnTelemetryRole,
} from '../../../store/src/index.ts';
import type { GatewayRoStore } from '../ro-store.ts';

export {
  MONITOR_SPEND_MSG_ALL_ROWID_CHUNK_SQL,
  MONITOR_SPEND_MSG_ALL_SQL,
  MONITOR_SPEND_MSG_WINDOW_CHUNK_SQL,
  MONITOR_SPEND_MSG_WINDOW_SQL,
};

export interface SpendWindowSpec {
  id: '24h' | '7d' | '30d' | 'all';
  ms: number | null;
  days: number;
}

export const DEFAULT_SPEND_WINDOW: SpendWindowSpec = { id: '24h', ms: 86_400_000, days: 1 };
export const SPEND_WINDOWS: ReadonlyMap<string, SpendWindowSpec> = new Map([
  ['24h', DEFAULT_SPEND_WINDOW],
  ['7d', { id: '7d', ms: 7 * 86_400_000, days: 7 }],
  ['30d', { id: '30d', ms: 30 * 86_400_000, days: 30 }],
  ['all', { id: 'all', ms: null, days: 1 }],
]);

interface SpendActorRow {
  id: string; kind: string; name: string; project_id: string | null; status: string;
  model: string | null; budget_cents: number; spent_cents: number; updated_at: number;
  issue_id: string | null;
}

export type SpendBillingMode = 'billed' | 'subscription_estimated' | 'local_free' | 'mixed';
type SpendRowKind = 'billed' | 'subscription_estimated' | 'local_free';

// Historical spend rows used the model prefix for both engine and model.
// The generic "local" prefix is only valid before a slash in a model name.
const LOCAL_ENGINES = new Set<string>(localModels.flatMap(row => row.aliasesByInput.modelPrefix));
const LOCAL_MODEL_PREFIXES = [...LOCAL_ENGINES, 'local'].map(id => id + '/');
const SPEND_MESSAGE_KINDS: readonly ('assistant' | 'delegate')[] = ['assistant', 'delegate'];
const SPEND_CHUNK_LIMIT = 1_000;
const SPEND_EVENT_LOOP_BUDGET_MS = 8;
// Explicitly restored rows can have zero or negative rowids. All page
// cursors are exclusive, so start strictly below every integer.
const BEFORE_FIRST_ROWID = Number.NEGATIVE_INFINITY;
const SPEND_UTC8_OFFSET_MS = 8 * 3_600_000;
const SPEND_HOUR_MS = 3_600_000;
const SPEND_DAY_MS = 86_400_000;
const SPEND_HOURS_PER_DAY = 24;
const SPEND_DAYS_PER_WEEK = 7;
const SPEND_HOURS_PER_WEEK = SPEND_HOURS_PER_DAY * SPEND_DAYS_PER_WEEK;

interface AttributionAcc {
  billedCostCents: number;
  billedTurnCount: number;
  subscriptionEstimatedCents: number;
  subscriptionTurnCount: number;
  localFreeTurnCount: number;
  localFreeInputTokens: number;
  localFreeOutputTokens: number;
  pricingUnknownTurnCount: number;
  estimatedEquivalentCents: number;
  turnCount: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export interface AttributionBucketSummary {
  billedCostCents: number;
  subscriptionEstimatedCents: number;
  estimatedEquivalentCents: number;
  estimatedCostCents: number;
  billingMode: SpendBillingMode;
  billedTurnCount: number;
  subscriptionTurnCount: number;
  localFreeTurnCount: number;
  localFreeInputTokens: number;
  localFreeOutputTokens: number;
  pricingUnknownTurnCount?: number;
  turnCount: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  weightedCacheHitRate: number;
}

interface SpendMessageAccumState {
  asOf: number;
  dayStart: number;
  subscriptionToday: { estimatedCents: number; inputTokens: number; outputTokens: number };
  subscriptionInputTokens: number;
  subscriptionOutputTokens: number;
  totalSpentCents: number;
  earliestAt: number;
  latestMsgCreatedAt: number;
  windowPromptTokens: number;
  windowCacheReadTokens: number;
  byActorBilled: Map<string, number>;
  byModelBilled: Map<string, { spentCents: number; runs: number }>;
  attrTotal: AttributionAcc;
  attrByActor: Map<string, AttributionAcc>;
  inheritedIssueByActor: Map<string, AttributionAcc>;
  attrByIssue: Map<string, AttributionAcc>;
  attrByModel: Map<string, AttributionAcc>;
}

interface ParsedSpendTurn {
  createdAt: number;
  ignored: boolean;
  actorId: string;
  modelKey: string;
  // Only missing metadata inherits the current actor binding.
  issueId: string | null | undefined;
  rowKind: SpendRowKind;
  costCents: number;
  subEstCents: number;
  promptTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  pricingUnknown: boolean;
}

const SPEND_TURN_SLAB_SHIFT = 11;
const SPEND_TURN_SLAB_SIZE = 1 << SPEND_TURN_SLAB_SHIFT;
const SPEND_TURN_SLAB_MASK = SPEND_TURN_SLAB_SIZE - 1;
const SPEND_TURN_FLAG_IGNORED = 1 << 0;
const SPEND_TURN_FLAG_KIND_SHIFT = 1;
const SPEND_TURN_FLAG_KIND_MASK = 0b11 << SPEND_TURN_FLAG_KIND_SHIFT;
const SPEND_TURN_FLAG_PRICING_UNKNOWN = 1 << 3;
const SPEND_TURN_FLAG_DELETED = 1 << 4;
const SPEND_TURN_FLAG_OVERFLOW_TOKENS = 1 << 5;
const MAX_FROZEN_MODELS_CACHE = 4096;

interface SpendTurnSlab {
  readonly createdAt: Float64Array;
  readonly cents: Float64Array;
  readonly actorId: Uint32Array;
  readonly modelId: Uint32Array;
  readonly issueId: Int32Array;
  readonly promptTokens: Uint32Array;
  readonly uncachedInputTokens: Uint32Array;
  readonly cacheReadTokens: Uint32Array;
  readonly cacheWriteTokens: Uint32Array;
  readonly outputTokens: Uint32Array;
  readonly nextInHour: Int32Array;
  readonly flags: Uint8Array;
}

class SpendTurnTable {
  private readonly slabs: SpendTurnSlab[] = [];
  private readonly stringToId = new Map<string, number>();
  private readonly idToString: string[] = [];
  private readonly overflowTokens = new Map<number, readonly [number, number, number, number, number]>();
  private count = 0;

  private intern(value: string): number {
    const existing = this.stringToId.get(value);
    if (existing !== undefined) return existing;
    const id = this.idToString.length;
    this.idToString.push(value);
    this.stringToId.set(value, id);
    return id;
  }

  private static fitsUint32(n: number): boolean {
    return Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
  }

  append(t: ParsedSpendTurn): number {
    const index = this.count;
    this.count = index + 1;
    const slabIdx = index >>> SPEND_TURN_SLAB_SHIFT;
    const offset = index & SPEND_TURN_SLAB_MASK;
    let slab = this.slabs[slabIdx];
    if (!slab) {
      slab = {
        createdAt: new Float64Array(SPEND_TURN_SLAB_SIZE),
        cents: new Float64Array(SPEND_TURN_SLAB_SIZE),
        actorId: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        modelId: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        issueId: new Int32Array(SPEND_TURN_SLAB_SIZE),
        promptTokens: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        uncachedInputTokens: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        cacheReadTokens: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        cacheWriteTokens: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        outputTokens: new Uint32Array(SPEND_TURN_SLAB_SIZE),
        nextInHour: new Int32Array(SPEND_TURN_SLAB_SIZE),
        flags: new Uint8Array(SPEND_TURN_SLAB_SIZE),
      };
      this.slabs.push(slab);
    }

    slab.createdAt[offset] = t.createdAt;
    slab.cents[offset] = t.rowKind === 'subscription_estimated' ? t.subEstCents : t.costCents;
    slab.actorId[offset] = this.intern(t.actorId);
    slab.modelId[offset] = this.intern(t.modelKey);
    slab.issueId[offset] =
      t.issueId === undefined ? -1 : t.issueId === null ? 0 : this.intern(t.issueId) + 1;
    slab.nextInHour[offset] = -1;

    let flags = 0;
    if (t.ignored) flags |= SPEND_TURN_FLAG_IGNORED;
    if (t.rowKind === 'subscription_estimated') flags |= 1 << SPEND_TURN_FLAG_KIND_SHIFT;
    else if (t.rowKind === 'local_free') flags |= 2 << SPEND_TURN_FLAG_KIND_SHIFT;
    if (t.pricingUnknown) flags |= SPEND_TURN_FLAG_PRICING_UNKNOWN;

    if (
      SpendTurnTable.fitsUint32(t.promptTokens) &&
      SpendTurnTable.fitsUint32(t.uncachedInputTokens) &&
      SpendTurnTable.fitsUint32(t.cacheReadTokens) &&
      SpendTurnTable.fitsUint32(t.cacheWriteTokens) &&
      SpendTurnTable.fitsUint32(t.outputTokens)
    ) {
      slab.promptTokens[offset] = t.promptTokens;
      slab.uncachedInputTokens[offset] = t.uncachedInputTokens;
      slab.cacheReadTokens[offset] = t.cacheReadTokens;
      slab.cacheWriteTokens[offset] = t.cacheWriteTokens;
      slab.outputTokens[offset] = t.outputTokens;
    } else {
      flags |= SPEND_TURN_FLAG_OVERFLOW_TOKENS;
      this.overflowTokens.set(index, [
        t.promptTokens,
        t.uncachedInputTokens,
        t.cacheReadTokens,
        t.cacheWriteTokens,
        t.outputTokens,
      ]);
    }
    slab.flags[offset] = flags;
    return index;
  }

  setNextInHour(index: number, nextIndex: number): void {
    this.slabs[index >>> SPEND_TURN_SLAB_SHIFT]!.nextInHour[index & SPEND_TURN_SLAB_MASK] = nextIndex;
  }

  getNextInHour(index: number): number {
    return this.slabs[index >>> SPEND_TURN_SLAB_SHIFT]!.nextInHour[index & SPEND_TURN_SLAB_MASK]!;
  }

  markDeleted(index: number): void {
    const slab = this.slabs[index >>> SPEND_TURN_SLAB_SHIFT];
    if (!slab) return;
    slab.flags[index & SPEND_TURN_SLAB_MASK] |= SPEND_TURN_FLAG_DELETED;
    this.overflowTokens.delete(index);
  }

  isDeleted(index: number): boolean {
    const slab = this.slabs[index >>> SPEND_TURN_SLAB_SHIFT];
    if (!slab) return true;
    return (slab.flags[index & SPEND_TURN_SLAB_MASK]! & SPEND_TURN_FLAG_DELETED) !== 0;
  }

  readInto(index: number, out: ParsedSpendTurn): boolean {
    const slab = this.slabs[index >>> SPEND_TURN_SLAB_SHIFT]!;
    const offset = index & SPEND_TURN_SLAB_MASK;
    const flags = slab.flags[offset]!;
    if ((flags & SPEND_TURN_FLAG_DELETED) !== 0) return false;

    const kindBits = (flags & SPEND_TURN_FLAG_KIND_MASK) >>> SPEND_TURN_FLAG_KIND_SHIFT;
    const rowKind: SpendRowKind =
      kindBits === 1 ? 'subscription_estimated' : kindBits === 2 ? 'local_free' : 'billed';
    const cents = slab.cents[offset]!;
    const rawIssue = slab.issueId[offset]!;

    out.createdAt = slab.createdAt[offset]!;
    out.ignored = (flags & SPEND_TURN_FLAG_IGNORED) !== 0;
    out.actorId = this.idToString[slab.actorId[offset]!]!;
    out.modelKey = this.idToString[slab.modelId[offset]!]!;
    out.issueId = rawIssue < 0 ? undefined : rawIssue === 0 ? null : this.idToString[rawIssue - 1]!;
    out.rowKind = rowKind;
    out.costCents = rowKind === 'subscription_estimated' ? 0 : cents;
    out.subEstCents = rowKind === 'subscription_estimated' ? cents : 0;
    out.pricingUnknown = (flags & SPEND_TURN_FLAG_PRICING_UNKNOWN) !== 0;

    if ((flags & SPEND_TURN_FLAG_OVERFLOW_TOKENS) !== 0) {
      const ov = this.overflowTokens.get(index)!;
      out.promptTokens = ov[0];
      out.uncachedInputTokens = ov[1];
      out.cacheReadTokens = ov[2];
      out.cacheWriteTokens = ov[3];
      out.outputTokens = ov[4];
    } else {
      out.promptTokens = slab.promptTokens[offset]!;
      out.uncachedInputTokens = slab.uncachedInputTokens[offset]!;
      out.cacheReadTokens = slab.cacheReadTokens[offset]!;
      out.cacheWriteTokens = slab.cacheWriteTokens[offset]!;
      out.outputTokens = slab.outputTokens[offset]!;
    }
    return true;
  }
}

function createScratchTurn(): ParsedSpendTurn {
  return {
    createdAt: 0,
    ignored: false,
    actorId: '',
    modelKey: 'unknown',
    issueId: undefined,
    rowKind: 'billed',
    costCents: 0,
    subEstCents: 0,
    promptTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    pricingUnknown: false,
  };
}

interface SpendHourBucket {
  head: number;
  tail: number;
  count: number;
  minTurnAt: number;
  maxTurnAt: number;
  hasSubscriptionTurns: boolean;
  subscriptionEstimatedCents: number;
  subscriptionInputTokens: number;
  subscriptionOutputTokens: number;
}

interface CachedWindowResult {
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
  payload: ReturnType<typeof finalizeMonitorSpend>;
}

interface SpendActorsCacheEntry {
  dv: number;
  sv: number;
  tc: number;
  apiWm: SpendWatermarkPart;
  tombstoneWm: SpendWatermarkPart;
  remainderByActor: Map<string, number>;
  ctx: PreparedActorsContext;
}

interface IndexedProviderCharge {
  row: SpendMessageRow & ProviderSpendAccountingRow;
  turnIndex: number;
  hourId: number;
  prefix: string;
}

interface SpendIndexCacheEntry {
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

interface SpendFreshnessCacheEntry {
  dv: number;
  tc: number;
  token: string;
}

interface SpendCache {
  actors?: SpendActorsCacheEntry;
  index?: SpendIndexCacheEntry;
}

const INACTIVE_ACTOR_STATUSES = new Set(['exited', 'closed', 'killed']);
const spendCache = new WeakMap<DatabaseSync, SpendCache>();
const spendFreshnessCache = new WeakMap<DatabaseSync, SpendFreshnessCacheEntry>();
// Queue HTTP reads so concurrent windows can reuse each completed scan.
const spendBuildLocks = new WeakMap<DatabaseSync, Promise<void>>();

export function clearMonitorSpendCache(db: DatabaseSync): void {
  spendCache.delete(db);
  spendFreshnessCache.delete(db);
}
const sumCents = (a: number, b: number) => Math.round((a + b) * 1e6) / 1e6;
const centsToUsd = (cents: number) => Math.round(cents * 1e6) / 1e8;
const roundUsd = (v: number) => Math.round(v * 100) / 100;
const roundPct = (v: number) => Math.round(v * 10) / 10;
const round4 = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000;
const compareId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const yieldEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const createAcc = (): AttributionAcc => ({
  billedCostCents: 0,
  billedTurnCount: 0,
  subscriptionEstimatedCents: 0,
  subscriptionTurnCount: 0,
  localFreeTurnCount: 0,
  localFreeInputTokens: 0,
  localFreeOutputTokens: 0,
  pricingUnknownTurnCount: 0,
  estimatedEquivalentCents: 0,
  turnCount: 0,
  inputTokens: 0,
  uncachedInputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
});

const createMessageAccumState = (now: number): SpendMessageAccumState => ({
  asOf: now,
  dayStart: budgetDay(now),
  subscriptionToday: { estimatedCents: 0, inputTokens: 0, outputTokens: 0 },
  subscriptionInputTokens: 0,
  subscriptionOutputTokens: 0,
  totalSpentCents: 0,
  earliestAt: Number.POSITIVE_INFINITY,
  latestMsgCreatedAt: 0,
  windowPromptTokens: 0,
  windowCacheReadTokens: 0,
  byActorBilled: new Map<string, number>(),
  byModelBilled: new Map<string, { spentCents: number; runs: number }>(),
  attrTotal: createAcc(),
  attrByActor: new Map(),
  inheritedIssueByActor: new Map(),
  attrByIssue: new Map<string, AttributionAcc>(),
  attrByModel: new Map<string, AttributionAcc>(),
});

function addToAcc(
  acc: AttributionAcc,
  rowKind: SpendRowKind,
  costCents: number,
  subEstCents: number,
  promptTokens: number,
  uncachedInputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  outputTokens: number,
  pricingUnknown = false,
): void {
  if (rowKind === 'local_free') {
    acc.localFreeTurnCount += 1;
    acc.localFreeInputTokens += promptTokens;
    acc.localFreeOutputTokens += outputTokens;
  } else if (rowKind === 'subscription_estimated') {
    acc.subscriptionTurnCount += 1;
    acc.subscriptionEstimatedCents = sumCents(acc.subscriptionEstimatedCents, subEstCents);
    acc.estimatedEquivalentCents = sumCents(acc.estimatedEquivalentCents, subEstCents);
  } else {
    acc.billedTurnCount += 1;
    acc.billedCostCents = sumCents(acc.billedCostCents, costCents);
    acc.estimatedEquivalentCents = sumCents(acc.estimatedEquivalentCents, costCents);
    if (pricingUnknown) acc.pricingUnknownTurnCount += 1;
  }
  acc.turnCount += 1;
  acc.inputTokens += promptTokens;
  acc.uncachedInputTokens += uncachedInputTokens;
  acc.cacheReadTokens += cacheReadTokens;
  acc.cacheWriteTokens += cacheWriteTokens;
  acc.outputTokens += outputTokens;
}

function finalizeAcc(acc: AttributionAcc): AttributionBucketSummary {
  const hasBilled = acc.billedCostCents > 0 || acc.billedTurnCount > 0;
  const hasSub = acc.subscriptionEstimatedCents > 0 || acc.subscriptionTurnCount > 0;
  const hasLocalFree = acc.localFreeTurnCount > 0;
  const activeModes = (hasBilled ? 1 : 0) + (hasSub ? 1 : 0) + (hasLocalFree ? 1 : 0);
  const billingMode: SpendBillingMode =
    activeModes > 1
      ? 'mixed'
      : hasLocalFree
        ? 'local_free'
        : hasSub
          ? 'subscription_estimated'
          : 'billed';
  return {
    billedCostCents: acc.billedCostCents,
    subscriptionEstimatedCents: acc.subscriptionEstimatedCents,
    estimatedEquivalentCents: acc.estimatedEquivalentCents,
    estimatedCostCents: acc.estimatedEquivalentCents,
    billingMode,
    billedTurnCount: acc.billedTurnCount,
    subscriptionTurnCount: acc.subscriptionTurnCount,
    localFreeTurnCount: acc.localFreeTurnCount,
    localFreeInputTokens: acc.localFreeInputTokens,
    localFreeOutputTokens: acc.localFreeOutputTokens,
    ...(acc.pricingUnknownTurnCount > 0 ? { pricingUnknownTurnCount: acc.pricingUnknownTurnCount } : {}),
    turnCount: acc.turnCount,
    inputTokens: acc.inputTokens,
    uncachedInputTokens: acc.uncachedInputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    outputTokens: acc.outputTokens,
    weightedCacheHitRate: acc.inputTokens > 0 ? round4(acc.cacheReadTokens / acc.inputTokens) : 0,
  };
}

function sortAttributionDesc<T extends AttributionBucketSummary>(
  a: T,
  b: T,
  keyA: string,
  keyB: string,
): number {
  const totalA = a.inputTokens + a.outputTokens;
  const totalB = b.inputTokens + b.outputTokens;
  return (
    b.estimatedEquivalentCents - a.estimatedEquivalentCents ||
    totalB - totalA ||
    b.billedCostCents - a.billedCostCents ||
    compareId(keyA, keyB)
  );
}

function sameSpendWatermarkPart(a: SpendWatermarkPart, b: SpendWatermarkPart): boolean {
  return a.last === b.last && a.revision === b.revision;
}

function canExtendSpendIndex(prev: SpendWatermarkPart, next: SpendWatermarkPart): boolean {
  return prev.revision === next.revision && (prev.last ?? BEFORE_FIRST_ROWID) <= (next.last ?? BEFORE_FIRST_ROWID);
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

interface PreparedActorsContext {
  rows: SpendActorRow[];
  actorById: Map<string, SpendActorRow>;
  tombstones: TombstoneSummary;
  projectLabels: Map<string, string>;
  ledgerByProject: Map<string, {
    spentCents: number; ownerBudget: number; maxFiniteBudget: number; maxBudget: number;
    hasOwner: boolean; activeOwner: boolean; activeActor: boolean; provider?: string;
  }>;
  latestUpdatedAt: number;
  lifetimeSpentCents: number;
}

interface TombstoneSummary {
  projectByActor: Map<string, string>;
  spentByProject: Map<string, number>;
}

function buildPreparedActorsContext(
  baseRows: SpendActorBaseRow[],
  remainderByActor: Map<string, number>,
  tombstones: TombstoneSummary,
): PreparedActorsContext {
  const rows: SpendActorRow[] = new Array(baseRows.length);
  const actorById = new Map<string, SpendActorRow>();
  let latestUpdatedAt = 0;
  let lifetimeSpentCents = 0;
  const projectLabels = new Map<string, string>();
  const ledgerByProject = new Map<string, {
    spentCents: number; ownerBudget: number; maxFiniteBudget: number; maxBudget: number;
    hasOwner: boolean; activeOwner: boolean; activeActor: boolean; provider?: string;
  }>();

  for (let i = 0; i < baseRows.length; i += 1) {
    const raw = baseRows[i]!;
    const rem = remainderByActor.get(raw.id) ?? 0;
    const computedSpent = Number(raw.base_spent_cents ?? 0) + rem / 1_000_000;
    const a: SpendActorRow = {
      id: raw.id,
      kind: raw.kind,
      name: raw.name,
      project_id: raw.project_id,
      status: raw.status,
      model: raw.model,
      budget_cents: raw.budget_cents,
      spent_cents: computedSpent,
      updated_at: raw.updated_at,
      issue_id: raw.issue_id,
    };
    rows[i] = a;
    actorById.set(a.id, a);
    const u = Number(a.updated_at ?? 0);
    if (u > latestUpdatedAt) latestUpdatedAt = u;

    const isRoot = a.kind === 'root';
    const isOwner = isRoot || (Boolean(a.project_id) && a.id === a.project_id);
    const isActive = !INACTIVE_ACTOR_STATUSES.has(a.status);
    if (isRoot) projectLabels.set('root', a.name || 'Master');
    else if (isOwner) projectLabels.set(a.id, a.name || a.id);

    const spentCents = Math.max(0, Number(a.spent_cents ?? 0));
    lifetimeSpentCents = sumCents(lifetimeSpentCents, spentCents);
    const budgetCents = Number(a.budget_cents ?? -1);
    const key = isRoot ? 'root' : (a.project_id ?? 'root');
    let ledger = ledgerByProject.get(key);
    if (!ledger) {
      ledger = { spentCents: 0, ownerBudget: 0, maxFiniteBudget: 0, maxBudget: 0, hasOwner: false, activeOwner: false, activeActor: false };
      ledgerByProject.set(key, ledger);
    }
    ledger.spentCents = sumCents(ledger.spentCents, spentCents);
    if (isOwner) {
      ledger.hasOwner = true;
      if (isActive) ledger.activeOwner = true;
      if (budgetCents > ledger.ownerBudget) ledger.ownerBudget = budgetCents;
      if (!ledger.provider && typeof a.model === 'string') {
        const s = a.model.trim();
        const slash = s.indexOf('/');
        if (slash > 0) ledger.provider = s.slice(0, slash);
      }
    } else if (isActive) {
      ledger.activeActor = true;
    }
    if (!isSentinelBudgetCents(budgetCents) && budgetCents > ledger.maxFiniteBudget) ledger.maxFiniteBudget = budgetCents;
    if (budgetCents > ledger.maxBudget) ledger.maxBudget = budgetCents;
  }

  // Deleted workers contribute to lifetime spend, never to live budget pools.
  for (const [projectKey, spentCents] of tombstones.spentByProject) {
    lifetimeSpentCents = sumCents(lifetimeSpentCents, spentCents);
    let ledger = ledgerByProject.get(projectKey);
    if (!ledger) {
      ledger = { spentCents: 0, ownerBudget: 0, maxFiniteBudget: 0, maxBudget: 0, hasOwner: false, activeOwner: false, activeActor: false };
      ledgerByProject.set(projectKey, ledger);
    }
    ledger.spentCents = sumCents(ledger.spentCents, spentCents);
  }

  return {
    rows,
    actorById,
    tombstones,
    projectLabels,
    ledgerByProject,
    latestUpdatedAt,
    lifetimeSpentCents: Math.round(lifetimeSpentCents),
  };
}

// The lifetime ledger cannot use the requested window as a cutoff. Page to
// the captured rowid once, then reuse the project totals and attribution map.
function* loadTombstoneSummary(queries: MonitorSpendReadOnlyQueries, last: number | null) {
  const projectByActor = new Map<string, string>();
  const spentByProject = new Map<string, number>();
  let cursor = BEFORE_FIRST_ROWID;
  while (queries.hasTombstones && last !== null && cursor < last) {
    const rows = queries.readTombstonesChunk(cursor, last, SPEND_CHUNK_LIMIT);
    for (const t of rows) {
      const project = t.project_id ?? 'root';
      projectByActor.set(t.actor_id, project);
      // GC retains the rounded debit and the last api_spend remainder.
      // Restore the fraction before summing workers within a project.
      const spent = Math.max(0, t.spent_cents + (t.latest_remainder ?? 0) / 1_000_000);
      spentByProject.set(project, sumCents(spentByProject.get(project) ?? 0, spent));
    }
    if (rows.length < SPEND_CHUNK_LIMIT) break;
    cursor = rows.at(-1)!.rowid;
    yield;
  }
  return { projectByActor, spentByProject };
}

function* loadSpendActors(
  queries: MonitorSpendReadOnlyQueries,
  ver: DbVersionSnapshot,
  apiWm: SpendWatermarkPart,
  tombstoneWm: SpendWatermarkPart,
  prev: SpendActorsCacheEntry | undefined,
) {
  if (
    prev &&
    prev.dv === ver.dataVersion &&
    prev.sv === ver.schemaVersion &&
    prev.tc === ver.totalChanges &&
    sameSpendWatermarkPart(prev.tombstoneWm, tombstoneWm)
  ) {
    return prev;
  }

  const apiPureAppend = prev && prev.apiWm.last !== null && apiWm.last !== null &&
    canExtendSpendIndex(prev.apiWm, apiWm) &&
    apiWm.last > prev.apiWm.last &&
    apiWm.last - prev.apiWm.last <= 5_000;
  let baseRows: SpendActorBaseRow[];
  let remainderByActor: Map<string, number>;
  let tombstones: TombstoneSummary | undefined;
  if (prev && prev.sv === ver.schemaVersion && (sameSpendWatermarkPart(prev.apiWm, apiWm) || apiPureAppend)) {
    if (sameSpendWatermarkPart(prev.tombstoneWm, tombstoneWm)) tombstones = prev.ctx.tombstones;
    remainderByActor = apiPureAppend ? new Map(prev.remainderByActor) : prev.remainderByActor;
    if (apiPureAppend && queries.hasApiRemainderDelta) {
      const deltaRows = queries.readApiRemainderDelta(prev.apiWm.last!, apiWm.last!);
      for (const r of deltaRows) {
        if (tombstones?.projectByActor.has(r.actor_id)) tombstones = undefined;
        const rem = Number(r.remainder ?? 0);
        if (rem !== 0) remainderByActor.set(r.actor_id, rem);
        else remainderByActor.delete(r.actor_id);
      }
    }
    baseRows = queries.readActorsBase();
  } else {
    baseRows = queries.readActorsWithRemainder();
    remainderByActor = new Map<string, number>();
    for (const r of baseRows) {
      const rem = Number(r.latest_remainder ?? 0);
      if (rem !== 0) remainderByActor.set(r.id, rem);
    }
  }
  if (!tombstones) tombstones = yield* loadTombstoneSummary(queries, tombstoneWm.last);
  const ctx = buildPreparedActorsContext(baseRows, remainderByActor, tombstones);
  return {
    dv: ver.dataVersion,
    sv: ver.schemaVersion,
    tc: ver.totalChanges,
    apiWm,
    tombstoneWm,
    remainderByActor,
    ctx,
  };
}

function parseSpendMessageRow(
  m: SpendMessageRow,
  frozenModel: (prefix: string) => string,
): ParsedSpendTurn {
  const createdAt = Number(m.created_at ?? 0);
  const tuple = parseExtractedJsonTuple(m.ext);
  const parsed = extractPromptTokensFromTuple(tuple);
  const costCents = Math.max(0, Number(m.cost_cents ?? 0));
  const hasTokens =
    parsed.promptTokens > 0 ||
    parsed.cacheReadTokens > 0 ||
    parsed.cacheWriteTokens > 0 ||
    parsed.outputTokens > 0;
  const rawSubEst =
    typeof tuple?.[17] === 'number' && Number.isFinite(tuple[17]) && tuple[17] >= 0
      ? tuple[17]
      : null;
  if (costCents <= 0 && !hasTokens && !rawSubEst) {
    return {
      createdAt,
      ignored: true,
      actorId: m.actor_id,
      modelKey: 'unknown',
      issueId: null,
      rowKind: 'billed',
      costCents: 0,
      subEstCents: 0,
      promptTokens: parsed.promptTokens,
      uncachedInputTokens: 0,
      cacheReadTokens: parsed.cacheReadTokens,
      cacheWriteTokens: 0,
      outputTokens: 0,
      pricingUnknown: false,
    };
  }

  const rawMetaModel = tuple?.[15] ?? tuple?.[20];
  const metaModel = typeof rawMetaModel === 'string' && rawMetaModel.trim() ? rawMetaModel.trim() : null;
  let modelKey = metaModel || (typeof tuple?.[21] === 'string' && frozenModel(tuple[21])) || 'unknown';
  const issueId = tuple?.[14] == null ? undefined : normalizeAttributedIssueId(tuple[14]);
  const rawBillingMode = typeof tuple?.[16] === 'string' ? tuple[16].trim().toLowerCase() : null;
  const rawLocalFree = tuple?.[18] === true || tuple?.[18] === 1 || tuple?.[18] === 'true';
  const rawBaseUrl = tuple?.[19];
  const rawPricingUnknown = tuple?.[22] === true || tuple?.[22] === 1 || tuple?.[22] === 'true';
  const rawEngine = typeof tuple?.[13] === 'string' ? tuple[13].trim().toLowerCase() : '';
  // Older runners persisted the unset-model placeholder even after a real
  // CLI turn. Require matching execution evidence before repairing attribution.
  if (metaModel === 'mock/leaf-agent' && typeof tuple?.[23] === 'string') {
    const cli = parseCanonicalCliDriverName(tuple[23]);
    if (isCanonicalCliFamily(cli) && rawEngine === `pool:${cli}`) modelKey = cli;
  } else if (metaModel) {
    const parsedDefault = parseCliPrefixFromModel(metaModel);
    if (
      parsedDefault &&
      !parsedDefault.strippedModel &&
      (rawEngine === `pool:${parsedDefault.cli}` || rawEngine === `delegate:${parsedDefault.cli}`)
    ) {
      modelKey = parsedDefault.cli;
    }
  }
  const modelLower = modelKey.trim().toLowerCase();
  const isMock = rawEngine === 'mock' || modelLower === 'mock' || modelLower.startsWith('mock/');
  const isLocalFree =
    costCents === 0 &&
    (rawBillingMode === 'local_free' ||
      rawLocalFree ||
      isLoopbackBaseUrl(rawBaseUrl) ||
      LOCAL_MODEL_PREFIXES.some(prefix => modelLower.startsWith(prefix)) ||
      LOCAL_ENGINES.has(rawEngine));

  let rowKind: SpendRowKind;
  let subEstCents = 0;
  if (isLocalFree) {
    rowKind = 'local_free';
  } else if (costCents > 0 || rawBillingMode === 'billed') {
    rowKind = 'billed';
  } else if (!isMock && (hasTokens || rawSubEst)) {
    rowKind = 'subscription_estimated';
    subEstCents =
      (rawSubEst !== null && (rawSubEst > 0 || !hasTokens))
        ? rawSubEst
        : estimateEquivalentCostCents(modelKey, {
            uncachedInputTokens: parsed.uncachedInputTokens,
            cacheReadTokens: parsed.cacheReadTokens,
            cacheWriteTokens: parsed.cacheWriteTokens,
            outputTokens: parsed.outputTokens,
          });
  } else {
    rowKind = 'billed';
  }

  return {
    createdAt,
    ignored: false,
    actorId: m.actor_id,
    modelKey,
    issueId,
    rowKind,
    costCents,
    subEstCents,
    promptTokens: parsed.promptTokens,
    uncachedInputTokens: parsed.uncachedInputTokens,
    cacheReadTokens: parsed.cacheReadTokens,
    cacheWriteTokens: parsed.cacheWriteTokens,
    outputTokens: parsed.outputTokens,
    pricingUnknown: rawPricingUnknown,
  };
}

function spendHourId(ts: number): number {
  return Math.floor((ts + SPEND_UTC8_OFFSET_MS) / SPEND_HOUR_MS);
}

function spendHourStart(hourId: number): number {
  return hourId * SPEND_HOUR_MS - SPEND_UTC8_OFFSET_MS;
}

function mergeAttributionAcc(dst: AttributionAcc, src: AttributionAcc): void {
  if (src.turnCount === 0) return;
  dst.billedCostCents = sumCents(dst.billedCostCents, src.billedCostCents);
  dst.billedTurnCount += src.billedTurnCount;
  dst.subscriptionEstimatedCents = sumCents(dst.subscriptionEstimatedCents, src.subscriptionEstimatedCents);
  dst.subscriptionTurnCount += src.subscriptionTurnCount;
  dst.localFreeTurnCount += src.localFreeTurnCount;
  dst.localFreeInputTokens += src.localFreeInputTokens;
  dst.localFreeOutputTokens += src.localFreeOutputTokens;
  dst.pricingUnknownTurnCount += src.pricingUnknownTurnCount;
  dst.estimatedEquivalentCents = sumCents(dst.estimatedEquivalentCents, src.estimatedEquivalentCents);
  dst.turnCount += src.turnCount;
  dst.inputTokens += src.inputTokens;
  dst.uncachedInputTokens += src.uncachedInputTokens;
  dst.cacheReadTokens += src.cacheReadTokens;
  dst.cacheWriteTokens += src.cacheWriteTokens;
  dst.outputTokens += src.outputTokens;
}

function mergeAccMap(dst: Map<string, AttributionAcc>, src: Map<string, AttributionAcc>): void {
  for (const [k, v] of src) {
    let cur = dst.get(k);
    if (!cur) {
      cur = { ...v };
      dst.set(k, cur);
    } else {
      mergeAttributionAcc(cur, v);
    }
  }
}

function getAttribution(map: Map<string, AttributionAcc>, key: string): AttributionAcc {
  let acc = map.get(key);
  if (!acc) {
    acc = createAcc();
    map.set(key, acc);
  }
  return acc;
}

// Keep actor-dependent groupings out of the window accumulators.
// A reassignment then costs one projection per actor, even when a
// single actor owns every historical turn.
function updateTurnAttribution(
  dest: SpendMessageAccumState,
  t: ParsedSpendTurn,
  update: typeof subFromAcc,
): void {
  const apply = (acc: AttributionAcc) => update(
    acc, t.rowKind, t.costCents, t.subEstCents, t.promptTokens, t.uncachedInputTokens,
    t.cacheReadTokens, t.cacheWriteTokens, t.outputTokens, t.pricingUnknown,
  );
  const group = (map: Map<string, AttributionAcc>, key: string) => {
    const acc = getAttribution(map, key);
    apply(acc);
    if (acc.turnCount === 0) map.delete(key);
  };
  apply(dest.attrTotal);
  group(dest.attrByActor, t.actorId);
  group(dest.attrByModel, t.modelKey);
  if (t.issueId === undefined) group(dest.inheritedIssueByActor, t.actorId);
  else if (t.issueId) group(dest.attrByIssue, t.issueId);
}

function subFromAcc(
  acc: AttributionAcc,
  rowKind: SpendRowKind,
  costCents: number,
  subEstCents: number,
  promptTokens: number,
  uncachedInputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  outputTokens: number,
  pricingUnknown = false,
): void {
  if (rowKind === 'local_free') {
    acc.localFreeTurnCount -= 1;
    acc.localFreeInputTokens -= promptTokens;
    acc.localFreeOutputTokens -= outputTokens;
  } else if (rowKind === 'subscription_estimated') {
    acc.subscriptionTurnCount -= 1;
    acc.subscriptionEstimatedCents = sumCents(acc.subscriptionEstimatedCents, -subEstCents);
    acc.estimatedEquivalentCents = sumCents(acc.estimatedEquivalentCents, -subEstCents);
  } else {
    acc.billedTurnCount -= 1;
    acc.billedCostCents = sumCents(acc.billedCostCents, -costCents);
    acc.estimatedEquivalentCents = sumCents(acc.estimatedEquivalentCents, -costCents);
    if (pricingUnknown) acc.pricingUnknownTurnCount -= 1;
  }
  acc.turnCount -= 1;
  acc.inputTokens -= promptTokens;
  acc.uncachedInputTokens -= uncachedInputTokens;
  acc.cacheReadTokens -= cacheReadTokens;
  acc.cacheWriteTokens -= cacheWriteTokens;
  acc.outputTokens -= outputTokens;
}

function foldTurnIntoWindowAccum(
  acc: SpendMessageAccumState,
  byActorRuns: Map<string, number>,
  t: ParsedSpendTurn,
): void {
  if (t.createdAt > acc.latestMsgCreatedAt) acc.latestMsgCreatedAt = t.createdAt;
  acc.windowPromptTokens += t.promptTokens;
  acc.windowCacheReadTokens += t.cacheReadTokens;
  if (t.ignored) return;
  if (t.createdAt > 0 && t.createdAt < acc.earliestAt) acc.earliestAt = t.createdAt;

  if (t.rowKind === 'subscription_estimated') {
    acc.subscriptionInputTokens += t.promptTokens;
    acc.subscriptionOutputTokens += t.outputTokens;
    if (t.createdAt >= acc.dayStart && t.createdAt <= acc.asOf) {
      acc.subscriptionToday.estimatedCents = sumCents(acc.subscriptionToday.estimatedCents, t.subEstCents);
      acc.subscriptionToday.inputTokens += t.promptTokens;
      acc.subscriptionToday.outputTokens += t.outputTokens;
    }
  }
  updateTurnAttribution(acc, t, addToAcc);
  if (t.costCents > 0) {
    acc.totalSpentCents = sumCents(acc.totalSpentCents, t.costCents);
    acc.byActorBilled.set(t.actorId, sumCents(acc.byActorBilled.get(t.actorId) ?? 0, t.costCents));
    byActorRuns.set(t.actorId, (byActorRuns.get(t.actorId) ?? 0) + 1);
    const mod = acc.byModelBilled.get(t.modelKey) ?? { spentCents: 0, runs: 0 };
    mod.spentCents = sumCents(mod.spentCents, t.costCents);
    mod.runs += 1;
    acc.byModelBilled.set(t.modelKey, mod);
  }
}

function unfoldTurnFromWindowAccum(
  acc: SpendMessageAccumState,
  byActorRuns: Map<string, number>,
  t: ParsedSpendTurn,
): void {
  acc.windowPromptTokens -= t.promptTokens;
  acc.windowCacheReadTokens -= t.cacheReadTokens;
  if (t.ignored) return;
  if (t.rowKind === 'subscription_estimated') {
    acc.subscriptionInputTokens -= t.promptTokens;
    acc.subscriptionOutputTokens -= t.outputTokens;
  }
  updateTurnAttribution(acc, t, subFromAcc);
  if (t.costCents > 0) {
    acc.totalSpentCents = sumCents(acc.totalSpentCents, -t.costCents);
    const remActorRuns = (byActorRuns.get(t.actorId) ?? 1) - 1;
    if (remActorRuns <= 0) {
      byActorRuns.delete(t.actorId);
      acc.byActorBilled.delete(t.actorId);
    } else {
      byActorRuns.set(t.actorId, remActorRuns);
      acc.byActorBilled.set(t.actorId, sumCents(acc.byActorBilled.get(t.actorId) ?? 0, -t.costCents));
    }
    const mod = acc.byModelBilled.get(t.modelKey);
    if (mod) {
      mod.runs -= 1;
      if (mod.runs <= 0) acc.byModelBilled.delete(t.modelKey);
      else mod.spentCents = sumCents(mod.spentCents, -t.costCents);
    }
  }
}

function createEmptySpendIndex(actors: PreparedActorsContext, watermark: SpendFreshnessWatermark): SpendIndexCacheEntry {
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
function trackProviderCharge(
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

function* reconcileProviderCharges(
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

function ingestSpendTurn(idx: SpendIndexCacheEntry, t: ParsedSpendTurn, isForwardDelta = false): number {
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

function computeWindowFromSpendIndex(
  idx: SpendIndexCacheEntry,
  actors: PreparedActorsContext,
  winSpec: SpendWindowSpec,
  now: number,
  cacheResult: boolean,
) {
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

function accumulateLegacyActorsFallback(
  actorsCtx: PreparedActorsContext,
  winSpec: SpendWindowSpec,
  now: number,
): { accum: SpendMessageAccumState; refNow: number } {
  const accum = createMessageAccumState(now);
  const refNow =
    winSpec.ms !== null && actorsCtx.latestUpdatedAt > 0 && now - actorsCtx.latestUpdatedAt > winSpec.ms
      ? actorsCtx.latestUpdatedAt
      : now;
  const cutoff = winSpec.ms !== null ? refNow - winSpec.ms : null;
  for (const a of actorsCtx.rows) {
    const spentCents = Math.max(0, Number(a.spent_cents ?? 0));
    const updatedAt = Number(a.updated_at ?? 0);
    if ((cutoff !== null && updatedAt < cutoff) || spentCents <= 0) continue;
    if (updatedAt > 0 && updatedAt < accum.earliestAt) accum.earliestAt = updatedAt;
    accum.totalSpentCents += spentCents;
    // A lifetime balance without any replies has no historical model evidence.
    const modelKey = 'unknown';
    const mod = accum.byModelBilled.get(modelKey) ?? { spentCents: 0, runs: 0 };
    mod.spentCents += spentCents;
    mod.runs += 1;
    accum.byModelBilled.set(modelKey, mod);
    addToAcc(accum.attrTotal, 'billed', spentCents, 0, 0, 0, 0, 0, 0);
    addToAcc(getAttribution(accum.attrByActor, a.id), 'billed', spentCents, 0, 0, 0, 0, 0, 0);
    let modAcc = accum.attrByModel.get(modelKey);
    if (!modAcc) { modAcc = createAcc(); accum.attrByModel.set(modelKey, modAcc); }
    addToAcc(modAcc, 'billed', spentCents, 0, 0, 0, 0, 0, 0);
  }
  return { accum, refNow };
}

function finalizeMonitorSpend(
  actorsCtx: PreparedActorsContext,
  accum: SpendMessageAccumState,
  winSpec: SpendWindowSpec,
  now: number,
  refNow: number,
  latestUpdatedAt: number,
) {
  let totalBudgetCents = 0;
  let unlimitedPoolCount = 0;
  const pools = [...actorsCtx.ledgerByProject.entries()]
    .map(([project, v]) => ({
      project, v, active: v.hasOwner ? v.activeOwner : v.activeActor,
      budgetCents: v.ownerBudget > 0 ? v.ownerBudget : (v.maxFiniteBudget > 0 ? v.maxFiniteBudget : v.maxBudget),
    }))
    .filter(({ v, active, budgetCents }) => active && budgetCents > 0 && (v.spentCents > 0 || budgetCents < DEFAULT_SENTINEL_BUDGET_CENTS))
    .map(({ project, v, budgetCents }) => {
      const unlimited = isSentinelBudgetCents(budgetCents);
      if (unlimited) unlimitedPoolCount += 1;
      else totalBudgetCents += budgetCents;
      return {
        id: `pool-${project}`, name: actorsCtx.projectLabels.get(project) ?? project,
        ...(v.provider ? { provider: v.provider } : {}),
        used: centsToUsd(v.spentCents), limit: roundUsd(budgetCents / 100), unit: 'USD',
        unlimited, budgetCents: unlimited ? null : budgetCents,
      };
    })
    .sort((a, b) => b.used - a.used || compareId(a.id, b.id));

  const totalSpentCents = accum.totalSpentCents;
  const totalUsd = centsToUsd(totalSpentCents);
  const days = winSpec.ms !== null ? winSpec.days : Number.isFinite(accum.earliestAt) ? Math.max(1, Math.ceil((refNow - accum.earliestAt) / 86_400_000)) : 1;
  const rawDailyAvgUsd = totalSpentCents / 100 / days;
  const dailyAvgUsd = rawDailyAvgUsd > 0 && rawDailyAvgUsd < 0.01
    ? Math.round(rawDailyAvgUsd * 1e6) / 1e6
    : roundUsd(rawDailyAvgUsd);

  const attrByProject = new Map<string, AttributionAcc>();
  const attrByRole: Record<TurnTelemetryRole, AttributionAcc> = {
    root: createAcc(), delegate: createAcc(),
  };
  // Copy explicit issue totals before adding inherited ones. Finalization
  // may run repeatedly against the same cached window.
  const attrByIssue = new Map<string, AttributionAcc>();
  mergeAccMap(attrByIssue, accum.attrByIssue);
  for (const [id, amounts] of accum.attrByActor) {
    const deletedProject = actorsCtx.tombstones.projectByActor.get(id);
    const actor = deletedProject === undefined ? actorsCtx.actorById.get(id) : undefined;
    const project = actor?.kind === 'root' ? 'root' : (actor?.project_id ?? deletedProject ?? 'root');
    mergeAttributionAcc(getAttribution(attrByProject, project), amounts);
    mergeAttributionAcc(attrByRole[classifyActorRole(actor?.kind)], amounts);
    const inherited = accum.inheritedIssueByActor.get(id);
    const issue = normalizeAttributedIssueId(actor?.issue_id);
    if (inherited && issue) mergeAttributionAcc(getAttribution(attrByIssue, issue), inherited);
  }
  const byProject = [...attrByProject.entries()]
    .map(([id, acc]) => ({ id, label: actorsCtx.projectLabels.get(id) ?? id, ...finalizeAcc(acc) }))
    .sort((a, b) => b.billedCostCents - a.billedCostCents || sortAttributionDesc(a, b, a.id, b.id));
  // Keep fractional cents and the same paid-project order through to the UI.
  const breakdown = byProject
    .filter(project => project.billedCostCents > 0)
    .map(({ id, label, billedCostCents }) => ({
      id, label,
      amountUsd: centsToUsd(billedCostCents),
      sharePct: totalSpentCents > 0 ? roundPct((billedCostCents / totalSpentCents) * 100) : 0,
    }));

  const destinations = [...accum.byModelBilled.entries()]
    .map(([id, v]) => ({
      id, name: id, amountUsd: centsToUsd(v.spentCents),
      sharePct: totalSpentCents > 0 ? roundPct((v.spentCents / totalSpentCents) * 100) : 0,
      runs: v.runs,
    }))
    .sort((a, b) => b.amountUsd - a.amountUsd || compareId(a.id, b.id));

  const cacheHitRate = accum.windowPromptTokens > 0
    ? round4(accum.windowCacheReadTokens / accum.windowPromptTokens)
    : undefined;

  const summaryTotal = finalizeAcc(accum.attrTotal);
  const byIssue = [...attrByIssue.entries()]
    .map(([issueId, acc]) => ({ issueId, ...finalizeAcc(acc) }))
    .sort((a, b) => sortAttributionDesc(a, b, a.issueId, b.issueId))
    .slice(0, 50);
  const byRole: Record<TurnTelemetryRole, AttributionBucketSummary> = {
    root: finalizeAcc(attrByRole.root),
    delegate: finalizeAcc(attrByRole.delegate),
  };
  const byModel = [...accum.attrByModel.entries()]
    .map(([id, acc]) => ({ id, name: id, ...finalizeAcc(acc) }))
    .sort((a, b) => sortAttributionDesc(a, b, a.id, b.id));

  const subscriptionEstimatedUsd = accum.attrTotal.subscriptionEstimatedCents / 100;
  return {
    window: winSpec.id, totalUsd, windowSpentCents: totalSpentCents,
    totalCostCents: totalSpentCents,
    billedCostCents: totalSpentCents,
    billedUsd: totalUsd,
    estimatedEquivalentCents: summaryTotal.estimatedEquivalentCents,
    estimatedCostCents: summaryTotal.estimatedCostCents,
    subscriptionEstimatedCents: accum.attrTotal.subscriptionEstimatedCents,
    subscriptionEstimatedUsd,
    subscriptionToday: { ...accum.subscriptionToday },
    localFreeTurnCount: accum.attrTotal.localFreeTurnCount,
    localFreeInputTokens: accum.attrTotal.localFreeInputTokens,
    localFreeOutputTokens: accum.attrTotal.localFreeOutputTokens,
    ...(accum.attrTotal.pricingUnknownTurnCount > 0 ? { pricingUnknownTurnCount: accum.attrTotal.pricingUnknownTurnCount } : {}),
    billingMode: summaryTotal.billingMode,
    billingBreakdown: {
      apiBilled: {
        costCents: totalSpentCents,
        usd: totalUsd,
        turnCount: accum.attrTotal.billedTurnCount,
      },
      subscriptionEstimated: {
        estimatedCents: accum.attrTotal.subscriptionEstimatedCents,
        estimatedUsd: subscriptionEstimatedUsd,
        turnCount: accum.attrTotal.subscriptionTurnCount,
        inputTokens: accum.subscriptionInputTokens,
        outputTokens: accum.subscriptionOutputTokens,
      },
      localFree: {
        costCents: 0,
        usd: 0,
        turnCount: accum.attrTotal.localFreeTurnCount,
        inputTokens: accum.attrTotal.localFreeInputTokens,
        outputTokens: accum.attrTotal.localFreeOutputTokens,
      },
    },
    lifetimeSpentCents: actorsCtx.lifetimeSpentCents,
    lifetimeUsd: roundUsd(actorsCtx.lifetimeSpentCents / 100),
    totalBudgetCents, totalBudgetUsd: roundUsd(totalBudgetCents / 100), unlimitedPoolCount,
    dailyAvgUsd, currency: 'USD', updatedAt: latestUpdatedAt > 0 ? latestUpdatedAt : now,
    ...(cacheHitRate !== undefined ? { cacheHitRate, cacheHitPct: roundPct(cacheHitRate * 100), promptTokens: accum.windowPromptTokens, cacheReadTokens: accum.windowCacheReadTokens } : {}),
    tokens: {
      inputTokens: summaryTotal.inputTokens,
      uncachedInputTokens: summaryTotal.uncachedInputTokens,
      cacheReadTokens: summaryTotal.cacheReadTokens,
      cacheWriteTokens: summaryTotal.cacheWriteTokens,
      outputTokens: summaryTotal.outputTokens,
      weightedCacheHitRate: summaryTotal.weightedCacheHitRate,
      turnCount: summaryTotal.turnCount,
    },
    pools, breakdown, destinations,
    byActor: [...accum.byActorBilled].sort(([a], [b]) => compareId(a, b)).map(([actorId, billedCostCents]) => ({ actorId, billedCostCents })),
    byProject, byIssue, byRole, byModel,
  };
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

function tryReadCachedWindowResult(
  idx: SpendIndexCacheEntry,
  winSpec: SpendWindowSpec,
  now: number,
) {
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
