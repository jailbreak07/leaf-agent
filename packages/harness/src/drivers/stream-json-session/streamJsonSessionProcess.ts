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

import { StreamJsonSessionPrompt } from './streamJsonSessionPrompt.ts';
export class StreamJsonSessionProcess extends StreamJsonSessionPrompt {
  protected createTurnContext(input: ResolvedPromptInput, turnIndex: number): StreamJsonTurnContext {
    return {
      input,
      externalSessionId: this._externalSessionId,
      turnIndex,
      ...(this.turnEnvOverride ? { turnEnv: this.turnEnvOverride } : {}),
    };
  }

  protected createActiveTurnState(
    input: ResolvedPromptInput, turnIndex: number, abortGeneration: number,
    handle: SpawnedProcessHandle, adapter: StreamJsonLineAdapter,
    reusedProcess: boolean, spawnStartedAtMs: number, spawnedAtMs: number,
    warmFallbackStarted: boolean,
    existingFinished?: { promise: Promise<void>; resolve: () => void },
  ): ActiveTurnState {
    let resolveFinished = existingFinished?.resolve;
    const finishedPromise = existingFinished?.promise ?? new Promise<void>((resolve) => { resolveFinished = resolve; });
    return {
      inputId: input.inputId, input, turnIndex, abortGeneration, handle, adapter, reusedProcess,
      spawnStartedAtMs, spawnedAtMs, warmWriteConfirmed: false, warmFallbackStarted,
      sessionReadyEmitted: false, promptAcceptedEmitted: false, sawModelOrToolOutput: false,
      cancelRequested: false, teardownSuppressed: false, abortReason: null, turnEndedEmitted: false,
      emittedOutcome: null, lastFailure: null, stderrBuf: createBoundedStderrBuffer(MAX_CAPTURED_STDERR_BYTES), textBuf: createBoundedTurnTextBuffer(this.maxTurnTextBytes),
      sawStructuredJsonFrame: false, sawToolOrProtocolActivity: false, sawBusinessEvent: false, rawUnstructuredStdoutBytes: 0, rawUnstructuredStdoutParts: [],
      finalized: false, finishedPromise, resolveFinished: resolveFinished!, removeSignalListener: null,
    };
  }

