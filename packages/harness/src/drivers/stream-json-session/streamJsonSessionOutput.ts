import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { applyHeadlessPagerEnvInPlace, lookPath } from '../../../../platform/src/index.ts';
import {
  assertSupportedOpenOptions, type DriverInstallation, type HarnessCapabilities, type HarnessDriver,
  type HarnessOpenOptions, type ProcessSpawnRequest, type ProcessSpawner, type SpawnedProcessHandle,
} from '../../contracts/driver.ts';
import { classifyFailure, redactSecrets, type ClassifiedFailure } from '../../contracts/failure.ts';
import type { ControlRequestBody, ControlResponseBody, RawRecord, RuntimeEventBody } from '../../contracts/records.ts';
import type {
  CancelReason, ControlOutcome, HarnessSessionSpi, InteractionHandler, QueueInput,
  RawRecordReplay, RawSubscribeOptions, ResolvedPromptInput,
} from '../../contracts/session.ts';
import { RetainedRecordBuffer } from '../../kernel/retained-record-buffer.ts';
import { DEFAULT_CANCEL_GRACE_MS } from '../../kernel/steer-cancel.ts';
import {
  DEFAULT_STRIPPED_HOST_ENV_KEYS, DEFAULT_STRIPPED_HOST_ENV_PREFIXES,
  isAlwaysStrippedHostSecretKey, isAlwaysStrippedNestedEnvKey,
} from '../../oar/env-hook.ts';
import { applyAgyHomeEnv, ensureProviderConfigDirBestEffort, prepareSeededHome, type SeededHomeHandle } from '../../spawner/home-seeder.ts';
import { DEFAULT_LOCAL_SPAWNER } from '../../spawner/local-spawner.ts';
import {
  DEFAULT_MAX_NDJSON_LINE_BYTES, DEFAULT_MAX_TURN_TEXT_BYTES, MAX_CAPTURED_STDERR_BYTES,
  MAX_RAW_UNSTRUCTURED_STDOUT_BYTES, EXIT_CLOSE_FALLBACK_MS, sliceTextUtf8Safe, stripProxiedSessionLease,
  MIN_MAX_TURN_TEXT_BYTES, MAX_CANCEL_GRACE_MS,
  createBoundedStderrBuffer, createBoundedTurnTextBuffer, createNdjsonLineParser,
  type BoundedStderrBuffer, type BoundedTurnTextBuffer, type ActiveTurnState,
  type PersistentProcessState, type StreamRawObserverEntry,
  type StreamJsonLineAdapter, type StreamJsonParsedLine, type StreamJsonSessionConfig,
  type StreamJsonSessionReadyFrame, type StreamJsonPromptAcceptedFrame, type StreamJsonStdoutMode, type StreamJsonTurnContext,
  type StreamJsonTurnSpawnSpec, nonEmptyString, clampSafeTimerMs, waitBounded,
} from './shared.ts';

