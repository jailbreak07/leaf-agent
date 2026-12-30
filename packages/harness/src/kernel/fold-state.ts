// Incremental pure fold over HarnessEvent / RawRecord streams with O(1) checkpoints
// and strict (agentPath, callId) tool-call and root-session isolation.

import type { HarnessEvent, RawRecord } from '../contracts/records.ts';
import {
  clearRootActiveTools,
  reduceTaskEvent,
  reduceToolEndedEvent,
  reduceToolStartedEvent,
  reduceToolUpdatedEvent,
} from './fold-state/activity.ts';
import {
  DEFAULT_MAX_FOLD_CHECKPOINTS,
  MAX_FOLDED_ARTIFACTS,
  MAX_FOLDED_TEXT_CHARS,
  appendBoundedFoldArtifacts,
  appendBoundedFoldText,
  createInitialFoldedState,
  isRootScope,
  selectHarnessStatus,
  withPhase,
  type ActiveBackgroundTask,
  type ActiveToolCall,
  type FoldCheckpoint,
  type FoldCheckpointStore,
  type FoldedSessionState,
} from './fold-state/state.ts';
import { reduceUsageUpdatedEvent, resetRootTurnUsageAnchor } from './fold-state/usage.ts';

export {
  DEFAULT_MAX_FOLD_CHECKPOINTS,
  MAX_FOLDED_ARTIFACTS,
  MAX_FOLDED_TEXT_CHARS,
  appendBoundedFoldArtifacts,
  appendBoundedFoldText,
  createInitialFoldedState,
  selectHarnessStatus,
  type ActiveBackgroundTask,
  type ActiveToolCall,
  type FoldCheckpoint,
  type FoldCheckpointStore,
  type FoldedSessionState,
};

/** Pure incremental fold step for a single HarnessEvent. */
export function reduceHarnessEvent(
  prev: FoldedSessionState,
  event: HarnessEvent,
  rootSessionId: string = prev.rootSessionId,
): FoldedSessionState {
  const isRoot = isRootScope(event.sessionId, event.agentPath, rootSessionId);
  const base: FoldedSessionState = {
    ...prev,
    rootSessionId,
    lastSeq: Math.max(prev.lastSeq, event.seq),
    lastEventAt: Math.max(prev.lastEventAt, event.receivedAt),
  };

  switch (event.type) {
    case 'session_opened':
      return isRoot ? { ...base, externalSessionId: event.externalSessionId, resumed: event.resumed } : base;

    case 'config_updated':
      if (!isRoot) return base;
      return {
        ...base,
        ...(event.model !== undefined ? { model: event.model } : {}),
        ...(event.effort !== undefined ? { effort: event.effort } : {}),
        ...(event.mode !== undefined ? { permissionMode: event.mode } : {}),
      };

    case 'turn_started':
      if (!isRoot) return base;
      return withPhase(
        {
          ...base,
          lifecycle: 'running',
          turnState: 'running',
          activeInputId: event.inputId ?? base.activeInputId,
          turnCount: base.turnCount + 1,
          usageScopes: resetRootTurnUsageAnchor(base.usageScopes),
          finalText: '',
          thinkingText: '',
          artifacts: [],
          retrying: false,
        },
        'waiting_model',
        event.seq,
      );

    case 'stream_reset':
      return isRoot ? withPhase({
        ...base,
        finalText: event.textLength ? base.finalText.slice(0, -event.textLength) : base.finalText,
        thinkingText: event.thinkingLength ? base.thinkingText.slice(0, -event.thinkingLength) : base.thinkingText,
      }, 'waiting_model', event.seq) : base;

    case 'thinking_delta':
      return isRoot
        ? withPhase(
            {
              ...base,
              lifecycle: base.lifecycle === 'exited' ? 'exited' : 'running',
              turnState: base.turnState === 'idle' ? 'running' : base.turnState,
              thinkingText: appendBoundedFoldText(base.thinkingText, event.text),
            },
            'thinking',
            event.seq,
          )
        : base;

    case 'text_delta':
      return isRoot
        ? withPhase(
            {
              ...base,
              lifecycle: base.lifecycle === 'exited' ? 'exited' : 'running',
              turnState: base.turnState === 'idle' ? 'running' : base.turnState,
              finalText: event.provisional ? base.finalText : appendBoundedFoldText(base.finalText, event.text),
            },
            'responding',
            event.seq,
          )
        : base;

    case 'tool_started':
      return reduceToolStartedEvent(base, event, isRoot);

    case 'tool_updated':
      return reduceToolUpdatedEvent(base, event);

    case 'tool_ended':
      return reduceToolEndedEvent(base, event, isRoot, rootSessionId);

    case 'task_started':
    case 'task_updated':
    case 'task_ended':
      return reduceTaskEvent(base, event);

    case 'artifact_produced':
      return { ...base, artifacts: appendBoundedFoldArtifacts(base.artifacts, [event.artifact]) };

    case 'usage_updated':
      return reduceUsageUpdatedEvent(base, event, isRoot);

    case 'provider_retry':
      return isRoot ? { ...base, retrying: event.active } : base;

    case 'compaction_updated':
      if (!isRoot) return base;
      return withPhase(
        base,
        event.phase === 'started' ? 'compacting' : base.lifecycle === 'running' ? 'waiting_model' : 'idle',
        event.seq,
      );

    case 'turn_ended':
      if (!isRoot) return base;
      return withPhase(
        {
          ...base,
          lifecycle: base.lifecycle === 'exited' ? 'exited' : 'idle',
          turnState: event.outcome,
          activeInputId: undefined,
          lastTurnOutcome: event.outcome,
          lastFailure: event.failure ?? (event.outcome === 'completed' ? undefined : base.lastFailure),
          usageScopes: resetRootTurnUsageAnchor(base.usageScopes),
          finalText: event.finalText !== undefined ? event.finalText : base.finalText,
          retrying: false,
          activeTools: clearRootActiveTools(base.activeTools, rootSessionId),
        },
        'idle',
        event.seq,
      );

    case 'stderr_chunk':
      return base;
  }
}

