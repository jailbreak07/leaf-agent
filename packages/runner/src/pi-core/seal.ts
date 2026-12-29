// Idempotent, reentrant sealOpenBatch repair engine (ported from pi/seal.ts).
// Closes half-written tool call batches left open by crashed turns so the session can continue
// without ever duplicating results or losing already-completed tool outputs.

import type { ToolCallSpec, ToolResultRecord } from './calls.ts';

export const FAILED_TURN_UNKNOWN_RESULT =
  'Previous turn failed after this call started; its side effects are unknown. Check state before retrying.';

export const FAILED_TURN_NOT_RUN_RESULT =
  'Previous turn failed before this call started; it was not run.';

export interface SealViewEntry {
  entryId: string;
  entryKind: 'assistant' | 'tool' | 'input' | 'message' | 'note' | string;
  active: boolean;
  /** For assistant entries: tool calls declared by the model output. */
  toolCalls?: readonly ToolCallSpec[];
  /** True if the assistant output itself failed (failed outputs have no open call batch). */
  failed?: boolean;
  /** For tool result entries: which assistant & callId this entry answers. */
  assistantId?: string;
  callId?: string;
}

export interface SealCallStartEvent {
  assistantId: string;
  callId: string;
  reservedName: string;
  tool: string;
  args?: Record<string, unknown>;
}

export interface SealStoreAdapter {
  /** Read current active view entries in order. */
  getViewEntries(): readonly SealViewEntry[];
  /** Read recorded `call` start events for a given assistant message. */
  getCallStartEvents(assistantId: string): readonly SealCallStartEvent[];
  /** Check if a tool result was already durably written under its reserved name (before crash). */
  findBoundResult(reservedName: string): ToolResultRecord | undefined;
  /** Write a synthetic tool result idempotently (must upsert/ignore if same id already exists). */
  writeToolResult(record: ToolResultRecord): void;
  /** Append a view entry for a tool result idempotently (must be a no-op if already present). */
  appendToolViewEntry(assistantId: string, callId: string, resultId: string): void;
}

export interface OpenBatchInspection {
  kind: 'open';
  assistantId: string;
  openCalls: ToolCallSpec[];
  answered: Map<string, string>;
}

export interface SealedBatchReport {
  assistantId: string;
  unknown: string[];
  notRun: string[];
  kept: string[];
}

export interface SealOptions {
  unknownText?: string;
  notRunText?: string;
}

/**
 * Inspect the tail of the view to see if the last visible assistant message has unanswered tool calls.
 */
export function inspectOpenBatch(
  entries: readonly SealViewEntry[],
): OpenBatchInspection | undefined {
  const visible = entries.filter((e) => e.active);
  let lastIdx = -1;
  for (let i = visible.length - 1; i >= 0; i -= 1) {
    if (visible[i].entryKind === 'assistant') {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx === -1) return undefined;

  const last = visible[lastIdx];
  if (last.failed === true) return undefined;
  const calls = last.toolCalls ?? [];
  if (calls.length === 0) return undefined;

  const answered = new Map<string, string>();
  for (let i = lastIdx + 1; i < visible.length; i += 1) {
    const e = visible[i];
    if (e.entryKind === 'tool' && e.assistantId === last.entryId && e.callId !== undefined) {
      answered.set(e.callId, e.entryId);
    }
  }

  const openCalls = calls.filter((c) => !answered.has(c.callId));
  if (openCalls.length === 0) return undefined;

  return {
    kind: 'open',
    assistantId: last.entryId,
    openCalls,
    answered,
  };
}

/**
 * Deterministic ID for synthetic sealed results so re-entry after partial crash converges identically.
 */
export function deterministicSealResultId(assistantId: string, callId: string): string {
  return `seal:${assistantId}:${callId}`;
}

/**
 * Reentrant, idempotent batch sealing:
 * - Started call with existing durable result -> `kept` (only view entry is restored).
 * - Started call with no durable result -> synthetic `unknown` result written under its reserved name.
 * - Unstarted call -> synthetic `not_run` result written under deterministic `seal:<assistantId>:<callId>`.
 *
 * Safe to interrupt at ANY step and re-run arbitrarily many times:
 * - Second run after completion returns `undefined` (complete no-op).
 * - Re-run after crash mid-seal finishes remaining calls and converges to the exact same state.
 */
export function sealOpenBatch(
  adapter: SealStoreAdapter,
  opts: SealOptions = {},
): SealedBatchReport | undefined {
  const inspection = inspectOpenBatch(adapter.getViewEntries());
  if (!inspection) return undefined;

  const unknownText = opts.unknownText ?? FAILED_TURN_UNKNOWN_RESULT;
  const notRunText = opts.notRunText ?? FAILED_TURN_NOT_RUN_RESULT;

  const startedByCallId = new Map<string, SealCallStartEvent>();
  for (const ev of adapter.getCallStartEvents(inspection.assistantId)) {
    if (ev.assistantId === inspection.assistantId && !inspection.answered.has(ev.callId)) {
      startedByCallId.set(ev.callId, ev);
    }
  }

  const unknown: string[] = [];
  const notRun: string[] = [];
  const kept: string[] = [];

  for (const call of inspection.openCalls) {
    const startEv = startedByCallId.get(call.callId);

    if (startEv !== undefined) {
      // Call started before crash: check if its result was already written to store
      const existing = adapter.findBoundResult(startEv.reservedName);
      if (existing !== undefined) {
        adapter.appendToolViewEntry(inspection.assistantId, call.callId, existing.id);
        kept.push(existing.id);
        continue;
      }

      // Started, no result recorded -> outcome MUST be 'unknown'
      const record: ToolResultRecord = {
        id: startEv.reservedName,
        assistantId: inspection.assistantId,
        callId: call.callId,
        tool: call.tool,
        text: unknownText,
        isError: true,
        meta: {
          assistantId: inspection.assistantId,
          callId: call.callId,
          tool: call.tool,
          outcome: 'unknown',
        },
      };
      adapter.writeToolResult(record);
      adapter.appendToolViewEntry(inspection.assistantId, call.callId, record.id);
      unknown.push(record.id);
      continue;
    }

    // Never started -> outcome is 'not_run' under deterministic ID
    const resultId = deterministicSealResultId(inspection.assistantId, call.callId);
    const existingNotRun = adapter.findBoundResult(resultId);
    if (existingNotRun !== undefined) {
      adapter.appendToolViewEntry(inspection.assistantId, call.callId, existingNotRun.id);
      notRun.push(existingNotRun.id);
      continue;
    }

    const record: ToolResultRecord = {
      id: resultId,
      assistantId: inspection.assistantId,
      callId: call.callId,
      tool: call.tool,
      text: notRunText,
      isError: true,
      meta: {
        assistantId: inspection.assistantId,
        callId: call.callId,
        tool: call.tool,
        outcome: 'not_run',
      },
    };
    adapter.writeToolResult(record);
    adapter.appendToolViewEntry(inspection.assistantId, call.callId, record.id);
    notRun.push(record.id);
  }

  return {
    assistantId: inspection.assistantId,
    unknown,
    notRun,
    kept,
  };
}
