// Active tool-call and background-task reducers with strict (agentPath, id) isolation.

import { makeToolCallKey, type HarnessEvent } from '../../contracts/records.ts';
import type { AgentPhase } from '../../contracts/session.ts';
import {
  appendBoundedFoldArtifacts,
  isRootScope,
  withPhase,
  type ActiveBackgroundTask,
  type ActiveToolCall,
  type FoldedSessionState,
} from './state.ts';

function countActiveBackgroundTasks(tasks: Readonly<Record<string, ActiveBackgroundTask>>): number {
  let count = 0;
  for (const key of Object.keys(tasks)) {
    const task = tasks[key]!;
    if (task.ambient !== true && task.background !== false) count += 1;
  }
  return count;
}

function findRemainingRootToolPhase(
  activeTools: Readonly<Record<string, ActiveToolCall>>,
  rootSessionId: string,
): AgentPhase {
  let latest: ActiveToolCall | null = null;
  for (const key of Object.keys(activeTools)) {
    const tool = activeTools[key]!;
    if (tool.sessionId === rootSessionId && tool.agentPath.length === 0) {
      if (!latest || tool.startedAtSeq > latest.startedAtSeq) latest = tool;
    }
  }
  if (!latest) return 'waiting_model';
  return { tool: latest.toolName, callId: latest.callId, ...(latest.writing ? { writing: true } : {}) };
}

export function clearRootActiveTools(
  activeTools: Readonly<Record<string, ActiveToolCall>>,
  rootSessionId: string,
): Record<string, ActiveToolCall> {
  const remainingTools: Record<string, ActiveToolCall> = {};
  for (const key of Object.keys(activeTools)) {
    const tool = activeTools[key]!;
    if (!isRootScope(tool.sessionId, tool.agentPath, rootSessionId)) remainingTools[key] = tool;
  }
  return remainingTools;
}

export function reduceToolStartedEvent(
  base: FoldedSessionState,
  event: Extract<HarnessEvent, { type: 'tool_started' }>,
  isRoot: boolean,
): FoldedSessionState {
  const key = makeToolCallKey(event.agentPath, event.callId);
  const entry: ActiveToolCall = {
    key,
    callId: event.callId,
    sessionId: event.sessionId,
    agentPath: [...event.agentPath],
    toolName: event.toolName,
    ...(event.kind !== undefined ? { kind: event.kind } : {}),
    ...(event.writing !== undefined ? { writing: event.writing } : {}),
    ...(event.input !== undefined ? { input: event.input } : {}),
    startedAtSeq: event.seq,
    startedAtMs: event.receivedAt,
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

export function reduceToolUpdatedEvent(
  base: FoldedSessionState,
  event: Extract<HarnessEvent, { type: 'tool_updated' }>,
): FoldedSessionState {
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

export function reduceToolEndedEvent(
  base: FoldedSessionState,
  event: Extract<HarnessEvent, { type: 'tool_ended' }>,
  isRoot: boolean,
  rootSessionId: string,
): FoldedSessionState {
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

export function reduceTaskEvent(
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
