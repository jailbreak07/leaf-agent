// Per-attempt delegate stream event observer: forwards progress heartbeats,
// tracks RPC spawn/dispatch timing, usage/context telemetry, compactions, and tool hooks.

import type { DelegateEvent } from '../../../execd/src/index.ts';
import { validContextWindow, type ClassifiedFailure } from '../../../harness/src/index.ts';
import type { CompactHintSteerer, HarnessAttemptContextGuard } from '../harness-context-guard.ts';
import {
  structuredFailurePriority,
  toStructuredTurnFailure,
  type StructuredTurnFailure,
  type TurnExecutionOutcome,
} from '../harness-turn-executors.ts';
import {
  completedNativeCompaction,
  forwardDelegateEventToLive,
  nonEmpty,
  type DelegateUsage,
  type TurnStepCollector,
} from '../harness-turn-helpers.ts';
import type { DelegateTurnParams } from '../harness-turn-runner.ts';
import type { TurnTimingTracker } from '../turn-telemetry.ts';
import type { ActiveToolKeyTracker, StepBoundaryInterruptController, TurnWatchdogHandle } from '../turn-watchdog.ts';
import type { PersistentWorkerLifecycleManager } from '../worker-lifecycle.ts';
import {
  countDelegateStreamEvent,
  extractEventSessionId,
  foldDelegateEventUsage,
} from './usage-and-diagnostics.ts';

export interface DelegateEventObserverState {
  readonly streamEventsCount: number;
  readonly toolCallsCount: number;
  readonly eventStructuredFailure: StructuredTurnFailure | null;
  readonly eventLastStepContextTokens: number;
  readonly eventExplicitContextTokens: number;
  readonly sawStaleUsageEvent: boolean;
  readonly rpcPromptDispatched: boolean;
  readonly eventContextWindowTokens: number | undefined;
  readonly eventSawStepUsage: boolean;
  readonly nativeCompaction: TurnExecutionOutcome['nativeCompaction'];
  readonly eventCapturedSessionId: string | null;
  readonly lastUsageEvent: Record<string, unknown> | null;
  readonly accumulatedEventUsage: DelegateUsage | null;
}

export interface DelegateEventObserver {
  onDelegateEvent: (ev: unknown) => void;
  ensureRpcSpawnFallback: () => void;
  beginAttempt: () => void;
  resetForRetry: () => void;
  beginRpcDispatch: () => void;
  resetStreamedCompactions: () => void;
  setSteer: (steer: CompactHintSteerer | undefined) => void;
  setControlledPiContextWindow: (contextWindow: number) => void;
  onControlledPiStep: (tokens: number, toolStep: boolean) => void;
  foldPostRpcCompactions: (events: readonly Record<string, unknown>[] | undefined) => void;
  getState: () => DelegateEventObserverState;
}

