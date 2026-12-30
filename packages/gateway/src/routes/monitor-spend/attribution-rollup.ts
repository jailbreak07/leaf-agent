import {
  budgetDay,
  classifyActorRole,
  DEFAULT_SENTINEL_BUDGET_CENTS,
  isSentinelBudgetCents,
  normalizeAttributedIssueId,
  type TurnTelemetryRole,
} from '../../../../store/src/index.ts';
import {
  centsToUsd,
  compareId,
  round4,
  roundPct,
  roundUsd,
  sumCents,
  type AttributionAcc,
  type AttributionBucketSummary,
  type ParsedSpendTurn,
  type PreparedActorsContext,
  type SpendBillingMode,
  type SpendMessageAccumState,
  type SpendRowKind,
  type SpendWindowSpec,
} from './types.ts';

export const createAcc = (): AttributionAcc => ({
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

export const createMessageAccumState = (now: number): SpendMessageAccumState => ({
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

export function foldTurnIntoWindowAccum(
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

export function unfoldTurnFromWindowAccum(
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

export function accumulateLegacyActorsFallback(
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

export function finalizeMonitorSpend(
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

export type MonitorSpendPayload = ReturnType<typeof finalizeMonitorSpend>;
