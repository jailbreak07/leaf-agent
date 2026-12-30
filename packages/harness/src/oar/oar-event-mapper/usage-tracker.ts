// Stateful per-session OAR usage, token delta, and cumulative cost tracker.
// Zero top-level await.

import {
  validContextWindow,
  type RuntimeEventBody,
  type UsageKind,
  type UsageSnapshot,
} from '../../contracts/records.ts';
import { asNonNegNum, asObj } from './scrubber.ts';

export interface OarUsageMapContext {
  readonly sessionId: string;
  readonly isRoot: boolean;
  readonly agentPath: readonly string[];
  readonly native: unknown;
  readonly frameHasTurnEnded: boolean;
  readonly frameType?: string;
}

export interface OarUsageTracker {
  extractAssistantStepUsage(ctx: OarUsageMapContext): RuntimeEventBody | null;
  mapUsageEvent(ev: Record<string, unknown>, ctx: OarUsageMapContext): RuntimeEventBody | null;
  onRootPromptRequested(): void;
  onRootTurnStarted(): void;
  onRootTurnEnded(): void;
  onRootExited(): void;
  clear(): void;
}

interface ProcessTokenTotals {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly reasoning?: number;
}

const roundCostCents = (value: number): number => Math.round(value * 1e6) / 1e6;

function extractOarCostSample(
  report: Record<string, unknown>,
  nativeObj: Record<string, unknown> | null,
  frameType: string | undefined,
): { readonly cents: number; readonly cumulative: boolean } | null {
  const tokenUsage = asObj(nativeObj?.tokenUsage);
  const tokenTotal = asObj(tokenUsage?.total);
  const isCumFrame = frameType === 'thread/tokenUsage/updated' || frameType === 'oar/thread/tokenUsage/updated';
  const centsFrom = (o: Record<string, unknown> | null): number | undefined =>
    o ? (asNonNegNum(o.costCents) ?? asNonNegNum(o.cost_cents)) : undefined;
  const usdFrom = (o: Record<string, unknown> | null): number | undefined =>
    o ? (asNonNegNum(o.total_cost_usd) ?? asNonNegNum(o.totalCostUsd) ?? asNonNegNum(o.cost_usd) ?? asNonNegNum(o.costUsd)) : undefined;

  const rCents = centsFrom(report);
  if (rCents !== undefined) return { cents: roundCostCents(rCents), cumulative: false };
  const nCents = centsFrom(nativeObj);
  if (nCents !== undefined) return { cents: roundCostCents(nCents), cumulative: isCumFrame };
  const tuCents = centsFrom(tokenUsage) ?? centsFrom(tokenTotal);
  if (tuCents !== undefined) return { cents: roundCostCents(tuCents), cumulative: true };

  const rUsd = usdFrom(report) ?? asNonNegNum(asObj(report.cost)?.totalUsd) ?? asNonNegNum(asObj(report.cost)?.usd);
  if (rUsd !== undefined) return { cents: roundCostCents(rUsd * 100), cumulative: false };
  if (!nativeObj) return null;
  const nUsd = usdFrom(nativeObj) ?? usdFrom(asObj(nativeObj.usage)) ?? usdFrom(asObj(nativeObj.result));
  if (nUsd !== undefined) return { cents: roundCostCents(nUsd * 100), cumulative: isCumFrame };
  const tuUsd = usdFrom(tokenUsage) ?? usdFrom(tokenTotal);
  return tuUsd !== undefined ? { cents: roundCostCents(tuUsd * 100), cumulative: true } : null;
}

