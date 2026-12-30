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

import { StreamJsonSessionCore } from './core.ts';
export class StreamJsonSessionPrompt extends StreamJsonSessionCore {
  async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
    if (this.disposed) return { ok: false, code: 'unreachable', message: 'Session is already disposed', requestId: input.inputId };
    if (this.spawning || this.pendingWarmFallback) return { ok: false, code: 'busy', message: 'A turn is already active', requestId: input.inputId };
    const prior = this.activeTurn;
    if (prior && !prior.turnEndedEmitted) {
      return { ok: false, code: 'busy', message: 'A turn is already active', requestId: input.inputId };
    }

    const genAtEntry = this.abortGeneration;
    if (input.signal?.aborted) {
      return { ok: false, code: 'cancelled', message: 'Prompt aborted', requestId: input.inputId };
    }
    let resolveStartup!: () => void;
    const startupPromise = new Promise<void>((resolve) => { resolveStartup = resolve; });
    this.spawning = true;
    this.pendingStartup = startupPromise;
    let handle: SpawnedProcessHandle;
    let ctx: StreamJsonTurnContext;
    let spec: StreamJsonTurnSpawnSpec;
    let stdio: ProcessSpawnRequest['stdio'];

    try {
      if (prior) {
        // Prior turn already emitted turn_ended and closed stdin; wait cleanly for child teardown
        // so back-to-back turns (<100ms apart) serialize instead of rejecting with "A turn is already active".
        const settleMs = Math.max(EXIT_CLOSE_FALLBACK_MS + 1_000, this.cancelGraceMs);
        await this.waitForPriorTurnTeardown(prior, settleMs, input.signal, genAtEntry);
        const gateAfterWait = this.checkPromptAbortOrDisposed(input.inputId, input.signal, genAtEntry);
        if (gateAfterWait) return gateAfterWait;
        if (this.activeTurn === prior && !prior.finalized) {
          prior.teardownSuppressed = true;
          await prior.handle.killTree(this.cancelGraceMs).catch(() => {});
          await waitBounded(prior.finishedPromise, this.cancelGraceMs + 500);
        }
        const gateAfterKill = this.checkPromptAbortOrDisposed(input.inputId, input.signal, genAtEntry);
        if (gateAfterKill) return gateAfterKill;
        if (this.activeTurn) return { ok: false, code: 'busy', message: 'A turn is already active', requestId: input.inputId };
      }

      const gateBeforeSpawn = this.checkPromptAbortOrDisposed(input.inputId, input.signal, genAtEntry);
      if (gateBeforeSpawn) return gateBeforeSpawn;

      this.emitRequest(input.inputId, { op: 'prompt', inputId: input.inputId, text: input.text, ...(input.artifacts ? { artifacts: input.artifacts } : {}) });
      ctx = this.createTurnContext(input, ++this.turnIndex);
      spec = this.cfg.buildTurnSpawn(ctx);
      if (
        spec.stdinPayload !== undefined &&
        spec.maxStdinPayloadBytes !== undefined &&
        spec.maxStdinPayloadBytes > 0
      ) {
        const payloadBytes = Buffer.byteLength(spec.stdinPayload, 'utf8');
        if (payloadBytes > spec.maxStdinPayloadBytes) {
          const failNowMs = this.now();
          const message = redactSecrets(
            `Prompt frame size (${payloadBytes} UTF-8 bytes) exceeds ${this.driverId} safe stdin limit (${spec.maxStdinPayloadBytes} bytes); refusing silent truncation`,
          );
          const failure: ClassifiedFailure = {
            kind: 'context_length',
            code: 'input_too_large',
            message,
            retryable: false,
          };
          this.emitResponse(input.inputId, { status: 'rejected', code: 'invalid', message, failure });
          this.emitFrame(
            'stream-json/turn_ended',
            { exitCode: null, signal: null, inputId: input.inputId, rejectedBeforeWrite: true },
            [{ type: 'turn_ended', outcome: 'failed', failure }],
            failNowMs,
          );
          return { ok: false, code: 'invalid', message, failure, requestId: input.inputId };
        }
      }
      stdio = spec.stdio ?? (spec.stdinPayload !== undefined ? 'pipe-all' : 'stdin-ignore');

      // Warm persistent-stdin fast path: reuse live child process without respawning.
      if (this.persistentStdin && this.persistentProcess) {
        if (
          this.isPersistentProcessAlive(this.persistentProcess) &&
          stdio === 'pipe-all' &&
          spec.stdinPayload !== undefined &&
          !spec.closeStdinAfterWrite
        ) {
          const proc = this.persistentProcess;
          const adapter = this.cfg.createLineAdapter(ctx);
          const reuseStartedAtMs = this.now();
          const warmTurn = this.createActiveTurnState(
            input, ctx.turnIndex, genAtEntry, proc.handle, adapter, true, reuseStartedAtMs, reuseStartedAtMs, false,
          );
          this.activeTurn = warmTurn;
          this.attachTurnAbortSignal(warmTurn);
          this.emitFrame(
            'stream-json/turn_started',
            { pid: proc.handle.pid, inputId: input.inputId, spawnStartedAtMs: reuseStartedAtMs, spawnedAtMs: reuseStartedAtMs, reusedProcess: true },
            [{ type: 'turn_started', inputId: input.inputId }],
            reuseStartedAtMs,
          );
          this.emitResponse(input.inputId, { status: 'accepted', data: { pid: proc.handle.pid, reusedProcess: true } });

          let writeOk = true;
          try {
            const stdin = proc.handle.child.stdin;
            if (!stdin || stdin.destroyed || stdin.writableEnded || proc.stdinBroken) {
              writeOk = false;
            } else {
              stdin.write(spec.stdinPayload, 'utf8', (err) => {
                if (err) {
                  proc.stdinBroken = true;
                  if (this.canTriggerWarmColdFallback(warmTurn)) {
                    this.triggerWarmFallbackFromBrokenProc(proc, warmTurn);
                  }
                } else {
                  warmTurn.warmWriteConfirmed = true;
                }
              });
              warmTurn.warmWriteDoneAtMs = this.now();
              if (proc.stdinBroken || stdin.destroyed) writeOk = false;
            }
          } catch {
            proc.stdinBroken = true;
            writeOk = false;
          }

          if (writeOk) {
            // Defer `stream-json/session_ready` until the reused child confirms prompt ingestion
            // or output on stdout (preserving `warmWriteDoneAtMs`), so async EPIPE -> cold respawn
            // never leaks a bogus `reusedProcess: true` ready frame for the dead old PID.
            return { ok: true, requestId: input.inputId };
          }

          // Synchronous stdin failure before any turn output arrived: tear down stale child
          // and transparently fall back to a cold respawn with --resume <externalSessionId>.
          if (!warmTurn.warmFallbackStarted && !warmTurn.turnEndedEmitted && !warmTurn.sawStructuredJsonFrame && !warmTurn.sawToolOrProtocolActivity) {
            warmTurn.warmFallbackStarted = true;
            this.detachTurnSignalListener(warmTurn);
            if (this.activeTurn === warmTurn) this.activeTurn = null;
            warmTurn.finalized = true;
            warmTurn.resolveFinished();
            if (this.persistentProcess === proc) this.persistentProcess = null;
            await this.shutdownPersistentProcess(proc);
            const gateAfterFallback = this.checkPromptAbortOrDisposed(input.inputId, input.signal, genAtEntry, {
              code: 'closed',
              message: 'Session disposed during fallback respawn',
            });
            if (gateAfterFallback) return gateAfterFallback;
            // Refresh spawn spec in case externalSessionId or env changed before cold fallback.
            ctx = this.createTurnContext(input, ctx.turnIndex);
            spec = this.cfg.buildTurnSpawn(ctx);
            stdio = spec.stdio ?? (spec.stdinPayload !== undefined ? 'pipe-all' : 'stdin-ignore');
          } else {
            return { ok: true, requestId: input.inputId };
          }
        } else {
          // Stale/broken persistent process: tear down before cold spawn.
          const staleProc = this.persistentProcess;
          this.persistentProcess = null;
          await this.shutdownPersistentProcess(staleProc);
          const gateAfterStale = this.checkPromptAbortOrDisposed(input.inputId, input.signal, genAtEntry, {
            code: 'closed',
            message: 'Session disposed during respawn',
          });
          if (gateAfterStale) return gateAfterStale;
        }
      }

      const spawnStartedAtMs = this.now();
      try {
        handle = await this.spawnWithScopedSignal(spec, stdio, input.signal);
      } catch (err: unknown) {
        if (this.disposed) return { ok: false, code: 'closed', message: 'Session disposed during spawn', requestId: input.inputId };
        const failure = classifyFailure(err, this.now());
        this.emitResponse(input.inputId, { status: 'rejected', code: 'unreachable', message: failure.message, failure });
        this.emitFrame('stream-json/turn_ended', { inputId: input.inputId }, [{ type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure }]);
        return { ok: false, code: 'unreachable', message: failure.message, failure, requestId: input.inputId };
      }
      const spawnedAtMs = this.now();

      if (this.disposed || input.signal?.aborted || this.abortGeneration !== genAtEntry) {
        await handle.killTree(this.cancelGraceMs).catch(() => {});
        await handle.cleanup().catch(() => {});
        if (this.disposed) {
          return { ok: false, code: 'closed', message: 'Session disposed during spawn', requestId: input.inputId };
        }
        const failure = classifyFailure({ aborted: true, message: 'Prompt aborted' }, this.now());
        this.emitResponse(input.inputId, { status: 'rejected', code: 'unreachable', message: failure.message, failure });
        this.emitFrame('stream-json/turn_ended', { inputId: input.inputId }, [{ type: 'turn_ended', outcome: 'cancelled', failure }]);
        return { ok: false, code: 'cancelled', message: 'Prompt aborted', failure, requestId: input.inputId };
      }

      this.activateSpawnedTurn(input, ctx, spec, stdio, genAtEntry, handle, spawnStartedAtMs, spawnedAtMs, false);
      return { ok: true, requestId: input.inputId };
    } finally {
      this.spawning = false;
      if (this.pendingStartup === startupPromise) {
        this.pendingStartup = null;
      }
      resolveStartup();
    }
  }
}
