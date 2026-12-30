import { isCanonicalCliFamily, parseCanonicalCliDriverName, parseCliPrefixFromModel } from '../../platform/src/turn-target/model-specs.ts';
import { turnBillingMode } from '../../platform/src/turn-target/billing-mode.ts';
// Unified per-turn token/cost delta accounting and prompt cache-hit calculation
// for @leaf/runner (agy-cli cumulative session differencing + pi-core / harness cache ratio).

import type { DelegateUsage, UsageBillingMode } from './harness-turn-helpers.ts';
import { estimateExactCostCents } from './pi-core/pi-ai-loader.ts';
import { asObj } from './runner-primitives.ts';
import type { ReadOnlyLocalStore } from './store-ro.ts';

export interface SessionCumulativeUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costCents?: number;
  /** True when `costCents` reflects a local fallback estimate rather than upstream `total_cost_usd`. */
  costEstimated?: boolean;
}

export interface ReconciledTurnUsage {
  /** Per-turn delta usage persisted to messages_meta and billed to actors.spent_cents. */
  persistedUsage: DelegateUsage;
  /** Raw cumulative session watermark stored on meta.sessionCumulativeUsage when cumulative. */
  sessionCumulativeUsage?: SessionCumulativeUsage;
  /** True when a prior cumulative watermark was subtracted to produce persistedUsage. */
  deltaApplied: boolean;
}

export interface CacheRatioInput {
  inputTokens?: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextTokens?: number;
  totalTokens?: number;
  outputTokens?: number;
  inputTokensIncludesCache?: boolean;
  cacheSemantics?: 'auto' | 'additive' | 'subset';
}

const nonEmpty = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

const nonNegInt = (v: unknown): number | undefined => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(v));
};

const posInt = (v: unknown): number | undefined => {
  const n = nonNegInt(v);
  return n !== undefined && n > 0 ? n : undefined;
};

const nonNegCostCents = (v: unknown): number | undefined => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;
  return Math.round(v * 1e6) / 1e6;
};

/**
 * Coerces a (possibly fractional) cent value into a non-negative safe integer for SQLite `STRICT`
 * `INTEGER` persistence (`actors.spent_cents` and `messages_meta.cost_cents`).
 */
export function toStrictIntCents(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(v)));
}

const clamp01 = (v: number): number => (!Number.isFinite(v) || v <= 0 ? 0 : v >= 1 ? 1 : v);

/**
 * Resolves total prompt input tokens (uncached + cacheRead + cacheWrite) without double-counting
 * when `inputTokens` already includes cached tokens (pi-core / OpenAI subset convention).
 */
export function computePromptInputTokens(u: CacheRatioInput): number {
  const cacheRead = nonNegInt(u.cacheReadTokens) ?? 0;
  const cacheWrite = nonNegInt(u.cacheWriteTokens) ?? 0;
  const rawInput = typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens) && u.inputTokens > 0 ? u.inputTokens : 0;
  const input = rawInput > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(rawInput))) : 0;
  const uncached = nonNegInt(u.uncachedInputTokens);
  if (uncached !== undefined) {
    const byUncached = uncached + cacheRead + cacheWrite;
    if (byUncached > 0 || input === 0) return byUncached;
    return Math.max(input, cacheRead + cacheWrite);
  }
  if (u.inputTokensIncludesCache === true || u.cacheSemantics === 'subset') {
    return Math.max(input, cacheRead + cacheWrite);
  }
  if (u.inputTokensIncludesCache === false || u.cacheSemantics === 'additive') {
    return input + cacheRead + cacheWrite;
  }
  const ctx = nonNegInt(u.contextTokens) ?? 0;
  const out = nonNegInt(u.outputTokens) ?? 0;
  const total = posInt(u.totalTokens);
  const subsetByContext =
    ctx > 0 &&
    cacheRead > 0 &&
    input >= cacheRead &&
    ctx <= input + cacheWrite &&
    (total === undefined || total < input + cacheRead + out);
  const subsetByTotal =
    total !== undefined &&
    (cacheRead > 0 || cacheWrite > 0) &&
    input >= cacheRead + cacheWrite &&
    total <= input + out;
  if (subsetByContext || subsetByTotal) {
    return Math.max(input, cacheRead + cacheWrite);
  }
  return input + cacheRead + cacheWrite;
}

/**
 * Computes prompt cache hit ratio in `[0, 1]` using the exact non-double-counted prompt denominator:
 * `cacheReadTokens / promptTotal` where `promptTotal = uncachedInput + cacheRead + cacheWrite`.
 */
