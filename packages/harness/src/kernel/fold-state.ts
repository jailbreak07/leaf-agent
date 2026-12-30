// Incremental pure fold over HarnessEvent / RawRecord streams with O(1) checkpoints
// and strict (agentPath, callId) tool-call and root-session isolation.

import type { ClassifiedFailure } from '../contracts/failure.ts';
import {
  addUsageSnapshots, computeUsageTotalTokens, emptyUsageSnapshot, makeToolCallKey,
  type ArtifactRef, type HarnessEvent, type NormalizedToolInput, type RawRecord,
  type TaskStatus, type TaskType, type UsageSnapshot,
} from '../contracts/records.ts';
import type {
  AgentPhase, ContextUsageSnapshot, HarnessStatus, SessionLifecycleState,
  SessionUsageReport, TurnLifecycleState,
} from '../contracts/session.ts';

export const DEFAULT_MAX_FOLD_CHECKPOINTS = 64;
export const MAX_FOLDED_ARTIFACTS = 256;
export const MAX_FOLDED_TEXT_CHARS = 4 * 1024 * 1024;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceCharsHeadSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  let end = maxChars;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function sliceCharsTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  let start = text.length - maxChars;
  if (start > 0 && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start += 1;
  }
  return text.slice(start);
}

export function appendBoundedFoldText(
  existing: string,
  delta: string,
  maxChars = MAX_FOLDED_TEXT_CHARS,
): string {
  if (!delta) return existing;
  if (existing.length + delta.length <= maxChars) return existing + delta;
  const effectiveMax = Math.max(64, Math.floor(maxChars));
  const headCap = Math.min(256 * 1024, Math.floor(effectiveMax / 4));
  const tailCap = Math.max(32, effectiveMax - headCap);
  const combined = existing + delta;
  const head = sliceCharsHeadSafe(combined, headCap);
  const tail = sliceCharsTailSafe(combined, tailCap);
  return `${head}${tail}`;
}

export function appendBoundedFoldArtifacts(
  existing: readonly ArtifactRef[],
  incoming: readonly ArtifactRef[],
  maxArtifacts = MAX_FOLDED_ARTIFACTS,
): readonly ArtifactRef[] {
  if (incoming.length === 0) return existing;
  const effectiveMax = Math.max(1, Math.floor(maxArtifacts));
  const combined = [...existing, ...incoming];
  return combined.length <= effectiveMax ? combined : combined.slice(combined.length - effectiveMax);
}

export interface ActiveToolCall {
  readonly key: string;
  readonly callId: string;
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly toolName: string;
  readonly kind?: string;
  readonly writing?: boolean;
  readonly input?: NormalizedToolInput;
  readonly progress?: string;
  readonly startedAtSeq: number;
  readonly startedAtMs: number;
}

export interface ActiveBackgroundTask {
  readonly key: string;
  readonly taskId: string;
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly taskType: TaskType;
  readonly nativeType?: string;
  readonly status: TaskStatus;
  readonly description?: string;
  readonly toolCallId?: string;
  readonly childSessionId?: string;
  readonly model?: string;
  readonly background?: boolean;
  readonly ambient?: boolean;
  readonly startedAtSeq: number;
  readonly startedAtMs: number;
}

interface ScopeUsageAccumulator {
  readonly total: UsageSnapshot;
  readonly turnBase: UsageSnapshot;
  readonly hasStepInTurn: boolean;
}

export interface FoldedSessionState {
  readonly rootSessionId: string;
  readonly externalSessionId: string | null;
  readonly resumed: boolean;
  readonly lifecycle: SessionLifecycleState;
  readonly turnState: TurnLifecycleState;
  readonly phase: AgentPhase;
  readonly sinceSeq: number;
  readonly lastSeq: number;
  readonly lastEventAt: number;
  readonly activeInputId?: string;
  readonly turnCount: number;
  readonly lastTurnOutcome?: 'completed' | 'cancelled' | 'failed';
  readonly lastFailure?: ClassifiedFailure;
  readonly model: string | null;
  readonly effort: string | null;
  readonly permissionMode: string | null;
  readonly usage: SessionUsageReport;
  readonly usageScopes?: Readonly<Record<string, ScopeUsageAccumulator>>;
  readonly contextUsage: ContextUsageSnapshot | null;
  readonly activeTools: Readonly<Record<string, ActiveToolCall>>;
  readonly completedToolsCount: number;
  readonly activeTasks: Readonly<Record<string, ActiveBackgroundTask>>;
  readonly activeBackgroundTasks: number;
  readonly artifacts: readonly ArtifactRef[];
  readonly finalText: string;
  readonly thinkingText: string;
  readonly retrying: boolean;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
}

