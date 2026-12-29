// Read-only SQLite helpers for Agent OS Observability Phase 2:
// - Bounded indexed `turn_telemetry` diagnostics summary (1h & 24h windows) using single-call
//   multi-path SQL `json_extract` (1 C-level parse per row, never transfers multi-KB `steps`/`frozenHead`)
// - Shared token/cache/role/equivalent-spend extraction for zero-cost OAuth & subscription turns

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { parseCliPrefixFromModel } from '../../platform/src/turn-target.ts';
import { safeParseJson } from './json.ts';

export type TurnTelemetryRole = 'root' | 'delegate' | 'dream';

export interface LatencyPercentileSummary { count: number; p50: number | null; p95: number | null; }

export interface RoleTokenTelemetry {
  turnCount: number; input: number; uncachedInput: number;
  cacheRead: number; cacheWrite: number; output: number; weightedCacheHitRate: number;
}

export interface TurnTelemetryWindowSummary {
  turnCount: number;
  latencyMs: {
    turnWallMs: LatencyPercentileSummary; inboxQueueWaitMs: LatencyPercentileSummary;
    harnessSpawnMs: LatencyPercentileSummary; llmTtftMs: LatencyPercentileSummary;
    thinkingMs: LatencyPercentileSummary; toolExecMs: LatencyPercentileSummary;
  };
  tokens: {
    input: number; uncachedInput: number; cacheRead: number; cacheWrite: number; output: number;
    weightedCacheHitRate: number; byRole: Record<TurnTelemetryRole, RoleTokenTelemetry>;
  };
  faults: {
    nonZeroExitCount: number; nonZeroExitRate: number; alreadyActiveCount: number;
    timeoutCount: number; byErrorCode: Record<string, number>;
  };
  promptTruncationCount: number;
}

export interface TurnTelemetryDiagnostics {
  generatedAt: number; sampledRows: number; truncatedSample: boolean;
  window1h: TurnTelemetryWindowSummary; window24h: TurnTelemetryWindowSummary;
}

export interface ExtractedScalarTokens {
  promptTokens: number; uncachedInputTokens: number; cacheReadTokens: number;
  cacheWriteTokens: number; outputTokens: number;
}

/**
 * Shared prefix of paths passed to SQLite multi-path `json_extract(mm.meta, ...)` so SQLite parses
 * each `messages_meta.meta` blob ONCE in C without transferring multi-KB `steps`/`frozenHead` blobs.
 * Indices [0..13]: usage, inputTokens, uncachedInputTokens, cacheReadTokens, cacheWriteTokens,
 * outputTokens, contextTokens, totalTokens, inputTokensIncludesCache, agySessionId, runtimeMode,
 * continuationKey, delegateProvider, engine.
 */
export const MESSAGE_TOKEN_JSON_EXTRACT_PATHS_SQL = `
  '$.usage', '$.inputTokens', '$.uncachedInputTokens', '$.cacheReadTokens', '$.cacheWriteTokens',
  '$.outputTokens', '$.contextTokens', '$.totalTokens', '$.inputTokensIncludesCache',
  '$.agySessionId', '$.runtimeMode', '$.continuationKey', '$.delegateProvider', '$.engine'`;

const ISSUE_ID_RE = /^I\d+$/i;
const LEGACY_ADDITIVE_ENGINE_RE = /^(?:(?:pool|delegate):)?(?:agy(?:-cli)?|claude(?:-cli|-code)?)$/;
const ALREADY_ACTIVE_RE = /\bturn\s+is\s+already\s+active\b|\bturn_already_active\b/i;
const DEFAULT_MAX_DIAG_ROWS = 5_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type ModelPricingRateTuple = readonly [number, number, number, number];
export type ModelPricingEntry = readonly [string | RegExp, number, number, number, number];