export function computeCacheHitRate(u: CacheRatioInput): number {
  const cacheRead = nonNegInt(u.cacheReadTokens) ?? 0;
  if (cacheRead <= 0) return 0;
  const promptTotal = computePromptInputTokens(u);
  if (promptTotal <= 0) return 0;
  return clamp01(cacheRead / promptTotal);
}

/**
 * Normalizes a raw CLI / delegate / pool target (e.g. `delegate:codex`, `delegate:codex/gpt-5.4`,
 * `delegate:codex-exec`, `delegate:agy`, `delegate:claude-stream-json`, `codex-cli`, `oar-codex`)
 * into its canonical CLI family (`codex`, `agy`, `claude`, `api`, `mock`, ...).
 * Preserves explicit `api` / `api:*` targets as `'api'` so API turns are never misclassified as CLI sessions.
 */
export function normalizeCliForAccounting(rawCli: string | null | undefined): string {
  const trimmed = rawCli?.trim().toLowerCase() ?? '';
  if (!trimmed) return '';
  if (trimmed === 'api' || trimmed.startsWith('api:')) return 'api';
  const withoutPrefix = trimmed.replace(/^(?:delegate:|pool:)/, '').split('/')[0] ?? '';
  if (!withoutPrefix) return '';
  if (withoutPrefix === 'api') return 'api';
  return parseCanonicalCliDriverName(withoutPrefix) ?? withoutPrefix;
}

// A native CLI invoked without --model chooses its own default. Attribute that
// turn to the CLI family, never to an unset-model or `<cli>/default` placeholder.
export function resolveAccountingTarget(rawCli: string, model: string) {
  const cli = normalizeCliForAccounting(rawCli);
  const normalized = model.trim().toLowerCase();
  const parsedPrefix = parseCliPrefixFromModel(model);
  if (
    isCanonicalCliFamily(cli) &&
    (normalized === 'mock/leaf-agent' ||
      normalized === 'default' ||
      (parsedPrefix !== null && !parsedPrefix.strippedModel))
  ) {
    return { cli, model: cli, isMock: false };
  }
  const isMock = cli === 'mock' || normalized === 'mock' || normalized.startsWith('mock/') || normalized.startsWith('delegate:mock');
  return { cli, model, isMock };
}

export function resolveInputTokensIncludesCache(opts: {
  usage?: Pick<DelegateUsage, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'totalTokens' | 'inputTokensIncludesCache' | 'usageKind'>;
  rawCli: string;
  driverId?: string;
}): boolean | undefined {
  const { usage, rawCli, driverId } = opts;
  if (typeof usage?.inputTokensIncludesCache === 'boolean') {
    return usage.inputTokensIncludesCache;
  }
  const input = nonNegInt(usage?.inputTokens) ?? 0;
  const output = nonNegInt(usage?.outputTokens) ?? 0;
  const cacheRead = nonNegInt(usage?.cacheReadTokens) ?? 0;
  const cacheWrite = nonNegInt(usage?.cacheWriteTokens) ?? 0;
  const total = nonNegInt(usage?.totalTokens);
  if (
    total !== undefined &&
    (cacheRead > 0 || cacheWrite > 0) &&
    input >= cacheRead + cacheWrite &&
    total <= input + output
  ) {
    return true;
  }
  const normalizedDriver = driverId?.trim().toLowerCase() ?? '';
  if (normalizedDriver.startsWith('oar-') && usage?.usageKind !== 'step') {
    if ((cacheRead > 0 || cacheWrite > 0) && input < cacheRead + cacheWrite) {
      return false;
    }
    return true;
  }
  const normalizedCli = normalizeCliForAccounting(rawCli);
  if (normalizedCli === 'api' || normalizedCli === 'codex') return true;
  if (normalizedCli === 'agy' || normalizedCli === 'claude') return false;
  return undefined;
}

/**
 * Returns true when the turn's raw usage carries cumulative session totals across resumed turns
 * (explicit `usageKind === 'cumulative_session'` or legacy `agy-cli` / `delegate:agy` payloads
 * omitting `usageKind`).
 * Never matches per-turn/per-step readings (`usageKind: 'turn_total' | 'step'`, including OAR
 * Antigravity ACP) or non-cumulative drivers (Claude, Codex, pi-core `api`, Mock).
 */