/** Pure incremental fold step for a RawRecord (FrameRecord | RequestRecord | ResponseRecord). */
export function reduceHarnessRecord(
  prev: FoldedSessionState,
  record: RawRecord,
  rootSessionId: string = prev.rootSessionId,
): FoldedSessionState {
  const isRoot = isRootScope(record.sessionId, record.agentPath, rootSessionId);
  let state: FoldedSessionState = {
    ...prev,
    rootSessionId,
    lastSeq: Math.max(prev.lastSeq, record.seq),
    lastEventAt: Math.max(prev.lastEventAt, record.receivedAt),
  };

  if (record.kind === 'frame') {
    for (const body of record.events) {
      const event: HarnessEvent = {
        ...body,
        sessionId: record.sessionId,
        agentPath: record.agentPath,
        ...(record.spanId !== undefined ? { spanId: record.spanId } : {}),
        seq: record.seq,
        receivedAt: record.receivedAt,
        ...(record.elided ? { elided: true } : {}),
      };
      state = reduceHarnessEvent(state, event, rootSessionId);
    }
    return state;
  }

  if (record.kind === 'request' && isRoot) {
    if (record.body.op === 'prompt') {
      return withPhase(
        {
          ...state,
          lifecycle: state.lifecycle === 'exited' ? 'exited' : 'running',
          turnState: 'starting',
          activeInputId: record.body.inputId,
        },
        'waiting_model',
        record.seq,
      );
    }
    if (record.body.op === 'abort' && state.lifecycle === 'running') {
      return { ...state, turnState: 'cancelling' };
    }
    return state;
  }

  if (
    record.kind === 'response' &&
    isRoot &&
    record.body.status === 'rejected' &&
    (state.turnState === 'starting' || state.turnState === 'cancelling') &&
    state.activeInputId !== undefined &&
    record.requestId === state.activeInputId
  ) {
    const outcome: 'cancelled' | 'failed' =
      record.body.failure?.kind === 'cancelled' || state.turnState === 'cancelling'
        ? 'cancelled'
        : 'failed';
    return withPhase(
      {
        ...state,
        lifecycle: state.lifecycle === 'exited' ? 'exited' : 'idle',
        turnState: outcome,
        activeInputId: undefined,
        lastTurnOutcome: outcome,
        ...(record.body.failure ? { lastFailure: record.body.failure } : {}),
        retrying: false,
      },
      'idle',
      record.seq,
    );
  }

  if (record.kind === 'response' && isRoot && record.body.status === 'exited') {
    const active = state.turnState === 'running' || state.turnState === 'starting' || state.turnState === 'cancelling';
    return withPhase(
      {
        ...state,
        lifecycle: 'exited',
        turnState: active ? (record.body.failure?.kind === 'cancelled' ? 'cancelled' : 'failed') : state.turnState,
        activeInputId: undefined,
        exitCode: record.body.exitCode,
        exitSignal: record.body.signal,
        activeTasks: {},
        activeBackgroundTasks: 0,
        ...(record.body.failure ? { lastFailure: record.body.failure } : {}),
      },
      'idle',
      record.seq,
    );
  }

  return state;
}

