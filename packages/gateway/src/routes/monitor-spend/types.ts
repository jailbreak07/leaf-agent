import type {
  ProviderSpendAccountingRow,
  SpendMessageRow,
  SpendWatermarkPart,
} from '../../../../store/src/index.ts';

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

export interface SpendActorRow {
  id: string;
  kind: string;
  name: string;
  project_id: string | null;
  status: string;
  model: string | null;
  budget_cents: number;
  spent_cents: number;
  updated_at: number;
  issue_id: string | null;
}

export type SpendBillingMode = 'billed' | 'subscription_estimated' | 'local_free' | 'mixed';
export type SpendRowKind = 'billed' | 'subscription_estimated' | 'local_free';

export const SPEND_MESSAGE_KINDS: readonly ('assistant' | 'delegate')[] = ['assistant', 'delegate'];
export const SPEND_CHUNK_LIMIT = 1_000;
export const SPEND_EVENT_LOOP_BUDGET_MS = 8;
// Explicitly restored rows can have zero or negative rowids. All page
// cursors are exclusive, so start strictly below every integer.
export const BEFORE_FIRST_ROWID = Number.NEGATIVE_INFINITY;
export const SPEND_UTC8_OFFSET_MS = 8 * 3_600_000;
export const SPEND_HOUR_MS = 3_600_000;
export const SPEND_DAY_MS = 86_400_000;
export const SPEND_HOURS_PER_DAY = 24;
export const MAX_FROZEN_MODELS_CACHE = 4096;
export const INACTIVE_ACTOR_STATUSES = new Set(['exited', 'closed', 'killed']);

export interface AttributionAcc {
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

export interface SpendMessageAccumState {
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

export interface ParsedSpendTurn {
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

export interface SpendHourBucket {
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

export interface IndexedProviderCharge {
  row: SpendMessageRow & ProviderSpendAccountingRow;
  turnIndex: number;
  hourId: number;
  prefix: string;
}

export interface TombstoneSummary {
  projectByActor: Map<string, string>;
  spentByProject: Map<string, number>;
}

export interface ProjectLedgerEntry {
  spentCents: number;
  ownerBudget: number;
  maxFiniteBudget: number;
  maxBudget: number;
  hasOwner: boolean;
  activeOwner: boolean;
  activeActor: boolean;
  provider?: string;
}

export interface PreparedActorsContext {
  rows: SpendActorRow[];
  actorById: Map<string, SpendActorRow>;
  tombstones: TombstoneSummary;
  projectLabels: Map<string, string>;
  ledgerByProject: Map<string, ProjectLedgerEntry>;
  latestUpdatedAt: number;
  lifetimeSpentCents: number;
}

export interface SpendActorsCacheEntry {
  dv: number;
  sv: number;
  tc: number;
  apiWm: SpendWatermarkPart;
  tombstoneWm: SpendWatermarkPart;
  remainderByActor: Map<string, number>;
  ctx: PreparedActorsContext;
}

export const sumCents = (a: number, b: number) => Math.round((a + b) * 1e6) / 1e6;
export const centsToUsd = (cents: number) => Math.round(cents * 1e6) / 1e8;
export const roundUsd = (v: number) => Math.round(v * 100) / 100;
export const roundPct = (v: number) => Math.round(v * 10) / 10;
export const round4 = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000;
export const compareId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function spendHourId(ts: number): number {
  return Math.floor((ts + SPEND_UTC8_OFFSET_MS) / SPEND_HOUR_MS);
}

export function spendHourStart(hourId: number): number {
  return hourId * SPEND_HOUR_MS - SPEND_UTC8_OFFSET_MS;
}

export function sameSpendWatermarkPart(a: SpendWatermarkPart, b: SpendWatermarkPart): boolean {
  return a.last === b.last && a.revision === b.revision;
}

export function canExtendSpendIndex(prev: SpendWatermarkPart, next: SpendWatermarkPart): boolean {
  return prev.revision === next.revision && (prev.last ?? BEFORE_FIRST_ROWID) <= (next.last ?? BEFORE_FIRST_ROWID);
}

export function createScratchTurn(): ParsedSpendTurn {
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
