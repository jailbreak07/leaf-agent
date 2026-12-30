import type { TurnTrace } from './turn-trace.ts';
import type { ApiDispatchTools } from './api-harness-driver.ts';
import type {
  BoundaryMessageInput, BoundaryTraceInput, BoundaryViewEntryInput, InboxPostInput, WaitRegisterInput,
} from '../../kernel/src/index.ts';
import {
  finishToolCall, interruptToolBatch, makeNotRunToolResult, startToolCall, type ToolBatchState, type ToolCallSpec,
  type ToolResultRecord,
} from './pi-core/calls.ts';
import { sleepWithAbort } from './pi-core/classify.ts';
import type { ModelMessage } from './pi-core/provider.ts';
import { isReplaySafeTool } from './tools/builtin-tools.ts';
import { errorMessage } from './runner-primitives.ts';
import type { RunnerToolExecutor } from './runner-loop.ts';

export const DEFAULT_EXECD_RECONNECT_BACKOFF_MS = 750;

const EXECD_DISCONNECT_CODES = new Set([
  'CLOSED', 'CONNECTION_FAILED', 'EXECD_DISCONNECTED', 'ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE',
]);
const EXECD_DISCONNECT_MSG_RE =
  /\b(execd\s+socket\s+(?:closed|error|write\s+failed)|socket\s+closed|socket\s+is\s+not\s+connected|socket\s+write\s+failed|failed\s+to\s+connect\s+to\s+leaf-execd|connect\s+enoent|enoent|econnrefused|econnreset|epipe|execd_disconnected)\b/i;
const EXECD_SPECIFIC_MSG_RE =
  /\b(execd\s+socket\s+(?:closed|error|write\s+failed)|execd_disconnected|failed\s+to\s+connect\s+to\s+leaf-execd)\b|connect\s+enoent\b.*execd/i;

export class ExecdDisconnectedError extends Error {
  readonly code = 'EXECD_DISCONNECTED';
  readonly tool?: string;
  readonly callId?: string;
  readonly originalMessage: string;

  constructor(detail: string, opts: { tool?: string; callId?: string } = {}) {
    const clean = detail.trim() || 'execd socket closed';
    super(/^execd_disconnected\b/i.test(clean) ? clean : `execd_disconnected: ${clean}`);
    this.name = 'ExecdDisconnectedError';
    this.originalMessage = clean;
    this.tool = opts.tool;
    this.callId = opts.callId;
  }
}

export function isExecdDisconnectMessage(text: string): boolean {
  return EXECD_DISCONNECT_MSG_RE.test(text);
}

export function isExecdDisconnectError(error: unknown): boolean {
  if (error instanceof ExecdDisconnectedError) return true;
  if (error && typeof error === 'object') {
    const code = 'code' in error ? String((error as { code?: unknown }).code ?? '').toUpperCase() : '';
    if (code === 'ABORTED') return false;
    if (EXECD_DISCONNECT_CODES.has(code)) return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  if (!msg || (/\baborted\b/i.test(msg) && !EXECD_SPECIFIC_MSG_RE.test(msg))) return false;
  return isExecdDisconnectMessage(msg);
}

const EXECD_PRE_DISPATCH_MSG_RE =
  /\b(failed\s+to\s+connect\s+to\s+leaf-execd|connect\s+(?:enoent|econnrefused)|execdclient\s+socket\s+is\s+not\s+connected|socket\s+is\s+not\s+connected)\b/i;

export function isNotDispatchedExecdError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const code = 'code' in error ? String((error as { code?: unknown }).code ?? '').toUpperCase() : '';
    if (code === 'CONNECTION_FAILED' || code === 'ENOENT' || code === 'ECONNREFUSED') return true;
    const data = 'data' in error ? (error as { data?: unknown }).data : undefined;
    if (data && typeof data === 'object' && (data as { dispatched?: unknown }).dispatched === false) return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return EXECD_PRE_DISPATCH_MSG_RE.test(msg);
}

export function isNotDispatchedExecdOutcome(
  record: Pick<ToolResultRecord, 'text' | 'meta'>,
): boolean {
  if (record.meta?.notDispatched === true) return true;
  if (record.meta?.outcome === 'not_run') return true;
  if (
    record.meta?.outcome !== 'unknown' &&
    record.meta?.exitCode === undefined &&
    EXECD_PRE_DISPATCH_MSG_RE.test(record.text)
  ) {
    return true;
  }
  return false;
}

export function isExecdDisconnectToolOutcome(
  record: Pick<ToolResultRecord, 'isError' | 'text' | 'meta'>,
): boolean {
  if (record.meta?.interrupted === true) return false;
  if (record.meta?.execdDisconnected === true) return true;
  if (!record.isError) return false;
  if (record.meta?.outcome === 'unknown' && isExecdDisconnectMessage(record.text)) return true;
  return EXECD_SPECIFIC_MSG_RE.test(record.text);
}

/**
 * Returns true ONLY when an execd disconnect failure is safe to auto-replay:
 * - the call is proven not dispatched before disconnect (e.g. ENOENT / CONNECTION_FAILED), OR
 * - the tool is explicitly read-only / idempotent (`read`).
 * Non-idempotent tools whose outcome is `unknown` after dispatch MUST NOT be auto-replayed.
 */
