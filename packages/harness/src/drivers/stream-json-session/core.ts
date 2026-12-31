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

export class StreamJsonSessionCore {
  readonly driverId: string;
  [key: string]: any;
  readonly capabilities: HarnessCapabilities;
  protected readonly cfg: StreamJsonSessionConfig;
  readonly rootSessionId: string;
  protected readonly spawner: ProcessSpawner;
  protected readonly cancelGraceMs: number;
  protected readonly maxLineBytes: number;
  protected readonly maxTurnTextBytes: number;
  protected readonly stdoutMode: StreamJsonStdoutMode;
  protected readonly persistentStdin: boolean;
  readonly supportsPerTurnEnv: boolean;
  protected readonly requireTerminalResultFrame: boolean;
  protected readonly now: () => number;

  protected _externalSessionId: string | null;
  protected seq = 0;
  protected turnIndex = 0;
  protected abortGeneration = 0;
  protected disposed = false;
  protected disposePromise: Promise<void> | null = null;
  protected spawning = false;
  protected pendingStartup: Promise<void> | null = null;
  protected exitedEmitted = false;
  protected lastExitCode: number | null = null;
  protected lastExitSignal: NodeJS.Signals | null = null;
  protected standaloneReplay?: RetainedRecordBuffer;
  protected kernelReplay?: RawRecordReplay;
  protected readonly pendingTeardowns = new Set<Promise<void>>();
  protected readonly observers = new Set<StreamRawObserverEntry>();
  protected readonly notifyQueue: RawRecord[] = [];
  protected publishing = false;
  protected readonly teardownAbortListeners = new Set<() => void>();
  protected readonly pendingQueue: QueueInput[] = [];
  protected activeTurn: ActiveTurnState | null = null;
  protected persistentProcess: PersistentProcessState | null = null;
  protected pendingWarmFallback: Promise<void> | null = null;
  protected interactionHandler: InteractionHandler | null = null;
  protected turnEnvOverride: NodeJS.ProcessEnv | null = null;

  constructor(config: StreamJsonSessionConfig) {
    this.cfg = config;
    this.driverId = config.driverId;
    this.persistentStdin = config.persistentStdin === true;
    this.supportsPerTurnEnv = !this.persistentStdin;
    this.capabilities = config.capabilities.supportsPersistentSession
      ? { ...config.capabilities, spawnsLazilyOnPrompt: true }
      : { ...config.capabilities, spawnsPerTurn: true, spawnsLazilyOnPrompt: true };
    this._externalSessionId = config.initialExternalSessionId ?? null;
    this.rootSessionId = config.rootSessionId ?? this._externalSessionId ?? config.driverId;
    this.spawner = config.spawner ?? DEFAULT_LOCAL_SPAWNER;
    this.cancelGraceMs = clampSafeTimerMs(
      config.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
      DEFAULT_CANCEL_GRACE_MS,
      50,
      MAX_CANCEL_GRACE_MS,
    );
    this.maxLineBytes = Math.max(1024, config.maxLineBytes ?? DEFAULT_MAX_NDJSON_LINE_BYTES);
    this.maxTurnTextBytes = Math.max(MIN_MAX_TURN_TEXT_BYTES, config.maxTurnTextBytes ?? DEFAULT_MAX_TURN_TEXT_BYTES);
    this.stdoutMode = config.stdoutMode ?? 'ndjson';
    this.requireTerminalResultFrame = config.requireTerminalResultFrame === true;
    this.now = config.now ?? (() => Date.now());
  }