// [pattern, inputPerMillionCents, outputPerMillionCents, cacheReadPerMillionCents, cacheWritePerMillionCents]
// Ordered most-specific pattern first (flash-lite/flash/nano/mini/opus-4-5+ before generic family prefixes).
// Shared with runner pricing (packages/runner/src/pi-core/pi-ai-loader.ts) so API billing and
// CLI subscription equivalent estimates stay aligned.
export const DEFAULT_MODEL_PRICING: ReadonlyArray<ModelPricingEntry> = [
  // OpenAI
  ['gpt-6-mini', 30, 240, 3, 30],
  ['gpt-6.3', 300, 1500, 30, 300],
  ['gpt-6', 250, 1250, 25, 250],
  ['gpt-5.4-nano', 20, 125, 2, 20],
  ['gpt-5.4-mini', 75, 450, 7.5, 75],
  [/gpt-5(?:\.\d+)?-nano(?:$|[/:_.-])/, 5, 40, 0.5, 5],
  [/gpt-5(?:\.\d+)?-mini(?:$|[/:_.-])/, 25, 200, 3, 25],
  ['gpt-5', 250, 1000, 25, 250],
  ['gpt-4.1-nano', 10, 40, 2.5, 10],
  ['gpt-4.1-mini', 40, 160, 10, 40],
  ['gpt-4.1', 200, 800, 50, 200],
  ['gpt-4o-mini', 15, 60, 8, 15],
  ['gpt-4o', 250, 1000, 125, 250],
  [/(?:^|[/:_-])o4-mini(?:$|[/:_.-])/, 110, 440, 27.5, 110],
  [/(?:^|[/:_-])o3-mini(?:$|[/:_.-])/, 110, 440, 55, 110],
  [/(?:^|[/:_-])o3-pro(?:$|[/:_.-])/, 2000, 8000, 2000, 2000],
  [/(?:^|[/:_-])o3(?:$|[/:_.-])/, 200, 800, 50, 200],
  [/(?:^|[/:_-])o1-mini(?:$|[/:_.-])/, 110, 440, 55, 110],
  [/(?:^|[/:_-])o1(?:$|[/:_.-])/, 1500, 6000, 750, 1500],
  // Anthropic
  [/opus-4[.-][5-9](?:$|[/:_.-])/, 500, 2500, 50, 625],
  ['opus', 1500, 7500, 150, 1875],
  ['sonnet', 300, 1500, 30, 375],
  [/haiku-4[.-][5-9](?:$|[/:_.-])/, 100, 500, 10, 125],
  ['haiku', 80, 400, 8, 100],
  // Google Gemini
  ['gemini-4-carbon', 300, 1500, 15, 300],
  ['gemini-4-neon', 75, 375, 7.5, 75],
  ['gemini-helium', 30, 120, 3, 30],
  ['gemini-4-helium', 30, 120, 3, 30],
  ['gemini-4-hydrogen', 15, 60, 2, 15],
  // Standard through 2026-12-31: https://aistudio.google.com/docs/pricing#gemini-3.8-flash
  ['gemini-3.8-flash', 75, 375, 7.5, 75],
  [/gemini-[^/]*flash-lite/, 10, 40, 1, 10],
  ['gemini-3-flash', 50, 300, 5, 50],
  ['gemini-2.5-flash', 30, 250, 3, 30],
  [/gemini-[^/]*flash/, 15, 60, 2, 15],
  ['gemini-', 125, 1000, 13, 125],
  // xAI Grok
  ['grok-code-fast', 20, 150, 2, 20],
  [/grok-4(?:[.-]\d+)?-fast/, 20, 50, 5, 20],
  ['grok-3-mini', 30, 50, 7.5, 30],
  ['grok-4', 300, 1500, 75, 300],
  ['grok-3', 300, 1500, 75, 300],
  ['grok-2', 200, 1000, 50, 200],
  ['grok-', 300, 1500, 75, 300],
  // DeepSeek (reference USD cents/1M: reasoner/r1 ~$0.55/$2.19, chat/v3 ~$0.27/$1.10)
  ['deepseek-reasoner', 55, 219, 14, 55],
  ['deepseek-r1', 55, 219, 14, 55],
  ['deepseek-chat', 27, 110, 7, 27],
  ['deepseek-v3', 27, 110, 7, 27],
  ['deepseek-coder', 27, 110, 7, 27],
  ['deepseek', 27, 110, 7, 27],
  // Qwen / Tongyi (reference USD cents/1M: max ~$1.60/$6.40, plus/coder ~$0.40/$1.20, turbo/flash ~$0.05/$0.20)
  ['qwen3-max', 160, 640, 32, 160],
  ['qwen-max', 160, 640, 32, 160],
  ['qwen3-coder', 40, 120, 8, 40],
  ['qwen-coder', 40, 120, 8, 40],
  ['qwen-plus', 40, 120, 8, 40],
  ['qwq', 40, 120, 8, 40],
  ['qwen-turbo', 5, 20, 1, 5],
  ['qwen-flash', 5, 20, 1, 5],
  ['qwen-long', 5, 20, 1, 5],
  ['qwen', 25, 80, 5, 25],
  // GLM / Zhipu (reference USD cents/1M: flash/air ~$0.10/$0.30, plus/4.5+ ~$0.60/$2.20, base ~$0.30/$1.00)
  ['glm-4.5-flash', 10, 30, 2, 10],
  ['glm-4-flash', 10, 30, 2, 10],
  ['glm-4.5-air', 10, 30, 2, 10],
  ['glm-4-air', 10, 30, 2, 10],
  ['glm-4-plus', 60, 220, 12, 60],
  ['glm-4.5', 60, 220, 12, 60],
  ['glm-4.6', 60, 220, 12, 60],
  ['glm-4.7', 60, 220, 12, 60],
  ['glm-5', 60, 220, 12, 60],
  ['glm-', 30, 100, 6, 30],
  // MiniMax (reference USD cents/1M: ~$0.30/$1.20)
  ['minimax-m2', 30, 120, 6, 30],
  ['minimax-m1', 30, 120, 6, 30],
  ['minimax-text', 30, 120, 6, 30],
  ['minimax', 30, 120, 6, 30],
  ['abab', 30, 120, 6, 30],
  // Moonshot / Kimi (reference USD cents/1M: ~$0.60/$2.50)
  ['kimi-k2', 60, 250, 15, 60],
  ['moonshot', 60, 250, 15, 60],
  ['kimi', 60, 250, 15, 60],
  // Doubao / Seed (reference USD cents/1M: ~$0.15/$0.60)
  ['doubao-', 15, 60, 3, 15],
  ['seed-', 15, 60, 3, 15],
  // Common open-weight models on OpenRouter / compatible APIs
  ['llama-', 20, 60, 4, 20],
  ['mistral', 25, 75, 5, 25],
];

