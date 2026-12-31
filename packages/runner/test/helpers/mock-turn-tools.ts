import { estimateTokens } from '../../../platform/src/index.ts';
import type { TurnTrace } from '../../src/turn-trace.ts';
import {
  canAutoReplayExecdDisconnect, DEFAULT_EXECD_RECONNECT_BACKOFF_MS, ExecdDisconnectedError,
  isExecdDisconnectError, isNotDispatchedExecdError, isNotDispatchedExecdOutcome,
} from '../../src/execd-disconnect.ts';
import type {
  BoundaryMessageInput, BoundaryTraceInput, BoundaryViewEntryInput, InboxPostInput, WaitRegisterInput,
} from '../../../kernel/src/index.ts';
import {
  finishToolCall, interruptToolBatch, makeNotRunToolResult, startToolCall, type ToolBatchState, type ToolCallSpec,
  type ToolResultRecord,
} from '../../src/pi-core/calls.ts';
import { sleepWithAbort } from '../../src/pi-core/classify.ts';
import type { ModelMessage } from '../../src/pi-core/provider.ts';
import { isReplaySafeTool } from '../../src/tools/builtin-tools.ts';
import { errorMessage } from '../../src/runner-primitives.ts';
import type { RunnerToolExecutor } from '../../src/runner-loop.ts';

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
    tokenCount: estimateTokens(rec.text),
    meta: { ...rec.meta, isError: rec.isError, ...(rec.meta.interrupted === true ? { aborted: true } : {}) },
  });
  stepViewEntries.push({
    entryId: rec.id, entryKind: 'tool', position, active: true,
    ...(traceId !== null ? { traceId } : {}),
  });
  modelMessages.push({ role: 'tool', content: rec.text, toolCallId: tc.callId, toolName: tc.tool });
}

export async function executeStepToolCalls(params: {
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

  for (const [i, tc] of params.toolCalls.entries()) {
    const toolMsgId = params.msgScopeSuffix
      ? `tool:${params.sessionId}:${params.msgScopeSuffix}:${params.step}:${i + 1}`
      : `tool:${params.sessionId}:${params.step}:${i + 1}`;
    const { interrupted, reason: interruptReason } = params.getInterrupted();

    if (interrupted || params.turnAbort.signal.aborted) {
      recordInterruptedCall(
        params.batch, tc, toolMsgId, interruptReason ?? 'interrupted',
        params.stepMessages, params.stepViewEntries, nextViewPos++,
      );
      continue;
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
          continue;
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
      continue;
    }

    startToolCall(params.batch, tc, toolMsgId);
    const rec = finishToolCall(params.batch, tc.callId, {
      text: `ok:${tc.tool}(${JSON.stringify(tc.args)})`, isError: false, exitCode: 0,
    });
    stepHasDispatchedCall = true;
    params.trace?.step({ kind: 'tool', callId: tc.callId, toolName: tc.tool, output: rec.text, status: rec.meta.outcome });
    appendCompletedToolCall(rec, tc, null, nextViewPos++, params.stepMessages, params.stepViewEntries, params.modelMessages);
    continue;
  }

  return { nextViewPos, endedByPost };
}