export function isCumulativeSessionUsage(opts: {
  usage?: DelegateUsage;
  rawCli: string;
  targetContinuationKey?: string;
}): boolean {
  if (!opts.usage) return false;
  if (opts.usage.usageKind === 'cumulative_session') return true;
  if (opts.usage.usageKind === 'turn_total' || opts.usage.usageKind === 'step') return false;
  const cli = normalizeCliForAccounting(opts.rawCli);
  const key = normalizeCliForAccounting(opts.targetContinuationKey);
  return cli === 'agy' || key === 'agy';
}

export function parseCumulativeRecord(raw: unknown): SessionCumulativeUsage | null {
  const obj = asObj(raw);
  if (!obj) return null;
  const inputTokens = nonNegInt(obj.inputTokens);
  const outputTokens = nonNegInt(obj.outputTokens);
  const cacheReadTokens = nonNegInt(obj.cacheReadTokens);
  const cacheWriteTokens = nonNegInt(obj.cacheWriteTokens);
  const thinkingTokens = nonNegInt(obj.thinkingTokens);
  const totalTokens = nonNegInt(obj.totalTokens);
  const costCents = nonNegCostCents(obj.costCents);
  const costEstimated = obj.costEstimated === true ? true : undefined;
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    totalTokens === undefined &&
    costCents === undefined
  ) {
    return null;
  }
  const inTok = inputTokens ?? 0;
  const outTok = outputTokens ?? 0;
  const crTok = cacheReadTokens ?? 0;
  const cwTok = cacheWriteTokens ?? 0;
  const thTok = thinkingTokens ?? 0;
  return {
    inputTokens: inTok,
    outputTokens: outTok,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    cacheReadTokens: crTok,
    cacheWriteTokens: cwTok,
    totalTokens: totalTokens ?? (inTok + outTok + thTok + crTok + cwTok),
    ...(costCents !== undefined ? { costCents } : {}),
    ...(costEstimated ? { costEstimated } : {}),
  };
}

/**
 * Reads the latest cumulative usage watermark for the exact same `(actorId, externalSessionId)`
 * without crossing a pre-turn compact boundary or another session ID.
 * When `opts.scanAcrossInTurnCompacts` (or legacy alias `opts.compactedInTurn`) is true, scans
 * past newly created compact rows from the current turn (regardless of self vs. external compact
 * provenance) and stops only at the pre-turn `opts.stopAtCompactId` boundary.
 */
export function findPriorSessionCumulativeUsage(
  store: Pick<ReadOnlyLocalStore, 'messages'>,
  actorId: string,
  externalSessionId: string | null | undefined,
  opts?: { compactedInTurn?: boolean; scanAcrossInTurnCompacts?: boolean; stopAtCompactId?: string },
): SessionCumulativeUsage | null {
  const targetSid = nonEmpty(externalSessionId);
  if (!targetSid) return null;
  const scanAcrossCompacts = opts?.scanAcrossInTurnCompacts === true || opts?.compactedInTurn === true;
  const stopAtCompactId = nonEmpty(opts?.stopAtCompactId);
  const msgs = store.messages.listByActor(actorId);
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (!msg) continue;
    if (msg.kind === 'compact') {
      if (!scanAcrossCompacts) break;
      if (stopAtCompactId && stopAtCompactId !== 'genesis' && msg.id === stopAtCompactId) break;
      continue;
    }
    if (msg.kind === 'turn_interrupted') continue;
    const meta = msg.meta;
    if (!meta) continue;
    const msgSid =
      nonEmpty(meta.usageOwnerSessionId) ??
      nonEmpty(meta.agySessionId) ??
      nonEmpty(meta.externalSessionId) ??
      nonEmpty(meta.conversationId);
    if (msgSid !== targetSid) continue;
    const explicit = parseCumulativeRecord(meta.sessionCumulativeUsage);
    if (explicit) return explicit;
    if (meta.compactedInTurn === true) continue;
    // Fallback for legacy pre-A1 rows persisted with raw cumulative usage fields.
    const u = asObj(meta.usage);
    const derived = parseCumulativeRecord({
      inputTokens: meta.inputTokens ?? u?.inputTokens,
      outputTokens: meta.outputTokens ?? u?.outputTokens,
      thinkingTokens: meta.thinkingTokens ?? u?.thinkingTokens,
      cacheReadTokens: meta.cacheReadTokens ?? u?.cacheReadTokens,
      cacheWriteTokens: meta.cacheWriteTokens ?? u?.cacheWriteTokens,
      totalTokens: u?.totalTokens,
      costCents: u?.costCents ?? (msg.costCents > 0 ? msg.costCents : undefined),
    });
    if (derived) return derived;
  }
  return null;
}

