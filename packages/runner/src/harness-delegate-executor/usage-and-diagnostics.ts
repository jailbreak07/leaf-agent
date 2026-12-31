// Pure stream-event counting, session ID extraction, diagnostic collection,
// event-usage folding, and final usage/failure resolution for delegate execution.

import { validContextWindow } from '../../../harness/src/index.ts';
import {
  structuredFailurePriority,
  toStructuredTurnFailure,
  type StructuredTurnFailure,
} from '../harness-turn-executors.ts';
import {
  extractDelegateUsage,
  nonEmpty,
  parseAgyStreamObject,
  type DelegateExecutionResult,
  type DelegateUsage,
} from '../harness-turn-helpers.ts';
import type { TurnTimingTracker } from '../turn-telemetry.ts';
import { isCumulativeSessionUsage } from '../usage-accounting.ts';

const FIRST_STREAM_EVENT_TYPES = new Set([
  'text',
  'final_text',
  'thinking_delta',
  'thinking',
  'tool_started',
  'tool_use',
]);
const OTHER_STREAM_EVENT_TYPES = new Set([
  'tool_updated',
  'tool_ended',
  'tool_result',
  'tool_stdout',
  'step_update',
]);

export function countDelegateStreamEvent(
  ev: unknown,
  timingTracker?: TurnTimingTracker,
  onBeforeFirstStreamEvent?: () => void,
): number {
  if (!ev || typeof ev !== 'object') return 0;
  const rec = ev as Record<string, unknown>;
  const t = typeof rec.type === 'string' ? rec.type : '';
  const evTs = typeof rec.ts === 'number' ? rec.ts : typeof rec.receivedAt === 'number' ? rec.receivedAt : undefined;
  if ((t === 'text_delta' && rec.provisional !== true) || FIRST_STREAM_EVENT_TYPES.has(t)) {
    onBeforeFirstStreamEvent?.();
    timingTracker?.markFirstStreamEvent(evTs);
    return 1;
  }
  if (OTHER_STREAM_EVENT_TYPES.has(t)) return 1;
  if (t === 'json' && rec.data && typeof rec.data === 'object') {
    let count = 0;
    for (const re of parseAgyStreamObject(rec.data as Record<string, unknown>, { nowMs: evTs }).events) {
      if ((re.type === 'text_delta' && !re.provisional) || re.type === 'thinking_delta' || re.type === 'tool_started') {
        count += 1;
        onBeforeFirstStreamEvent?.();
        timingTracker?.markFirstStreamEvent(evTs);
      } else if (re.type === 'tool_updated' || re.type === 'tool_ended') count += 1;
    }
    return count;
  }
  return 0;
}

export function countDelegateBatchToolEvents(events: readonly unknown[] | undefined): number {
  if (!Array.isArray(events) || events.length === 0) return 0;
  let starts = 0, ends = 0;
  for (const rawEv of events) {
    if (!rawEv || typeof rawEv !== 'object') continue;
    const ev = rawEv as Record<string, unknown>;
    const t = typeof ev.type === 'string' ? ev.type : '';
    if (t === 'tool_start' || t === 'tool_started' || t === 'tool_use' || t === 'tool_call') starts += 1;
    else if (t === 'tool_end' || t === 'tool_ended' || t === 'tool_result') ends += 1;
    else if (t === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
      const st = (ev.step_update as Record<string, unknown>).step_type;
      if (st === 'tool' || st === 'tool_call' || st === 'tool_use') starts += 1;
      else if (st === 'tool_result') ends += 1;
    }
  }
  return Math.max(starts, ends);
}