export function createOarUsageTracker(deps: {
  readonly fallbackContextWindow?: number;
  readonly resumed?: boolean;
}): OarUsageTracker {
  const fallbackContextWindow = validContextWindow(deps.fallbackContextWindow);
  // Upstream `@botiverse/oar` reports per-process running totals starting from 0 when a Session opens
  // (even when resuming an existing externalSessionId). Convert those in-process totals into per-event
  // deltas with `usageKind: 'turn_total'` so fold-state accumulates within a process while downstream
  // cross-process accounting never subtracts an earlier process's persisted watermark on cold resume.
  const lastProcessTokensByScope = new Map<string, ProcessTokenTotals>();
  const assistantUsageHighWaterByMsgId = new Map<string, { contextTokens: number; outputTokens: number }>();
  const lastNativeCumulativeCostByScope = new Map<string, number>();
  const pendingCostByScope = new Map<string, number>();
  let awaitingCumulativeCostBaseline = Boolean(deps.resumed);
  const stepUsageScopes = new Set<string>();

  return {
    onRootPromptRequested(): void {
      assistantUsageHighWaterByMsgId.clear();
      stepUsageScopes.clear();
    },
    onRootTurnStarted(): void {
      assistantUsageHighWaterByMsgId.clear();
      stepUsageScopes.clear();
      awaitingCumulativeCostBaseline = false;
    },
    onRootTurnEnded(): void {
      stepUsageScopes.clear();
    },
    onRootExited(): void {
      assistantUsageHighWaterByMsgId.clear();
      stepUsageScopes.clear();
    },
    clear(): void {
      lastProcessTokensByScope.clear();
      assistantUsageHighWaterByMsgId.clear();
      lastNativeCumulativeCostByScope.clear();
      pendingCostByScope.clear();
      awaitingCumulativeCostBaseline = false;
      stepUsageScopes.clear();
    },
    extractAssistantStepUsage(ctx: OarUsageMapContext): RuntimeEventBody | null {
      const nativeObj = asObj(ctx.native);
      if (!nativeObj || nativeObj.type !== 'assistant') return null;
      if (ctx.isRoot && typeof nativeObj.parent_tool_use_id === 'string' && nativeObj.parent_tool_use_id.trim().length > 0) {
        return null;
      }
      const msg = asObj(nativeObj.message);
      if (!msg || msg.model === '<synthetic>') return null;
      const rawUsage = asObj(msg.usage);
      if (!rawUsage) return null;
      const inputTokens = asNonNegNum(rawUsage.input_tokens);
      const cacheReadTokens = asNonNegNum(rawUsage.cache_read_input_tokens);
      const cacheWriteTokens = asNonNegNum(rawUsage.cache_creation_input_tokens);
      const outputTokens = asNonNegNum(rawUsage.output_tokens) ?? 0;
      if (inputTokens === undefined && cacheReadTokens === undefined && cacheWriteTokens === undefined) return null;
      const inTok = inputTokens ?? 0;
      const contextTokens = inTok + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
      if (contextTokens <= 0) return null;
      const scopeKey = JSON.stringify([ctx.sessionId, ctx.agentPath]);
      const msgId = typeof msg.id === 'string' && msg.id.trim() ? JSON.stringify([scopeKey, msg.id.trim()]) : null;
      let emitIn = inTok;
      let emitCacheRead = cacheReadTokens;
      let emitCacheWrite = cacheWriteTokens;
      let emitOut = outputTokens;
      if (msgId) {
        const prev = assistantUsageHighWaterByMsgId.get(msgId);
        if (prev) {
          const outDelta = Math.max(0, outputTokens - prev.outputTokens);
          if (outDelta === 0 && contextTokens <= prev.contextTokens) return null;
          emitIn = 0;
          emitCacheRead = undefined;
          emitCacheWrite = undefined;
          emitOut = outDelta;
          assistantUsageHighWaterByMsgId.set(msgId, {
            contextTokens: Math.max(prev.contextTokens, contextTokens),
            outputTokens: Math.max(prev.outputTokens, outputTokens),
          });
        } else {
          assistantUsageHighWaterByMsgId.set(msgId, { contextTokens, outputTokens });
        }
      }
      const usageSnap: UsageSnapshot = {
        inputTokens: emitIn,
        outputTokens: emitOut,
        ...(emitCacheRead !== undefined ? { cacheReadTokens: emitCacheRead } : {}),
        ...(emitCacheWrite !== undefined ? { cacheWriteTokens: emitCacheWrite } : {}),
        contextTokens,
        totalTokens: emitIn + (emitCacheRead ?? 0) + (emitCacheWrite ?? 0) + emitOut,
        inputTokensIncludesCache: false,
        usageKind: 'step',
      };
      stepUsageScopes.add(scopeKey);
      return {
        type: 'usage_updated',
        usage: usageSnap,
        usageKind: 'step',
        contextTokens,
        ...(fallbackContextWindow !== undefined ? { contextWindow: fallbackContextWindow } : {}),
      };
    },
    mapUsageEvent(ev: Record<string, unknown>, ctx: OarUsageMapContext): RuntimeEventBody | null {
      const report = asObj(ev.usage);
      if (!report) return null;
      // Prefer per-scope `report.tokens` over `report.total` so fold-state does not double-count subagents.
      const totals = asObj(report.tokens) ?? asObj(report.total);
      const context = asObj(report.context);
      const contextTokens = asNonNegNum(context?.tokens);
      const reportedWindow = validContextWindow(context?.contextWindow);
      const contextWindow = reportedWindow ?? fallbackContextWindow;
      const stale = context?.stale === true;
      const nativeObj = asObj(ctx.native);
      const costSample = extractOarCostSample(report, nativeObj, ctx.frameType);
      const scopeKey = JSON.stringify([ctx.sessionId, ctx.agentPath]);
      // OAR already attributes each frame to an agent path. A child
      // token update need not repeat the tool call that created it.
      if (costSample) {
        let delta: number | undefined = costSample.cents;
        if (costSample.cumulative) {
          const previous = lastNativeCumulativeCostByScope.get(scopeKey);
          lastNativeCumulativeCostByScope.set(scopeKey, costSample.cents);
          if (previous === undefined && ctx.isRoot && awaitingCumulativeCostBaseline) {
            // The resumed session first re-reports its pre-turn balance.
            awaitingCumulativeCostBaseline = false;
            delta = undefined;
          } else if (previous !== undefined && costSample.cents >= previous) {
            delta = roundCostCents(costSample.cents - previous);
          }
        }
        if (delta !== undefined) {
          pendingCostByScope.set(scopeKey, roundCostCents((pendingCostByScope.get(scopeKey) ?? 0) + delta));
        }
      }
      const emittedCostCents = pendingCostByScope.get(scopeKey);
      if (
        !totals &&
        contextTokens === undefined &&
        reportedWindow === undefined &&
        (emittedCostCents === undefined || (ctx.isRoot && !ctx.frameHasTurnEnded))
      ) {
        return null;
      }
      pendingCostByScope.delete(scopeKey);
      let usageKind: UsageKind;
      let usageSnap: UsageSnapshot;
      if (totals) {
        const input = asNonNegNum(totals.input) ?? 0;
        const output = asNonNegNum(totals.output) ?? 0;
        const cacheRead = asNonNegNum(totals.cacheRead);
        const cacheWrite = asNonNegNum(totals.cacheWrite);
        const reasoning = asNonNegNum(totals.reasoning);
        const prev = lastProcessTokensByScope.get(scopeKey);
        const reset = prev !== undefined && (input < prev.input || output < prev.output);
        const dInput = !prev || reset ? input : input - prev.input;
        const dOutput = !prev || reset ? output : output - prev.output;
        const deltaOptional = (curr: number | undefined, prior: number | undefined): number | undefined =>
          curr === undefined
            ? undefined
            : reset || prior === undefined
              ? curr
              : curr >= prior
                ? curr - prior
                : 0;
        const nextHighWater = (curr: number | undefined, prior: number | undefined): number | undefined =>
          curr !== undefined ? (reset ? curr : Math.max(prior ?? 0, curr)) : !reset ? prior : undefined;
        const dCacheRead = deltaOptional(cacheRead, prev?.cacheRead);
        const dCacheWrite = deltaOptional(cacheWrite, prev?.cacheWrite);
        const dReasoning = deltaOptional(reasoning, prev?.reasoning);
        const nextCacheRead = nextHighWater(cacheRead, prev?.cacheRead);
        const nextCacheWrite = nextHighWater(cacheWrite, prev?.cacheWrite);
        const nextReasoning = nextHighWater(reasoning, prev?.reasoning);
        lastProcessTokensByScope.set(scopeKey, {
          input,
          output,
          ...(nextCacheRead !== undefined ? { cacheRead: nextCacheRead } : {}),
          ...(nextCacheWrite !== undefined ? { cacheWrite: nextCacheWrite } : {}),
          ...(nextReasoning !== undefined ? { reasoning: nextReasoning } : {}),
        });
        stepUsageScopes.delete(scopeKey);
        usageKind = 'turn_total';
        usageSnap = {
          inputTokens: dInput,
          outputTokens: dOutput,
          ...(dCacheRead !== undefined ? { cacheReadTokens: dCacheRead } : {}),
          ...(dCacheWrite !== undefined ? { cacheWriteTokens: dCacheWrite } : {}),
          ...(dReasoning !== undefined ? { thinkingTokens: dReasoning } : {}),
          totalTokens: dInput + dOutput,
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          inputTokensIncludesCache: true,
          usageKind,
          ...(emittedCostCents !== undefined ? { costCents: emittedCostCents } : {}),
        };
      } else {
        // Context-only usage updates carry 0 token delta. Preserve in-flight assistant step
        // tokens by emitting `'step'` while step usage is active in the current turn.
        usageKind = stepUsageScopes.has(scopeKey) ? 'step' : 'turn_total';
        usageSnap = {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          usageKind,
          ...(emittedCostCents !== undefined ? { costCents: emittedCostCents } : {}),
        };
      }
      return {
        type: 'usage_updated',
        usage: usageSnap,
        usageKind,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(stale ? { stale: true } : {}),
      };
    },
  };
}
