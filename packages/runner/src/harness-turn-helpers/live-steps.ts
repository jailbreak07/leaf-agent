import {
  AGY_TOOL_OUTPUT_MAX_BYTES,
  capAgyToolOutputText,
  parseAgyStreamObject,
  type RuntimeEventBody,
} from '../../../harness/src/index.ts';
import { INTERNAL_WORKLOG_META } from '../boundary-client.ts';
import { asObj } from '../runner-primitives.ts';
import type { TurnTrace } from '../turn-trace.ts';
import {
  formatAgyToolInputDetail,
  formatAgyToolOutputDetail,
  isUserPostToolCommand,
  nonEmpty,
  resolveAgyToolInputSummary,
  summarizeAgyToolInput,
  summarizeAgyToolOutput,
  TOOL_DETAIL_MAX_BYTES,
  USER_POST_CMD_RE,
} from './tool-formatting.ts';
import type {
  LiveStepEmitterLike,
  PersistedTurnStep,
  ToolLifecycleHooks,
  TurnStepCollector,
  TurnStepCollectorCheckpoint,
} from './types.ts';

const PERSISTED_STEPS_BUDGET_BYTES = 256 * 1024;
const PERSISTED_STEPS_OVER_BUDGET_CAP_BYTES = 512;

export function createTurnStepCollector(opts?: { initialBytes?: number }): TurnStepCollector {
  // Diff verification depends on the order of edits and checks, including the
  // last ones in long turns. Limit text size without dropping whole steps.
  const steps: PersistedTurnStep[] = [];
  const toolIndexByCallId = new Map<string, number>();
  const initialBytes = opts?.initialBytes ?? 0;
  let totalBytes = initialBytes;
  let sealedStepCount = 0;
  const boundText = (text: string | undefined, maxBytes: number): string | undefined => {
    if (!text) return undefined;
    const limit = totalBytes >= PERSISTED_STEPS_BUDGET_BYTES
      ? Math.min(maxBytes, PERSISTED_STEPS_OVER_BUDGET_CAP_BYTES)
      : maxBytes;
    const bounded = capAgyToolOutputText(text, limit);
    totalBytes += Buffer.byteLength(bounded, 'utf8');
    return bounded;
  };
  const findTool = (toolName?: string, callId?: string): PersistedTurnStep | undefined => {
    if (callId) {
      for (let i = steps.length - 1; i >= sealedStepCount; i -= 1) {
        const step = steps[i]!;
        if (step.kind === 'tool' && step.callId === callId) return step;
      }
    }
    for (let i = steps.length - 1; i >= sealedStepCount; i -= 1) {
      const step = steps[i]!;
      if (step.kind === 'tool' && step.status === 'running' && (!toolName || toolName === 'tool' || step.toolName === toolName)) return step;
    }
    return undefined;
  };
  const isPlaceholderDetail = (detail: string | undefined): boolean => !detail || detail.trim() === '{}' || detail.trim() === '[]';
  return {
    onThinking(text, ts = Date.now()) {
      if (!text) return;
      const last = steps.length > sealedStepCount ? steps[steps.length - 1] : undefined;
      if (last && last.kind === 'thinking') {
        const prevEnd = last.endTs ?? last.ts;
        const needsBreak = Boolean(last.text) && !last.text!.endsWith('\n') && !text.startsWith('\n') && ts - prevEnd > 2_000;
        const merged = `${last.text ?? ''}${needsBreak ? '\n' : ''}${text}`;
        last.text = merged.length > 2048 ? `${merged.slice(0, 2047)}…` : merged;
        last.endTs = ts;
        return;
      }
      const clean = text.trimStart();
      if (!clean.trim()) return;
      steps.push({ kind: 'thinking', text: clean.length > 2048 ? `${clean.slice(0, 2047)}…` : clean, status: 'done', ts });
    },
    onToolStart(toolName, detail, callId, ts = Date.now(), summary) {
      const prev = steps.length > sealedStepCount ? steps[steps.length - 1] : undefined;
      if (prev && prev.kind === 'thinking' && prev.endTs === undefined) prev.endTs = ts;
      const idx = steps.length;
      const isUserPost = isUserPostToolCommand(toolName, detail, summary);
      let persistedDetail = boundText(detail, TOOL_DETAIL_MAX_BYTES);
      if (isUserPost && (!persistedDetail || !USER_POST_CMD_RE.test(persistedDetail))) persistedDetail = 'ctx post --to user';
      const cleanSummary = isUserPost ? 'ctx post --to user' : (nonEmpty(summary) ?? undefined);
      steps.push({
        kind: 'tool',
        toolName,
        ...(cleanSummary ? { summary: cleanSummary } : {}),
        ...(persistedDetail ? { detail: persistedDetail } : {}),
        ...(callId ? { callId } : {}),
        status: 'running',
        ts,
      });
      if (callId) toolIndexByCallId.set(callId, idx);
    },
    onToolUpdate(toolName, detail, callId, _ts, summary) {
      const target = findTool(toolName, callId);
      if (!target) return;
      const nextDetail = boundText(detail, TOOL_DETAIL_MAX_BYTES);
      if (nextDetail && !isPlaceholderDetail(nextDetail) && target.detail !== nextDetail) target.detail = nextDetail;
      const nextSummary = nonEmpty(summary);
      if (nextSummary && target.summary !== nextSummary) target.summary = nextSummary;
    },
    onToolEnd(toolName, output, isError, callId, ts = Date.now(), exitCode) {
      const persistedOutput = boundText(output, AGY_TOOL_OUTPUT_MAX_BYTES);
      const indexed = callId ? toolIndexByCallId.get(callId) : undefined;
      let idx = indexed !== undefined && indexed >= sealedStepCount ? indexed : undefined;
      if (idx === undefined) {
        for (let i = steps.length - 1; i >= sealedStepCount; i -= 1) {
          const s = steps[i]!;
          if (s.kind === 'tool' && s.status === 'running' && (!callId || !s.callId) && (!toolName || toolName === 'tool' || s.toolName === toolName)) {
            idx = i;
            break;
          }
        }
      }
      if (idx !== undefined && steps[idx]) {
        const target = steps[idx]!;
        if (persistedOutput && !target.output) target.output = persistedOutput;
        target.status = isError ? 'error' : 'done';
        target.endTs = ts;
        if (exitCode !== undefined) target.exitCode = exitCode;
        return;
      }
      steps.push({ kind: 'tool', toolName, ...(persistedOutput ? { output: persistedOutput } : {}), ...(callId ? { callId } : {}), ...(exitCode !== undefined ? { exitCode } : {}), status: isError ? 'error' : 'done', ts, endTs: ts });
    },
    getSteps: () => steps,
    reset() {
      steps.length = 0;
      toolIndexByCallId.clear();
      totalBytes = initialBytes;
      sealedStepCount = 0;
    },
    checkpoint() {
      const cp: TurnStepCollectorCheckpoint = {
        stepCount: steps.length,
        totalBytes,
        sealedStepCount: steps.length,
        toolIndexByCallId: new Map(toolIndexByCallId),
      };
      sealedStepCount = steps.length;
      return cp;
    },
    restore(cp) {
      steps.length = Math.max(0, Math.min(cp.stepCount, steps.length));
      toolIndexByCallId.clear();
      if (cp.toolIndexByCallId) {
        for (const [k, v] of cp.toolIndexByCallId) {
          if (v < steps.length) toolIndexByCallId.set(k, v);
        }
      } else {
        for (let i = 0; i < steps.length; i += 1) {
          const s = steps[i]!;
          if (s.kind === 'tool' && s.callId) toolIndexByCallId.set(s.callId, i);
        }
      }
      if (cp.totalBytes !== undefined) totalBytes = cp.totalBytes;
      sealedStepCount = cp.sealedStepCount ?? steps.length;
    },
    getStepsSince(cp) {
      return steps.slice(Math.max(0, cp.stepCount));
    },
    getTotalBytes: () => totalBytes,
    appendSteps(extraSteps, extraBytes) {
      for (const s of extraSteps) {
        const idx = steps.length;
        steps.push(s);
        if (s.kind === 'tool' && s.callId) toolIndexByCallId.set(s.callId, idx);
      }
      if (extraBytes !== undefined) {
        totalBytes += Math.max(0, extraBytes);
      } else {
        for (const s of extraSteps) {
          if (s.detail) totalBytes += Buffer.byteLength(s.detail, 'utf8');
          if (s.output) totalBytes += Buffer.byteLength(s.output, 'utf8');
        }
      }
      sealedStepCount = steps.length;
    },
  };
}