export function extractEventSessionId(ev: unknown): string | null {
  if (!ev || typeof ev !== 'object') return null;
  const rec = ev as Record<string, unknown>;
  if (Array.isArray(rec.agentPath) && rec.agentPath.length > 0) return null;
  if (rec.type === 'session_opened') return nonEmpty(rec.externalSessionId);
  if (rec.type === 'session') return nonEmpty(rec.sessionId) ?? nonEmpty(rec.conversationId) ?? nonEmpty(rec.externalSessionId);
  if (rec.type === 'init') return nonEmpty(rec.conversation_id) ?? nonEmpty(rec.session_id) ?? nonEmpty(rec.conversationId) ?? nonEmpty(rec.sessionId);
  if (rec.type === 'step_update') {
    const su = rec.step_update && typeof rec.step_update === 'object' ? (rec.step_update as Record<string, unknown>) : null;
    return nonEmpty(rec.conversation_id) ?? nonEmpty(rec.session_id) ?? nonEmpty(su?.conversation_id) ?? nonEmpty(su?.session_id);
  }
  if (rec.type === 'json' && rec.data && typeof rec.data === 'object') {
    const d = rec.data as Record<string, unknown>;
    const su = d.step_update && typeof d.step_update === 'object' ? (d.step_update as Record<string, unknown>) : null;
    return nonEmpty(d.externalSessionId) ?? nonEmpty(d.conversationId) ?? nonEmpty(d.conversation_id) ??
      nonEmpty(d.sessionId) ?? nonEmpty(d.session_id) ?? nonEmpty(su?.conversation_id) ?? nonEmpty(su?.session_id);
  }
  return null;
}

export function collectDelegateDiagText(res: DelegateExecutionResult, primaryText: string): string {
  const delegateError = typeof res.error === 'string' ? res.error.trim() : '';
  const stderr = (res.stderr ?? '').trim();
  const eventErrors: string[] = [];
  for (const e of res.events ?? []) {
    if (!e || typeof e !== 'object') continue;
    if ((e.type === 'error' || e.type === 'account_fatal') && typeof e.message === 'string' && e.message.trim()) {
      eventErrors.push(e.message.trim());
    } else if (e.type === 'turn_ended' && e.failure && typeof e.failure === 'object') {
      const m = (e.failure as Record<string, unknown>).message;
      if (typeof m === 'string' && m.trim()) eventErrors.push(m.trim());
    }
  }
  const fallbackJson = !primaryText && !delegateError && eventErrors.length === 0
    ? (res.events ?? []).filter((e) => e && e.type === 'json' && e.data && typeof e.data === 'object').slice(-3).map((e) => JSON.stringify(e.data)).join('\n')
    : '';
  const diagParts: string[] = [];
  const push = (s: string) => { if (s && !diagParts.includes(s)) diagParts.push(s); };
  push(delegateError);
  for (const m of eventErrors) push(m);
  push(fallbackJson);
  push(stderr);
  return diagParts.join('\n');
}