function toCumulativeWatermark(usage: DelegateUsage): SessionCumulativeUsage {
  const inputTokens = nonNegInt(usage.inputTokens) ?? 0;
  const outputTokens = nonNegInt(usage.outputTokens) ?? 0;
  const thinkingTokens = nonNegInt(usage.thinkingTokens);
  const cacheReadTokens = nonNegInt(usage.cacheReadTokens) ?? 0;
  const cacheWriteTokens = nonNegInt(usage.cacheWriteTokens) ?? 0;
  const totalTokens =
    nonNegInt(usage.totalTokens) ??
    (usage.inputTokensIncludesCache === true
      ? inputTokens + outputTokens + (thinkingTokens ?? 0)
      : inputTokens + outputTokens + (thinkingTokens ?? 0) + cacheReadTokens + cacheWriteTokens);
  const costCents = nonNegCostCents(usage.costCents);
  return {
    inputTokens,
    outputTokens,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    ...(costCents !== undefined ? { costCents } : {}),
  };
}

/**
 * Advances a cumulative watermark by a known per-turn delta (used when a cumulative-session
 * driver aborts after emitting only `usageKind: 'step'` frames with no final `result` frame).
 */
export function advanceCumulativeWatermark(
  prior: SessionCumulativeUsage | null,
  delta: DelegateUsage,
): SessionCumulativeUsage {
  const d = toCumulativeWatermark(delta);
  if (!prior) return d;
  const inputTokens = prior.inputTokens + d.inputTokens;
  const outputTokens = prior.outputTokens + d.outputTokens;
  const thinkingTokens =
    d.thinkingTokens !== undefined || prior.thinkingTokens !== undefined
      ? (prior.thinkingTokens ?? 0) + (d.thinkingTokens ?? 0)
      : undefined;
  const cacheReadTokens = prior.cacheReadTokens + d.cacheReadTokens;
  const cacheWriteTokens = prior.cacheWriteTokens + d.cacheWriteTokens;
  const totalTokens = prior.totalTokens + d.totalTokens;
  const costCents =
    d.costCents !== undefined || prior.costCents !== undefined
      ? Math.round(((prior.costCents ?? 0) + (d.costCents ?? 0)) * 1e6) / 1e6
      : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    ...(costCents !== undefined ? { costCents } : {}),
    ...(prior.costEstimated === true && d.costCents === undefined ? { costEstimated: true } : {}),
  };
}

function sanitizeDelegateUsage(u: DelegateUsage): DelegateUsage {
  const inputTokens = nonNegInt(u.inputTokens) ?? 0;
  const outputTokens = nonNegInt(u.outputTokens) ?? 0;
  const thinkingTokens = nonNegInt(u.thinkingTokens);
  const cacheReadTokens = nonNegInt(u.cacheReadTokens);
  const cacheWriteTokens = nonNegInt(u.cacheWriteTokens);
  const totalTokens = nonNegInt(u.totalTokens);
  const contextTokens = posInt(u.contextTokens);
  const costCents = u.costCents !== undefined ? toStrictIntCents(u.costCents) : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(typeof u.inputTokensIncludesCache === 'boolean' ? { inputTokensIncludesCache: u.inputTokensIncludesCache } : {}),
    ...(u.usageKind !== undefined ? { usageKind: u.usageKind } : {}),
    ...(costCents !== undefined ? { costCents } : {}),
  };
}

function isMonotonicCumulative(curr: SessionCumulativeUsage, prev: SessionCumulativeUsage): boolean {
  if (curr.inputTokens < prev.inputTokens) return false;
  if (curr.outputTokens < prev.outputTokens) return false;
  if (curr.cacheReadTokens < prev.cacheReadTokens) return false;
  if (curr.cacheWriteTokens < prev.cacheWriteTokens) return false;
  if (curr.thinkingTokens !== undefined && prev.thinkingTokens !== undefined && curr.thinkingTokens < prev.thinkingTokens) {
    return false;
  }
  if (
    curr.costCents !== undefined &&
    prev.costCents !== undefined &&
    prev.costEstimated !== true &&
    curr.costCents < prev.costCents
  ) {
    return false;
  }
  return true;
}