export function matchDefaultModelPricing(model: string | null | undefined): ModelPricingRateTuple | null {
  const norm = (model ?? '').trim().toLowerCase();
  if (!norm) return null;
  for (const [pat, inRate, outRate, readRate, writeRate] of DEFAULT_MODEL_PRICING) {
    if (typeof pat === 'string' ? norm.includes(pat) : pat.test(norm)) {
      return [inRate, outRate, readRate, writeRate];
    }
  }
  return null;
}

// Shared with runner pricing when only the provider is known (CLI default model).
export const PROVIDER_FALLBACK_PRICING = {
  openai: [250, 1000, 125, 250], anthropic: [300, 1500, 30, 375], gemini: [125, 500, 13, 125],
} as const;

const FALLBACK_EQUIVALENT_RATE: readonly [number, number, number, number] = [250, 1000, 25, 250];

const round4 = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000;

const nonNegIntOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;

const nonNegFloorOrUndef = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;

const asObj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const isSqlTruthy = (v: unknown): boolean => v === true || v === 1 || v === 'true';

const isPresentNonFalse = (v: unknown): boolean =>
  v !== null && v !== undefined && v !== false && v !== 0 && v !== 'false' && v !== '';

export function parseExtractedJsonTuple(raw: unknown): unknown[] | null {
  if (typeof raw !== 'string' || raw.length < 2) return null;
  const parsed = safeParseJson(raw);
  return Array.isArray(parsed) ? parsed : null;
}

export function classifyActorRole(
  actorId: string | null | undefined,
  actorKind: string | null | undefined,
): TurnTelemetryRole {
  const id = typeof actorId === 'string' ? actorId.trim() : '';
  if (id.startsWith('dream-')) return 'dream';
  const kind = typeof actorKind === 'string' ? actorKind.trim().toLowerCase() : '';
  if (kind === 'root') return 'root';
  return 'delegate';
}

export function normalizeAttributedIssueId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return ISSUE_ID_RE.test(trimmed) ? trimmed.toUpperCase() : null;
}