export function foldDelegateEventUsage(
  prev: DelegateUsage | null,
  rec: Record<string, unknown>,
): { nextUsage: DelegateUsage | null; sawStale: boolean } {
  const isStale = rec.stale === true;
  const rawParsed = extractDelegateUsage({ exitCode: 0, text: '', events: [rec] });
  if (!rawParsed) return { nextUsage: prev, sawStale: isStale };
  const topKind =
    rec.usageKind === 'step' || rec.usageKind === 'turn_total' || rec.usageKind === 'cumulative_session'
      ? rec.usageKind
      : undefined;
  const topCtx =
    !isStale && typeof rec.contextTokens === 'number' && Number.isFinite(rec.contextTokens) && rec.contextTokens > 0
      ? Math.floor(rec.contextTokens)
      : undefined;
  const parsed: DelegateUsage = {
    ...rawParsed,
    ...(rawParsed.usageKind === undefined && topKind !== undefined ? { usageKind: topKind } : {}),
    ...((rawParsed.contextTokens === undefined || rawParsed.contextTokens <= 0) && topCtx !== undefined
      ? { contextTokens: topCtx }
      : {}),
  };
  const prevPosCtx =
    prev?.contextTokens !== undefined && prev.contextTokens > 0 ? prev.contextTokens : undefined;
  const parsedPosCtx =
    !isStale && parsed.contextTokens !== undefined && parsed.contextTokens > 0
      ? parsed.contextTokens
      : undefined;
  if (parsed.usageKind === 'step') {
    if (!prev || prev.usageKind !== 'step') {
      return {
        sawStale: isStale,
        nextUsage: {
          ...parsed,
          ...(parsedPosCtx === undefined && prevPosCtx !== undefined ? { contextTokens: prevPosCtx } : {}),
        },
      };
    }
    const addOpt = (a?: number, b?: number) =>
      a !== undefined || b !== undefined ? (a ?? 0) + (b ?? 0) : undefined;
    const thinkingTokens = addOpt(prev.thinkingTokens, parsed.thinkingTokens);
    const cacheReadTokens = addOpt(prev.cacheReadTokens, parsed.cacheReadTokens);
    const cacheWriteTokens = addOpt(prev.cacheWriteTokens, parsed.cacheWriteTokens);
    const totalTokens = addOpt(prev.totalTokens, parsed.totalTokens);
    const costCents =
      prev.costCents !== undefined || parsed.costCents !== undefined
        ? Math.round(((prev.costCents ?? 0) + (parsed.costCents ?? 0)) * 1e6) / 1e6
        : undefined;
    const contextTokens = parsedPosCtx ?? prevPosCtx;
    const inputTokensIncludesCache =
      parsed.inputTokensIncludesCache === prev.inputTokensIncludesCache
        ? parsed.inputTokensIncludesCache
        : prev.inputTokensIncludesCache === undefined
          ? parsed.inputTokensIncludesCache
          : parsed.inputTokensIncludesCache === undefined
            ? prev.inputTokensIncludesCache
            : undefined;
    return {
      sawStale: isStale,
      nextUsage: {
        inputTokens: prev.inputTokens + parsed.inputTokens,
        outputTokens: prev.outputTokens + parsed.outputTokens,
        ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(typeof inputTokensIncludesCache === 'boolean' ? { inputTokensIncludesCache } : {}),
        usageKind: 'step',
        ...(costCents !== undefined ? { costCents } : {}),
        ...(parsed.billingMode !== undefined
          ? { billingMode: parsed.billingMode }
          : prev.billingMode !== undefined
            ? { billingMode: prev.billingMode }
            : {}),
      },
    };
  }
  const isContextOnlyUpdate =
    parsedPosCtx !== undefined &&
    parsed.inputTokens === 0 &&
    parsed.outputTokens === 0 &&
    (parsed.cacheReadTokens ?? 0) === 0 &&
    (parsed.cacheWriteTokens ?? 0) === 0 &&
    (parsed.thinkingTokens ?? 0) === 0 &&
    (parsed.costCents ?? 0) === 0;
  if (isContextOnlyUpdate && prev) {
    return {
      sawStale: isStale,
      nextUsage: {
        ...prev,
        contextTokens: parsedPosCtx,
        ...(parsed.billingMode !== undefined ? { billingMode: parsed.billingMode } : {}),
      },
    };
  }
  return {
    sawStale: isStale,
    nextUsage: {
      ...parsed,
      ...(parsedPosCtx === undefined && prevPosCtx !== undefined ? { contextTokens: prevPosCtx } : {}),
    },
  };
}

