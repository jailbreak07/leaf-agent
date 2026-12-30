// Stateful per-session OAR RuntimeEventBody mapper coordinating root text segment epochs,
// active inputId guard, turn/task/config/compaction events, tool mapping, and usage accounting.
// Zero top-level await.

import { redactSecrets, type ClassifiedFailure } from '../../contracts/failure.ts';
import type { RuntimeEventBody, TaskStatus, TaskType } from '../../contracts/records.ts';
import { buildClassifiedFailureFromOar, resolveOarTurnFailureReason } from './control-and-failure.ts';
import { asObj, type SecretScrubber } from './scrubber.ts';
import { createOarToolMapper } from './tool-mapper.ts';
import { createOarUsageTracker } from './usage-tracker.ts';

export interface OarEventMapContext {
  readonly sessionId: string;
  readonly isRoot: boolean;
  readonly agentPath: readonly string[];
  readonly receivedAt: number;
  readonly native: unknown;
  readonly frameHasTurnEnded: boolean;
  readonly frameType?: string;
}

export interface OarEventMapper {
  mapEvent(ev: Record<string, unknown>, ctx: OarEventMapContext): RuntimeEventBody | null;
  extractAssistantStepUsage(ctx: OarEventMapContext): RuntimeEventBody | null;
  onRootPromptRequested(inputId: string): void;
  onRootExited(): void;
  clear(): void;
}

interface RootTextSegment {
  readonly messageId?: string;
  phase?: string;
  text: string;
  readonly toolEpoch: number;
}