export function estimateEquivalentCostCents(
  model: string | null | undefined,
  tokens: {
    uncachedInputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
  },
): number {
  const uncached = Math.max(0, Math.floor(tokens.uncachedInputTokens));
  const cacheRead = Math.max(0, Math.floor(tokens.cacheReadTokens));
  const cacheWrite = Math.max(0, Math.floor(tokens.cacheWriteTokens));
  const output = Math.max(0, Math.floor(tokens.outputTokens));
  if (uncached === 0 && cacheRead === 0 && cacheWrite === 0 && output === 0) return 0;
  const norm = (model ?? '').trim().toLowerCase();
  const parsedCli = parseCliPrefixFromModel(norm);
  const cliDefault = parsedCli && !parsedCli.strippedModel ? parsedCli.cli : null;
  const provider =
    cliDefault === 'codex' ? 'openai'
      : cliDefault === 'claude' ? 'anthropic'
      : cliDefault === 'agy' ? 'gemini'
      : null;
  const hit = matchDefaultModelPricing(norm);
  const [inRate, outRate, readRate, writeRate] = hit
    ?? (provider ? PROVIDER_FALLBACK_PRICING[provider] : FALLBACK_EQUIVALENT_RATE);
  const rawCents =
    (uncached * inRate + output * outRate + cacheRead * readRate + cacheWrite * writeRate) /
    1_000_000;
  // Mirror runner rounding for a recovered CLI turn without a saved estimate.
  if (provider) return Math.round(rawCents);
  return rawCents > 0 ? Math.max(1, Math.ceil(rawCents)) : 0;
}

function isLegacyAdditiveTuple(t: readonly unknown[]): boolean {
  if (typeof t[9] === 'string' && t[9].trim().length > 0) return true;
  const rm = typeof t[10] === 'string' ? t[10].trim().toLowerCase() : '';
  if (rm === 'agy-cli' || rm === 'agy' || rm === 'claude-cli' || rm === 'claude' || rm === 'claude-code') {
    return true;
  }
  const ck = typeof t[11] === 'string' ? t[11].trim().toLowerCase() : '';
  if (ck === 'agy' || ck === 'claude') return true;
  const dp = typeof t[12] === 'string' ? t[12].trim().toLowerCase() : '';
  if (dp === 'agy' || dp === 'claude') return true;
  const eng = typeof t[13] === 'string' ? t[13].trim().toLowerCase() : '';
  return Boolean(eng && LEGACY_ADDITIVE_ENGINE_RE.test(eng));
}

/**
 * Computes exact non-double-counted prompt/cache/output tokens from the 14-element prefix tuple
 * produced by `MESSAGE_TOKEN_JSON_EXTRACT_PATHS_SQL`.
 */
export function extractPromptTokensFromTuple(t: readonly unknown[] | null): ExtractedScalarTokens {
  if (!t) {
    return { promptTokens: 0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  }
  const u = asObj(t[0]);
  const cacheReadTokens = nonNegFloorOrUndef(t[3] ?? u?.cacheReadTokens) ?? 0;
  const cacheWriteTokens = nonNegFloorOrUndef(t[4] ?? u?.cacheWriteTokens) ?? 0;
  const outputTokens = nonNegFloorOrUndef(t[5] ?? u?.outputTokens) ?? 0;
  const uncachedExplicit = nonNegFloorOrUndef(t[2] ?? u?.uncachedInputTokens);
  if (uncachedExplicit !== undefined) {
    return {
      promptTokens: uncachedExplicit + cacheReadTokens + cacheWriteTokens,
      uncachedInputTokens: uncachedExplicit,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
    };
  }
  const input = nonNegFloorOrUndef(t[1] ?? u?.inputTokens) ?? 0;
  if (input === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) {
    return { promptTokens: 0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens };
  }
  const asBoolFlag = (v: unknown): boolean | undefined =>
    v === true || v === 1 ? true : v === false || v === 0 ? false : undefined;
  const includesCache = asBoolFlag(u?.inputTokensIncludesCache) ?? asBoolFlag(t[8]);
  let promptTokens: number;
  if (includesCache === true) {
    promptTokens = Math.max(input, cacheReadTokens + cacheWriteTokens);
  } else if (includesCache === false || isLegacyAdditiveTuple(t)) {
    promptTokens = input + cacheReadTokens + cacheWriteTokens;
  } else {
    const ctx = nonNegFloorOrUndef(t[6] ?? u?.contextTokens) ?? 0;
    const total = nonNegFloorOrUndef(u?.totalTokens ?? t[7]);
    const subsetByContext =
      ctx > 0 &&
      cacheReadTokens > 0 &&
      input >= cacheReadTokens &&
      ctx <= input + cacheWriteTokens &&
      (total === undefined || total < input + cacheReadTokens + outputTokens);
    const subsetByTotal =
      total !== undefined &&
      (cacheReadTokens > 0 || cacheWriteTokens > 0) &&
      input >= cacheReadTokens + cacheWriteTokens &&
      total <= input + outputTokens;
    promptTokens =
      subsetByContext || subsetByTotal
        ? Math.max(input, cacheReadTokens + cacheWriteTokens)
        : input + cacheReadTokens + cacheWriteTokens;
  }
  return {
    promptTokens,
    uncachedInputTokens: Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens),
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
  };
}