export function resolveFinalDelegateUsageAndFailure(opts: {
  delegateRes: DelegateExecutionResult;
  rawCli: string;
  resolvedToolCallsCount: number;
  resumedSession?: boolean;
  accumulatedEventUsage: DelegateUsage | null;
  lastUsageEvent: Record<string, unknown> | null;
  sawStaleUsageEvent: boolean;
  directSawStepUsage: boolean | undefined;
  directLastStepContextTokens: number;
  directContextWindowTokens: number | undefined;
  directStructuredFailure: StructuredTurnFailure | null;
  eventSawStepUsage: boolean;
  eventLastStepContextTokens: number;
  eventExplicitContextTokens: number;
  eventContextWindowTokens: number | undefined;
  eventStructuredFailure: StructuredTurnFailure | null;
}): {
  usage: DelegateUsage | undefined;
  resolvedSawStepUsage: boolean;
  resolvedLastStepContextTokens: number;
  resolvedContextWindowTokens: number | undefined;
  resolvedStructuredFailure: StructuredTurnFailure | null;
} {
  const {
    delegateRes, rawCli, resolvedToolCallsCount, resumedSession = false, accumulatedEventUsage, lastUsageEvent, sawStaleUsageEvent,
    directSawStepUsage, directLastStepContextTokens, directContextWindowTokens, directStructuredFailure,
    eventSawStepUsage, eventLastStepContextTokens, eventExplicitContextTokens, eventContextWindowTokens,
    eventStructuredFailure,
  } = opts;
  const rawResolvedUsage =
    extractDelegateUsage(delegateRes) ??
    accumulatedEventUsage ??
    (lastUsageEvent ? extractDelegateUsage({ exitCode: delegateRes.exitCode, text: '', events: [lastUsageEvent] }) : undefined);
  const cumulativeUsage = rawResolvedUsage ? isCumulativeSessionUsage({ usage: rawResolvedUsage, rawCli }) : false;
  const resolvedContextWindowTokens = directContextWindowTokens ?? validContextWindow(delegateRes.usage?.contextWindow) ?? eventContextWindowTokens;
  let usage = rawResolvedUsage;
  if (
    usage &&
    !(typeof usage.contextTokens === 'number' && Number.isFinite(usage.contextTokens) && usage.contextTokens > 0)
  ) {
    const observedCtx =
      directLastStepContextTokens > 0
        ? directLastStepContextTokens
        : eventLastStepContextTokens > 0
          ? eventLastStepContextTokens
          : eventExplicitContextTokens;
    if (observedCtx > 0) {
      usage = { ...usage, contextTokens: observedCtx };
    } else if (usage.inputTokens > 0) {
      const promptTotal = Math.floor(
        usage.inputTokensIncludesCache === true
          ? Math.max(usage.inputTokens, (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
          : usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
      );
      const estimatedSteps = Math.max(1, resolvedToolCallsCount + 1);
      const boundedStepCtx = (totalPromptTokens: number): number => {
        if (totalPromptTokens <= 0) return 0;
        const perStep = Math.max(1, Math.floor(totalPromptTokens / estimatedSteps));
        return resolvedContextWindowTokens !== undefined && resolvedContextWindowTokens > 0
          ? Math.min(perStep, resolvedContextWindowTokens)
          : perStep;
      };
      const hasDirectTurnUsage =
        typeof delegateRes.usage?.inputTokens === 'number' && delegateRes.usage.inputTokens > 0;
      if (
        !cumulativeUsage &&
        usage.usageKind === 'turn_total' &&
        (!sawStaleUsageEvent || hasDirectTurnUsage)
      ) {
        const estimatedCtx = boundedStepCtx(promptTotal);
        if (estimatedCtx > 0) {
          usage = { ...usage, contextTokens: estimatedCtx };
        }
      } else if (
        cumulativeUsage &&
        !resumedSession &&
        !delegateRes.aborted &&
        !sawStaleUsageEvent
      ) {
        // Fresh-session result-only cumulative_session frames carry no prior-turn
        // accumulation, so promptTotal / (toolCalls + 1) bounds the active context
        // footprint without cross-turn inflation. Resumed or aborted cumulative
        // sessions remain undefined when no step usage was observed.
        const estimatedCtx = boundedStepCtx(promptTotal);
        if (estimatedCtx > 0) {
          usage = { ...usage, contextTokens: estimatedCtx };
        }
      }
    }
  }

  const resolvedSawStepUsage = directSawStepUsage !== undefined
    ? directSawStepUsage
    : eventSawStepUsage || (!cumulativeUsage && usage?.usageKind !== 'turn_total' && Boolean(usage?.contextTokens && usage.contextTokens > 0));
  const resolvedLastStepContextTokens = directSawStepUsage !== undefined
    ? directLastStepContextTokens
    : eventSawStepUsage ? eventLastStepContextTokens : resolvedSawStepUsage ? (usage?.contextTokens ?? 0) : 0;
  const rpcResultStructuredFailure = delegateRes.structuredFailure ? toStructuredTurnFailure(delegateRes.structuredFailure) : null;
  const resolvedStructuredFailure =
    directStructuredFailure ??
    (rpcResultStructuredFailure && eventStructuredFailure
      ? structuredFailurePriority(rpcResultStructuredFailure) >= structuredFailurePriority(eventStructuredFailure)
        ? rpcResultStructuredFailure
        : eventStructuredFailure
      : rpcResultStructuredFailure ?? eventStructuredFailure);

  return {
    usage,
    resolvedSawStepUsage,
    resolvedLastStepContextTokens,
    resolvedContextWindowTokens,
    resolvedStructuredFailure,
  };
}