/**
 * Converts cumulative session totals into exact per-turn deltas when `isCumulative` is true
 * and a monotonic prior watermark exists for the same external session ID.
 * Always preserves point-in-time `contextTokens` without differencing, while refusing to treat
 * synthesized multi-step cumulative totals as instantaneous `contextTokens` on 0-step turns.
 * On failed/interrupted/timed-out turns where a non-monotonic partial usage arrives (`!turnSucceeded`),
 * zeros out untrusted partial cumulative delta tokens/cost and preserves `priorWatermark` so
 * neither the failed turn nor the next resumed turn double-counts prior session totals.
 */
export function reconcileCumulativeSessionUsage(
  rawUsage: DelegateUsage,
  priorWatermark: SessionCumulativeUsage | null,
  isCumulative: boolean,
  opts?: { turnSucceeded?: boolean; sawStepUsage?: boolean },
): ReconciledTurnUsage {
  const rawPosContextTokens = posInt(rawUsage.contextTokens);
  const turnSucceeded = opts?.turnSucceeded ?? true;
  const sawStepUsage = opts?.sawStepUsage;
  const ensureConservedUsage = (u: DelegateUsage): DelegateUsage => {
    const clean = sanitizeDelegateUsage(u);
    const hasPrompt = clean.inputTokens > 0 || (clean.cacheReadTokens ?? 0) > 0 || (clean.cacheWriteTokens ?? 0) > 0;
    if (sawStepUsage === false && !turnSucceeded && !hasPrompt) {
      if (clean.contextTokens !== undefined) {
        const { contextTokens: _zeroCtx, ...rest } = clean;
        return rest;
      }
      return clean;
    }
    if (clean.contextTokens !== undefined && clean.contextTokens > 0) return clean;
    if (clean.usageKind === 'step' && clean.inputTokens > 0) {
      const derivedCtx = Math.max(computePromptInputTokens(clean), clean.inputTokens);
      return { ...clean, contextTokens: derivedCtx };
    }
    return clean;
  };
  if (!isCumulative) {
    return { persistedUsage: ensureConservedUsage(rawUsage), deltaApplied: false };
  }
  const currWatermark = toCumulativeWatermark(rawUsage);
  if (priorWatermark && !isMonotonicCumulative(currWatermark, priorWatermark)) {
    if (!turnSucceeded) {
      return {
        persistedUsage: {
          inputTokens: 0,
          outputTokens: 0,
          ...(currWatermark.thinkingTokens !== undefined ? { thinkingTokens: 0 } : {}),
          ...(rawUsage.cacheReadTokens !== undefined ? { cacheReadTokens: 0 } : {}),
          ...(rawUsage.cacheWriteTokens !== undefined ? { cacheWriteTokens: 0 } : {}),
          totalTokens: 0,
          ...(rawUsage.usageKind !== undefined ? { usageKind: rawUsage.usageKind } : {}),
          ...(rawUsage.costCents !== undefined ? { costCents: 0 } : {}),
        },
        sessionCumulativeUsage: { ...priorWatermark },
        deltaApplied: false,
      };
    }
    return {
      persistedUsage: ensureConservedUsage(rawUsage),
      sessionCumulativeUsage: currWatermark,
      deltaApplied: false,
    };
  }
  if (!priorWatermark) {
    return {
      persistedUsage: ensureConservedUsage(rawUsage),
      sessionCumulativeUsage: currWatermark,
      deltaApplied: false,
    };
  }
  const inputTokens = Math.max(0, currWatermark.inputTokens - priorWatermark.inputTokens);
  const outputTokens = Math.max(0, currWatermark.outputTokens - priorWatermark.outputTokens);
  const cacheReadTokens = Math.max(0, currWatermark.cacheReadTokens - priorWatermark.cacheReadTokens);
  const cacheWriteTokens = Math.max(0, currWatermark.cacheWriteTokens - priorWatermark.cacheWriteTokens);
  const thinkingTokens =
    currWatermark.thinkingTokens !== undefined
      ? Math.max(0, currWatermark.thinkingTokens - (priorWatermark.thinkingTokens ?? 0))
      : undefined;
  const minDeltaTotal = inputTokens + outputTokens;
  const componentDeltaTotal = minDeltaTotal + (thinkingTokens ?? 0) + cacheReadTokens + cacheWriteTokens;
  const rawTotalDelta = currWatermark.totalTokens - priorWatermark.totalTokens;
  const totalTokens =
    rawTotalDelta >= minDeltaTotal && rawTotalDelta <= componentDeltaTotal
      ? rawTotalDelta
      : componentDeltaTotal;
  // Zero-drift integer-cent boundary delta: sum_i (round(C_i) - round(C_{i-1})) === round(C_N)
  // across arbitrarily many sub-cent cumulative turns while always emitting STRICT INTEGER cents.
  const costCents =
    currWatermark.costCents !== undefined
      ? Math.max(0, toStrictIntCents(currWatermark.costCents) - toStrictIntCents(priorWatermark.costCents ?? 0))
      : undefined;
  const carriedEstimatedOverUpstream = Boolean(
    priorWatermark.costEstimated === true &&
      priorWatermark.costCents !== undefined &&
      currWatermark.costCents !== undefined &&
      currWatermark.costCents < priorWatermark.costCents,
  );
  const nextWatermark: SessionCumulativeUsage = {
    ...currWatermark,
    ...(currWatermark.thinkingTokens === undefined && priorWatermark.thinkingTokens !== undefined
      ? { thinkingTokens: priorWatermark.thinkingTokens }
      : {}),
    ...(currWatermark.costCents === undefined && priorWatermark.costCents !== undefined
      ? {
          costCents: priorWatermark.costCents,
          ...(priorWatermark.costEstimated === true ? { costEstimated: true } : {}),
        }
      : carriedEstimatedOverUpstream
        ? {
            costCents: priorWatermark.costCents,
            costEstimated: true,
          }
        : {}),
  };
  const cumulativePromptSum = computePromptInputTokens({
    inputTokens: currWatermark.inputTokens,
    cacheReadTokens: currWatermark.cacheReadTokens,
    cacheWriteTokens: currWatermark.cacheWriteTokens,
    inputTokensIncludesCache: rawUsage.inputTokensIncludesCache ?? false,
  });
  const priorPromptSum =
    priorWatermark.inputTokens + priorWatermark.cacheReadTokens + priorWatermark.cacheWriteTokens;
  const isSynthesizedCumulativeCtx =
    sawStepUsage === false &&
    rawPosContextTokens !== undefined &&
    priorPromptSum > 0 &&
    rawPosContextTokens === cumulativePromptSum;
  const trustworthyRawCtx =
    sawStepUsage === false && inputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0
      ? undefined
      : isSynthesizedCumulativeCtx
        ? undefined
        : rawPosContextTokens;
  const persistedContextTokens = trustworthyRawCtx;
  return {
    persistedUsage: {
      inputTokens,
      outputTokens,
      ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
      ...(rawUsage.cacheReadTokens !== undefined || cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(rawUsage.cacheWriteTokens !== undefined || cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      totalTokens,
      ...(typeof rawUsage.inputTokensIncludesCache === 'boolean' ? { inputTokensIncludesCache: rawUsage.inputTokensIncludesCache } : {}),
      // Point-in-time context window occupancy MUST NEVER be differenced.
      ...(persistedContextTokens !== undefined ? { contextTokens: persistedContextTokens } : {}),
      ...(rawUsage.usageKind !== undefined ? { usageKind: rawUsage.usageKind } : {}),
      ...(costCents !== undefined ? { costCents } : {}),
    },
    sessionCumulativeUsage: nextWatermark,
    deltaApplied: true,
  };
}

/**
 * Builds canonical usage telemetry persisted by `pi-core` API turns (`runner-loop.ts`),
 * preserving subset semantics (`inputTokensIncludesCache: true`), exact `contextTokens`,
 * `uncachedInputTokens`, and accurate `cacheHitRate`.
 */
export function buildApiStepUsageTelemetry(usage: {
  inputTokens: number;
  outputTokens: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitRate?: number;
}): {
  inputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextTokens: number;
  totalTokens: number;
  inputTokensIncludesCache: true;
  cacheHitRate: number;
} {
  const rawIn = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0;
  const inputTokens = Math.max(0, Math.floor(rawIn));
  const cacheReadTokens =
    typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens)
      ? Math.max(0, Math.floor(usage.cacheReadTokens))
      : 0;
  const cacheWriteTokens =
    typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens)
      ? Math.max(0, Math.floor(usage.cacheWriteTokens))
      : 0;
  const rawContextTokens = computePromptInputTokens({
    inputTokens,
    uncachedInputTokens: usage.uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    inputTokensIncludesCache: true,
  });
  const contextTokens = rawContextTokens > 0 ? rawContextTokens : inputTokens;
  const uncachedInputTokens =
    typeof usage.uncachedInputTokens === 'number' && Number.isFinite(usage.uncachedInputTokens)
      ? Math.max(0, Math.floor(usage.uncachedInputTokens))
      : Math.max(0, contextTokens - cacheReadTokens - cacheWriteTokens);
  const outputTokens =
    typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)
      ? Math.max(0, Math.floor(usage.outputTokens))
      : 0;
  const cacheHitRate =
    usage.cacheHitRate !== undefined
      ? clamp01(usage.cacheHitRate)
      : computeCacheHitRate({
          inputTokens: contextTokens,
          uncachedInputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          inputTokensIncludesCache: true,
        });
  return {
    inputTokens,
    uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    contextTokens,
    totalTokens: contextTokens + outputTokens,
    inputTokensIncludesCache: true,
    cacheHitRate,
  };
}

