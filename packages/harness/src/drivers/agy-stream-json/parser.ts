import { classifyStreamJsonWireError, extractStreamJsonErrorsArray, extractStreamJsonHttpStatus, asJsonObject as asObj, nonEmptyString as nonEmpty, nonNegativeNumber as nonNegNum, parseStreamJsonObjectLine, pushContentBlockDeltaEvents, type StreamJsonLineAdapter, type StreamJsonParsedLine } from '../stream-json-session.ts';
import type { ClassifiedFailure } from '../../contracts/failure.ts';
import type { RuntimeEventBody, UsageKind } from '../../contracts/records.ts';
import { capAgyToolOutputText, capWireValue, normalizeAgyUsage, normalizeToolInput, normalizeToolOutput, sliceUtf8Prefix } from './usage.ts';
import { AGY_TOOL_OUTPUT_MAX_BYTES, extractAgyStandaloneQuotaFailure, extractSessionId, hasPositiveUsageTokens, WRITING_TOOL_RE } from './base.ts';

function classifyWireError(obj: Record<string, unknown>, nowMs: number, fallbackMsg?: string): ClassifiedFailure {
  return classifyStreamJsonWireError(obj, nowMs, {
    fallbackMsg,
    includeErrorsArray: true,
    mapSessionNotFoundRpc: true,
    preserveAccountFatalType: true,
  });
}

export interface ParseAgyStreamLineOptions { readonly nowMs?: number; readonly contextWindow?: number; }
export interface AgyParsedLineResult extends StreamJsonParsedLine {
  readonly usageScope?: 'step' | 'result';
  readonly explicitContextTokens?: boolean;
  readonly explicitTotalTokens?: boolean;
  readonly subsetThinking?: boolean;
}

