// Tool call batch tracking, durable result recording, and unknown vs interrupted anti-replay semantics
// (ported from pi/calls.ts).

import { capToolOutput } from '../../../platform/src/tool-output.ts';

export { capToolOutput };

export type ToolOutcomeKind = 'ok' | 'error' | 'unknown' | 'not_run';

export interface ToolCallSpec {
  callId: string;
  tool: string;
  args: Record<string, unknown>;
  /** Gemini thinking models require the signed thought part to be echoed back on the next turn. */
  thoughtSignature?: string;
}

export interface StartedCall {
  name: string;
  callId: string;
  tool: string;
  args: Record<string, unknown>;
  startedAt: number;
  interrupted?: boolean;
  interruptReason?: string;
}

export interface ToolResultMeta {
  assistantId: string;
  callId: string;
  tool: string;
  outcome: ToolOutcomeKind;
  interrupted?: boolean;
  interruptReason?: string;
  exitCode?: number;
  backgrounded?: boolean;
  taskId?: string;
  truncated?: boolean;
  originalBytes?: number;
  execdDisconnected?: boolean;
  notDispatched?: boolean;
}

export interface ToolResultRecord {
  id: string;
  assistantId: string;
  callId: string;
  tool: string;
  text: string;
  isError: boolean;
  meta: ToolResultMeta;
}

export interface ToolBatchState {
  assistantId: string;
  started: Map<string, StartedCall>;
  results: Map<string, ToolResultRecord>;
  interruptController: AbortController;
}

export const INTERRUPTED_UNKNOWN_NOTICE =
  'Interrupted while running: what this call already did is unknown. Check state before retrying.';

export const TRANSPORT_UNKNOWN_NOTICE =
  'Execution outcome unknown (runner/executor interrupted before result arrived). Check state before retrying.';

const NOT_RUN_NOTICE = 'Not run: batch was cancelled before this call started.';

export function createToolBatch(assistantId: string): ToolBatchState {
  return {
    assistantId,
    started: new Map(),
    results: new Map(),
    interruptController: new AbortController(),
  };
}

/**
 * Reserve and register a tool call before execution begins.
 * Once recorded, any crash or interrupt MUST mark its outcome as `unknown` (never `not_run`).
 */
export function startToolCall(
  batch: ToolBatchState,
  spec: ToolCallSpec,
  reservedName: string,
  now: number = Date.now(),
): StartedCall {
  const started: StartedCall = {
    name: reservedName,
    callId: spec.callId,
    tool: spec.tool,
    args: spec.args,
    startedAt: now,
  };
  batch.started.set(spec.callId, started);
  return started;
}

/**
 * Signal interruption on an in-flight batch. Marks all currently-started unfinished calls as interrupted.
 */
export function interruptToolBatch(batch: ToolBatchState, reason = 'interrupted'): void {
  for (const [callId, started] of batch.started) {
    if (!batch.results.has(callId)) {
      started.interrupted = true;
      started.interruptReason = reason;
    }
  }
  if (!batch.interruptController.signal.aborted) {
    batch.interruptController.abort(reason);
  }
}

export interface FinishToolCallInput {
  text: string;
  isError: boolean;
  exitCode?: number;
  backgrounded?: boolean;
  taskId?: string;
  /** True when execution failed in a way where side effects may already have occurred. */
  unknown?: boolean;
  /** True when execution was interrupted mid-flight (forces outcome='unknown' + interrupted=true). */
  interrupted?: boolean;
  interruptReason?: string;
  maxBytes?: number;
}

/**
 * Finalize a started tool call into a durable ToolResultRecord enforcing unknown vs interrupted semantics:
 * - Interrupted while running -> `outcome: 'unknown'`, `interrupted: true`, `isError: true` (anti-replay!).
 * - Unknown transport/executor failure -> `outcome: 'unknown'`, `isError: true` (anti-replay!).
 * - Normal error -> `outcome: 'error'`, `isError: true`.
 * - Normal success -> `outcome: 'ok'`, `isError: false`.
 */
export function finishToolCall(
  batch: ToolBatchState,
  callId: string,
  input: FinishToolCallInput,
): ToolResultRecord {
  const started = batch.started.get(callId);
  if (!started) {
    throw new Error(`Cannot finish tool call ${callId}: not started in batch ${batch.assistantId}`);
  }

  const wasInterrupted = input.interrupted === true || started.interrupted === true;
  const isUnknown = wasInterrupted || input.unknown === true;
  const isError = isUnknown ? true : input.isError;
  const outcome: ToolOutcomeKind = isUnknown ? 'unknown' : isError ? 'error' : 'ok';

  const rawText = wasInterrupted
    ? input.text.length > 0
      ? `${input.text}\n${INTERRUPTED_UNKNOWN_NOTICE}`
      : INTERRUPTED_UNKNOWN_NOTICE
    : input.unknown
      ? input.text.length > 0
        ? `${input.text}\n${TRANSPORT_UNKNOWN_NOTICE}`
        : TRANSPORT_UNKNOWN_NOTICE
      : input.text;

  const capped = capToolOutput(rawText, started.name, input.maxBytes);

  const meta: ToolResultMeta = {
    assistantId: batch.assistantId,
    callId,
    tool: started.tool,
    outcome,
    ...(wasInterrupted
      ? {
          interrupted: true,
          interruptReason: input.interruptReason ?? started.interruptReason ?? 'interrupted',
        }
      : {}),
    ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
    ...(input.backgrounded ? { backgrounded: true } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(capped.truncated ? { truncated: true, originalBytes: capped.originalBytes } : {}),
  };

  const record: ToolResultRecord = {
    id: started.name,
    assistantId: batch.assistantId,
    callId,
    tool: started.tool,
    text: capped.text,
    isError,
    meta,
  };
  batch.results.set(callId, record);
  return record;
}

/**
 * Build a deterministic `not_run` result for a call that was never started before batch cancellation.
 */
export function makeNotRunToolResult(
  assistantId: string,
  spec: ToolCallSpec,
  resultId: string,
  text: string = NOT_RUN_NOTICE,
): ToolResultRecord {
  return {
    id: resultId,
    assistantId,
    callId: spec.callId,
    tool: spec.tool,
    text,
    isError: true,
    meta: {
      assistantId,
      callId: spec.callId,
      tool: spec.tool,
      outcome: 'not_run',
    },
  };
}