function summarizePercentiles(values: number[]): LatencyPercentileSummary {
  const n = values.length;
  if (n === 0) return { count: 0, p50: null, p95: null };
  const sorted = [...values].sort((a, b) => a - b);
  const p50Idx = Math.min(n - 1, Math.max(0, Math.ceil(0.5 * n) - 1));
  const p95Idx = Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1));
  return { count: n, p50: sorted[p50Idx]!, p95: sorted[p95Idx]! };
}

interface WindowAcc {
  turnCount: number;
  turnWallMs: number[]; inboxQueueWaitMs: number[]; harnessSpawnMs: number[];
  llmTtftMs: number[]; thinkingMs: number[]; toolExecMs: number[];
  input: number; uncachedInput: number; cacheRead: number; cacheWrite: number; output: number;
  byRole: Record<TurnTelemetryRole, { turnCount: number; input: number; uncachedInput: number; cacheRead: number; cacheWrite: number; output: number }>;
  nonZeroExitCount: number; alreadyActiveCount: number; timeoutCount: number;
  byErrorCode: Map<string, number>; promptTruncationCount: number;
}

function createWindowAcc(): WindowAcc {
  const emptyRole = () => ({ turnCount: 0, input: 0, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  return {
    turnCount: 0, turnWallMs: [], inboxQueueWaitMs: [], harnessSpawnMs: [], llmTtftMs: [], thinkingMs: [], toolExecMs: [],
    input: 0, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0,
    byRole: { root: emptyRole(), delegate: emptyRole(), dream: emptyRole() },
    nonZeroExitCount: 0, alreadyActiveCount: 0, timeoutCount: 0, byErrorCode: new Map(), promptTruncationCount: 0,
  };
}

interface TelemetryTupleRow {
  actor_id: string;
  kind: string;
  created_at: number;
  actor_kind: string | null;
  summary_already_active: number | null;
  ext: string | null;
}

function recordTupleRowIntoWindow(
  acc: WindowAcc,
  role: TurnTelemetryRole,
  kind: string,
  t: readonly unknown[] | null,
  tokens: ExtractedScalarTokens,
  summaryAlreadyActive: boolean,
): void {
  acc.turnCount += 1;
  const timingObj = t ? asObj(t[14]) : null;
  const turnWallMs = nonNegIntOrNull(timingObj?.turnWallMs ?? t?.[15]);
  const inboxQueueWaitMs = nonNegIntOrNull(timingObj?.inboxQueueWaitMs);
  const harnessSpawnMs = nonNegIntOrNull(timingObj?.harnessSpawnMs);
  const llmTtftMs = nonNegIntOrNull(timingObj?.llmTtftMs);
  const thinkingMs = nonNegIntOrNull(timingObj?.thinkingMs);
  const toolExecMs = nonNegIntOrNull(timingObj?.toolExecMs);
  if (turnWallMs !== null) acc.turnWallMs.push(turnWallMs);
  if (inboxQueueWaitMs !== null) acc.inboxQueueWaitMs.push(inboxQueueWaitMs);
  if (harnessSpawnMs !== null) acc.harnessSpawnMs.push(harnessSpawnMs);
  if (llmTtftMs !== null) acc.llmTtftMs.push(llmTtftMs);
  if (thinkingMs !== null) acc.thinkingMs.push(thinkingMs);
  if (toolExecMs !== null) acc.toolExecMs.push(toolExecMs);

  acc.input += tokens.promptTokens;
  acc.uncachedInput += tokens.uncachedInputTokens;
  acc.cacheRead += tokens.cacheReadTokens;
  acc.cacheWrite += tokens.cacheWriteTokens;
  acc.output += tokens.outputTokens;

  const rb = acc.byRole[role];
  rb.turnCount += 1;
  rb.input += tokens.promptTokens;
  rb.uncachedInput += tokens.uncachedInputTokens;
  rb.cacheRead += tokens.cacheReadTokens;
  rb.cacheWrite += tokens.cacheWriteTokens;
  rb.output += tokens.outputTokens;

  const rawExit = t?.[16];
  const exitCode = typeof rawExit === 'number' && Number.isFinite(rawExit) ? Math.trunc(rawExit) : null;
  const timedOut = isSqlTruthy(t?.[17]);
  const aborted = isSqlTruthy(t?.[18]);
  const failed = isSqlTruthy(t?.[19]);
  const isNonZeroExit =
    (exitCode !== null && exitCode !== 0) ||
    (failed && !aborted) ||
    kind === 'error';
  if (isNonZeroExit) acc.nonZeroExitCount += 1;

  const rawErr = t?.[20];
  const rawErrorCode = typeof rawErr === 'string' && rawErr.trim() ? rawErr.trim() : null;
  const rawRetry = t?.[22];
  const hasTurnRetryFailure = isPresentNonFalse(rawRetry);
  const isCleanZeroExitSuccess =
    exitCode === 0 &&
    !failed &&
    !timedOut &&
    !aborted &&
    !hasTurnRetryFailure &&
    kind !== 'error' &&
    kind !== 'turn_interrupted';
  const sanitizedRawErrorCode =
    isCleanZeroExitSuccess && rawErrorCode === 'turn_already_active' ? null : rawErrorCode;
  const retryReason = asObj(rawRetry)?.reason;
  const retryAlreadyActive = typeof retryReason === 'string' && ALREADY_ACTIVE_RE.test(retryReason);
  const isAlreadyActiveFallback =
    !aborted && (isNonZeroExit || hasTurnRetryFailure) && (summaryAlreadyActive || retryAlreadyActive);
  const effectiveErrorCode =
    isAlreadyActiveFallback && (sanitizedRawErrorCode === null || sanitizedRawErrorCode === 'harness_nonzero_exit')
      ? 'turn_already_active'
      : sanitizedRawErrorCode ??
        (timedOut
          ? 'timeout'
          : aborted
            ? 'user_abort'
            : isNonZeroExit
              ? 'harness_nonzero_exit'
              : null);
  if (effectiveErrorCode) {
    acc.byErrorCode.set(effectiveErrorCode, (acc.byErrorCode.get(effectiveErrorCode) ?? 0) + 1);
  }
  if (effectiveErrorCode === 'turn_already_active') acc.alreadyActiveCount += 1;
  if (timedOut || effectiveErrorCode === 'timeout' || effectiveErrorCode === 'ttft_timeout') {
    acc.timeoutCount += 1;
  }
  if (isSqlTruthy(t?.[21])) acc.promptTruncationCount += 1;
}

function finalizeWindow(acc: WindowAcc): TurnTelemetryWindowSummary {
  const byRole = {} as Record<TurnTelemetryRole, RoleTokenTelemetry>;
  for (const role of ['root', 'delegate', 'dream'] as const) {
    const rb = acc.byRole[role];
    byRole[role] = {
      turnCount: rb.turnCount,
      input: rb.input,
      uncachedInput: rb.uncachedInput,
      cacheRead: rb.cacheRead,
      cacheWrite: rb.cacheWrite,
      output: rb.output,
      weightedCacheHitRate: rb.input > 0 ? round4(rb.cacheRead / rb.input) : 0,
    };
  }
  const byErrorCode: Record<string, number> = {};
  for (const [code, count] of [...acc.byErrorCode.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    byErrorCode[code] = count;
  }
  return {
    turnCount: acc.turnCount,
    latencyMs: {
      turnWallMs: summarizePercentiles(acc.turnWallMs),
      inboxQueueWaitMs: summarizePercentiles(acc.inboxQueueWaitMs),
      harnessSpawnMs: summarizePercentiles(acc.harnessSpawnMs),
      llmTtftMs: summarizePercentiles(acc.llmTtftMs),
      thinkingMs: summarizePercentiles(acc.thinkingMs),
      toolExecMs: summarizePercentiles(acc.toolExecMs),
    },
    tokens: {
      input: acc.input,
      uncachedInput: acc.uncachedInput,
      cacheRead: acc.cacheRead,
      cacheWrite: acc.cacheWrite,
      output: acc.output,
      weightedCacheHitRate: acc.input > 0 ? round4(acc.cacheRead / acc.input) : 0,
      byRole,
    },
    faults: {
      nonZeroExitCount: acc.nonZeroExitCount,
      nonZeroExitRate: acc.turnCount > 0 ? round4(acc.nonZeroExitCount / acc.turnCount) : 0,
      alreadyActiveCount: acc.alreadyActiveCount,
      timeoutCount: acc.timeoutCount,
      byErrorCode,
    },
    promptTruncationCount: acc.promptTruncationCount,
  };
}

// SQLite can merge four descending index ranges and stop at the sample
// boundary. Keep the join and JSON extraction outside that bounded stream.
const TELEMETRY_RANGES = ['assistant', 'delegate', 'error', 'turn_interrupted'].map(kind =>
  `SELECT mm.actor_id, mm.kind, mm.created_at, mm.summary, mm.meta
   FROM messages_meta mm
   WHERE mm.kind = '${kind}' AND mm.created_at >= (SELECT cutoff FROM bounds)`,
).join('\n  UNION ALL\n  ');

export const TURN_TELEMETRY_QUERY_SQL = `WITH bounds(cutoff) AS (VALUES (?))
SELECT
  sample.actor_id,
  sample.kind,
  sample.created_at,
  a.kind AS actor_kind,
  CASE WHEN instr(lower(sample.summary), 'turn is already active') > 0 OR instr(lower(sample.summary), 'turn_already_active') > 0 THEN 1 ELSE 0 END AS summary_already_active,
  CASE WHEN json_valid(sample.meta) THEN json_extract(
    sample.meta,
    ${MESSAGE_TOKEN_JSON_EXTRACT_PATHS_SQL},
    '$.timing', '$.durationMs', '$.exitCode', '$.timedOut', '$.aborted', '$.failed',
    '$.errorCode', '$.promptTruncation.truncated', '$.turnRetry'
  ) END AS ext
FROM (
  ${TELEMETRY_RANGES}
  ORDER BY created_at DESC LIMIT ?
) sample
LEFT JOIN actors a ON a.id = sample.actor_id`;

const telemetryStmtCache = new WeakMap<DatabaseSync, StatementSync>();

function getTelemetryStmt(db: DatabaseSync): StatementSync {
  let stmt = telemetryStmtCache.get(db);
  if (!stmt) {
    // Uses idx_messages_kind_created (kind, created_at) with single-pass multi-path json_extract.
    stmt = db.prepare(TURN_TELEMETRY_QUERY_SQL);
    telemetryStmtCache.set(db, stmt);
  }
  return stmt;
}

export function queryTurnTelemetryDiagnostics(
  db: DatabaseSync,
  opts?: { nowMs?: number; maxRows?: number },
): TurnTelemetryDiagnostics {
  const nowMs = opts?.nowMs ?? Date.now();
  const maxRows = Math.max(1, Math.min(50_000, Math.floor(opts?.maxRows ?? DEFAULT_MAX_DIAG_ROWS)));
  const cutoff24h = nowMs - DAY_MS;
  const cutoff1h = nowMs - HOUR_MS;
  const stmt = getTelemetryStmt(db);
  const rows = stmt.all(cutoff24h, maxRows + 1) as unknown as TelemetryTupleRow[];
  const truncatedSample = rows.length > maxRows;
  const sampled = truncatedSample ? rows.slice(0, maxRows) : rows;

  const acc1h = createWindowAcc();
  const acc24h = createWindowAcc();

  for (const row of sampled) {
    const role = classifyActorRole(row.actor_id, row.actor_kind);
    const tuple = parseExtractedJsonTuple(row.ext);
    const tokens = extractPromptTokensFromTuple(tuple);
    const summaryAlreadyActive = row.summary_already_active === 1;
    recordTupleRowIntoWindow(acc24h, role, row.kind, tuple, tokens, summaryAlreadyActive);
    if (Number(row.created_at) >= cutoff1h) {
      recordTupleRowIntoWindow(acc1h, role, row.kind, tuple, tokens, summaryAlreadyActive);
    }
  }

  return {
    generatedAt: nowMs,
    sampledRows: sampled.length,
    truncatedSample,
    window1h: finalizeWindow(acc1h),
    window24h: finalizeWindow(acc24h),
  };
}