export function createOarEventMapper(deps: {
  readonly scrubber?: SecretScrubber;
  readonly fromOarInputId: (oarId: string | undefined) => string | undefined;
  readonly fallbackContextWindow?: number;
  readonly resumed?: boolean;
}): OarEventMapper {
  const usageTracker = createOarUsageTracker({
    fallbackContextWindow: deps.fallbackContextWindow,
    resumed: deps.resumed,
  });
  const toolMapper = createOarToolMapper({ scrubber: deps.scrubber });

  let rootTextSegments: RootTextSegment[] = [];
  const rootSegmentByMessageId = new Map<string, RootTextSegment>();
  let activeUnkeyedRootSegment: RootTextSegment | null = null;
  let rootToolEpoch = 0;
  let activeRootInputId: string | undefined;

  const resetRootTurnText = (): void => {
    rootTextSegments = [];
    rootSegmentByMessageId.clear();
    activeUnkeyedRootSegment = null;
    rootToolEpoch = 0;
  };

  const advanceRootToolEpoch = (): void => {
    rootToolEpoch += 1;
    activeUnkeyedRootSegment = null;
  };

  const appendRootTextSegment = (cleanText: string, messageId: string | undefined, rawPhase: string | undefined): void => {
    let seg: RootTextSegment;
    if (messageId) {
      activeUnkeyedRootSegment = null;
      const existing = rootSegmentByMessageId.get(messageId);
      if (existing) {
        seg = existing;
        if (rawPhase) seg.phase = rawPhase;
      } else {
        seg = { messageId, ...(rawPhase ? { phase: rawPhase } : {}), text: '', toolEpoch: rootToolEpoch };
        rootTextSegments.push(seg);
        rootSegmentByMessageId.set(messageId, seg);
      }
    } else if (
      activeUnkeyedRootSegment &&
      (!rawPhase || !activeUnkeyedRootSegment.phase || activeUnkeyedRootSegment.phase === rawPhase)
    ) {
      seg = activeUnkeyedRootSegment;
      if (rawPhase) seg.phase = rawPhase;
    } else {
      seg = { ...(rawPhase ? { phase: rawPhase } : {}), text: '', toolEpoch: rootToolEpoch };
      rootTextSegments.push(seg);
      activeUnkeyedRootSegment = seg;
    }
    if (cleanText.length > 0) seg.text += cleanText;
  };

  const resolveRootFinalText = (nativeResult: string | undefined): string | undefined => {
    const nonEmptySegments = rootTextSegments.filter((s) => s.text.trim().length > 0);
    if (nonEmptySegments.length === 0) {
      if (nativeResult && nativeResult.trim().length > 0) return nativeResult;
      const rawNonEmpty = rootTextSegments.filter((s) => s.text.length > 0);
      if (rawNonEmpty.length > 0) return rawNonEmpty.map((s) => s.text).join('');
      return nativeResult;
    }
    const finalAnswers = nonEmptySegments.filter((s) => s.phase === 'final_answer');
    if (finalAnswers.length > 0) {
      return finalAnswers[finalAnswers.length - 1]!.text;
    }
    const postToolNonEmpty =
      rootToolEpoch > 0 ? nonEmptySegments.filter((s) => s.toolEpoch === rootToolEpoch) : nonEmptySegments;
    if (rootToolEpoch > 0 && postToolNonEmpty.length === 0 && nativeResult && nativeResult.trim().length > 0) {
      return nativeResult;
    }
    const targetEpoch =
      rootToolEpoch > 0 && postToolNonEmpty.length > 0
        ? rootToolEpoch
        : nonEmptySegments[nonEmptySegments.length - 1]!.toolEpoch;
    const epochSegments = rootTextSegments.filter((s) => s.toolEpoch === targetEpoch);
    const nonCommentary = epochSegments.filter((s) => s.phase !== 'commentary');
    if (nonCommentary.some((s) => s.text.trim().length > 0)) {
      return nonCommentary.map((s) => s.text).join('');
    }
    const commentaryNonEmpty = epochSegments.filter((s) => s.text.trim().length > 0);
    return commentaryNonEmpty[commentaryNonEmpty.length - 1]!.text;
  };

  const scrubText = (s: string): string => (deps.scrubber ? deps.scrubber.redactText(s) : redactSecrets(s));

  return {
    onRootPromptRequested(inputId: string): void {
      resetRootTurnText();
      activeRootInputId = inputId;
      usageTracker.onRootPromptRequested();
    },
    onRootExited(): void {
      activeRootInputId = undefined;
      usageTracker.onRootExited();
      toolMapper.onRootExited();
    },
    clear(): void {
      toolMapper.clear();
      usageTracker.clear();
      resetRootTurnText();
      activeRootInputId = undefined;
    },
    extractAssistantStepUsage(ctx: OarEventMapContext): RuntimeEventBody | null {
      return usageTracker.extractAssistantStepUsage(ctx);
    },
    mapEvent(ev: Record<string, unknown>, ctx: OarEventMapContext): RuntimeEventBody | null {
      const kind = typeof ev.kind === 'string' ? ev.kind : '';
      switch (kind) {
        case 'turn_active': {
          const inputId = typeof ev.inputId === 'string' ? deps.fromOarInputId(ev.inputId) : undefined;
          if (ctx.isRoot) {
            resetRootTurnText();
            activeRootInputId = inputId;
            usageTracker.onRootTurnStarted();
          }
          return { type: 'turn_started', ...(inputId ? { inputId } : { spontaneous: true }) };
        }
        case 'text_delta': {
          if (typeof ev.text !== 'string') return null;
          const cleanText = scrubText(ev.text);
          const messageId = typeof ev.messageId === 'string' && ev.messageId.length > 0 ? ev.messageId : undefined;
          const rawPhase = typeof ev.phase === 'string' && ev.phase.trim().length > 0 ? ev.phase.trim().toLowerCase() : undefined;
          if (ctx.isRoot) {
            appendRootTextSegment(cleanText, messageId, rawPhase);
          }
          return cleanText.length > 0 ? { type: 'text_delta', text: cleanText } : null;
        }
        case 'reasoning': {
          const content = asObj(ev.content);
          return content?.kind === 'text' && typeof content.text === 'string'
            ? { type: 'thinking_delta', text: scrubText(content.text) }
            : null;
        }
        case 'reasoning_delta':
          return typeof ev.text === 'string' ? { type: 'thinking_delta', text: scrubText(ev.text) } : null;
        case 'tool_call_started':
        case 'tool_started': {
          const mapped = toolMapper.mapToolStarted(ev, ctx);
          if (mapped && ctx.isRoot) advanceRootToolEpoch();
          return mapped;
        }
        case 'tool_call_input':
          return toolMapper.mapToolInput(ev, ctx);
        case 'tool_call_input_delta':
          return toolMapper.mapToolInputDelta(ev, ctx);
        case 'tool_call_progress':
          return toolMapper.mapToolProgress(ev);
        case 'tool_call_ended':
        case 'tool_ended': {
          const mapped = toolMapper.mapToolEnded(ev, ctx);
          if (mapped && ctx.isRoot) advanceRootToolEpoch();
          return mapped;
        }
        case 'task_started':
          return typeof ev.taskId === 'string'
            ? {
                type: 'task_started',
                taskId: ev.taskId,
                taskType: (typeof ev.taskType === 'string' ? ev.taskType : 'other') as TaskType,
                ...(typeof ev.nativeType === 'string' ? { nativeType: ev.nativeType } : {}),
                ...(typeof ev.description === 'string' ? { description: scrubText(ev.description) } : {}),
                ...(typeof ev.toolCallId === 'string' ? { toolCallId: ev.toolCallId } : {}),
                ...(typeof ev.childSessionId === 'string' ? { childSessionId: ev.childSessionId } : {}),
                ...(typeof ev.model === 'string' ? { model: ev.model } : {}),
                background: ev.background === true,
                ...(typeof ev.ambient === 'boolean' ? { ambient: ev.ambient } : {}),
              }
            : null;
        case 'task_updated':
          return typeof ev.taskId === 'string'
            ? {
                type: 'task_updated',
                taskId: ev.taskId,
                ...(typeof ev.status === 'string' ? { status: ev.status as TaskStatus } : {}),
                ...(typeof ev.background === 'boolean' ? { background: ev.background } : {}),
                ...(typeof ev.description === 'string' ? { description: scrubText(ev.description) } : {}),
                ...(typeof ev.error === 'string' ? { error: scrubText(ev.error) } : {}),
              }
            : null;
        case 'task_ended':
          return typeof ev.taskId === 'string' &&
            (ev.status === 'completed' || ev.status === 'failed' || ev.status === 'stopped')
            ? {
                type: 'task_ended',
                taskId: ev.taskId,
                status: ev.status,
                ...(typeof ev.output === 'string' ? { output: scrubText(ev.output) } : {}),
                ...(typeof ev.summary === 'string' ? { summary: scrubText(ev.summary) } : {}),
                ...(typeof ev.outputFile === 'string' ? { outputFile: ev.outputFile } : {}),
              }
            : null;
        case 'usage':
          return usageTracker.mapUsageEvent(ev, ctx);
        case 'model':
          return typeof ev.model === 'string'
            ? { type: 'config_updated', model: ev.model, agentInitiated: false }
            : null;
        case 'effort':
          return typeof ev.effort === 'string' || ev.effort === null
            ? { type: 'config_updated', effort: ev.effort, agentInitiated: false }
            : null;
        case 'service_tier':
          return typeof ev.serviceTier === 'string'
            ? { type: 'config_updated', mode: ev.serviceTier, agentInitiated: false }
            : null;
        case 'compaction_started':
        case 'compaction_ended':
          return {
            type: 'compaction_updated',
            phase: ev.kind === 'compaction_started' ? 'started'
              : ev.outcome === 'completed' || ev.outcome === 'failed' || ev.outcome === 'aborted' ? ev.outcome : 'unknown',
            ...(typeof ev.compactionId === 'string' ? { compactionId: scrubText(ev.compactionId) } : {}),
            ...(typeof ev.requestId === 'string' ? { requestId: scrubText(ev.requestId) } : {}),
            ...(typeof ev.trigger === 'string' ? { trigger: scrubText(ev.trigger) } : {}),
            ...(typeof ev.reason === 'string' ? { reason: scrubText(ev.reason) } : {}),
          };
        case 'retry': {
          const attempt = typeof ev.attempt === 'number' ? ev.attempt : undefined;
          const reason = typeof ev.reason === 'string' ? scrubText(ev.reason) : `Retrying attempt ${attempt ?? 1}`;
          return {
            type: 'provider_retry',
            ...(attempt !== undefined ? { attempt } : {}),
            message: reason,
            active: true,
          };
        }
        case 'input_dropped': {
          if (ev.reason !== 'runtime_refused') return null;
          if (!ctx.isRoot || ctx.frameHasTurnEnded) return null;
          const droppedId = typeof ev.inputId === 'string' ? deps.fromOarInputId(ev.inputId) : undefined;
          if (droppedId && activeRootInputId && droppedId !== activeRootInputId) return null;
          activeRootInputId = undefined;
          const failure = buildClassifiedFailureFromOar(
            {
              failure: typeof ev.failure === 'string' ? ev.failure : undefined,
              reason: typeof ev.message === 'string' ? ev.message : 'Input refused by runtime',
            },
            ctx.receivedAt,
            deps.scrubber,
          );
          return { type: 'turn_ended', outcome: 'failed', failure };
        }
        case 'turn_ended': {
          const rawOutcome = ev.outcome;
          let outcome: 'completed' | 'cancelled' | 'failed' = 'completed';
          let failure: ClassifiedFailure | undefined;
          if (rawOutcome && typeof rawOutcome === 'object' && !Array.isArray(rawOutcome)) {
            const obj = rawOutcome as Record<string, unknown>;
            if (obj.kind === 'aborted') {
              outcome = 'cancelled';
            } else if (obj.kind === 'failed') {
              outcome = 'failed';
              failure = buildClassifiedFailureFromOar(
                {
                  failure: typeof obj.failure === 'string' ? obj.failure : undefined,
                  reason: resolveOarTurnFailureReason(typeof obj.reason === 'string' ? obj.reason : undefined, ctx.native),
                  status: typeof obj.status === 'number' ? obj.status : undefined,
                  credential: typeof obj.credential === 'string' ? obj.credential : undefined,
                  resetsAt: typeof obj.resetsAt === 'string' ? obj.resetsAt : undefined,
                  rateLimitType: typeof obj.rateLimitType === 'string' ? obj.rateLimitType : undefined,
                },
                ctx.receivedAt,
                deps.scrubber,
              );
            }
          } else if (rawOutcome === 'aborted' || rawOutcome === 'cancelled') {
            outcome = 'cancelled';
          } else if (rawOutcome === 'failed') {
            outcome = 'failed';
            failure = buildClassifiedFailureFromOar(
              { reason: resolveOarTurnFailureReason(typeof ev.reason === 'string' ? ev.reason : undefined, ctx.native) ?? 'Turn failed' },
              ctx.receivedAt,
              deps.scrubber,
            );
          }
          let finalText: string | undefined;
          if (ctx.isRoot) {
            if (outcome === 'completed') {
              const nativeObj = asObj(ctx.native);
              const nativeResult =
                typeof nativeObj?.result === 'string' && nativeObj.result.length > 0
                  ? scrubText(nativeObj.result)
                  : undefined;
              finalText = resolveRootFinalText(nativeResult);
            }
            resetRootTurnText();
            activeRootInputId = undefined;
            usageTracker.onRootTurnEnded();
          }
          return {
            type: 'turn_ended',
            outcome,
            ...(failure ? { failure } : {}),
            ...(finalText !== undefined ? { finalText } : {}),
          };
        }
        default:
          return null;
      }
    },
  };
}
