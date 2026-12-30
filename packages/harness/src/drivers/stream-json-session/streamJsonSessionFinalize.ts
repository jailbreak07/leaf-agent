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

import { StreamJsonSessionProcess } from './streamJsonSessionProcess.ts';
export class StreamJsonSessionFinalize extends StreamJsonSessionProcess {
  protected finalizeTurnOnProcessExit(
    turn: ActiveTurnState,
    code: number | null,
    signal: NodeJS.Signals | null,
    onAfterCleanup?: () => void,
  ): void {
    if (turn.finalized) {
      onAfterCleanup?.();
      return;
    }
    turn.finalized = true;
    this.detachTurnSignalListener(turn);

    this.lastExitCode = code;
    this.lastExitSignal = signal;

    let outcome: 'completed' | 'cancelled' | 'failed' = 'completed';
    const stderrSummary = turn.stderrBuf.toString().trim();
    if (!turn.turnEndedEmitted) {
      let failure: ClassifiedFailure | undefined;
      if (turn.cancelRequested) outcome = 'cancelled';
      else if (turn.lastFailure) {
        outcome = 'failed';
        failure = this.enrichFailureWithStderr(turn, turn.lastFailure);
      } else if ((code !== null && code !== 0) || signal !== null) {
        const detailText = this.computeFailureDetailText(turn, stderrSummary);
        failure = classifyFailure(
          { message: detailText || undefined, exitCode: code, signal },
          this.now(),
        );
        outcome = failure.kind === 'cancelled' ? 'cancelled' : 'failed';
      } else {
        const hasAnyBusinessOutput =
          turn.sawBusinessEvent ||
          turn.textBuf.hasNonEmptyText;
        if (this.requireTerminalResultFrame || !hasAnyBusinessOutput) {
          const detailText = this.computeFailureDetailText(turn, stderrSummary);
          const unrecognizedJsonl = !this.requireTerminalResultFrame && turn.sawStructuredJsonFrame && !hasAnyBusinessOutput;
          const fallbackCode = unrecognizedJsonl ? 'unrecognized_jsonl_output' : 'missing_result_frame';
          const baseMsg = unrecognizedJsonl
            ? 'Stream-JSON process exited with code 0 without any recognized output events'
            : 'Stream-JSON process exited with code 0 without terminal result frame';
          const missingResultMessage = redactSecrets(
            detailText ? `${baseMsg}: ${detailText}` : baseMsg,
          );
          const classified = classifyFailure(
            { message: detailText || missingResultMessage, exitCode: 1, signal: null },
            this.now(),
          );
          if (!detailText) {
            failure = {
              ...classified,
              kind: 'runtime_exited',
              code: fallbackCode,
              message: missingResultMessage,
              retryable: !unrecognizedJsonl,
            };
          } else if (classified.kind === 'runtime_exited' || classified.kind === 'unknown') {
            failure = {
              ...classified,
              code: classified.code ?? fallbackCode,
              message: missingResultMessage,
            };
          } else {
            failure = classified;
          }
          outcome = failure.kind === 'cancelled' ? 'cancelled' : 'failed';
        }
      }
      turn.turnEndedEmitted = true;
      this.emitSessionReady(turn, {
        measured: false,
        readyAtMs: turn.spawnedAtMs,
        reason: 'exited_before_init',
      });
      const finalText = turn.textBuf.toString();
      this.emitFrame(
        'stream-json/turn_ended',
        {
          exitCode: code,
          signal,
          inputId: turn.inputId,
          ...(turn.stderrBuf.droppedBytes > 0 ? { stderrDroppedBytes: turn.stderrBuf.droppedBytes } : {}),
        },
        [{
          type: 'turn_ended', outcome,
          ...(failure ? { failure } : {}),
          ...(outcome === 'completed' && finalText ? { finalText } : {}),
        }],
      );
    } else if (turn.cancelRequested) outcome = 'cancelled';
    else if (turn.teardownSuppressed) outcome = turn.emittedOutcome ?? 'completed';
    else if (turn.emittedOutcome === 'failed' || turn.emittedOutcome === 'cancelled') outcome = turn.emittedOutcome;
    else if (turn.lastFailure || (code !== null && code !== 0) || signal !== null) {
      const failure = turn.lastFailure
        ? this.enrichFailureWithStderr(turn, turn.lastFailure)
        : classifyFailure(
            { message: stderrSummary.slice(0, 2000).trim() || undefined, exitCode: code, signal },
            this.now(),
          );
      turn.lastFailure = failure;
      turn.emittedOutcome = 'failed';
      outcome = 'failed';
      this.emitFrame('stream-json/turn_ended', { exitCode: code, signal, postResultExit: true, inputId: turn.inputId }, [{
        type: 'turn_ended',
        outcome: 'failed',
        failure,
      }]);
    }

    if (this.activeTurn === turn) this.activeTurn = null;
    const teardown = turn.handle.cleanup().catch(() => {}).finally(() => {
      this.pendingTeardowns.delete(teardown);
      turn.resolveFinished();
      onAfterCleanup?.();
      if (!this.disposed && outcome === 'completed' && this.pendingQueue.length > 0) setImmediate(() => this.drainNextQueued());
    });
    this.pendingTeardowns.add(teardown);
  }
}