  get externalSessionId(): string | null { return this._externalSessionId; }
  get pid(): number | null {
    if (this.persistentProcess && !this.persistentProcess.exited && !this.persistentProcess.closed) {
      return this.persistentProcess.handle.pid ?? this.persistentProcess.handle.child.pid ?? null;
    }
    return this.activeTurn?.handle.pid ?? this.activeTurn?.handle.child.pid ?? null;
  }
  get readTranscript() { return this.cfg.readTranscript; }
  setTurnEnv(env: NodeJS.ProcessEnv | null): void { this.turnEnvOverride = env ? { ...env } : null; }
  setInteractionHandler(handler: InteractionHandler | null): void { this.interactionHandler = handler; }
  getInteractionHandler(): InteractionHandler | null { return this.interactionHandler; }
  useKernelReplay(replay: RawRecordReplay): void {
    this.kernelReplay = replay;
    this.standaloneReplay = undefined;
  }
  protected retainStandalone(record: RawRecord): void {
    if (this.kernelReplay) return;
    this.standaloneReplay ??= new RetainedRecordBuffer({
      maxBytes: this.cfg.retainedBytes, maxEntries: this.cfg.maxRetainedRecords,
    });
    this.standaloneReplay.push(record);
  }
  records(): readonly RawRecord[] { return (this.kernelReplay ?? this.standaloneReplay)?.records() ?? []; }
  async whenTurnExited(): Promise<void> {
    await this.activeTurn?.finishedPromise;
    if (this.pendingTeardowns.size) await Promise.all(this.pendingTeardowns);
  }

  subscribeRaw(observer: (record: RawRecord) => void, opts?: RawSubscribeOptions): () => void {
    const afterSeq = opts?.afterSeq;
    const highWater = this.seq;
    const hasReplay = afterSeq !== undefined && !Number.isNaN(afterSeq);
    const retained = this.kernelReplay ?? this.standaloneReplay;
    const gap = retained && hasReplay && opts?.onGap ? retained.checkReplayGap(afterSeq, highWater) : null;
    const replay = retained && hasReplay ? retained.sliceAfter(afterSeq, highWater) : [];
    const entry: StreamRawObserverEntry = {
      fn: observer,
      highWater,
      replaying: hasReplay,
      pendingLive: hasReplay ? [] : null,
    };
    this.observers.add(entry);
    if (hasReplay) {
      try {
        if (gap && opts?.onGap && this.observers.has(entry)) {
          this.safeInvoke(opts.onGap, gap);
        }
        for (const rec of replay) {
          if (!this.observers.has(entry)) break;
          this.safeInvoke(observer, rec);
        }
        while (this.observers.has(entry) && entry.pendingLive !== null && entry.pendingLive.length > 0) {
          const liveRec = entry.pendingLive.shift()!;
          this.safeInvoke(observer, liveRec);
        }
      } finally {
        entry.replaying = false;
        entry.pendingLive = null;
      }
    }
    return () => {
      entry.pendingLive = null;
      this.observers.delete(entry);
    };
  }