/** O(1) incremental checkpoint store for live session state queries and fast replay anchors. */
export function createFoldCheckpointStore(
  rootSessionId: string,
  opts: { readonly checkpointInterval?: number; readonly maxCheckpoints?: number; readonly nowMs?: number } = {},
): FoldCheckpointStore {
  const interval = Math.max(1, opts.checkpointInterval ?? 64);
  const maxCheckpoints = Math.max(1, Math.floor(opts.maxCheckpoints ?? DEFAULT_MAX_FOLD_CHECKPOINTS));
  const initialState = createInitialFoldedState(rootSessionId, opts.nowMs ?? 0);
  const initialCheckpoint: FoldCheckpoint = { seq: 0, state: initialState };
  let current = initialState;
  let appliedCount = 0;
  const checkpoints: FoldCheckpoint[] = [initialCheckpoint];

  const pushCheckpoint = (cp: FoldCheckpoint) => {
    const last = checkpoints[checkpoints.length - 1];
    if (!last || last.seq < cp.seq) {
      checkpoints.push(cp);
      if (checkpoints.length > maxCheckpoints) {
        checkpoints.splice(0, checkpoints.length - maxCheckpoints);
      }
    } else if (last.seq === cp.seq) {
      checkpoints[checkpoints.length - 1] = cp;
    }
  };

  const maybeSave = () => {
    appliedCount += 1;
    if (appliedCount % interval === 0) {
      const last = checkpoints[checkpoints.length - 1];
      if (!last || last.seq < current.lastSeq) {
        pushCheckpoint({ seq: current.lastSeq, state: current });
      }
    }
  };

  return {
    applyEvent(event) {
      current = reduceHarnessEvent(current, event, rootSessionId);
      maybeSave();
      return current;
    },
    applyRecord(record) {
      current = reduceHarnessRecord(current, record, rootSessionId);
      maybeSave();
      return current;
    },
    snapshot() {
      return { seq: current.lastSeq, state: current };
    },
    saveCheckpoint() {
      const cp: FoldCheckpoint = { seq: current.lastSeq, state: current };
      pushCheckpoint(cp);
      return cp;
    },
    getCheckpointAtOrBefore(seq) {
      if (checkpoints.length === 0 || seq < checkpoints[0]!.seq) {
        return initialCheckpoint;
      }
      let lo = 0;
      let hi = checkpoints.length - 1;
      let best = checkpoints[0]!;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (checkpoints[mid]!.seq <= seq) {
          best = checkpoints[mid]!;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return best;
    },
    checkpointCount: () => checkpoints.length,
  };
}