export function inferPricingKind(model: string, rawCli: string): 'openai' | 'anthropic' | 'gemini' | 'custom' {
  const m = model.trim().toLowerCase();
  if (m.includes('claude') || m.includes('opus') || m.includes('sonnet') || m.includes('haiku')) return 'anthropic';
  if (m.includes('gemini') || m.includes('gemma')) return 'gemini';
  if (m.includes('gpt') || m.includes('codex') || /\bo[134](?:[-_]|$)/.test(m)) return 'openai';
  const cli = normalizeCliForAccounting(rawCli);
  if (cli === 'claude') return 'anthropic';
  if (cli === 'codex') return 'openai';
  if (cli === 'agy') return 'gemini';
  return 'custom';
}

type ModelUsage = { model: string; usage: DelegateUsage };

export function estimateFallbackTurnCostCents(opts: ModelUsage & {
  rawCli: string;
  driverId?: string;
  env: NodeJS.ProcessEnv;
  modelUsage?: readonly ModelUsage[];
}): number {
  if (!opts.modelUsage?.length) return toStrictIntCents(estimateModelCost(opts));
  // Sum integer microcents so sub-cent model calls and half-cent ties survive aggregation.
  let microcents = 0;
  for (const part of opts.modelUsage) {
    microcents += Math.round(estimateModelCost({ ...part, rawCli: opts.rawCli, driverId: opts.driverId, env: opts.env }) * 1e6);
  }
  return toStrictIntCents(microcents / 1e6);
}