  protected async waitForPriorTurnTeardown(
    prior: ActiveTurnState,
    timeoutMs: number,
    signal?: AbortSignal,
    genAtEntry?: number,
  ): Promise<void> {
    if (prior.finalized || signal?.aborted || (genAtEntry !== undefined && this.abortGeneration !== genAtEntry)) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let removeAbort = (): void => {};
    let wakeOnAbort: (() => void) | null = null;
    const safeTimeoutMs = clampSafeTimerMs(timeoutMs, this.cancelGraceMs);
    try {
      await Promise.race([
        prior.finishedPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, safeTimeoutMs);
          timer.unref?.();
        }),
        new Promise<void>((resolve) => {
          wakeOnAbort = resolve;
          this.teardownAbortListeners.add(resolve);
        }),
        ...(signal
          ? [new Promise<void>((resolve) => {
              const onAbort = () => resolve();
              signal.addEventListener('abort', onAbort, { once: true });
              removeAbort = () => signal.removeEventListener('abort', onAbort);
            })]
          : []),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      removeAbort();
      if (wakeOnAbort) this.teardownAbortListeners.delete(wakeOnAbort);
    }
  }

  protected checkPromptAbortOrDisposed(
    inputId: string,
    signal: AbortSignal | undefined,
    genAtEntry: number,
    disposedOutcome?: { readonly code: 'unreachable' | 'closed'; readonly message: string },
  ): ControlOutcome | null {
    if (this.disposed) {
      return {
        ok: false,
        code: disposedOutcome?.code ?? 'unreachable',
        message: disposedOutcome?.message ?? 'Session is already disposed',
        requestId: inputId,
      };
    }
    if (signal?.aborted || this.abortGeneration !== genAtEntry) {
      return { ok: false, code: 'cancelled', message: 'Prompt aborted', requestId: inputId };
    }
    return null;
  }

  protected detachTurnSignalListener(turn: ActiveTurnState): void {
    if (turn.removeSignalListener) {
      turn.removeSignalListener();
      turn.removeSignalListener = null;
    }
  }

  protected activeTurnForHandle(handle: SpawnedProcessHandle): ActiveTurnState | null {
    return this.activeTurn && this.activeTurn.handle === handle && !this.activeTurn.finalized
      ? this.activeTurn
      : null;
  }

  protected canKeepPersistentProcessOpen(
    turn: ActiveTurnState,
    proc: PersistentProcessState | null,
    outcome: 'completed' | 'cancelled' | 'failed' | null,
  ): proc is PersistentProcessState {
    return (
      this.persistentStdin &&
      proc !== null &&
      proc.handle === turn.handle &&
      outcome === 'completed' &&
      !turn.cancelRequested &&
      !this.disposed &&
      this.isPersistentProcessAlive(proc)
    );
  }

  protected activateSpawnedTurn(
    input: ResolvedPromptInput,
    ctx: StreamJsonTurnContext,
    spec: StreamJsonTurnSpawnSpec,
    stdio: ProcessSpawnRequest['stdio'],
    genAtEntry: number,
    handle: SpawnedProcessHandle,
    spawnStartedAtMs: number,
    spawnedAtMs: number,
    warmFallbackStarted: boolean,
    existingFinished?: { promise: Promise<void>; resolve: () => void },
  ): void {
    if (handle.pid !== undefined) {
      this.cfg.seededHome?.attachProcess({ pid: handle.pid, pgid: handle.pid, detached: true });
    }
    const adapter = this.cfg.createLineAdapter(ctx);
    const isRawTextStdout = this.stdoutMode === 'text' || adapter.inputMode === 'text';
    const turn = this.createActiveTurnState(
      input, ctx.turnIndex, genAtEntry, handle, adapter, false, spawnStartedAtMs, spawnedAtMs,
      warmFallbackStarted, existingFinished,
    );
    this.activeTurn = turn;

    const child = handle.child;
    const usePersistentHandle =
      this.persistentStdin && stdio === 'pipe-all' && Boolean(child.stdin) && !spec.closeStdinAfterWrite;
    if (usePersistentHandle) {
      this.persistentProcess = this.attachPersistentProcess(handle, isRawTextStdout);
    } else {
      this.attachOneShotProcess(turn, isRawTextStdout);
    }
    if (!warmFallbackStarted) {
      this.emitFrame(
        'stream-json/turn_started',
        { pid: handle.pid, inputId: input.inputId, spawnStartedAtMs, spawnedAtMs, ...(this.persistentStdin ? { reusedProcess: false } : {}) },
        [{ type: 'turn_started', inputId: input.inputId }],
        spawnedAtMs,
      );
      this.emitResponse(input.inputId, { status: 'accepted', data: { pid: handle.pid } });
    }
    this.attachTurnAbortSignal(turn, usePersistentHandle ? undefined : spec.signal);
    this.writeInitialTurnStdin(child, stdio, spec, usePersistentHandle);
  }

  protected createStdoutReader(isRawTextStdout: boolean, resolveTurn: () => ActiveTurnState | null) {
    const stdoutDecoder = isRawTextStdout ? new StringDecoder('utf8') : null;
    const stdoutParser = isRawTextStdout
      ? null
      : createNdjsonLineParser(
          (line) => {
            const target = resolveTurn();
            if (target) this.handleStdoutLine(target, target.adapter, line);
          },
          {
            maxLineBytes: this.maxLineBytes,
            onOversizedLine: (droppedBytes) =>
              this.emitFrame('stream-json/stderr', { droppedBytes }, [
                { type: 'stderr_chunk', text: `[stream-json] Dropped oversized stdout line (${droppedBytes} bytes)\n` },
              ]),
          },
        );
    const onStdoutData = (chunk: Buffer | string) => {
      if (stdoutDecoder) {
        const text =
          typeof chunk === 'string'
            ? chunk
            : stdoutDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const target = resolveTurn();
        if (text && target) this.handleStdoutLine(target, target.adapter, text);
        return;
      }
      stdoutParser!.push(chunk);
    };
    const flushStdout = (turn: ActiveTurnState) => {
      if (stdoutDecoder) {
        const stdoutTail = stdoutDecoder.end();
        if (stdoutTail) this.handleStdoutLine(turn, turn.adapter, stdoutTail);
      } else {
        stdoutParser!.flush();
      }
    };
    return { stdoutDecoder, stdoutParser, onStdoutData, flushStdout };
  }

  protected enrichFailureWithStderr(turn: ActiveTurnState, base: ClassifiedFailure): ClassifiedFailure {
    const stderrSummary = turn.stderrBuf.toString().trim();
    if (!stderrSummary) return base;
    const redactedStderr = redactSecrets(stderrSummary).slice(0, 1500).trim();
    if (!redactedStderr || base.message.includes(redactedStderr)) return base;
    return { ...base, message: `${base.message} | stderr: ${redactedStderr}` };
  }

  protected computeFailureDetailText(turn: ActiveTurnState, stderrSummary: string): string {
    const stdoutFallback =
      !stderrSummary && !turn.sawStructuredJsonFrame && !turn.sawToolOrProtocolActivity
        ? turn.rawUnstructuredStdoutParts.join('\n').trim().slice(0, 2000)
        : '';
    return (stderrSummary || stdoutFallback).slice(0, 2000).trim();
  }

  protected emitSessionReady(
    turn: ActiveTurnState,
    opts: {
      readonly measured: boolean;
      readonly readyAtMs: number;
      readonly receivedAtMs?: number;
      readonly sourceFrameType?: string;
      readonly firstOutputAtMs?: number;
      readonly reason?: StreamJsonSessionReadyFrame['reason'];
      readonly forceReusedFlag?: boolean;
    },
  ): void {
    if (turn.sessionReadyEmitted) return;
    turn.sessionReadyEmitted = true;
    const frame: StreamJsonSessionReadyFrame = {
      inputId: turn.inputId,
      ...(turn.handle.pid !== undefined ? { pid: turn.handle.pid } : {}),
      spawnStartedAtMs: turn.spawnStartedAtMs,
      spawnedAtMs: turn.spawnedAtMs,
      readyAtMs: opts.readyAtMs,
      measured: opts.measured,
      ...(opts.forceReusedFlag || this.persistentStdin ? { reusedProcess: turn.reusedProcess } : {}),
      ...(opts.sourceFrameType !== undefined ? { sourceFrameType: opts.sourceFrameType } : {}),
      ...(opts.firstOutputAtMs !== undefined ? { firstOutputAtMs: opts.firstOutputAtMs } : {}),
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
    };
    this.emitFrame('stream-json/session_ready', frame, [], opts.receivedAtMs);
  }

  protected async cancelActiveTurn(turn: ActiveTurnState, reason: CancelReason, swallowKillError: boolean): Promise<void> {
    turn.cancelRequested = true;
    turn.abortReason = reason;
    if (this.persistentProcess?.handle === turn.handle) {
      this.persistentProcess = null;
    }
    if (swallowKillError) {
      await turn.handle.killTree(this.cancelGraceMs).catch(() => {});
    } else {
      await turn.handle.killTree(this.cancelGraceMs);
    }
    await waitBounded(turn.finishedPromise, this.cancelGraceMs + 1_000);
  }
}