import { StreamJsonSessionControl } from './streamJsonSessionControl.ts';
export class StreamJsonSessionOutput extends StreamJsonSessionControl implements HarnessSessionSpi {
  protected handleStdoutLine(turn: ActiveTurnState, adapter: StreamJsonLineAdapter, line: string): void {
    const lineNowMs = this.now();
    const parsed = adapter.parseLine(line, lineNowMs);
    const isEmptyFrame =
      parsed.frameType === 'agy/empty' ||
      parsed.frameType === 'claude/empty' ||
      parsed.frameType === 'codex/empty' ||
      line.trim().length === 0;
    const isUnstructuredRawLine =
      (parsed.frameType === 'agy/text' ||
        parsed.frameType === 'claude/text' ||
        parsed.frameType === 'codex/text') &&
      typeof parsed.native === 'string';
    if (!isEmptyFrame && !isUnstructuredRawLine) {
      turn.sawStructuredJsonFrame = true;
    }
    if (parsed.externalSessionId) this._externalSessionId = parsed.externalSessionId;
    if (
      parsed.failure &&
      !turn.turnEndedEmitted &&
      !(turn.cancelRequested && parsed.failure.kind !== 'account_fatal')
    ) {
      turn.lastFailure = parsed.failure;
    }
    const events: RuntimeEventBody[] = [];
    for (const rawEv of parsed.events) {
      const ev: RuntimeEventBody =
        rawEv.type === 'turn_ended' &&
        turn.cancelRequested &&
        rawEv.outcome === 'failed' &&
        rawEv.failure?.kind !== 'account_fatal'
          ? {
              type: 'turn_ended',
              outcome: 'cancelled',
              ...(rawEv.finalText !== undefined ? { finalText: rawEv.finalText } : {}),
            }
          : rawEv;
      if (ev.type === 'session_opened' && ev.externalSessionId) this._externalSessionId = ev.externalSessionId;
      if (
        ev.type === 'tool_started' ||
        ev.type === 'tool_updated' ||
        ev.type === 'tool_ended' ||
        ev.type === 'session_opened' ||
        ev.type === 'thinking_delta'
      ) {
        turn.sawToolOrProtocolActivity = true;
      }
      if (
        ev.type === 'tool_started' ||
        ev.type === 'tool_updated' ||
        ev.type === 'tool_ended' ||
        ev.type === 'artifact_produced' ||
        ev.type === 'task_started' ||
        ev.type === 'task_updated' ||
        ev.type === 'task_ended' ||
        (ev.type === 'thinking_delta' && ev.text.length > 0)
      ) {
        turn.sawBusinessEvent = true;
      }
      if (ev.type === 'text_delta' && !ev.provisional) turn.textBuf.push(ev.text);
      if (ev.type === 'turn_ended') {
        let effectiveEv = ev;
        if (ev.outcome === 'failed' && ev.failure) {
          const enrichedFailure = this.enrichFailureWithStderr(turn, ev.failure);
          turn.lastFailure = enrichedFailure;
          if (enrichedFailure !== ev.failure) {
            effectiveEv = { ...ev, failure: enrichedFailure };
          }
        } else if (ev.failure) {
          turn.lastFailure = ev.failure;
        }
        if (turn.turnEndedEmitted) continue;
        turn.turnEndedEmitted = true;
        turn.emittedOutcome = effectiveEv.outcome;
        if (effectiveEv.outcome === 'completed' || effectiveEv.outcome === 'cancelled') turn.lastFailure = null;
        const keepPersistentOpen = this.canKeepPersistentProcessOpen(turn, this.persistentProcess, effectiveEv.outcome);
        if (!keepPersistentOpen && turn.handle.child.stdin && !turn.handle.child.stdin.writableEnded) {
          turn.handle.child.stdin.end();
        }
        events.push(effectiveEv);
        continue;
      }
      events.push(ev);
    }
    if (
      isUnstructuredRawLine &&
      !turn.sawStructuredJsonFrame &&
      !turn.sawToolOrProtocolActivity &&
      turn.rawUnstructuredStdoutBytes < MAX_RAW_UNSTRUCTURED_STDOUT_BYTES
    ) {
      const chunk = line.trim();
      if (chunk) {
        const remaining = MAX_RAW_UNSTRUCTURED_STDOUT_BYTES - turn.rawUnstructuredStdoutBytes;
        const sliced = sliceTextUtf8Safe(chunk, remaining);
        if (sliced.bytes > 0) {
          turn.rawUnstructuredStdoutParts.push(sliced.text);
          turn.rawUnstructuredStdoutBytes += sliced.bytes;
        }
        if (sliced.droppedBytes > 0) {
          turn.rawUnstructuredStdoutBytes = MAX_RAW_UNSTRUCTURED_STDOUT_BYTES;
        }
      }
    }
    const hasModelOrToolEvent = events.some(
      (ev) =>
        (ev.type === 'text_delta' && !ev.provisional) ||
        ev.type === 'thinking_delta' ||
        ev.type === 'tool_started' ||
        ev.type === 'tool_updated' ||
        ev.type === 'tool_ended',
    );
    const hasTurnEndedEvent = events.some((ev) => ev.type === 'turn_ended');
    const hasSessionOpenedEvent = events.some((ev) => ev.type === 'session_opened');
    const sourceFrameType = parsed.frameType ?? 'stream-json/frame';

    const warmReadyAtMs = turn.warmWriteDoneAtMs ?? turn.spawnedAtMs;
    const emitMeasuredReady = (): void => {
      const readyAtMs = turn.reusedProcess ? warmReadyAtMs : lineNowMs;
      this.emitSessionReady(turn, {
        measured: true,
        readyAtMs,
        receivedAtMs: readyAtMs,
        sourceFrameType: turn.reusedProcess ? 'stream-json/persistent_reuse' : sourceFrameType,
      });
    };
    const emitFallbackReady = (reason: 'no_init_before_output' | 'no_init_before_exit', firstOutputAtMs?: number): void => {
      if (turn.reusedProcess) {
        this.emitSessionReady(turn, {
          measured: true,
          readyAtMs: warmReadyAtMs,
          receivedAtMs: warmReadyAtMs,
          sourceFrameType: 'stream-json/persistent_reuse',
          forceReusedFlag: true,
        });
      } else {
        this.emitSessionReady(turn, {
          measured: false,
          readyAtMs: turn.spawnedAtMs,
          receivedAtMs: lineNowMs,
          firstOutputAtMs,
          reason,
        });
      }
    };

    if (
      !turn.sessionReadyEmitted &&
      !turn.sawModelOrToolOutput &&
      !hasModelOrToolEvent &&
      !hasTurnEndedEvent &&
      (parsed.sessionReady === true || hasSessionOpenedEvent)
    ) {
      emitMeasuredReady();
    }

    if (
      parsed.promptAccepted === true &&
      !turn.promptAcceptedEmitted &&
      !turn.sawModelOrToolOutput &&
      !hasModelOrToolEvent &&
      !hasTurnEndedEvent
    ) {
      emitMeasuredReady();
      turn.promptAcceptedEmitted = true;
      const acceptedFrame: StreamJsonPromptAcceptedFrame = {
        inputId: turn.inputId,
        ...(turn.handle.pid !== undefined ? { pid: turn.handle.pid } : {}),
        acceptedAtMs: lineNowMs,
        sourceFrameType,
      };
      this.emitFrame('stream-json/prompt_accepted', acceptedFrame, [], lineNowMs);
    }

    if (hasModelOrToolEvent) {
      emitFallbackReady('no_init_before_output', lineNowMs);
      turn.sawModelOrToolOutput = true;
    } else if (hasTurnEndedEvent) {
      emitFallbackReady('no_init_before_exit');
    }

    if (events.length > 0 || parsed.native !== undefined) {
      this.emitFrame(sourceFrameType, parsed.native ?? line, events, lineNowMs);
    }

    if (hasTurnEndedEvent && this.persistentStdin && this.persistentProcess && this.persistentProcess.handle === turn.handle) {
      const procAfterEmit = this.persistentProcess;
      if (this.canKeepPersistentProcessOpen(turn, procAfterEmit, turn.emittedOutcome)) {
        this.completePersistentTurn(turn);
      } else {
        this.detachPersistentProcessForShutdown(procAfterEmit);
      }
    }
  }