export function canAutoReplayExecdDisconnect(
  record: Pick<ToolResultRecord, 'isError' | 'text' | 'meta'>,
  toolName?: string,
): boolean {
  if (!isExecdDisconnectToolOutcome(record)) return false;
  if (isNotDispatchedExecdOutcome(record)) return true;
  const effectiveTool = toolName ?? record.meta?.tool ?? '';
  return isReplaySafeTool(effectiveTool);
}

function recordInterruptedCall(
  batch: ToolBatchState,
  tc: ToolCallSpec,
  toolMsgId: string,
  reason: string,
  stepMessages: BoundaryMessageInput[],
  stepViewEntries: BoundaryViewEntryInput[],
  position: number,
): void {
  startToolCall(batch, tc, toolMsgId);
  interruptToolBatch(batch, reason);
  const rec = finishToolCall(batch, tc.callId, {
    text: '', isError: true, interrupted: true, interruptReason: reason,
  });
  stepMessages.push({
    id: rec.id, role: 'tool', kind: 'tool', summary: rec.text, meta: { ...rec.meta, isError: rec.isError, aborted: true },
  });
  stepViewEntries.push({ entryId: rec.id, entryKind: 'tool', position, active: true });
}

function appendCompletedToolCall(
  rec: ToolResultRecord,
  tc: ToolCallSpec,
  traceId: string | null,
  position: number,
  stepMessages: BoundaryMessageInput[],
  stepViewEntries: BoundaryViewEntryInput[],
  modelMessages: ModelMessage[],
): void {
  stepMessages.push({
    id: rec.id, role: 'tool', kind: 'tool', summary: rec.text,
    ...(traceId !== null ? { traceId } : {}),
    tokenCount: Math.ceil(Buffer.byteLength(rec.text, 'utf8') / 4),
    meta: { ...rec.meta, isError: rec.isError, ...(rec.meta.interrupted === true ? { aborted: true } : {}) },
  });
  stepViewEntries.push({
    entryId: rec.id, entryKind: 'tool', position, active: true,
    ...(traceId !== null ? { traceId } : {}),
  });
  modelMessages.push({ role: 'tool', content: rec.text, toolCallId: tc.callId, toolName: tc.tool });
}