  protected attachTurnAbortSignal(turn: ActiveTurnState, extraSignal?: AbortSignal): void {
    const signals = [turn.input.signal, extraSignal].filter(
      (s, i, arr): s is AbortSignal => Boolean(s) && arr.indexOf(s) === i,
    );
    if (signals.length === 0) return;
    const onAbort = () => { void this.abort('stop'); };
    const cleanups: Array<() => void> = [];
    for (const signal of signals) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener('abort', onAbort));
    }
    turn.removeSignalListener = () => {
      for (const fn of cleanups) fn();
    };
  }

  protected writeInitialTurnStdin(
    child: SpawnedProcessHandle['child'],
    stdio: ProcessSpawnRequest['stdio'],
    spec: StreamJsonTurnSpawnSpec,
    usePersistentHandle: boolean,
  ): void {
    if (stdio !== 'pipe-all' || !child.stdin) return;
    if (!usePersistentHandle) {
      child.stdin.on('error', () => { /* Ignore EPIPE if child closed stdin early. */ });
    }
    if (spec.stdinPayload !== undefined) {
      if (spec.closeStdinAfterWrite) child.stdin.end(spec.stdinPayload, 'utf8');
      else child.stdin.write(spec.stdinPayload, 'utf8');
    } else if (spec.closeStdinAfterWrite) {
      child.stdin.end();
    }
  }

  protected async spawnWithScopedSignal(
    spec: StreamJsonTurnSpawnSpec,
    stdio: ProcessSpawnRequest['stdio'],
    inputSignal?: AbortSignal,
  ): Promise<SpawnedProcessHandle> {
    // Scope the spawn AbortSignal to the spawn attempt so both persistent and one-shot spawns
    // react immediately to session abort()/dispose(), while decoupling persistent processes from
    // per-turn AbortSignal once spawn completes.
    const useScopedSpawnSignal =
      this.persistentStdin && stdio === 'pipe-all' && !spec.closeStdinAfterWrite;
    const spawnAc = new AbortController();
    const cleanups: Array<() => void> = [];
    const forward = (sig?: AbortSignal) => {
      if (!sig) return;
      if (sig.aborted) {
        if (!spawnAc.signal.aborted) spawnAc.abort(sig.reason);
        return;
      }
      const onAbort = () => {
        if (!spawnAc.signal.aborted) spawnAc.abort(sig.reason);
      };
      sig.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => sig.removeEventListener('abort', onAbort));
    };
    forward(inputSignal);
    if (spec.signal && spec.signal !== inputSignal) forward(spec.signal);
    const onSessionAbort = () => {
      if (!spawnAc.signal.aborted) spawnAc.abort('session_abort');
    };
    if (this.disposed) {
      if (!spawnAc.signal.aborted) spawnAc.abort('session_disposed');
    } else {
      this.teardownAbortListeners.add(onSessionAbort);
      cleanups.push(() => this.teardownAbortListeners.delete(onSessionAbort));
    }
    try {
      const env = useScopedSpawnSignal ? { ...spec.env } : spec.env;
      if (useScopedSpawnSignal) stripProxiedSessionLease(env);
      return await this.spawner.spawn({
        bin: spec.bin, args: spec.args, cwd: spec.cwd, env, stdio,
        signal: spawnAc.signal, onSpawn: spec.onSpawn,
      });
    } finally {
      for (const fn of cleanups) fn();
    }
  }

  protected canTriggerWarmColdFallback(active: ActiveTurnState | null): active is ActiveTurnState {
    return Boolean(
      active &&
      active.reusedProcess &&
      !active.warmFallbackStarted &&
      !active.finalized &&
      !active.cancelRequested &&
      !this.disposed &&
      !active.turnEndedEmitted &&
      !active.sawStructuredJsonFrame &&
      !active.sawToolOrProtocolActivity &&
      !active.textBuf.hasChunks &&
      !active.input.signal?.aborted &&
      active.abortGeneration === this.abortGeneration,
    );
  }

  protected scheduleColdFallback(active: ActiveTurnState, beforeRespawn: () => Promise<void>): void {
    if (active.warmFallbackStarted || active.finalized) return;
    active.warmFallbackStarted = true;
    active.finalized = true;
    this.detachTurnSignalListener(active);
    if (this.activeTurn === active) this.activeTurn = null;
    const fallbackPromise = (async () => {
      try {
        await beforeRespawn().catch(() => {});
        await this.respawnColdAfterWarmDeath(active);
      } finally {
        if (this.pendingWarmFallback === fallbackPromise!) {
          this.pendingWarmFallback = null;
        }
      }
    })();
    this.pendingWarmFallback = fallbackPromise;
  }

  protected triggerWarmFallbackFromBrokenProc(proc: PersistentProcessState, active: ActiveTurnState): void {
    if (!this.canTriggerWarmColdFallback(active)) return;
    if (this.persistentProcess === proc) this.persistentProcess = null;
    this.scheduleColdFallback(active, () => this.shutdownPersistentProcess(proc));
  }

  protected isPersistentProcessAlive(proc: PersistentProcessState | null): proc is PersistentProcessState {
    if (!proc || proc.exited || proc.closed || proc.stdinBroken) return false;
    const child = proc.handle.child;
    if (child.exitCode !== null || child.signalCode !== null || child.killed) return false;
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
    return true;
  }

  protected emitStderrFrame(
    text: string,
    captureMeta?: { readonly capturedDroppedBytes?: number; readonly totalStderrDroppedBytes?: number },
  ): void {
    const sliced = sliceTextUtf8Safe(text, MAX_CAPTURED_STDERR_BYTES);
    const native: Record<string, unknown> = { text: sliced.text };
    if (sliced.droppedBytes > 0) {
      native.droppedBytes = sliced.droppedBytes;
    }
    if (captureMeta?.capturedDroppedBytes && captureMeta.capturedDroppedBytes > 0) {
      native.capturedDroppedBytes = captureMeta.capturedDroppedBytes;
    }
    if (captureMeta?.totalStderrDroppedBytes && captureMeta.totalStderrDroppedBytes > 0) {
      native.totalStderrDroppedBytes = captureMeta.totalStderrDroppedBytes;
    }
    this.emitFrame(
      'stream-json/stderr',
      native,
      sliced.text ? [{ type: 'stderr_chunk', text: sliced.text }] : [],
    );
  }

  protected pushStderr(turn: ActiveTurnState, text: string): void {
    if (!text) return;
    const { droppedBytes } = turn.stderrBuf.push(text);
    this.emitStderrFrame(
      text,
      droppedBytes > 0
        ? { capturedDroppedBytes: droppedBytes, totalStderrDroppedBytes: turn.stderrBuf.droppedBytes }
        : undefined,
    );
  }

  protected attachOneShotProcess(turn: ActiveTurnState, isRawTextStdout: boolean): void {
    const child = turn.handle.child;
    const { onStdoutData, flushStdout } = this.createStdoutReader(isRawTextStdout, () => turn);
    const stderrDecoder = new StringDecoder('utf8');
    const onStderrData = (chunk: Buffer | string) =>
      this.pushStderr(turn, typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk));
    child.stdout?.on('data', onStdoutData);
    child.stderr?.on('data', onStderrData);

    let closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const finalizeTurn = (code: number | null, signal: NodeJS.Signals | null) => {
      if (turn.finalized) return;
      if (closeFallbackTimer) { clearTimeout(closeFallbackTimer); closeFallbackTimer = null; }
      child.stdout?.off('data', onStdoutData);
      child.stderr?.off('data', onStderrData);
      flushStdout(turn);
      const stderrTail = stderrDecoder.end();
      if (stderrTail) this.pushStderr(turn, stderrTail);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      this.finalizeTurnOnProcessExit(turn, code, signal);
    };

    child.once('exit', (code, signal) => {
      if (turn.finalized) return;
      closeFallbackTimer = setTimeout(() => finalizeTurn(code, signal), EXIT_CLOSE_FALLBACK_MS);
      closeFallbackTimer.unref?.();
    });
    child.once('close', (code, signal) => finalizeTurn(code, signal));
    child.once('error', (err) => {
      if (!turn.lastFailure) turn.lastFailure = classifyFailure(err, this.now());
      finalizeTurn(child.exitCode, child.signalCode);
    });
  }

  protected attachPersistentProcess(handle: SpawnedProcessHandle, isRawTextStdout: boolean): PersistentProcessState {
    const child = handle.child;
    let resolveExited!: () => void;
    const exitedPromise = new Promise<void>((resolve) => { resolveExited = resolve; });
    const { stdoutDecoder, stdoutParser, onStdoutData, flushStdout } = this.createStdoutReader(
      isRawTextStdout,
      () => this.activeTurnForHandle(handle),
    );
    const stderrDecoder = new StringDecoder('utf8');

    const onStderrData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      if (!text) return;
      const active = this.activeTurnForHandle(handle);
      if (active) {
        this.pushStderr(active, text);
      } else {
        this.emitStderrFrame(text);
      }
    };
    const onStdinError = () => {
      proc.stdinBroken = true;
      const active = this.activeTurnForHandle(handle);
      if (this.canTriggerWarmColdFallback(active)) {
        this.triggerWarmFallbackFromBrokenProc(proc, active);
        return;
      }
      if (!active && this.persistentProcess === proc && !proc.closed) {
        this.persistentProcess = null;
        void this.shutdownPersistentProcess(proc).catch(() => {});
      }
    };
    const onStdinClose = () => {
      proc.stdinBroken = true;
      const active = this.activeTurnForHandle(handle);
      if (active && !active.warmWriteConfirmed && this.canTriggerWarmColdFallback(active)) {
        this.triggerWarmFallbackFromBrokenProc(proc, active);
        return;
      }
      if (!active && this.persistentProcess === proc && !proc.closed) {
        this.persistentProcess = null;
        void this.shutdownPersistentProcess(proc).catch(() => {});
      }
    };

    const onProcessClosed = (code: number | null, signal: NodeJS.Signals | null) => {
      if (proc.closed) return;
      proc.closed = true;
      proc.exited = true;
      if (proc.closeFallbackTimer) { clearTimeout(proc.closeFallbackTimer); proc.closeFallbackTimer = null; }
      if (proc.shutdownTimer) { clearTimeout(proc.shutdownTimer); proc.shutdownTimer = null; }
      proc.detachListeners();

      const active = this.activeTurnForHandle(handle);
      if (active) {
        flushStdout(active);
        const stderrTail = stderrDecoder.end();
        if (stderrTail) this.pushStderr(active, stderrTail);
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();

      if (this.persistentProcess === proc) {
        this.persistentProcess = null;
      }
      this.lastExitCode = code;
      this.lastExitSignal = signal;

      if (active && !active.finalized) {
        if (this.canTriggerWarmColdFallback(active)) {
          this.scheduleColdFallback(active, () =>
            handle.cleanup().catch(() => {}).finally(() => {
              proc.resolveExited();
            }),
          );
          return;
        }
        this.finalizeTurnOnProcessExit(active, code, signal, () => proc.resolveExited());
      } else {
        void handle.cleanup().catch(() => {}).finally(() => {
          proc.resolveExited();
        });
      }
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      proc.exited = true;
      if (proc.closed) return;
      proc.closeFallbackTimer = setTimeout(() => onProcessClosed(code, signal), EXIT_CLOSE_FALLBACK_MS);
      proc.closeFallbackTimer.unref?.();
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => onProcessClosed(code, signal);
    const onError = (err: Error) => {
      const active = this.activeTurnForHandle(handle);
      if (active && !active.lastFailure) active.lastFailure = classifyFailure(err, this.now());
      onProcessClosed(child.exitCode, child.signalCode);
    };

    const proc: PersistentProcessState = {
      handle,
      isRawTextStdout,
      stdoutDecoder,
      stdoutParser,
      stderrDecoder,
      stdinBroken: false,
      closed: false,
      exited: false,
      closeFallbackTimer: null,
      shutdownTimer: null,
      exitedPromise,
      resolveExited,
      detachListeners: () => {
        child.stdout?.off('data', onStdoutData);
        child.stderr?.off('data', onStderrData);
        child.stdin?.off('error', onStdinError);
        child.stdin?.off('close', onStdinClose);
        child.off('exit', onExit);
        child.off('close', onClose);
        child.off('error', onError);
      },
    };

    child.stdout?.on('data', onStdoutData);
    child.stderr?.on('data', onStderrData);
    child.stdin?.on('error', onStdinError);
    child.stdin?.on('close', onStdinClose);
    child.once('exit', onExit);
    child.once('close', onClose);
    child.once('error', onError);
    return proc;
  }

  protected async respawnColdAfterWarmDeath(deadWarmTurn: ActiveTurnState): Promise<void> {
    const input = deadWarmTurn.input;
    const genAtEntry = deadWarmTurn.abortGeneration;
    const emitCancelledAndFinish = (): void => {
      if (!this.disposed) {
        const failure = classifyFailure({ aborted: true, message: 'Prompt aborted' }, this.now());
        this.emitFrame('stream-json/turn_ended', { inputId: input.inputId }, [
          { type: 'turn_ended', outcome: 'cancelled', failure },
        ]);
      }
      deadWarmTurn.resolveFinished();
    };
    if (this.disposed || input.signal?.aborted || this.abortGeneration !== genAtEntry) {
      emitCancelledAndFinish();
      return;
    }

    const ctx = this.createTurnContext(input, deadWarmTurn.turnIndex);
    const spec = this.cfg.buildTurnSpawn(ctx);
    const stdio = spec.stdio ?? (spec.stdinPayload !== undefined ? 'pipe-all' : 'stdin-ignore');
    const spawnStartedAtMs = deadWarmTurn.spawnStartedAtMs;
    let handle: SpawnedProcessHandle;
    try {
      handle = await this.spawnWithScopedSignal(spec, stdio, input.signal);
    } catch (err: unknown) {
      if (!this.disposed) {
        const failure = classifyFailure(err, this.now());
        this.emitFrame('stream-json/turn_ended', { inputId: input.inputId }, [
          { type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure },
        ]);
      }
      deadWarmTurn.resolveFinished();
      return;
    }
    const spawnedAtMs = this.now();

    if (this.disposed || input.signal?.aborted || this.abortGeneration !== genAtEntry) {
      await handle.killTree(this.cancelGraceMs).catch(() => {});
      await handle.cleanup().catch(() => {});
      emitCancelledAndFinish();
      return;
    }

    this.activateSpawnedTurn(
      input, ctx, spec, stdio, genAtEntry, handle, spawnStartedAtMs, spawnedAtMs, true,
      { promise: deadWarmTurn.finishedPromise, resolve: deadWarmTurn.resolveFinished },
    );
  }

  protected completePersistentTurn(turn: ActiveTurnState): void {
    if (turn.finalized) return;
    turn.finalized = true;
    this.detachTurnSignalListener(turn);
    if (this.activeTurn === turn) this.activeTurn = null;
    turn.resolveFinished();
    if (!this.disposed && turn.emittedOutcome === 'completed' && this.pendingQueue.length > 0) {
      setImmediate(() => this.drainNextQueued());
    }
  }

  protected detachPersistentProcessForShutdown(proc: PersistentProcessState | null): void {
    if (!proc) return;
    if (this.persistentProcess === proc) this.persistentProcess = null;
    const stdin = proc.handle.child.stdin;
    if (stdin && !stdin.destroyed && !stdin.writableEnded) {
      try { stdin.end(); } catch { /* ignore */ }
    }
    if (!proc.closed && !proc.exited && !proc.shutdownTimer) {
      const graceMs = Math.min(this.cancelGraceMs, 1_500);
      proc.shutdownTimer = setTimeout(() => {
        proc.shutdownTimer = null;
        if (!proc.closed && !proc.exited) {
          void proc.handle.killTree(this.cancelGraceMs).catch(() => {});
        }
      }, graceMs);
      proc.shutdownTimer.unref?.();
    }
  }

  protected async shutdownPersistentProcess(proc: PersistentProcessState): Promise<void> {
    if (this.persistentProcess === proc) this.persistentProcess = null;
    if (proc.closed) {
      await waitBounded(proc.exitedPromise, 500);
      return;
    }
    const stdin = proc.handle.child.stdin;
    if (!proc.stdinBroken && stdin && !stdin.destroyed && !stdin.writableEnded) {
      try { stdin.end(); } catch { /* ignore */ }
      const gracefulWaitMs = Math.min(this.cancelGraceMs, 1_000);
      await waitBounded(proc.exitedPromise, gracefulWaitMs);
    }
    if (!proc.closed) {
      await proc.handle.killTree(this.cancelGraceMs).catch(() => {});
      await waitBounded(proc.exitedPromise, this.cancelGraceMs + 500);
    }
  }

}