function estimateModelCost(opts: ModelUsage & { rawCli: string; driverId?: string; env: NodeJS.ProcessEnv }): number {
  const { usage, rawCli, driverId, env } = opts;
  const { cli, model, isMock } = resolveAccountingTarget(rawCli, opts.model);
  if (isMock) return 0;
  const posIntOrZero = (v: number | undefined): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  const inRaw = posIntOrZero(usage.inputTokens);
  const outRaw = posIntOrZero(usage.outputTokens);
  const thinkRaw = posIntOrZero(usage.thinkingTokens);
  const cacheRead = posIntOrZero(usage.cacheReadTokens);
  const cacheWrite = posIntOrZero(usage.cacheWriteTokens);
  if (inRaw === 0 && outRaw === 0 && thinkRaw === 0 && cacheRead === 0 && cacheWrite === 0) return 0;
  const isSubsetInput = resolveInputTokensIncludesCache({ usage, rawCli, driverId }) === true;
  const uncachedInput = isSubsetInput ? Math.max(0, inRaw - cacheRead - cacheWrite) : inRaw;
  const effectiveOutput = cli === 'codex' ? Math.max(outRaw, thinkRaw) : outRaw + thinkRaw;
  return estimateExactCostCents(inferPricingKind(model, rawCli), model || rawCli, uncachedInput, effectiveOutput, {
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    env,
  });
}

export function isLocalFreeTurn(rawUsage: DelegateUsage, rawCli: string, model: string): boolean {
  if (rawUsage.billingMode === 'local_free') return true;
  return turnBillingMode(rawCli, {}) === 'local_free' || turnBillingMode(model, {}) === 'local_free';
}

export function hasAnyUsageTokens(usage: DelegateUsage): boolean {
  return (
    (usage.inputTokens ?? 0) > 0 ||
    (usage.outputTokens ?? 0) > 0 ||
    (usage.thinkingTokens ?? 0) > 0 ||
    (usage.cacheReadTokens ?? 0) > 0 ||
    (usage.cacheWriteTokens ?? 0) > 0
  );
}

