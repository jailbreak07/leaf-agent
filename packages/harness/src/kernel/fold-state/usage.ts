// Per-scope cumulative, turn-total, and step token/cost usage accounting for folded session state.

import {
  addUsageSnapshots,
  computeUsageTotalTokens,
  emptyUsageSnapshot,
  type HarnessEvent,
  type UsageSnapshot,
} from '../../contracts/records.ts';
import type { ContextUsageSnapshot } from '../../contracts/session.ts';
import type { FoldedSessionState, ScopeUsageAccumulator } from './state.ts';

const ROOT_USAGE_SCOPE_KEY = '__root__';

function makeUsageScopeKey(isRoot: boolean, sessionId: string, agentPath: readonly string[]): string {
  return isRoot ? ROOT_USAGE_SCOPE_KEY : JSON.stringify([sessionId, agentPath]);
}

const safeNonNegUsageInt = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(v)) : 0;

function mergeCumulativeUsage(
  prev: UsageSnapshot,
  next: UsageSnapshot,
  opts?: { readonly carryPrevContext?: boolean },
): UsageSnapshot {
  const inputTokens = safeNonNegUsageInt(next.inputTokens);
  const outputTokens = safeNonNegUsageInt(next.outputTokens);
  const thinkingTokens = next.thinkingTokens !== undefined ? safeNonNegUsageInt(next.thinkingTokens) : safeNonNegUsageInt(prev.thinkingTokens);
  const cacheReadTokens = next.cacheReadTokens !== undefined ? safeNonNegUsageInt(next.cacheReadTokens) : safeNonNegUsageInt(prev.cacheReadTokens);
  const cacheWriteTokens = next.cacheWriteTokens !== undefined ? safeNonNegUsageInt(next.cacheWriteTokens) : safeNonNegUsageInt(prev.cacheWriteTokens);
  const nextCtx = safeNonNegUsageInt(next.contextTokens);
  const prevCtx = safeNonNegUsageInt(prev.contextTokens);
  const contextTokens =
    nextCtx > 0
      ? nextCtx
      : (opts?.carryPrevContext && prevCtx > 0 ? prevCtx : undefined);
  const nextCost = typeof next.costCents === 'number' && Number.isFinite(next.costCents) && next.costCents >= 0
    ? Math.round(next.costCents * 1e6) / 1e6
    : undefined;
  const prevCost = typeof prev.costCents === 'number' && Number.isFinite(prev.costCents) && prev.costCents > 0
    ? Math.round(prev.costCents * 1e6) / 1e6
    : undefined;
  const costCents = nextCost ?? prevCost;
  const usageKind = next.usageKind ?? 'cumulative_session';
  const inputTokensIncludesCache = next.inputTokensIncludesCache ?? prev.inputTokensIncludesCache;
  // Inferred step sums cannot replace a resumed session's token history.
  if (next.costOnly) {
    return { ...prev, usageKind, costCents, ...(contextTokens !== undefined ? { contextTokens } : {}) };
  }
  const mergedWithoutTotal: UsageSnapshot = {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(typeof inputTokensIncludesCache === 'boolean' ? { inputTokensIncludesCache } : {}),
    usageKind,
    ...(costCents !== undefined ? { costCents } : {}),
  };
  const explicitNextTotal =
    typeof next.totalTokens === 'number' && Number.isFinite(next.totalTokens) && next.totalTokens >= 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(next.totalTokens))
      : undefined;
  const totalTokens = explicitNextTotal ?? computeUsageTotalTokens(mergedWithoutTotal);
  return { ...mergedWithoutTotal, totalTokens };
}

function sumAllUsageScopes(scopes: Readonly<Record<string, ScopeUsageAccumulator>>): UsageSnapshot {
  let acc = emptyUsageSnapshot();
  const root = scopes[ROOT_USAGE_SCOPE_KEY];
  if (root) acc = addUsageSnapshots(acc, root.total);
  for (const key of Object.keys(scopes)) {
    if (key === ROOT_USAGE_SCOPE_KEY) continue;
    // Context occupancy and the root provider's accounting convention
    // describe one session. Only the counters and charges are additive.
    const child = scopes[key]!.total;
    acc = addUsageSnapshots(acc, { ...child, contextTokens: undefined, inputTokensIncludesCache: undefined, usageKind: undefined });
  }
  return acc;
}

export function resetRootTurnUsageAnchor(
  scopes: Readonly<Record<string, ScopeUsageAccumulator>> | undefined,
): Readonly<Record<string, ScopeUsageAccumulator>> {
  const current = scopes ?? {};
  const root = current[ROOT_USAGE_SCOPE_KEY];
  if (!root || !root.hasStepInTurn) return current;
  return {
    ...current,
    [ROOT_USAGE_SCOPE_KEY]: { total: root.total, turnBase: root.total, hasStepInTurn: false },
  };
}