  protected drainNextQueued(): void {
    if (!this.disposed && !this.activeTurn && !this.spawning && !this.pendingWarmFallback && this.pendingQueue.length > 0) void this.prompt(this.pendingQueue.shift()!);
  }
  protected emitFrame(frameType: string, native: unknown, events: readonly RuntimeEventBody[], receivedAt?: number): void {
    this.emitRecord({ kind: 'frame', sessionId: this.rootSessionId, agentPath: [], seq: ++this.seq, receivedAt: receivedAt ?? this.now(), frameType, native, events });
  }
  protected emitRequest(id: string, body: ControlRequestBody): void {
    this.emitRecord({ kind: 'request', sessionId: this.rootSessionId, agentPath: [], seq: ++this.seq, receivedAt: this.now(), id, direction: 'toRuntime', body });
  }
  protected emitResponse(requestId: string, body: ControlResponseBody): void {
    this.emitRecord({ kind: 'response', sessionId: this.rootSessionId, agentPath: [], seq: ++this.seq, receivedAt: this.now(), requestId, body });
  }
  protected emitRecord(record: RawRecord): void {
    this.retainStandalone(record);
    this.notifyQueue.push(record);
    this.drainNotifications();
  }
  protected drainNotifications(): void {
    if (this.publishing) return;
    this.publishing = true;
    try {
      while (this.notifyQueue.length > 0) {
        const record = this.notifyQueue.shift()!;
        this.deliverRecordToObservers(record);
      }
    } finally {
      this.publishing = false;
    }
  }
  protected deliverRecordToObservers(record: RawRecord): void {
    for (const obs of [...this.observers]) {
      if (!this.observers.has(obs) || record.seq <= obs.highWater) continue;
      if (obs.replaying) {
        obs.pendingLive?.push(record);
      } else {
        this.safeInvoke(obs.fn, record);
      }
    }
  }
  protected safeInvoke<T>(fn: (arg: T) => void, arg: T): void {
    try { fn(arg); } catch { /* isolate observer failures */ }
  }
}