export function reconcileUsageAndCost(opts: {
  rawUsage: DelegateUsage;
  modelUsage?: readonly ModelUsage[];
  ownerSessionId: string | null;
  rawCli: string;
  driverId?: string;
  model: string;
  targetContinuationKey: string;
  env: NodeJS.ProcessEnv;
  turnSucceeded: boolean;
  sawStepUsage: boolean;
  lookupPriorWatermark: (sid: string | null | undefined) => SessionCumulativeUsage | null;
  runningWatermarks: Map<string, SessionCumulativeUsage>;
}): {
  usage: DelegateUsage;
  costCents: number;
  billingMode?: UsageBillingMode;
  subscriptionEstimatedCents?: number;
  computedWatermark?: SessionCumulativeUsage;
  deltaApplied: boolean;
} {
  const { rawUsage, ownerSessionId, rawCli, targetContinuationKey, env, lookupPriorWatermark, runningWatermarks } = opts;
  const isStepOnly = rawUsage.usageKind === 'step';
  const isCumulativeDriver = isCumulativeSessionUsage({
    usage: { ...rawUsage, usageKind: undefined },
    rawCli,
    targetContinuationKey,
  });
  const isCumulative = !isStepOnly && isCumulativeSessionUsage({ usage: rawUsage, rawCli, targetContinuationKey });
  const prior = (isCumulative || (isStepOnly && isCumulativeDriver)) && ownerSessionId
    ? lookupPriorWatermark(ownerSessionId)
    : null;
  const reconciled = reconcileCumulativeSessionUsage(rawUsage, prior, isCumulative, {
    turnSucceeded: opts.turnSucceeded,
    sawStepUsage: opts.sawStepUsage,
  });
  const usage = reconciled.persistedUsage;
  const computedWatermark =
    isStepOnly && isCumulativeDriver
      ? advanceCumulativeWatermark(prior, usage)
      : reconciled.sessionCumulativeUsage;
  const { cli, model, isMock } = resolveAccountingTarget(rawCli, opts.model);
  const localFree = isLocalFreeTurn(rawUsage, rawCli, model);
  const billing = turnBillingMode(rawCli.trim().replace(/^pool:/i, ''), env);
  // Claude reports list price even for subscription sessions. Other CLIs
  // can report real charges, so preserve their explicit costs.
  const subscription = rawUsage.billingMode === 'subscription_estimated' ||
    (billing === 'subscription_estimated' && cli === 'claude' && rawUsage.billingMode !== 'billed');
  const costCents = localFree || subscription ? 0 : toStrictIntCents(usage.costCents);
  const hasExplicitCost =
    !localFree &&
    ((typeof rawUsage.costCents === 'number' && Number.isFinite(rawUsage.costCents) && rawUsage.costCents > 0) ||
      (typeof prior?.costCents === 'number' &&
        Number.isFinite(prior.costCents) &&
        prior.costCents > 0 &&
        prior.costEstimated !== true));

  let billingMode: UsageBillingMode | undefined;
  let subscriptionEstimatedCents: number | undefined;
  if (localFree) {
    billingMode = 'local_free';
  } else if (isMock) {
    billingMode = undefined;
  } else if (subscription) {
    billingMode = 'subscription_estimated';
    // Zero billed cost from a subscription CLI is not a price quote. Preserve
    // zero deltas from a positive cumulative quote on a resumed session.
    subscriptionEstimatedCents = usage.costCents === undefined || rawUsage.costCents === 0
      ? estimateFallbackTurnCostCents({ usage, rawCli, driverId: opts.driverId, model, env, modelUsage: opts.modelUsage })
      : usage.costCents;
  } else if (billing === 'billed' || costCents > 0 || hasExplicitCost || rawUsage.billingMode === 'billed' || cli === 'api') {
    billingMode = 'billed';
  } else if (hasAnyUsageTokens(usage)) {
    // Subscription CLI returned costCents === 0 / undefined: NEVER overwrite billed `cost_cents`
    // with estimated dollars! Record equivalent estimate strictly as non-billed telemetry.
    billingMode = 'subscription_estimated';
    subscriptionEstimatedCents = estimateFallbackTurnCostCents({ usage, rawCli, driverId: opts.driverId, model, env, modelUsage: opts.modelUsage });
  }

  if (ownerSessionId && computedWatermark) {
    runningWatermarks.set(ownerSessionId, computedWatermark);
  }
  return {
    usage: (localFree || subscription) && usage.costCents !== undefined && usage.costCents !== 0
      ? { ...usage, costCents: 0 }
      : usage,
    costCents,
    ...(billingMode ? { billingMode } : {}),
    ...(subscriptionEstimatedCents !== undefined ? { subscriptionEstimatedCents } : {}),
    computedWatermark,
    deltaApplied: reconciled.deltaApplied,
  };
}