export function reduceUsageUpdatedEvent(
  base: FoldedSessionState,
  event: Extract<HarnessEvent, { type: 'usage_updated' }>,
  isRoot: boolean,
): FoldedSessionState {
  const kind = event.usageKind ?? event.usage.usageKind;
  const scopeKey = makeUsageScopeKey(isRoot, event.sessionId, event.agentPath);
  const prevScopes = base.usageScopes ?? {};
  const defaultTotal = isRoot ? base.usage.root : emptyUsageSnapshot();
  const curScope: ScopeUsageAccumulator = prevScopes[scopeKey] ?? {
    total: defaultTotal,
    turnBase: defaultTotal,
    hasStepInTurn: false,
  };
  let nextScope: ScopeUsageAccumulator;
  if (
    kind === 'cumulative_session' ||
    (kind === 'turn_total' &&
      (curScope.total.usageKind === 'cumulative_session' ||
        (curScope.hasStepInTurn && curScope.turnBase.usageKind === 'cumulative_session')))
  ) {
    const nextTotal = mergeCumulativeUsage(
      curScope.total,
      { ...event.usage, usageKind: 'cumulative_session' },
      { carryPrevContext: curScope.hasStepInTurn },
    );
    nextScope = { total: nextTotal, turnBase: nextTotal, hasStepInTurn: false };
  } else if (kind === 'turn_total') {
    // A price-only result replaces step charges but leaves all token counters intact.
    const anchor = curScope.hasStepInTurn && event.usage.costOnly
      ? { ...curScope.total, costCents: curScope.turnBase.costCents }
      : curScope.hasStepInTurn ? curScope.turnBase : curScope.total;
    const stepCostDelta = curScope.hasStepInTurn
      ? Math.max(0, (curScope.total.costCents ?? 0) - (curScope.turnBase.costCents ?? 0))
      : 0;
    const computedTotal = event.usage.totalTokens ?? computeUsageTotalTokens(event.usage);
    const carriedContextTokens =
      event.usage.contextTokens === undefined &&
      curScope.hasStepInTurn &&
      curScope.total.contextTokens !== undefined &&
      curScope.total.contextTokens > 0
        ? curScope.total.contextTokens
        : undefined;
    const turnSnapshot: UsageSnapshot = {
      ...event.usage,
      totalTokens: computedTotal,
      usageKind: 'turn_total',
      ...(carriedContextTokens !== undefined ? { contextTokens: carriedContextTokens } : {}),
      ...(event.usage.costCents === undefined && stepCostDelta > 0 ? { costCents: stepCostDelta } : {}),
    };
    const nextTotal = addUsageSnapshots(anchor, turnSnapshot);
    nextScope = { total: nextTotal, turnBase: nextTotal, hasStepInTurn: false };
  } else {
    const turnBase = curScope.hasStepInTurn ? curScope.turnBase : curScope.total;
    const nextTotal = addUsageSnapshots(
      curScope.total,
      kind ? { ...event.usage, usageKind: kind } : event.usage,
    );
    nextScope = { total: nextTotal, turnBase, hasStepInTurn: true };
  }
  const nextScopes: Record<string, ScopeUsageAccumulator> = {
    ...prevScopes,
    ...(prevScopes[ROOT_USAGE_SCOPE_KEY] || isRoot
      ? {}
      : { [ROOT_USAGE_SCOPE_KEY]: { total: base.usage.root, turnBase: base.usage.root, hasStepInTurn: false } }),
    [scopeKey]: nextScope,
  };
  const nextRoot = nextScopes[ROOT_USAGE_SCOPE_KEY]?.total ?? base.usage.root;
  const nextWithChildren = sumAllUsageScopes(nextScopes);
  if (!isRoot) {
    return {
      ...base,
      usage: { root: nextRoot, withChildren: nextWithChildren },
      usageScopes: nextScopes,
    };
  }
  const rawUsedTokens = event.contextTokens ?? event.usage.contextTokens;
  const usedTokens =
    typeof rawUsedTokens === 'number' && Number.isFinite(rawUsedTokens) && rawUsedTokens > 0
      ? Math.floor(rawUsedTokens)
      : undefined;
  const windowTokens = event.contextWindow ?? base.contextUsage?.window;
  const nextContext: ContextUsageSnapshot | null =
    usedTokens !== undefined && windowTokens !== undefined
      ? { used: usedTokens, window: windowTokens, ...(event.stale ? { stale: true } : {}) }
      : base.contextUsage;
  return {
    ...base,
    usage: { root: nextRoot, withChildren: nextWithChildren },
    usageScopes: nextScopes,
    contextUsage: nextContext,
  };
}