export function createDelegateEventObserver(deps: {
  params: DelegateTurnParams;
  hasDelegateExec: boolean;
  workerLifecycle?: PersistentWorkerLifecycleManager;
  watchdog: TurnWatchdogHandle;
  stepInterrupt: StepBoundaryInterruptController;
  toolKeys: ActiveToolKeyTracker;
  stepCollector: TurnStepCollector;
  toolNameByCallId: Map<string, string>;
  timingTracker?: TurnTimingTracker;
  onStepContextTokens?: HarnessAttemptContextGuard['onStepContextTokens'];
  onLiveContextTokens?: (contextTokens: number, contextWindowTokens?: number) => void;
  onNativeCompaction?: (event: { id?: string }) => void;
  onSessionId?: (sessionId: string | null) => void;
}): DelegateEventObserver {
  const {
    params, hasDelegateExec, workerLifecycle, watchdog, stepInterrupt, toolKeys,
    stepCollector, toolNameByCallId, timingTracker,
    onStepContextTokens, onLiveContextTokens, onNativeCompaction, onSessionId,
  } = deps;

  let streamEventsCount = 0;
  let toolCallsCount = 0;
  let eventStructuredFailure: StructuredTurnFailure | null = null;
  let eventLastStepContextTokens = 0;
  let eventExplicitContextTokens = 0;
  let sawStaleUsageEvent = false;
  let rpcPromptDispatched = false;
  let rpcSpawnReadySeen = false;
  let rpcSentAtMs = 0;
  let eventContextWindowTokens: number | undefined;
  let eventSawStepUsage = false;
  let streamedCompactions = 0;
  let steer: CompactHintSteerer | undefined;
  let nativeCompaction: TurnExecutionOutcome['nativeCompaction'];
  let eventCapturedSessionId: string | null = null;
  let lastUsageEvent: Record<string, unknown> | null = null;
  let accumulatedEventUsage: DelegateUsage | null = null;

  const recordRpcStructuredFailure = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const rec = raw as Partial<ClassifiedFailure>;
    if (typeof rec.kind !== 'string' || typeof rec.message !== 'string') return;
    const candidate = toStructuredTurnFailure(rec as ClassifiedFailure);
    if (!candidate) return;
    if (eventStructuredFailure && structuredFailurePriority(candidate) < structuredFailurePriority(eventStructuredFailure)) return;
    eventStructuredFailure = candidate;
  };

  const ensureRpcSpawnFallback = (): void => {
    if (!rpcPromptDispatched || rpcSpawnReadySeen) return;
    rpcSpawnReadySeen = true;
    const fallbackTs = rpcSentAtMs > 0 ? rpcSentAtMs : Date.now();
    timingTracker?.markSpawnReady(fallbackTs, { measured: false });
    timingTracker?.markPromptDispatched(fallbackTs, { force: true });
  };

  const onDelegateEvent = (ev: unknown): void => {
    // Delegate events use the harness protocol, while the transport heartbeat
    // consumes the runner's StreamEvent shape. Forward the progress-bearing
    // subset so local-fs delegates keep their lease alive during long turns.
    const delegateRecord = ev && typeof ev === 'object' ? (ev as Record<string, unknown>) : undefined;
    const delegateType = typeof delegateRecord?.type === 'string' ? delegateRecord.type : '';
    if (delegateRecord) {
      if (
        (delegateType === 'text' || delegateType === 'text_delta' || delegateType === 'final_text' || delegateType === 'assistant_text') &&
        typeof delegateRecord.text === 'string'
      ) {
        params.onEvent?.({ type: 'text_delta', text: delegateRecord.text });
      } else if ((delegateType === 'thinking' || delegateType === 'thinking_delta') && typeof delegateRecord.text === 'string') {
        params.onEvent?.({ type: 'thinking_delta', text: delegateRecord.text });
      } else if (
        delegateType === 'tool_start' || delegateType === 'tool_started' || delegateType === 'tool_end' ||
        delegateType === 'tool_ended' || delegateType === 'tool_activity' || delegateType === 'tool_call' ||
        delegateType === 'tool_use' || delegateType === 'tool_result' || delegateType === 'tool_stdout' ||
        delegateType === 'step_update'
      ) {
        params.onEvent?.({
          type: 'tool_call_delta',
          callId: typeof delegateRecord.callId === 'string' ? delegateRecord.callId : '',
          ...(typeof delegateRecord.toolName === 'string'
            ? { tool: delegateRecord.toolName }
            : typeof delegateRecord.name === 'string'
              ? { tool: delegateRecord.name }
              : {}),
          argsDelta: '',
        });
      } else if (delegateType === 'usage' || delegateType === 'usage_updated') {
        params.onEvent?.({ type: 'usage', usage: (delegateRecord.usage ?? {}) as never });
      }
    }
    if (ev && typeof ev === 'object') {
      const earlyType = typeof (ev as Record<string, unknown>).type === 'string' ? ((ev as Record<string, unknown>).type as string) : '';
      if (earlyType === 'runtime_phase') {
        const { phase, driver } = ev as { phase: string; driver: string };
        watchdog.onRuntimeEvent?.(phase, driver);
        return; // Execd diagnostics must not affect liveness, progress or live output.
      }
      if (earlyType && earlyType !== 'tool_activity') watchdog.onRuntimeEvent?.(earlyType);
      if (earlyType === 'compaction_updated') {
        streamedCompactions++;
        const completion = completedNativeCompaction(ev);
        if (completion) {
          nativeCompaction = completion;
          onNativeCompaction?.(completion);
        }
        workerLifecycle?.observeEvent(params.actor.id, ev);
        forwardDelegateEventToLive(ev, params.live);
        return;
      }
      if (earlyType === 'tool_activity') {
        watchdog.onToolActivity?.(ev as Extract<DelegateEvent, { type: 'tool_activity' }>);
        return;
      }
      if (earlyType === 'admission_queued') {
        const waitedMs = typeof (ev as Record<string, unknown>).waitedMs === 'number'
          ? (ev as Record<string, number>).waitedMs : 0;
        const ts = typeof (ev as Record<string, unknown>).ts === 'number'
          ? (ev as Record<string, number>).ts : Date.now();
        timingTracker?.markAdmissionQueued(waitedMs, ts);
        watchdog.onActivity({ admissionQueued: true });
        return;
      }
      if (earlyType === 'admission_acquired') {
        const waitedMs = typeof (ev as Record<string, unknown>).waitedMs === 'number'
          ? (ev as Record<string, number>).waitedMs : 0;
        const ts = typeof (ev as Record<string, unknown>).ts === 'number'
          ? (ev as Record<string, number>).ts : Date.now();
        timingTracker?.markAdmissionAcquired(waitedMs, ts);
        watchdog.onActivity({ admissionAcquired: true });
        return;
      }
    }
    if (rpcPromptDispatched && ev && typeof ev === 'object') {
      const rec = ev as Record<string, unknown>;
      const t = typeof rec.type === 'string' ? rec.type : '';
      const evTs = typeof rec.ts === 'number' && Number.isFinite(rec.ts)
        ? rec.ts
        : typeof rec.receivedAt === 'number' && Number.isFinite(rec.receivedAt)
          ? rec.receivedAt
          : Date.now();
      if (t === 'session_ready') {
        const readyAt = typeof rec.readyAtMs === 'number' && Number.isFinite(rec.readyAtMs) ? rec.readyAtMs : evTs;
        const measured = rec.measured !== false;
        if (!rpcSpawnReadySeen) {
          rpcSpawnReadySeen = true;
          timingTracker?.markSpawnReady(readyAt, { measured });
          timingTracker?.markPromptDispatched(readyAt, { force: true });
        }
        watchdog.onActivity({ setupOnly: true });
        return;
      }
      if (t === 'prompt_accepted') {
        const acceptedAt = typeof rec.acceptedAtMs === 'number' && Number.isFinite(rec.acceptedAtMs) ? rec.acceptedAtMs : evTs;
        if (!rpcSpawnReadySeen) {
          rpcSpawnReadySeen = true;
          timingTracker?.markSpawnReady(acceptedAt, { measured: true });
        }
        timingTracker?.markPromptDispatched(acceptedAt, { force: true });
        watchdog.onActivity({ setupOnly: true });
        return;
      }
      if (t === 'error' && rec.failure && typeof rec.failure === 'object') {
        recordRpcStructuredFailure(rec.failure);
      }
      if (!rpcSpawnReadySeen && streamEventsCount === 0 && (t === 'session' || t === 'session_opened' || t === 'init')) {
        rpcSpawnReadySeen = true;
        timingTracker?.markSpawnReady(evTs, { measured: true });
        timingTracker?.markPromptDispatched(evTs, { force: true });
      }
    }
    const streamDelta = countDelegateStreamEvent(ev, timingTracker, ensureRpcSpawnFallback);
    const evType =
      ev && typeof ev === 'object' && typeof (ev as Record<string, unknown>).type === 'string'
        ? ((ev as Record<string, unknown>).type as string)
        : '';
    const isProgressEvent =
      streamDelta > 0 ||
      evType === 'artifact' ||
      evType === 'artifact_produced' ||
      evType === 'assistant_text' ||
      evType === 'result' ||
      evType === 'usage' ||
      evType === 'usage_updated' ||
      evType === 'tool_start' ||
      evType === 'tool_call' ||
      evType === 'tool_end';
    watchdog.onActivity(isProgressEvent ? undefined : { setupOnly: true });
    workerLifecycle?.observeEvent(params.actor.id, ev);
    const sid = extractEventSessionId(ev);
    if (sid) {
      eventCapturedSessionId = sid;
      onSessionId?.(sid);
    }
    if (ev && typeof ev === 'object') {
      const rec = ev as Record<string, unknown>;
      if (rec.type === 'usage_updated' || rec.type === 'usage') {
        lastUsageEvent = rec;
        const folded = foldDelegateEventUsage(accumulatedEventUsage, rec);
        if (folded.sawStale) sawStaleUsageEvent = true;
        accumulatedEventUsage = folded.nextUsage;
        if (!params.controlledPi && !rec.stale && !(Array.isArray(rec.agentPath) && rec.agentPath.length)) {
          const u = rec.usage && typeof rec.usage === 'object' ? (rec.usage as Record<string, unknown>) : rec;
          const kind = typeof rec.usageKind === 'string' ? rec.usageKind : (typeof u.usageKind === 'string' ? u.usageKind : undefined);
          const pos = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
          const reportedWindow = validContextWindow(rec.contextWindow) ?? validContextWindow(u.contextWindow) ?? validContextWindow(u.context_window);
          if (reportedWindow !== undefined) eventContextWindowTokens = reportedWindow;
          const explicitCtx = pos(rec.contextTokens) ?? pos(u.contextTokens) ?? pos(u.context_tokens);
          if (rec.scope === 'result') {
            if (hasDelegateExec && explicitCtx !== undefined && explicitCtx > 0) {
              onLiveContextTokens?.(explicitCtx, eventContextWindowTokens);
            }
          } else if (explicitCtx !== undefined) {
            eventExplicitContextTokens = explicitCtx;
            const isContextOnlyUpdate =
              kind === 'turn_total' &&
              (pos(u.inputTokens) ?? 0) === 0 &&
              (pos(u.outputTokens) ?? 0) === 0 &&
              (pos(u.cacheReadTokens) ?? 0) === 0 &&
              (pos(u.cacheWriteTokens) ?? 0) === 0;
            if (kind === 'step' || isContextOnlyUpdate) {
              eventSawStepUsage = true;
              eventLastStepContextTokens = explicitCtx;
            }
            if (hasDelegateExec) onStepContextTokens?.(explicitCtx, nonEmpty(rec.messageId) ?? undefined, eventContextWindowTokens, steer);
          }
        }
      }
    }
    streamEventsCount += streamDelta;
    forwardDelegateEventToLive(ev, params.live, stepCollector, toolNameByCallId, {
      onStart: (name, callId, detail) => {
        ensureRpcSpawnFallback();
        toolCallsCount += 1;
        const k = toolKeys.start(name, callId);
        watchdog.onToolStart(k, name, detail);
        stepInterrupt.onToolStart(k);
        timingTracker?.onToolStart(k);
      },
      onEnd: (name, callId) => {
        const k = toolKeys.end(name, callId);
        if (k) {
          watchdog.onToolEnd(k);
          timingTracker?.onToolEnd(k);
          stepInterrupt.onToolEnd(k);
        } else {
          toolCallsCount += 1;
          timingTracker?.onToolEnd(undefined);
          stepInterrupt.onToolEnd(`unmatched:${name ?? 'tool'}:${callId ?? ''}`);
        }
      },
    }, params.trace);
  };

  return {
    onDelegateEvent,
    ensureRpcSpawnFallback,
    beginAttempt() {
      toolCallsCount = 0;
      rpcPromptDispatched = false;
      rpcSpawnReadySeen = false;
      rpcSentAtMs = 0;
      eventSawStepUsage = false;
      eventLastStepContextTokens = 0;
      eventExplicitContextTokens = 0;
      sawStaleUsageEvent = false;
      eventContextWindowTokens = undefined;
      nativeCompaction = undefined;
      eventCapturedSessionId = null;
      lastUsageEvent = null;
      accumulatedEventUsage = null;
      eventStructuredFailure = null;
    },
    resetForRetry() {
      streamEventsCount = 0;
      toolCallsCount = 0;
      eventStructuredFailure = null;
    },
    beginRpcDispatch() {
      rpcSpawnReadySeen = false;
      rpcSentAtMs = Date.now();
      rpcPromptDispatched = true;
    },
    resetStreamedCompactions() {
      streamedCompactions = 0;
    },
    setSteer(nextSteer) {
      steer = nextSteer;
    },
    setControlledPiContextWindow(contextWindow) {
      eventContextWindowTokens = contextWindow;
    },
    onControlledPiStep(tokens, toolStep) {
      eventSawStepUsage = true;
      eventLastStepContextTokens = tokens;
      onStepContextTokens?.(tokens, undefined, eventContextWindowTokens, toolStep ? steer : undefined);
    },
    foldPostRpcCompactions(events) {
      // Delivery can be partial. Fold all completions but don't republish streamed diagnostics.
      const compactions = events?.filter((ev) => ev.type === 'compaction_updated');
      compactions?.forEach((ev, index) => {
        if (index < streamedCompactions) return;
        const completion = completedNativeCompaction(ev);
        if (completion) {
          nativeCompaction = completion;
          onNativeCompaction?.(completion);
        }
        forwardDelegateEventToLive(ev, params.live);
      });
    },
    getState: () => ({
      streamEventsCount,
      toolCallsCount,
      eventStructuredFailure,
      eventLastStepContextTokens,
      eventExplicitContextTokens,
      sawStaleUsageEvent,
      rpcPromptDispatched,
      eventContextWindowTokens,
      eventSawStepUsage,
      nativeCompaction,
      eventCapturedSessionId,
      lastUsageEvent,
      accumulatedEventUsage,
    }),
  };
}