export function createInitialFoldedState(rootSessionId: string, nowMs = 0): FoldedSessionState {
  return {
    rootSessionId, externalSessionId: null, resumed: false,
    lifecycle: 'idle', turnState: 'idle', phase: 'idle',
    sinceSeq: 0, lastSeq: 0, lastEventAt: nowMs, turnCount: 0,
    model: null, effort: null, permissionMode: null,
    usage: { root: emptyUsageSnapshot(), withChildren: emptyUsageSnapshot() },
    usageScopes: {},
    contextUsage: null, activeTools: {}, completedToolsCount: 0,
    activeTasks: {}, activeBackgroundTasks: 0,
    artifacts: [], finalText: '', thinkingText: '', retrying: false,
    exitCode: null, exitSignal: null,
  };
}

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

function resetRootTurnUsageAnchor(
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

function countActiveBackgroundTasks(tasks: Readonly<Record<string, ActiveBackgroundTask>>): number {
  let count = 0;
  for (const key of Object.keys(tasks)) {
    const task = tasks[key]!;
    if (task.ambient !== true && task.background !== false) count += 1;
  }
  return count;
}

function isRootScope(sessionId: string, agentPath: readonly string[], rootSessionId: string): boolean {
  return sessionId === rootSessionId && agentPath.length === 0;
}

function findRemainingRootToolPhase(
  activeTools: Readonly<Record<string, ActiveToolCall>>,
  rootSessionId: string,
): AgentPhase {
  let latest: ActiveToolCall | null = null;
  for (const key of Object.keys(activeTools)) {
    const tool = activeTools[key];
    if (tool.sessionId === rootSessionId && tool.agentPath.length === 0) {
      if (!latest || tool.startedAtSeq > latest.startedAtSeq) latest = tool;
    }
  }
  if (!latest) return 'waiting_model';
  return { tool: latest.toolName, callId: latest.callId, ...(latest.writing ? { writing: true } : {}) };
}

function withPhase(state: FoldedSessionState, phase: AgentPhase, seq: number): FoldedSessionState {
  const prev = state.phase;
  const same =
    typeof prev === 'string' && typeof phase === 'string'
      ? prev === phase
      : typeof prev === 'object' &&
          typeof phase === 'object' &&
          prev.tool === phase.tool &&
          prev.callId === phase.callId &&
          prev.writing === phase.writing;
  return same ? state : { ...state, phase, sinceSeq: seq };
}

function reduceTaskEvent(
  base: FoldedSessionState,
  event: Extract<HarnessEvent, { type: 'task_started' | 'task_updated' | 'task_ended' }>,
): FoldedSessionState {
  const key = makeToolCallKey(event.agentPath, event.taskId);
  if (event.type === 'task_started') {
    const entry: ActiveBackgroundTask = {
      key,
      taskId: event.taskId,
      sessionId: event.sessionId,
      agentPath: [...event.agentPath],
      taskType: event.taskType,
      status: 'running',
      ...(event.nativeType !== undefined ? { nativeType: event.nativeType } : {}),
      ...(event.description !== undefined ? { description: event.description } : {}),
      ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
      ...(event.childSessionId !== undefined ? { childSessionId: event.childSessionId } : {}),
      ...(event.model !== undefined ? { model: event.model } : {}),
      ...(event.background !== undefined ? { background: event.background } : {}),
      ...(event.ambient !== undefined ? { ambient: event.ambient } : {}),
      startedAtSeq: event.seq,
      startedAtMs: event.receivedAt,
    };
    const nextTasks = { ...base.activeTasks, [key]: entry };
    return { ...base, activeTasks: nextTasks, activeBackgroundTasks: countActiveBackgroundTasks(nextTasks) };
  }

  if (event.type === 'task_ended') {
    if (!(key in base.activeTasks)) return base;
    const copy: Record<string, ActiveBackgroundTask> = { ...base.activeTasks };
    delete copy[key];
    return { ...base, activeTasks: copy, activeBackgroundTasks: countActiveBackgroundTasks(copy) };
  }

  const existing = base.activeTasks[key];
  const terminal = event.status === 'completed' || event.status === 'failed' || event.status === 'stopped';
  if (terminal) {
    if (!existing) return base;
    const copy: Record<string, ActiveBackgroundTask> = { ...base.activeTasks };
    delete copy[key];
    return { ...base, activeTasks: copy, activeBackgroundTasks: countActiveBackgroundTasks(copy) };
  }
  const nextEntry: ActiveBackgroundTask = existing
    ? {
        ...existing,
        ...(event.status !== undefined ? { status: event.status } : {}),
        ...(event.background !== undefined ? { background: event.background } : {}),
        ...(event.description !== undefined ? { description: event.description } : {}),
      }
    : {
        key,
        taskId: event.taskId,
        sessionId: event.sessionId,
        agentPath: [...event.agentPath],
        taskType: 'other',
        status: event.status ?? 'running',
        ...(event.background !== undefined ? { background: event.background } : {}),
        ...(event.description !== undefined ? { description: event.description } : {}),
        startedAtSeq: event.seq,
        startedAtMs: event.receivedAt,
      };
  const nextTasks = { ...base.activeTasks, [key]: nextEntry };
  return { ...base, activeTasks: nextTasks, activeBackgroundTasks: countActiveBackgroundTasks(nextTasks) };
}

function reduceUsageUpdatedEvent(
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

    case 'tool_started': {
      const key = makeToolCallKey(event.agentPath, event.callId);
      const entry: ActiveToolCall = {
        key, callId: event.callId, sessionId: event.sessionId,
        agentPath: [...event.agentPath], toolName: event.toolName,
        ...(event.kind !== undefined ? { kind: event.kind } : {}),
        ...(event.writing !== undefined ? { writing: event.writing } : {}),
        ...(event.input !== undefined ? { input: event.input } : {}),
        startedAtSeq: event.seq, startedAtMs: event.receivedAt,
      };
      const nextTools = { ...base.activeTools, [key]: entry };
      if (!isRoot) return { ...base, activeTools: nextTools };
      return withPhase(
        {
          ...base,
          lifecycle: base.lifecycle === 'exited' ? 'exited' : 'running',
          turnState: base.turnState === 'idle' ? 'running' : base.turnState,
          activeTools: nextTools,
        },
        { tool: event.toolName, callId: event.callId, ...(event.writing ? { writing: true } : {}) },
        event.seq,
      );
    }

    case 'tool_updated': {
      const key = makeToolCallKey(event.agentPath, event.callId);
      const existing = base.activeTools[key];
      if (!existing) return base;
      const updated: ActiveToolCall = {
        ...existing,
        ...(event.input !== undefined ? { input: event.input } : {}),
        ...(event.progress !== undefined ? { progress: event.progress } : {}),
      };
      return { ...base, activeTools: { ...base.activeTools, [key]: updated } };
    }

    case 'tool_ended': {
      const key = makeToolCallKey(event.agentPath, event.callId);
      const existed = key in base.activeTools;
      let nextTools = base.activeTools;
      if (existed) {
        const copy: Record<string, ActiveToolCall> = { ...base.activeTools };
        delete copy[key];
        nextTools = copy;
      }
      const nextArtifacts =
        event.output?.artifacts && event.output.artifacts.length > 0
          ? appendBoundedFoldArtifacts(base.artifacts, event.output.artifacts)
          : base.artifacts;
      const nextCompleted = existed ? base.completedToolsCount + 1 : base.completedToolsCount;
      if (!isRoot) {
        return { ...base, activeTools: nextTools, completedToolsCount: nextCompleted, artifacts: nextArtifacts };
      }
      const nextPhase =
        base.lifecycle === 'running' ? findRemainingRootToolPhase(nextTools, rootSessionId) : base.phase;
      return withPhase(
        { ...base, activeTools: nextTools, completedToolsCount: nextCompleted, artifacts: nextArtifacts },
        nextPhase,
        event.seq,
      );
    }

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

    case 'turn_ended': {
      if (!isRoot) return base;
      const remainingTools: Record<string, ActiveToolCall> = {};
      for (const key of Object.keys(base.activeTools)) {
        const tool = base.activeTools[key];
        if (!isRootScope(tool.sessionId, tool.agentPath, rootSessionId)) remainingTools[key] = tool;
      }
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
          activeTools: remainingTools,
        },
        'idle',
        event.seq,
      );
    }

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

export function selectHarnessStatus(state: FoldedSessionState): HarnessStatus {
  return {
    state: state.lifecycle,
    turnState: state.turnState,
    phase: state.phase,
    sinceSeq: state.sinceSeq,
    lastEventAt: state.lastEventAt,
    activeBackgroundTasks: state.activeBackgroundTasks,
    ...(state.activeInputId !== undefined ? { activeInputId: state.activeInputId } : {}),
    ...(state.lastTurnOutcome !== undefined ? { lastTurnOutcome: state.lastTurnOutcome } : {}),
    ...(state.lastFailure !== undefined ? { lastFailure: state.lastFailure } : {}),
  };
}

export interface FoldCheckpoint {
  readonly seq: number;
  readonly state: FoldedSessionState;
}

export interface FoldCheckpointStore {
  applyEvent(event: HarnessEvent): FoldedSessionState;
  applyRecord(record: RawRecord): FoldedSessionState;
  snapshot(): FoldCheckpoint;
  saveCheckpoint(): FoldCheckpoint;
  getCheckpointAtOrBefore(seq: number): FoldCheckpoint;
  checkpointCount(): number;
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