/** Pure object parser normalizing decoded agy & Claude-style stream-json frames into RuntimeEventBody[]. */
export function parseAgyStreamObject(obj: Record<string, unknown>, opts: ParseAgyStreamLineOptions = {}): AgyParsedLineResult {
  const nowMs = opts.nowMs ?? Date.now();

  const kind = typeof obj.type === 'string' ? obj.type : '';
  const evKind = typeof obj.event === 'string' ? obj.event : '';
  const events: RuntimeEventBody[] = [];
  let externalSessionId: string | undefined;
  let usageScope: 'step' | 'result' | undefined;
  let explicitContextTokens: boolean | undefined;
  let explicitTotalTokens: boolean | undefined;
  let subsetThinking: boolean | undefined;
  let failure: ClassifiedFailure | undefined;

  const pushUsage = (rawUsage: unknown, scope: 'step' | 'result', extraCost?: unknown, src?: Record<string, unknown>) => {
    const rawUsageObj = asObj(rawUsage);
    const explicitKind =
      rawUsageObj &&
      (rawUsageObj.usageKind === 'step' ||
        rawUsageObj.usageKind === 'turn_total' ||
        rawUsageObj.usageKind === 'cumulative_session')
        ? rawUsageObj.usageKind
        : undefined;
    const usageKind: UsageKind = explicitKind ?? (scope === 'step' ? 'step' : 'turn_total');
    const usage = normalizeAgyUsage(rawUsage, extraCost, { usageKind });
    if (!usage) return;
    usageScope = scope;
    const hasExplicitCtx =
      rawUsageObj !== null && nonNegNum(rawUsageObj.context_tokens ?? rawUsageObj.contextTokens) !== undefined;
    if (hasExplicitCtx) explicitContextTokens = true;
    else if (explicitContextTokens === undefined) explicitContextTokens = false;
    const hasExplicitTotal =
      rawUsageObj !== null && nonNegNum(rawUsageObj.total_tokens ?? rawUsageObj.totalTokens) !== undefined;
    if (hasExplicitTotal) explicitTotalTokens = true;
    else if (explicitTotalTokens === undefined) explicitTotalTokens = false;
    if (rawUsageObj !== null) {
      const outDetails = asObj(rawUsageObj.output_tokens_details ?? rawUsageObj.completion_tokens_details);
      const rawOut = nonNegNum(
        rawUsageObj.output_tokens ??
          rawUsageObj.outputTokens ??
          rawUsageObj.completion_tokens ??
          rawUsageObj.completionTokens ??
          rawUsageObj.candidates_token_count,
      );
      const rawAdditiveThink = nonNegNum(
        rawUsageObj.thinking_tokens ??
          rawUsageObj.thinkingTokens ??
          rawUsageObj.thought_tokens ??
          rawUsageObj.thoughtTokens,
      );
      const rawSubsetReasoning = nonNegNum(
        outDetails?.reasoning_tokens ??
          outDetails?.reasoningTokens ??
          rawUsageObj.reasoning_tokens ??
          rawUsageObj.reasoningTokens,
      );
      if (
        rawSubsetReasoning !== undefined &&
        rawAdditiveThink === undefined &&
        (rawOut === undefined || rawSubsetReasoning <= rawOut)
      ) {
        subsetThinking = true;
      } else if (subsetThinking === undefined) {
        subsetThinking = false;
      }
    }
    const contextWindow = nonNegNum(src?.context_window ?? src?.contextWindow ?? obj.context_window ?? obj.contextWindow) ?? opts.contextWindow;
    events.push({
      type: 'usage_updated', usage, usageKind,
      ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    });
  };
  const pushConfig = (src: Record<string, unknown>) => {
    const model = nonEmpty(src.model), effort = nonEmpty(src.effort), mode = nonEmpty(src.mode);
    if (model || effort || mode) {
      events.push({ type: 'config_updated', ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(mode ? { mode } : {}), agentInitiated: false });
    }
  };
  const pushToolStart = (callId: string, toolName: string, rawInput: unknown) => {
    const input = normalizeToolInput(rawInput, toolName);
    events.push({ type: 'tool_started', callId, toolName, writing: WRITING_TOOL_RE.test(toolName), ...(input ? { input } : {}) });
  };
  const pushToolEnd = (callId: string, toolName: string | undefined, rawOut: unknown, isError: boolean) => {
    events.push({ type: 'tool_ended', callId, ...(toolName ? { toolName } : {}), output: normalizeToolOutput(rawOut, isError) });
  };
  const pushResultEnd = (src: Record<string, unknown>, text: string | undefined) => {
    const stop = typeof src.stop_reason === 'string' ? src.stop_reason.trim().toLowerCase() : '';
    const finishedReason =
      typeof src.finished_reason === 'string'
        ? src.finished_reason.trim().toLowerCase()
        : typeof src.finishedReason === 'string'
          ? src.finishedReason.trim().toLowerCase()
          : typeof src.finish_reason === 'string'
            ? src.finish_reason.trim().toLowerCase()
            : typeof src.finishReason === 'string'
              ? src.finishReason.trim().toLowerCase()
              : '';
    const hasStructuredError = asObj(src.error) !== null;
    const hasErrorsArray = Array.isArray(src.errors) && src.errors.length > 0;
    const resultHttpStatus = extractStreamJsonHttpStatus(src, asObj(src.error), extractStreamJsonErrorsArray(src.errors).httpStatus);
    const statusStr = typeof src.status === 'string' ? src.status.trim().toLowerCase() : '';
    if (
      src.cancelled === true ||
      stop === 'cancelled' ||
      stop === 'canceled' ||
      stop === 'aborted' ||
      stop === 'interrupted' ||
      finishedReason === 'interrupted' ||
      finishedReason === 'cancelled' ||
      finishedReason === 'canceled' ||
      finishedReason === 'aborted'
    ) {
      events.push({ type: 'turn_ended', outcome: 'cancelled', ...(text !== undefined ? { finalText: text } : {}) });
    } else if (
      (typeof src.error === 'string' && src.error.trim().length > 0) ||
      hasStructuredError ||
      hasErrorsArray ||
      src.is_error === true ||
      src.isError === true ||
      (resultHttpStatus !== undefined && resultHttpStatus >= 400) ||
      statusStr === 'error' ||
      statusStr === 'failed'
    ) {
      failure = classifyWireError(src, nowMs, text);
      events.push({ type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure });
    } else {
      const standaloneQuota = !hasPositiveUsageTokens(src.usage ?? src.stats)
        ? extractAgyStandaloneQuotaFailure(text, nowMs)
        : null;
      if (standaloneQuota) {
        failure = standaloneQuota;
        events.push({ type: 'turn_ended', outcome: 'failed', failure: standaloneQuota });
      } else {
        events.push({ type: 'turn_ended', outcome: 'completed', ...(text !== undefined ? { finalText: text } : {}) });
      }
    }
  };
  const pack = (frameType: string): AgyParsedLineResult => ({
    frameType, native: obj, events,
    ...(externalSessionId ? { externalSessionId } : {}),
    ...(usageScope ? { usageScope } : {}),
    ...(explicitContextTokens !== undefined ? { explicitContextTokens } : {}),
    ...(explicitTotalTokens !== undefined ? { explicitTotalTokens } : {}),
    ...(subsetThinking !== undefined ? { subsetThinking } : {}),
    ...(failure ? { failure } : {}),
  });

  if (evKind === 'init') {
    const initObj = asObj(obj.init);
    const sid = extractSessionId(obj) ?? (initObj ? extractSessionId(initObj) : null);
    if (sid) { externalSessionId = sid; events.push({ type: 'session_opened', externalSessionId: sid, resumed: Boolean(obj.resumed ?? initObj?.resumed) }); }
    pushConfig(initObj ?? obj);
    return { ...pack('agy/init'), sessionReady: true };
  }

  if (evKind === 'step_update') {
    const su = asObj(obj.step_update);
    if (!su) return pack('agy/step_update');
    const sid = extractSessionId(su) ?? extractSessionId(obj);
    if (sid) { externalSessionId = sid; events.push({ type: 'session_opened', externalSessionId: sid, resumed: Boolean(su.resumed ?? obj.resumed) }); }
    const st = typeof su.step_type === 'string' ? su.step_type : '';
    const state = typeof su.state === 'string' ? su.state.toUpperCase() : '';
    const isActiveState = state === 'RUNNING' || state === 'GENERATING' || state === 'IN_PROGRESS';
    if (st === 'thinking' || st === 'thought' || st === 'reasoning') {
      const t =
        typeof su.text_delta === 'string' && su.text_delta.length > 0
          ? su.text_delta
          : typeof su.thinking === 'string' && su.thinking.length > 0
            ? su.thinking
            : typeof su.text === 'string' && su.text.length > 0
              ? su.text
              : null;
      if (t !== null) events.push({ type: 'thinking_delta', text: t });
      else if (isActiveState) events.push({ type: 'thinking_delta', text: '' });
    } else if (st === 'agent_response') {
      if (typeof su.text_delta === 'string' && su.text_delta) events.push({ type: 'text_delta', text: su.text_delta });
      else if (isActiveState && !su.usage) events.push({ type: 'thinking_delta', text: '' });
    } else if (st === 'tool' || st === 'tool_call' || st === 'tool_use' || st === 'tool_result') {
      const info = asObj(su.tool_info);
      const name = nonEmpty(su.tool_name) ?? nonEmpty(info?.name) ?? nonEmpty(su.name);
      const params = info?.parameters ?? su.input ?? su.args ?? su.arguments;
      const cid = nonEmpty(su.call_id) ?? nonEmpty(su.tool_use_id) ?? nonEmpty(su.id)
        ?? (typeof su.step_index === 'number' ? `step:${su.step_index}` : st === 'tool' ? 'step:0' : 'tool:0');
      const failed = state === 'ERROR' || state === 'FAILED';
      if (st === 'tool_result' || state === 'DONE' || state === 'COMPLETED' || failed) {
        pushToolEnd(cid, name ?? (st === 'tool' ? 'tool' : undefined), info?.output ?? su.output ?? su.result ?? su.content,
          failed || Boolean(su.is_error ?? su.isError ?? info?.is_error ?? info?.isError));
      } else if (st === 'tool' || name || params !== undefined) {
        pushToolStart(cid, name ?? 'tool', params);
      } else if (isActiveState) {
        events.push({ type: 'tool_updated', callId: cid, progress: state.toLowerCase() });
      }
    }
    pushUsage(su.usage, 'step', undefined, su);
    return {
      ...pack(`agy/step_update:${st || 'unknown'}`),
      ...(st === 'user_input' ? { promptAccepted: true } : {}),
    };
  }

  if (evKind === 'result') {
    const res = asObj(obj.result);
    if (!res) return pack('agy/result');
    const sid = extractSessionId(res) ?? extractSessionId(obj);
    if (sid) { externalSessionId = sid; events.push({ type: 'session_opened', externalSessionId: sid, resumed: Boolean(res.resumed ?? obj.resumed) }); }
    pushUsage(res.usage, 'result', res.total_cost_usd ?? obj.total_cost_usd, res);
    pushResultEnd(res, typeof res.response === 'string' ? res.response : undefined);
    return pack('agy/result');
  }

  const sid = extractSessionId(obj);
  if (sid && (kind === 'system' || kind === 'init' || kind === 'session' || kind === 'result' || kind === 'final_text')) {
    externalSessionId = sid;
    events.push({ type: 'session_opened', externalSessionId: sid, resumed: Boolean(obj.resumed) });
  }
  if (kind === 'session' || kind === 'init' || kind === 'system') {
    pushConfig(obj);
    return { ...pack(`agy/${kind}`), sessionReady: true };
  }

  if (kind === 'thinking' || kind === 'thinking_delta') {
    const t = typeof obj.thinking === 'string' ? obj.thinking : typeof obj.text === 'string' ? obj.text : typeof obj.delta === 'string' ? obj.delta : '';
    if (t) events.push({ type: 'thinking_delta', text: t });
  } else if (kind === 'content_block_start') {
    const cb = asObj(obj.content_block);
    if (cb?.type === 'tool_use') pushToolStart(nonEmpty(cb.id) ?? 'tool:0', nonEmpty(cb.name) ?? 'tool', cb.input);
    else if (cb?.type === 'thinking' || cb?.type === 'reasoning') {
      const t = typeof cb.thinking === 'string' ? cb.thinking : typeof cb.text === 'string' ? cb.text : '';
      if (t.length > 0) events.push({ type: 'thinking_delta', text: t });
    } else if (cb?.type === 'text' && typeof cb.text === 'string' && cb.text.length > 0) {
      events.push({ type: 'text_delta', text: cb.text });
    }
  } else if (kind === 'content_block_delta') {
    pushContentBlockDeltaEvents(obj.delta, events);
  } else if (kind === 'text_delta' || kind === 'delta' || kind === 'agent_message_chunk' || kind === 'text') {
    const t = typeof obj.text === 'string' ? obj.text : typeof obj.delta === 'string' ? obj.delta : '';
    if (t) events.push({ type: 'text_delta', text: t });
  } else if (kind === 'assistant') {
    const msg = asObj(obj.message);
    if (msg) {
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          const rec = asObj(b);
          if (!rec) continue;
          if (rec.type === 'thinking') { const t = typeof rec.thinking === 'string' ? rec.thinking : typeof rec.text === 'string' ? rec.text : ''; if (t) events.push({ type: 'thinking_delta', text: t }); }
          else if (rec.type === 'text' && typeof rec.text === 'string' && rec.text) events.push({ type: 'text_delta', text: rec.text });
          else if (rec.type === 'tool_use' && typeof rec.name === 'string') pushToolStart(nonEmpty(rec.id) ?? 'tool:0', rec.name, rec.input);
        }
      } else if (typeof msg.content === 'string' && msg.content) events.push({ type: 'text_delta', text: msg.content });
      pushUsage(msg.usage ?? obj.usage, 'step', undefined, msg);
    }
  } else if (kind === 'user') {
    const msg = asObj(obj.message);
    if (msg && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        const rec = asObj(b);
        if (rec?.type === 'tool_result') pushToolEnd(nonEmpty(rec.tool_use_id) ?? nonEmpty(rec.call_id) ?? 'tool:0', nonEmpty(rec.name) ?? undefined, rec.content ?? rec.output, Boolean(rec.is_error ?? rec.isError));
      }
    }
  } else if (kind === 'tool_use' || kind === 'tool_call') {
    pushToolStart(nonEmpty(obj.id) ?? nonEmpty(obj.call_id) ?? 'tool:0', nonEmpty(obj.name) ?? nonEmpty(obj.tool) ?? 'tool', obj.input ?? obj.arguments ?? obj.args);
  } else if (kind === 'tool_result') {
    pushToolEnd(nonEmpty(obj.tool_use_id) ?? nonEmpty(obj.call_id) ?? nonEmpty(obj.id) ?? 'tool:0', nonEmpty(obj.name) ?? nonEmpty(obj.tool) ?? undefined, obj.output ?? obj.content ?? obj.result, Boolean(obj.is_error ?? obj.isError));
  } else if (kind === 'usage' || kind === 'message_delta') {
    pushUsage(obj.usage ?? obj, 'step');
  } else if (kind === 'result' || kind === 'final_text') {
    const text = typeof obj.result === 'string' ? obj.result : typeof obj.text === 'string' ? obj.text : undefined;
    pushUsage(obj.usage ?? obj.stats, 'result', obj.total_cost_usd ?? obj.cost_usd);
    pushResultEnd(obj, text);
  } else if (kind === 'error' || kind === 'account_fatal') {
    failure = classifyWireError(obj, nowMs);
    events.push({ type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure });
  }
  return pack(kind ? `agy/${kind}` : 'agy/json');
}