export async function executeStepToolCalls(params: {
  dispatch: ApiDispatchTools;
  trace?: TurnTrace;
  sessionId: string; msgScopeSuffix?: string; step: number; batch: ToolBatchState; toolCalls: readonly ToolCallSpec[];
  toolExecutor?: RunnerToolExecutor; turnAbort: AbortController;
  getInterrupted: () => { interrupted: boolean; reason?: string };
  stepMessages: BoundaryMessageInput[]; stepViewEntries: BoundaryViewEntryInput[];
  stepTraces: BoundaryTraceInput[]; stepOutboundInbox: InboxPostInput[];
  stepWaits: WaitRegisterInput[]; spilledTraceIds: string[];
  modelMessages: ModelMessage[]; nextViewPos: number; execdReconnectBackoffMs?: number;
  onExecdReconnect?: (info: { tool: string; callId: string; attempt: number; backoffMs: number; reason: string }) => void;
}): Promise<{ nextViewPos: number; endedByPost: boolean }> {
  const reconnectBackoffMs = Math.max(0, params.execdReconnectBackoffMs ?? DEFAULT_EXECD_RECONNECT_BACKOFF_MS);
  let nextViewPos = params.nextViewPos;
  let endedByPost = false;
  let stepHasDispatchedCall = false;

  await params.dispatch(params.toolCalls, async (tc, i) => {
    const toolMsgId = params.msgScopeSuffix
      ? `tool:${params.sessionId}:${params.msgScopeSuffix}:${params.step}:${i + 1}`
      : `tool:${params.sessionId}:${params.step}:${i + 1}`;
    const { interrupted, reason: interruptReason } = params.getInterrupted();

    if (interrupted || params.turnAbort.signal.aborted) {
      recordInterruptedCall(
        params.batch, tc, toolMsgId, interruptReason ?? 'interrupted',
        params.stepMessages, params.stepViewEntries, nextViewPos++,
      );
      return { output: 'interrupted', isError: true };
    }

    if (params.toolExecutor) {
      let outcome;
      let disconnectReason: string | null = null;
      let canReplayDisconnect = false;
      try {
        outcome = await params.toolExecutor.executeCall(params.batch, tc, params.turnAbort.signal);
        if (
          !params.turnAbort.signal.aborted &&
          !params.getInterrupted().interrupted &&
          canAutoReplayExecdDisconnect(outcome.record, tc.tool)
        ) {
          disconnectReason = outcome.record.text;
          canReplayDisconnect = true;
        }
      } catch (err) {
        if (!params.turnAbort.signal.aborted && !params.getInterrupted().interrupted && isExecdDisconnectError(err)) {
          disconnectReason = errorMessage(err);
          canReplayDisconnect = isNotDispatchedExecdError(err) || isReplaySafeTool(tc.tool);
          if (!canReplayDisconnect) {
            if (!params.batch.started.has(tc.callId)) {
              startToolCall(params.batch, tc, toolMsgId);
            }
            const rec =
              params.batch.results.get(tc.callId) ??
              finishToolCall(params.batch, tc.callId, {
                text: disconnectReason,
                isError: true,
                unknown: true,
              });
            rec.meta.execdDisconnected = true;
            outcome = { record: rec, outboundInbox: [], endTurn: false };
          }
        } else {
          throw err;
        }
      }

      if (disconnectReason !== null && canReplayDisconnect) {
        params.onExecdReconnect?.({
          tool: tc.tool, callId: tc.callId, attempt: 1, backoffMs: reconnectBackoffMs, reason: disconnectReason,
        });
        if (reconnectBackoffMs > 0) await sleepWithAbort(reconnectBackoffMs, params.turnAbort.signal);
        params.batch.started.delete(tc.callId);
        params.batch.results.delete(tc.callId);
        if (params.turnAbort.signal.aborted || params.getInterrupted().interrupted) {
          recordInterruptedCall(
            params.batch, tc, toolMsgId, params.getInterrupted().reason ?? 'interrupted',
            params.stepMessages, params.stepViewEntries, nextViewPos++,
          );
          return { output: 'interrupted', isError: true };
        }
        try {
          outcome = await params.toolExecutor.executeCall(params.batch, tc, params.turnAbort.signal);
        } catch (retryErr) {
          if (!params.turnAbort.signal.aborted && !params.getInterrupted().interrupted && isExecdDisconnectError(retryErr)) {
            const retryMsg = errorMessage(retryErr);
            const retryNotDispatched = isNotDispatchedExecdError(retryErr);
            if (!stepHasDispatchedCall && (retryNotDispatched || isReplaySafeTool(tc.tool))) {
              throw new ExecdDisconnectedError(retryMsg, { tool: tc.tool, callId: tc.callId });
            }
            let rec: ToolResultRecord;
            if (retryNotDispatched) {
              const notRun = makeNotRunToolResult(params.batch.assistantId, tc, toolMsgId, retryMsg);
              notRun.meta.execdDisconnected = true;
              notRun.meta.notDispatched = true;
              rec = notRun;
            } else {
              if (!params.batch.started.has(tc.callId)) {
                startToolCall(params.batch, tc, toolMsgId);
              }
              rec =
                params.batch.results.get(tc.callId) ??
                finishToolCall(params.batch, tc.callId, {
                  text: retryMsg,
                  isError: true,
                  unknown: true,
                });
              rec.meta.execdDisconnected = true;
            }
            outcome = { record: rec, outboundInbox: [], endTurn: false };
          } else {
            throw retryErr;
          }
        }
        if (
          !stepHasDispatchedCall &&
          !params.turnAbort.signal.aborted &&
          !params.getInterrupted().interrupted &&
          canAutoReplayExecdDisconnect(outcome.record, tc.tool)
        ) {
          throw new ExecdDisconnectedError(outcome.record.text, { tool: tc.tool, callId: tc.callId });
        }
      }

      params.trace?.step({
        kind: 'tool', callId: tc.callId, toolName: tc.tool, output: outcome!.fullOutput ?? outcome!.record.text,
        exitCode: outcome!.record.meta.exitCode, status: outcome!.record.meta.outcome, endTs: Date.now(),
      });
      if (outcome!.trace) {
        params.stepTraces.push(outcome!.trace);
        params.spilledTraceIds.push(outcome!.trace.id);
      }
      if (outcome!.outboundInbox.length > 0) {
        for (const outbound of outcome!.outboundInbox) params.trace?.observeOutbound(outbound);
        params.stepOutboundInbox.push(...outcome!.outboundInbox);
      }
      if (outcome!.waits && outcome!.waits.length > 0) params.stepWaits.push(...outcome!.waits);
      if (outcome!.endTurn) endedByPost = true;
      if (!isNotDispatchedExecdOutcome(outcome!.record)) {
        stepHasDispatchedCall = true;
      }
      appendCompletedToolCall(
        outcome!.record, tc, outcome!.trace?.id ?? null, nextViewPos++,
        params.stepMessages, params.stepViewEntries, params.modelMessages,
      );
      return { output: outcome!.record.text, isError: outcome!.record.isError };
    }

    startToolCall(params.batch, tc, toolMsgId);
    const rec = finishToolCall(params.batch, tc.callId, {
      text: `ok:${tc.tool}(${JSON.stringify(tc.args)})`, isError: false, exitCode: 0,
    });
    stepHasDispatchedCall = true;
    params.trace?.step({ kind: 'tool', callId: tc.callId, toolName: tc.tool, output: rec.text, status: rec.meta.outcome });
    appendCompletedToolCall(rec, tc, null, nextViewPos++, params.stepMessages, params.stepViewEntries, params.modelMessages);
    return { output: rec.text, isError: rec.isError };
  });

  return { nextViewPos, endedByPost };
}
