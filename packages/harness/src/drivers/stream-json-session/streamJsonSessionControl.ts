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

import { StreamJsonSessionFinalize } from './streamJsonSessionFinalize.ts';
export class StreamJsonSessionControl extends StreamJsonSessionFinalize {
  async queue(input: QueueInput): Promise<ControlOutcome> {
    if (this.disposed) return { ok: false, code: 'unreachable', message: 'Session is already disposed', requestId: input.inputId };
    this.emitRequest(input.inputId, { op: 'queue', inputId: input.inputId, text: input.text });
    this.pendingQueue.push(input);
    this.emitResponse(input.inputId, { status: 'accepted' });
    if (!this.activeTurn && !this.spawning) setImmediate(() => this.drainNextQueued());
    return { ok: true, requestId: input.inputId };
  }

  async withdraw(inputId: string): Promise<ControlOutcome> {
    this.emitRequest(inputId, { op: 'withdraw', inputId });
    const idx = this.pendingQueue.findIndex((item) => item.inputId === inputId);
    if (idx === -1) {
      this.emitResponse(inputId, { status: 'rejected', code: 'not_queued', message: `Input "${inputId}" is not queued` });
      return { ok: false, code: 'not_queued', message: `Input "${inputId}" is not queued`, requestId: inputId };
    }
    this.pendingQueue.splice(idx, 1);
    this.emitResponse(inputId, { status: 'accepted' });
    return { ok: true, requestId: inputId };
  }

  async abort(reason: CancelReason = 'stop'): Promise<ControlOutcome> {
    this.abortGeneration += 1;
    for (const wake of [...this.teardownAbortListeners]) wake();
    const requestId = randomUUID();
    this.emitRequest(requestId, { op: 'abort', reason });
    const turn = this.activeTurn;
    if (!turn) {
      if (this.pendingStartup || this.pendingWarmFallback) {
        const pending: Promise<void>[] = [];
        if (this.pendingStartup) pending.push(this.pendingStartup);
        if (this.pendingWarmFallback) pending.push(this.pendingWarmFallback);
        await waitBounded(Promise.all(pending).then(() => {}), this.cancelGraceMs + 1_000);
        this.emitResponse(requestId, { status: 'accepted' });
        return { ok: true, requestId };
      }
      this.emitResponse(requestId, { status: 'accepted', data: { noActiveTurn: true } });
      return { ok: true, code: 'no_active_turn', message: 'No active turn to abort', requestId };
    }
    await this.cancelActiveTurn(turn, reason, false);
    this.emitResponse(requestId, { status: 'accepted' });
    return { ok: true, requestId };
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  protected async disposeInternal(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.abortGeneration += 1;
    for (const wake of [...this.teardownAbortListeners]) wake();
    this.teardownAbortListeners.clear();
    this.pendingQueue.length = 0;
    const turn = this.activeTurn;
    const idlePersistent = this.persistentProcess && (!turn || this.persistentProcess.handle !== turn.handle)
      ? this.persistentProcess
      : null;
    if (turn) {
      await this.cancelActiveTurn(turn, 'close', true);
    }
    if (this.pendingStartup) {
      await waitBounded(this.pendingStartup, this.cancelGraceMs + 1_000);
    }
    if (this.pendingWarmFallback) {
      await waitBounded(this.pendingWarmFallback, this.cancelGraceMs + 1_000);
    }
    if (this.activeTurn && this.activeTurn !== turn) {
      await this.cancelActiveTurn(this.activeTurn, 'close', true);
    }
    if (idlePersistent) {
      await this.shutdownPersistentProcess(idlePersistent).catch(() => {});
    }
    if (this.persistentProcess) {
      const leftover = this.persistentProcess;
      this.persistentProcess = null;
      await this.shutdownPersistentProcess(leftover).catch(() => {});
    }
    if (this.pendingTeardowns.size) {
      await waitBounded(Promise.all(this.pendingTeardowns).then(() => {}), this.cancelGraceMs + 1_000);
    }
    if (this.cfg.seededHome) await this.cfg.seededHome.cleanup().catch(() => {});
    this.notifyQueue.length = 0;
    if (!this.exitedEmitted) {
      this.exitedEmitted = true;
      const exitedRecord: RawRecord = {
        kind: 'response',
        sessionId: this.rootSessionId,
        agentPath: [],
        seq: ++this.seq,
        receivedAt: this.now(),
        requestId: 'dispose',
        body: { status: 'exited', exitCode: this.lastExitCode, signal: this.lastExitSignal },
      };
      this.retainStandalone(exitedRecord);
      const prevPublishing = this.publishing;
      this.publishing = true;
      try {
        this.deliverRecordToObservers(exitedRecord);
      } finally {
        this.publishing = prevPublishing;
      }
    }
    for (const obs of this.observers) {
      obs.pendingLive = null;
    }
    this.observers.clear();
    this.notifyQueue.length = 0;
  }
}