/** Pure NDJSON line parser normalizing agy & Claude-style stream-json frames into RuntimeEventBody[]. */
export function parseAgyStreamLine(line: string, opts: ParseAgyStreamLineOptions = {}): AgyParsedLineResult {
  const decoded = parseStreamJsonObjectLine(line, 'agy');
  if (!decoded.ok) return decoded.result;
  return parseAgyStreamObject(decoded.obj, opts);
}

export function createTurnLineAdapter(contextWindow?: number): StreamJsonLineAdapter {
  let announcedSid: string | null = null;
  const toolNames = new Map<string, string>();
  let sawStepUsage = false;
  let latestStepContextTokens: number | undefined;
  const stepSum = { in: 0, out: 0, think: 0, subsetThink: 0, additiveThink: 0, cr: 0, cw: 0, cost: 0 };
  let cycleHasStepUsage = false;
  let cycleHasThinking = false;
  let cycleText = '';
  let cycleTextOverflowed = false;
  const resetPostToolCycle = (): void => {
    cycleHasStepUsage = false;
    cycleHasThinking = false;
    cycleText = '';
    cycleTextOverflowed = false;
  };

  return {
    parseLine(line: string, nowMs: number): StreamJsonParsedLine {
      const parsed = parseAgyStreamLine(line, { nowMs, contextWindow });
      const events: RuntimeEventBody[] = [];
      let overrideFailure: ClassifiedFailure | undefined;
      for (const ev of parsed.events) {
        if (ev.type === 'session_opened') {
          if (announcedSid === ev.externalSessionId && !ev.resumed) continue;
          announcedSid = ev.externalSessionId; events.push(ev);
        } else if (ev.type === 'text_delta' || ev.type === 'thinking_delta') {
          // Empty keepalive thinking_delta frames are non-activity heartbeats; never synthesize context from them.
          if (ev.type === 'thinking_delta') {
            if (ev.text.length > 0) cycleHasThinking = true;
          } else if (!cycleTextOverflowed) {
            if (cycleText.length + ev.text.length <= 512) cycleText += ev.text;
            else cycleTextOverflowed = true;
          }
          events.push(ev);
        } else if (ev.type === 'tool_started') {
          resetPostToolCycle();
          toolNames.set(ev.callId, ev.toolName); events.push(ev);
        } else if (ev.type === 'tool_ended') {
          resetPostToolCycle();
          const name = ev.toolName && ev.toolName !== 'tool' ? ev.toolName : (toolNames.get(ev.callId) ?? ev.toolName);
          events.push(name ? { ...ev, toolName: name } : ev);
        } else if (ev.type === 'usage_updated') {
          const u = ev.usage;
          if (parsed.usageScope === 'result') {
            // agy CLI `result` frames report cumulative session totals across resumed turns.
            // Always emit `usageKind: 'cumulative_session'` so fold-state replaces rather than
            // re-adding cumulative totals on warm-reused sessions (preventing O(N^2) inflation
            // and 0-step user_abort cumulative leaks), and NEVER expose synthesized multi-step
            // sums as instantaneous contextTokens without step usage or explicit context_tokens.
            const explicitResultCtx =
              parsed.explicitContextTokens && u.contextTokens !== undefined && Number.isFinite(u.contextTokens) && u.contextTokens > 0
                ? Math.floor(u.contextTokens)
                : undefined;
            const effectiveContext =
              sawStepUsage && latestStepContextTokens !== undefined && latestStepContextTokens > 0
                ? Math.floor(latestStepContextTokens)
                : explicitResultCtx;
            const backfilledInput = sawStepUsage && u.inputTokens === 0 && stepSum.in > 0;
            const backfilledOutput = sawStepUsage && u.outputTokens === 0 && stepSum.out > 0;
            const backfilledThinking = u.thinkingTokens === undefined && sawStepUsage && stepSum.think > 0;
            const backfilledCacheRead = u.cacheReadTokens === undefined && sawStepUsage && stepSum.cr > 0;
            const backfilledCacheWrite = u.cacheWriteTokens === undefined && sawStepUsage && stepSum.cw > 0;
            const inputTokens = backfilledInput ? stepSum.in : u.inputTokens;
            const outputTokens = backfilledOutput ? stepSum.out : u.outputTokens;
            const thinkingTokens = backfilledThinking ? stepSum.think : u.thinkingTokens;
            const cacheReadTokens = backfilledCacheRead ? stepSum.cr : u.cacheReadTokens;
            const cacheWriteTokens = backfilledCacheWrite ? stepSum.cw : u.cacheWriteTokens;
            const costCents =
              u.costCents !== undefined
                ? u.costCents
                : (sawStepUsage && stepSum.cost > 0 ? stepSum.cost : undefined);
            const isSubsetResult =
              u.contextTokens !== undefined &&
              inputTokens > 0 &&
              (cacheReadTokens ?? 0) > 0 &&
              u.contextTokens <= inputTokens + (cacheWriteTokens ?? 0);
            const baseIn = isSubsetResult
              ? Math.max(inputTokens, cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
              : inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
            const backfilledNonThinkingToken =
              backfilledInput || backfilledOutput || backfilledCacheRead || backfilledCacheWrite;
            const backfilledOnlySubsetThinking =
              backfilledThinking && stepSum.subsetThink > 0 && stepSum.additiveThink === 0;
            const isSubsetThinking =
              (thinkingTokens ?? 0) > 0 &&
              (backfilledOnlySubsetThinking ||
                (!backfilledOutput &&
                  !backfilledThinking &&
                  u.totalTokens !== undefined &&
                  u.totalTokens <= baseIn + outputTokens) ||
                (backfilledThinking &&
                  !backfilledNonThinkingToken &&
                  parsed.explicitTotalTokens === true &&
                  u.totalTokens !== undefined &&
                  u.totalTokens <= baseIn + outputTokens));
            const preserveAuthoritativeTotal =
              u.totalTokens !== undefined &&
              !backfilledNonThinkingToken &&
              (!backfilledThinking || isSubsetThinking || parsed.explicitTotalTokens === true);
            const extraThinkingForTotal = isSubsetThinking
              ? 0
              : backfilledThinking
                ? stepSum.additiveThink
                : (thinkingTokens ?? 0);
            const totalTokens = preserveAuthoritativeTotal
              ? u.totalTokens
              : baseIn + outputTokens + extraThinkingForTotal;
            const { contextTokens: _ignoredEvCtx, ...evBase } = ev;
            events.push({
              ...evBase,
              usageKind: 'cumulative_session',
              ...(effectiveContext !== undefined ? { contextTokens: effectiveContext } : {}),
              usage: {
                inputTokens,
                outputTokens,
                totalTokens,
                usageKind: 'cumulative_session',
                ...(u.costOnly ? { costOnly: true as const } : {}),
                ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
                ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
                ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
                ...(effectiveContext !== undefined ? { contextTokens: effectiveContext } : {}),
                ...(costCents !== undefined ? { costCents } : {}),
              },
            });
          } else {
            if (parsed.usageScope === 'step') {
              sawStepUsage = true;
              if (
                u.inputTokens > 0 ||
                u.outputTokens > 0 ||
                (u.thinkingTokens ?? 0) > 0 ||
                (u.cacheReadTokens ?? 0) > 0 ||
                (u.cacheWriteTokens ?? 0) > 0 ||
                (u.totalTokens ?? 0) > 0
              ) {
                cycleHasStepUsage = true;
              }
              const stepCtx = ev.contextTokens ?? u.contextTokens;
              if (stepCtx !== undefined && Number.isFinite(stepCtx) && stepCtx > 0) {
                latestStepContextTokens = Math.floor(stepCtx);
              }
            }
            const stepIsSubsetCache =
              u.contextTokens !== undefined &&
              u.inputTokens > 0 &&
              (u.cacheReadTokens ?? 0) > 0 &&
              u.contextTokens <= u.inputTokens + (u.cacheWriteTokens ?? 0);
            const stepBaseIn = stepIsSubsetCache
              ? Math.max(u.inputTokens, u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
              : u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
            const stepThinkVal = u.thinkingTokens ?? 0;
            const stepIsSubsetThinking =
              stepThinkVal > 0 &&
              (parsed.subsetThinking === true ||
                (u.totalTokens !== undefined && u.totalTokens <= stepBaseIn + u.outputTokens));
            stepSum.in += u.inputTokens;
            stepSum.out += u.outputTokens;
            stepSum.think += stepThinkVal;
            if (stepThinkVal > 0) {
              if (stepIsSubsetThinking) stepSum.subsetThink += stepThinkVal;
              else stepSum.additiveThink += stepThinkVal;
            }
            stepSum.cr += u.cacheReadTokens ?? 0;
            stepSum.cw += u.cacheWriteTokens ?? 0;
            stepSum.cost = Math.round((stepSum.cost + (u.costCents ?? 0)) * 1e6) / 1e6;
            events.push(ev);
          }
        } else if (ev.type === 'turn_ended' && ev.outcome === 'completed' && !cycleHasStepUsage && !cycleHasThinking) {
          const candidateText = !cycleTextOverflowed && cycleText.length > 0 ? cycleText : ev.finalText;
          const quotaFailure = extractAgyStandaloneQuotaFailure(candidateText, nowMs);
          if (quotaFailure) {
            overrideFailure = quotaFailure;
            events.push({ type: 'turn_ended', outcome: 'failed', failure: quotaFailure });
          } else {
            events.push(ev);
          }
        } else { events.push(ev); }
      }
      return { ...parsed, events, ...(overrideFailure ? { failure: overrideFailure } : {}) };
    },
  };
}