/** Only a successful root operation invalidates the CLI's context. Some drivers omit IDs. */
export function completedNativeCompaction(event: unknown): { id?: string } | undefined {
  const ev = asObj(event);
  if (ev?.type !== 'compaction_updated' || ev.phase !== 'completed' ||
      (Array.isArray(ev.agentPath) && ev.agentPath.length > 0)) return;
  const id = nonEmpty(ev.compactionId) ?? nonEmpty(ev.requestId);
  return id ? { id } : {};
}

export function forwardDelegateEventToLive(
  rawEv: unknown,
  live: LiveStepEmitterLike | undefined,
  collector?: TurnStepCollector,
  toolNameByCallId?: Map<string, string>,
  toolHooks?: ToolLifecycleHooks,
  trace?: TurnTrace,
): void {
  const ev = asObj(rawEv);
  if (!ev || (!live && !collector && !toolHooks && !trace)) return;
  const ts = typeof ev.ts === 'number' ? ev.ts : typeof ev.receivedAt === 'number' ? ev.receivedAt : Date.now();
  const type = typeof ev.type === 'string' ? ev.type : '';

  const emitRuntime = (re: RuntimeEventBody) => {
    trace?.cliEvent(re, ts);
    if (re.type === 'thinking_delta') {
      if (re.text) {
        live?.emitDelta('thinking', re.text);
        collector?.onThinking(re.text, ts);
      } else {
        live?.emit({ kind: 'status', text: 'running' });
      }
    } else if (re.type === 'text_delta' && re.text && !re.provisional) {
      live?.emitDelta('token', re.text, INTERNAL_WORKLOG_META);
    } else if (re.type === 'tool_started') {
      if (re.callId) toolNameByCallId?.set(re.callId, re.toolName);
      const detail = formatAgyToolInputDetail(re.toolName, re.input);
      toolHooks?.onStart(re.toolName, re.callId, detail);
      const summary = resolveAgyToolInputSummary(re.toolName, re.input);
      const meta: Record<string, unknown> = {
        ...(re.callId ? { callId: re.callId } : {}),
        ...(summary ? { summary } : {}),
      };
      live?.emit({ kind: 'tool_start', toolName: re.toolName, ...(detail ? { text: detail } : {}), ...(Object.keys(meta).length > 0 ? { meta } : {}) });
      collector?.onToolStart(re.toolName, detail, re.callId, ts, summary);
    } else if (re.type === 'tool_updated') {
      const resolvedName = toolNameByCallId?.get(re.callId);
      const detail = re.input ? formatAgyToolInputDetail(resolvedName ?? 'tool', re.input) : undefined;
      const summary = re.input ? resolveAgyToolInputSummary(resolvedName ?? 'tool', re.input) : undefined;
      collector?.onToolUpdate?.(resolvedName, detail, re.callId, ts, summary);
      if (re.progress) {
        live?.emitDelta('tool_stdout', re.progress, {
          ...(re.callId ? { callId: re.callId } : {}),
          ...(resolvedName ? { toolName: resolvedName } : {}),
        });
      }
      live?.emit({
        kind: 'status', text: 'running',
        ...(resolvedName ? { toolName: resolvedName } : {}),
        meta: {
          callId: re.callId,
          toolUpdated: true,
          ...(detail ? { detail } : {}),
          ...(summary ? { summary } : {}),
          ...(re.progress ? { progress: re.progress } : {}),
        },
      });
    } else if (re.type === 'tool_ended') {
      const resolvedName = (re.toolName && re.toolName !== 'tool' ? re.toolName : undefined) ?? (re.callId ? toolNameByCallId?.get(re.callId) : undefined) ?? re.toolName ?? 'tool';
      const excerpt = formatAgyToolOutputDetail(re.output);
      const isErr = Boolean(re.output?.isError);
      live?.emit({ kind: 'tool_end', toolName: resolvedName, ...(excerpt ? { text: excerpt } : {}), exitCode: isErr ? 1 : 0, meta: { ...(re.callId ? { callId: re.callId } : {}), isError: isErr } });
      collector?.onToolEnd(resolvedName, excerpt, isErr, re.callId, ts, re.output?.exitCode ?? (isErr ? 1 : 0));
      toolHooks?.onEnd(resolvedName, re.callId);
    }
  };

  if (type === 'compaction_updated') {
    // Diagnostic metadata only. Prompt recovery is scoped to the final execution attempt.
    const { phase, beforeTokens, afterTokens, compactionId, requestId, trigger, reason } = ev;
    live?.emit({ kind: 'status', meta: { nativeCompaction: { phase, beforeTokens, afterTokens, compactionId, requestId, trigger, reason, ts } } });
    return;
  }
  if (type === 'thinking_delta' || type === 'tool_started' || type === 'tool_updated' || type === 'tool_ended') {
    emitRuntime(ev as unknown as RuntimeEventBody);
    return;
  }
  if (type === 'thinking' && typeof ev.text === 'string' && ev.text) {
    emitRuntime({ type: 'thinking_delta', text: ev.text });
    return;
  }
  if (type === 'text_delta' && typeof ev.text === 'string' && ev.text && ev.provisional !== true) {
    emitRuntime({ type: 'text_delta', text: ev.text });
    return;
  }
  if (type === 'tool_stdout' && typeof ev.text === 'string' && ev.text) {
    live?.emitDelta('tool_stdout', ev.text);
    return;
  }
  if (type === 'tool_use') {
    const toolName = nonEmpty(ev.name) ?? nonEmpty(ev.toolName) ?? 'tool';
    const callId = nonEmpty(ev.callId) ?? nonEmpty(ev.id) ?? '';
    const detail = summarizeAgyToolInput(toolName, ev.input);
    emitRuntime({ type: 'tool_started', callId, toolName, input: { raw: ev.input, ...(detail ? { summary: detail } : {}) } });
    return;
  }
  if (type === 'tool_result') {
    const toolName = nonEmpty(ev.name) ?? nonEmpty(ev.toolName) ?? 'tool';
    const callId = nonEmpty(ev.callId) ?? nonEmpty(ev.id) ?? '';
    const excerpt = summarizeAgyToolOutput(ev.output);
    emitRuntime({ type: 'tool_ended', callId, toolName, output: { raw: ev.output, isError: Boolean(ev.isError), ...(excerpt ? { summary: excerpt } : {}) } });
    return;
  }
  if (type === 'json' && ev.data && typeof ev.data === 'object') {
    for (const re of parseAgyStreamObject(ev.data as Record<string, unknown>, { nowMs: ts }).events) emitRuntime(re);
  }
}
