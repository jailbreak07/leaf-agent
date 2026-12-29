// HarnessSessionKernel: wraps HarnessSessionSpi into public HarnessSession using
// steer-cancel, fold-state (O(1) checkpoints), and seal-session.

import { randomUUID } from 'node:crypto';
import type { HarnessCapabilities, RuntimePermissionMode } from '../contracts/driver.ts';
import type { HarnessEvent, RawRecord } from '../contracts/records.ts';
import type {
  CancelReason, ContextUsageSnapshot, ControlOutcome, DeliverOptions, DeliverOutcome,
  EventSubscribeOptions, HarnessSession, HarnessSessionSpi, HarnessStatus, InteractionHandler,
  QueryResult, QueueInput, RawSubscribeOptions, ResolvedPromptInput, SessionUsageReport, SteerInput,
} from '../contracts/session.ts';
import {
  createFoldCheckpointStore, selectHarnessStatus, type ActiveBackgroundTask,
  type FoldCheckpointStore, type FoldedSessionState,
} from './fold-state.ts';
import {
  DEFAULT_MAX_RETAINED_ENTRIES, DEFAULT_RETAINED_BYTES, RetainedRecordBuffer,
  estimateRawRecordBytes, type RetainedWindowStats,
} from './retained-record-buffer.ts';
import {
  createSessionSealer, type SealSessionOptions, type SessionSealer, type SessionTerminalSummary,
} from './seal-session.ts';
import {
  createInitialSteerCancelState, DEFAULT_CANCEL_GRACE_MS, reduceSteerCancel,
  type SteerCancelEffect, type SteerCancelState,
} from './steer-cancel.ts';

export {
  DEFAULT_MAX_RETAINED_ENTRIES, DEFAULT_RETAINED_BYTES, estimateRawRecordBytes,
  type RetainedWindowStats,
};
const DEFAULT_MAX_WAIT_FOR_TOOLS_MS = 2_000;

export interface HarnessSessionKernelOptions {
  readonly rootSessionId?: string;
  readonly continuationKey?: string;
  readonly cwd?: string;
  readonly slotId?: string | null;
  readonly retainedBytes?: number;
  readonly maxRetainedBytes?: number;
  readonly maxRetainedEntries?: number;
  readonly checkpointInterval?: number;
  readonly cancelGraceMs?: number;
  readonly now?: () => number;
}

interface RawObserverEntry {
  readonly fn: (record: RawRecord) => void;
  readonly highWater: number;
  replaying: boolean;
  pendingLive: RawRecord[] | null;
}
interface EventObserverEntry {
  readonly fn: (event: HarnessEvent) => void;
  readonly highWater: number;
  readonly coalesceTextMs: number;
  pendingText: HarnessEvent | null;
  timer: ReturnType<typeof setTimeout> | null;
  replaying: boolean;
  pendingLive: HarnessEvent[] | null;
}

function expandFrameEvents(record: RawRecord): HarnessEvent[] {
  if (record.kind !== 'frame' || record.events.length === 0) return [];
  return record.events.map((body) => ({
    ...body,
    sessionId: record.sessionId,
    agentPath: record.agentPath,
    ...(record.spanId !== undefined ? { spanId: record.spanId } : {}),
    seq: record.seq,
    receivedAt: record.receivedAt,
    ...(record.elided ? { elided: true } : {}),
  }));
}

function sealedOutcome(requestId: string): ControlOutcome {
  return { ok: false, code: 'unreachable', message: 'Session is already sealed', requestId };
}

export class HarnessSessionKernel implements HarnessSession {
  private readonly spi: HarnessSessionSpi;
  private readonly spiRootSessionId: string | undefined;
  readonly rootSessionId: string;
  private readonly cancelGraceMs: number;
  private readonly now: () => number;
  private readonly checkpoints: FoldCheckpointStore;
  private readonly sealer: SessionSealer;
  private readonly retained: RetainedRecordBuffer;
  private highWaterSeq = 0;

  private readonly rawObservers = new Set<RawObserverEntry>();
  private readonly eventObservers = new Set<EventObserverEntry>();
  private readonly notifyQueue: RawRecord[] = [];
  private publishing = false;

  private steerState: SteerCancelState = createInitialSteerCancelState();
  private turnGeneration = 0;
  private reclaimTimer: ReturnType<typeof setTimeout> | null = null;
  private turnSettledWaiters: Array<(authorizedInputId: string | null) => void> = [];
  private rootToolsIdleWaiters: Array<() => void> = [];
  private unsubscribeSpi: (() => void) | null = null;

  constructor(spi: HarnessSessionSpi, opts: HarnessSessionKernelOptions = {}) {
    this.spi = spi;
    this.spiRootSessionId = spi.rootSessionId;
    this.rootSessionId = opts.rootSessionId ?? spi.rootSessionId ?? spi.externalSessionId ?? spi.driverId;
    this.retained = new RetainedRecordBuffer({
      maxBytes: opts.maxRetainedBytes ?? opts.retainedBytes,
      maxEntries: opts.maxRetainedEntries,
    });
    this.cancelGraceMs = Math.max(50, opts.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS);
    this.now = opts.now ?? (() => Date.now());
    this.checkpoints = createFoldCheckpointStore(this.rootSessionId, {
      checkpointInterval: opts.checkpointInterval,
      nowMs: this.now(),
    });
    this.sealer = createSessionSealer({
      driverId: spi.driverId,
      getState: () => this.checkpoints.snapshot().state,
      getExternalSessionId: () => this.spi.externalSessionId ?? this.checkpoints.snapshot().state.externalSessionId,
      now: this.now,
      onSeal: async () => {
        this.turnGeneration += 1;
        this.clearReclaimTimer();
        if (this.unsubscribeSpi) { this.unsubscribeSpi(); this.unsubscribeSpi = null; }
        const closingEventObservers = [...this.eventObservers];
        this.rawObservers.clear();
        this.eventObservers.clear();
        this.notifyQueue.length = 0;
        for (const obs of closingEventObservers) {
          obs.pendingLive = null;
          if (obs.replaying) this.discardCoalesced(obs);
          else this.flushCoalesced(obs);
        }
        this.resolveTurnSettled(null);
        this.resolveWaiters(this.rootToolsIdleWaiters);
        await this.spi.dispose();
      },
    });
    this.unsubscribeSpi = this.spi.subscribeRaw((rec) => this.ingestRawRecord(rec), { afterSeq: 0 });
    this.spi.useKernelReplay?.(this.retained);
  }

  private isClosingOrSealed(): boolean {
    return this.sealer.isSealed() || this.sealer.isSealing();
  }

  get driverId(): string { return this.spi.driverId; }
  get externalSessionId(): string | null {
    return this.spi.externalSessionId ?? this.checkpoints.snapshot().state.externalSessionId;
  }
  get capabilities(): HarnessCapabilities { return this.spi.capabilities; }
  get pid(): number | null { return this.spi.pid ?? null; }
  get isSealed(): boolean { return this.isClosingOrSealed(); }
  get activeBackgroundTasks(): number {
    const folded = this.checkpoints.snapshot().state.activeBackgroundTasks;
    const spiCount = this.spi.activeBackgroundTasks ?? 0;
    return Math.max(folded, spiCount);
  }

  async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
    if (this.isClosingOrSealed()) return sealedOutcome(input.inputId);
    const prevSteer = this.steerState;
    let optimisticActive = prevSteer;
    if (prevSteer.phase === 'idle' || prevSteer.phase === 'settled') {
      this.turnGeneration += 1;
      optimisticActive = reduceSteerCancel(prevSteer, { type: 'turn_started', inputId: input.inputId }).state;
    }
    this.steerState = optimisticActive;
    const rollback = () => {
      if (this.steerState === optimisticActive) {
        this.steerState = prevSteer;
      } else if (
        this.steerState.activeInputId === input.inputId &&
        this.checkpoints.snapshot().state.lifecycle !== 'running'
      ) {
        this.steerState = reduceSteerCancel(this.steerState, {
          type: 'turn_settled',
          inputId: input.inputId,
        }).state;
        this.resolveTurnSettled(null);
      }
    };
    try {
      const outcome = await this.spi.prompt(input);
      if (!outcome.ok) rollback();
      return outcome;
    } catch (err) {
      rollback();
      throw err;
    }
  }

  steer(input: SteerInput): Promise<ControlOutcome> {
    if (this.isClosingOrSealed()) return Promise.resolve(sealedOutcome(input.inputId));
    return this.spi.steer
      ? this.spi.steer(input)
      : Promise.resolve({ ok: false, code: 'unsupported', message: 'Driver does not implement native steer', requestId: input.inputId });
  }

  queue(input: QueueInput): Promise<ControlOutcome> {
    return this.isClosingOrSealed() ? Promise.resolve(sealedOutcome(input.inputId)) : this.spi.queue(input);
  }

  withdraw(inputId: string): Promise<ControlOutcome> {
    if (this.isClosingOrSealed()) return Promise.resolve(sealedOutcome(inputId));
    return this.spi.withdraw
      ? this.spi.withdraw(inputId)
      : Promise.resolve({ ok: false, code: 'unsupported', message: 'Driver does not implement withdraw', requestId: inputId });
  }

  async abort(reason: CancelReason = 'stop'): Promise<ControlOutcome> {
    if (this.isClosingOrSealed()) return sealedOutcome(randomUUID());
    const currentStatus = this.status().value;
    if (
      currentStatus.state === 'running' &&
      this.steerState.cancelDispatchedForInputId === null &&
      (!this.steerState.activeInputId || this.steerState.phase === 'idle' || this.steerState.phase === 'settled')
    ) {
      this.turnGeneration += 1;
      this.steerState = reduceSteerCancel(this.steerState, {
        type: 'turn_started',
        inputId: currentStatus.activeInputId ?? `running:${this.highWaterSeq}`,
      }).state;
    }
    if (reason === 'close' || reason === 'stop') {
      this.turnGeneration += 1;
    }
    const res = reduceSteerCancel(this.steerState, {
      type: 'request_cancel', reason, nowMs: this.now(), graceMs: this.cancelGraceMs,
    });
    this.steerState = res.state;
    if (this.steerState.phase === 'cancelling') this.armReclaimTimer();
    const cancelEffect = res.effects.find(
      (e): e is Extract<SteerCancelEffect, { type: 'dispatch_cancel' }> => e.type === 'dispatch_cancel',
    );
    if (cancelEffect) return await this.spi.abort(cancelEffect.reason);
    const reclaimEffect = res.effects.find(
      (e): e is Extract<SteerCancelEffect, { type: 'escalate_reclaim' }> => e.type === 'escalate_reclaim',
    );
    if (reclaimEffect) return await this.spi.abort(reclaimEffect.reason);
    if (this.status().value.state !== 'running') {
      return { ok: true, code: 'no_active_turn', message: 'No active turn to abort', requestId: randomUUID() };
    }
    if (this.steerState.cancelDispatchedForInputId === null) {
      return await this.spi.abort(reason);
    }
    return {
      ok: true,
      message: `Cancellation already dispatched (active reason: ${this.steerState.activeReason ?? reason})`,
      requestId: randomUUID(),
    };
  }

  setPermissionMode(mode: RuntimePermissionMode): Promise<ControlOutcome> {
    if (this.isClosingOrSealed()) return Promise.resolve(sealedOutcome(randomUUID()));
    if (!this.spi.setPermissionMode) {
      return Promise.resolve({ ok: false, code: 'unsupported', message: 'Driver does not support live permission mode switching', requestId: randomUUID() });
    }
    return this.spi.setPermissionMode(mode);
  }

  stopTask(taskId: string): Promise<ControlOutcome> {
    if (this.isClosingOrSealed()) return Promise.resolve(sealedOutcome(randomUUID()));
    if (!taskId.trim()) {
      return Promise.resolve({ ok: false, code: 'invalid', message: 'A non-empty taskId is required', requestId: randomUUID() });
    }
    if (!this.spi.stopTask) {
      return Promise.resolve({ ok: false, code: 'unsupported', message: 'Driver does not support stopTask(taskId)', requestId: randomUUID() });
    }
    return this.spi.stopTask(taskId);
  }

  setInteractionHandler(handler: InteractionHandler | null): void { this.spi.setInteractionHandler(handler); }

  /** Race-free subscribe-then-replay over RawRecords. */
  subscribeRaw(observer: (record: RawRecord) => void, opts?: RawSubscribeOptions): () => void {
    const afterSeq = opts?.afterSeq;
    const highWater = this.highWaterSeq;
    const hasReplay = afterSeq !== undefined && !Number.isNaN(afterSeq);
    const gap = hasReplay && opts?.onGap ? this.retained.checkReplayGap(afterSeq, highWater) : null;
    const replay = hasReplay ? this.retained.sliceAfter(afterSeq, highWater) : [];
    const entry: RawObserverEntry = {
      fn: observer,
      highWater,
      replaying: hasReplay,
      pendingLive: hasReplay ? [] : null,
    };
    this.rawObservers.add(entry);
    if (hasReplay) {
      try {
        if (gap && opts?.onGap && this.rawObservers.has(entry)) {
          this.safeInvoke(opts.onGap, gap);
        }
        for (const rec of replay) {
          if (!this.rawObservers.has(entry)) break;
          this.safeInvoke(observer, rec);
        }
        while (this.rawObservers.has(entry) && entry.pendingLive !== null && entry.pendingLive.length > 0) {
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
      this.rawObservers.delete(entry);
    };
  }

  /** Race-free subscribe-then-replay over flattened HarnessEvents with optional text coalescing. */
  events(observer: (event: HarnessEvent) => void, opts?: EventSubscribeOptions): () => void {
    const afterSeq = opts?.afterSeq;
    const highWater = this.highWaterSeq;
    const hasReplay = afterSeq !== undefined && !Number.isNaN(afterSeq);
    const gap = hasReplay && opts?.onGap ? this.retained.checkReplayGap(afterSeq, highWater) : null;
    const replay = hasReplay ? this.retained.sliceAfter(afterSeq, highWater) : [];
    const entry: EventObserverEntry = {
      fn: observer,
      highWater,
      coalesceTextMs: Math.max(0, opts?.coalesceTextMs ?? 0),
      pendingText: null,
      timer: null,
      replaying: hasReplay,
      pendingLive: hasReplay ? [] : null,
    };
    this.eventObservers.add(entry);
    if (hasReplay) {
      try {
        if (gap && opts?.onGap && this.eventObservers.has(entry)) {
          this.safeInvoke(opts.onGap, gap);
        }
        for (const rec of replay) {
          if (!this.eventObservers.has(entry)) break;
          for (const ev of expandFrameEvents(rec)) {
            if (!this.eventObservers.has(entry)) break;
            this.deliverEventToObserver(entry, ev);
          }
        }
        if (this.eventObservers.has(entry)) {
          this.flushCoalesced(entry);
        } else {
          this.discardCoalesced(entry);
        }
        while (this.eventObservers.has(entry) && entry.pendingLive !== null && entry.pendingLive.length > 0) {
          const liveEv = entry.pendingLive.shift()!;
          this.deliverEventToObserver(entry, liveEv);
        }
      } finally {
        if (!this.eventObservers.has(entry)) {
          this.discardCoalesced(entry);
        }
        entry.replaying = false;
        entry.pendingLive = null;
      }
    }
    return () => {
      entry.pendingLive = null;
      const wasActive = this.eventObservers.delete(entry);
      if (wasActive && !entry.replaying) this.flushCoalesced(entry);
      else this.discardCoalesced(entry);
    };
  }

  records(): readonly RawRecord[] { return this.retained.records(); }

  retentionStats(): RetainedWindowStats { return this.retained.stats(this.highWaterSeq); }

  async deliver(options: DeliverOptions): Promise<DeliverOutcome> {
    const inputId = options.inputId ?? randomUUID();
    if (this.isClosingOrSealed() || this.checkpoints.snapshot().state.lifecycle === 'exited') {
      return { landed: 'rejected', code: 'sealed', message: 'Cannot deliver input to a sealed or exited session', inputId };
    }
    const when = options.when ?? 'now';
    const currentStatus = this.status().value;
    const payload = {
      inputId,
      text: options.text,
      ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    };

    const sendPrompt = async (landed: 'prompted' | 'interrupted_and_prompted'): Promise<DeliverOutcome> => {
      const res = await this.prompt({ ...payload, ...(options.signal ? { signal: options.signal } : {}) });
      return res.ok
        ? { landed, inputId }
        : { landed: 'rejected', code: res.code ?? 'invalid', message: res.message ?? 'Prompt rejected', inputId };
    };
    const sendQueue = async (): Promise<DeliverOutcome> => {
      const q = await this.queue(payload);
      return q.ok
        ? { landed: 'queued', inputId }
        : { landed: 'rejected', code: q.code ?? 'busy', message: q.message ?? 'Queue rejected', inputId };
    };

    if (when === 'after_turn' || when === 'when_idle') {
      return when === 'when_idle' && currentStatus.state === 'idle' ? sendPrompt('prompted') : sendQueue();
    }
    if (currentStatus.state === 'idle') return sendPrompt('prompted');

    if (when === 'now') {
      if ((this.capabilities.supportsSteer === 'native' || this.capabilities.supportsSteer === 'prompt_concurrent') && this.spi.steer) {
        const steered = await this.steer(payload);
        if (steered.ok) return { landed: 'steered', inputId };
      }
      return sendQueue();
    }

    // when === 'interrupt': wait briefly for active root tools, then steer or cancel+resend via steer-cancel.
    const interruptGeneration = this.turnGeneration;
    if (options.signal?.aborted) {
      return { landed: 'rejected', code: 'cancelled', message: 'Interrupt delivery aborted', inputId };
    }
    const rejectedSuperseded = (): DeliverOutcome => ({
      landed: 'rejected',
      code: 'cancelled',
      message: 'Interrupt superseded by newer turn, higher-priority cancellation, or session seal',
      inputId,
    });
    const clearPendingSteer = (): void => {
      if (this.steerState.pendingSteer?.inputId === inputId) {
        this.steerState = { ...this.steerState, pendingSteer: null };
      }
    };
    const rejectWaitFailure = (status: 'aborted' | 'timed_out', timeoutMessage: string): DeliverOutcome => {
      if (status === 'timed_out') this.triggerReclaimTimeout(true, interruptGeneration);
      clearPendingSteer();
      return status === 'aborted'
        ? { landed: 'rejected', code: 'cancelled', message: 'Interrupt delivery aborted by signal', inputId }
        : { landed: 'rejected', code: 'unreachable', message: timeoutMessage, inputId };
    };

    if (this.hasActiveRootTools()) {
      await this.waitForRootToolsIdle(options.maxWaitForToolsMs ?? DEFAULT_MAX_WAIT_FOR_TOOLS_MS, options.signal);
    }
    if (options.signal?.aborted) {
      return { landed: 'rejected', code: 'cancelled', message: 'Interrupt delivery aborted', inputId };
    }
    if (this.isClosingOrSealed() || this.checkpoints.snapshot().state.lifecycle === 'exited') {
      return { landed: 'rejected', code: 'sealed', message: 'Cannot deliver input to a sealed or exited session', inputId };
    }
    if (this.turnGeneration !== interruptGeneration) return rejectedSuperseded();
    if (this.status().value.state === 'idle') return sendPrompt('prompted');

    const rawMode = this.capabilities.supportsSteer === 'none' ? 'cancel_resend' : this.capabilities.supportsSteer;
    const transition = reduceSteerCancel(this.steerState, {
      type: 'request_steer',
      ...payload,
      mode: (rawMode === 'native' || rawMode === 'prompt_concurrent') && !this.spi.steer ? 'cancel_resend' : rawMode,
      nowMs: this.now(),
      graceMs: this.cancelGraceMs,
    });
    this.steerState = transition.state;

    for (const effect of transition.effects) {
      if (effect.type === 'reject_steer') return { landed: 'rejected', code: 'cancelled', message: effect.message, inputId };
      if (effect.type === 'dispatch_steer' && this.spi.steer) {
        const res = await this.spi.steer(payload);
        return res.ok ? { landed: 'steered', inputId } : { landed: 'rejected', code: res.code ?? 'busy', message: res.message ?? 'Steer rejected', inputId };
      }
      if (effect.type === 'dispatch_prompt') {
        return sendPrompt('prompted');
      }
    }
    this.armReclaimTimer();
    const settleTimeoutMs = Math.max(50, options.maxWaitForSettleMs ?? this.cancelGraceMs * 2);
    const settleDeadlineMs = this.now() + settleTimeoutMs;
    const settledPromise = this.waitForTurnSettled({ timeoutMs: settleTimeoutMs, signal: options.signal });
    const abortPromises: Array<Promise<unknown>> = [];
    for (const effect of transition.effects) {
      if (effect.type === 'dispatch_cancel') {
        try {
          abortPromises.push(Promise.resolve(this.spi.abort(effect.reason)).catch(() => undefined));
        } catch {
          // Ignore synchronous abort throws; settle deadline & reclaim handle recovery.
        }
      }
    }
    const settled = await settledPromise;
    if (settled.status === 'aborted' || settled.status === 'timed_out') {
      return rejectWaitFailure(
        settled.status,
        `Timed out waiting for active turn to settle after interrupt (${settleTimeoutMs}ms)`,
      );
    }
    if (this.isClosingOrSealed()) return rejectedSuperseded();
    if (abortPromises.length > 0) {
      const remainingMs = Math.max(0, settleDeadlineMs - this.now());
      const abortWait = await this.waitForPromiseWithDeadline(
        Promise.all(abortPromises),
        remainingMs,
        options.signal,
      );
      if (abortWait === 'aborted' || abortWait === 'timed_out') {
        return rejectWaitFailure(
          abortWait,
          `Timed out waiting for driver abort to finish after interrupt (${settleTimeoutMs}ms)`,
        );
      }
    }
    if (
      this.isClosingOrSealed() ||
      this.checkpoints.snapshot().state.lifecycle === 'exited' ||
      this.status().value.state === 'running' ||
      this.turnGeneration !== interruptGeneration ||
      settled.authorizedInputId !== inputId
    ) {
      return rejectedSuperseded();
    }
    return sendPrompt('interrupted_and_prompted');
  }

  status(): QueryResult<HarnessStatus> {
    const s = this.checkpoints.snapshot();
    const base = selectHarnessStatus(s.state);
    if (this.isClosingOrSealed()) {
      return {
        value: { ...base, state: 'exited', activeBackgroundTasks: 0 },
        seq: s.seq,
      };
    }
    const spiCount = this.spi.activeBackgroundTasks ?? 0;
    return {
      value: spiCount > base.activeBackgroundTasks ? { ...base, activeBackgroundTasks: spiCount } : base,
      seq: s.seq,
    };
  }
  model(): QueryResult<string | null> { const s = this.checkpoints.snapshot(); return { value: s.state.model, seq: s.seq }; }
  effort(): QueryResult<string | null> { const s = this.checkpoints.snapshot(); return { value: s.state.effort, seq: s.seq }; }
  usage(): QueryResult<SessionUsageReport> { const s = this.checkpoints.snapshot(); return { value: s.state.usage, seq: s.seq }; }
  contextUsage(): QueryResult<ContextUsageSnapshot | null> { const s = this.checkpoints.snapshot(); return { value: s.state.contextUsage, seq: s.seq }; }
  foldedState(): QueryResult<FoldedSessionState> { const s = this.checkpoints.snapshot(); return { value: s.state, seq: s.seq }; }
  activeTasks(): QueryResult<readonly ActiveBackgroundTask[]> {
    const s = this.checkpoints.snapshot();
    return { value: Object.values(s.state.activeTasks), seq: s.seq };
  }

  seal(opts?: SealSessionOptions): Promise<SessionTerminalSummary> { return this.sealer.seal(opts); }
  summary(): SessionTerminalSummary { return this.sealer.getSummary() ?? this.sealer.snapshotSummary(); }
  async dispose(): Promise<void> { await this.sealer.seal({ reason: 'dispose' }); }

  private ingestRawRecord(rawRecord: RawRecord): void {
    if (this.isClosingOrSealed()) return;
    if (rawRecord.seq <= this.highWaterSeq) return;
    this.highWaterSeq = rawRecord.seq;
    const isSpiRootAlias =
      (this.spiRootSessionId !== undefined && rawRecord.sessionId === this.spiRootSessionId) ||
      (Boolean(this.spi.externalSessionId) && rawRecord.sessionId === this.spi.externalSessionId);
    const record: RawRecord =
      rawRecord.agentPath.length === 0 &&
      isSpiRootAlias &&
      rawRecord.sessionId !== this.rootSessionId
        ? { ...rawRecord, sessionId: this.rootSessionId }
        : rawRecord;
    this.checkpoints.applyRecord(record);
    this.retained.push(record);

    if (record.kind === 'request' && record.sessionId === this.rootSessionId && record.agentPath.length === 0) {
      if (record.body.op === 'prompt' && (this.steerState.phase === 'idle' || this.steerState.phase === 'settled')) {
        this.turnGeneration += 1;
        this.steerState = reduceSteerCancel(this.steerState, {
          type: 'turn_started',
          inputId: record.body.inputId,
        }).state;
      }
    } else if (record.kind === 'response' && record.sessionId === this.rootSessionId && record.agentPath.length === 0) {
      if (
        record.body.status === 'rejected' &&
        (this.steerState.phase === 'active' || this.steerState.phase === 'cancelling' || this.steerState.phase === 'reclaiming') &&
        this.steerState.activeInputId === record.requestId &&
        this.checkpoints.snapshot().state.lifecycle !== 'running'
      ) {
        const settled = reduceSteerCancel(this.steerState, { type: 'turn_settled', inputId: record.requestId });
        this.steerState = settled.state;
        const authorized = settled.effects.find((e) => e.type === 'dispatch_prompt');
        this.resolveTurnSettled(authorized ? authorized.inputId : null);
      } else if (record.body.status === 'exited') {
        if (this.steerState.phase !== 'idle' && this.steerState.phase !== 'settled') {
          this.steerState = reduceSteerCancel(this.steerState, { type: 'turn_settled' }).state;
          this.resolveTurnSettled(null);
        }
        this.resolveWaiters(this.rootToolsIdleWaiters);
      }
    } else if (record.kind === 'frame' && record.sessionId === this.rootSessionId && record.agentPath.length === 0) {
      for (const ev of record.events) {
        if (ev.type === 'turn_started') {
          const explicitInputId =
            typeof ev.inputId === 'string' && ev.inputId.trim().length > 0 ? ev.inputId : undefined;
          const isIdleOrSettled = this.steerState.phase === 'idle' || this.steerState.phase === 'settled';
          if (isIdleOrSettled) {
            this.turnGeneration += 1;
            this.steerState = reduceSteerCancel(this.steerState, {
              type: 'turn_started',
              inputId: explicitInputId ?? `spontaneous:${record.seq}`,
            }).state;
          } else if (explicitInputId !== undefined && this.steerState.activeInputId !== explicitInputId) {
            // Only a correlated turn_started with a different explicit inputId supersedes an in-flight turn;
            // a delayed anonymous/spontaneous turn_started (no inputId) belongs to the current turn and
            // must preserve activeInputId, cancelling/reclaiming state, pendingSteer, and reclaimTimer.
            this.clearReclaimTimer();
            this.turnGeneration += 1;
            this.steerState = reduceSteerCancel(this.steerState, {
              type: 'turn_started',
              inputId: explicitInputId,
            }).state;
          }
        } else if (ev.type === 'turn_ended') {
          const evInputId =
            'inputId' in ev && typeof (ev as { inputId?: unknown }).inputId === 'string'
              ? (ev as { inputId: string }).inputId
              : undefined;
          const prevSteer = this.steerState;
          const settled = reduceSteerCancel(this.steerState, {
            type: 'turn_settled',
            ...(evInputId ? { inputId: evInputId } : {}),
          });
          this.steerState = settled.state;
          if (settled.state !== prevSteer || settled.effects.length > 0) {
            const authorized = settled.effects.find((e) => e.type === 'dispatch_prompt');
            this.resolveTurnSettled(authorized ? authorized.inputId : null);
          }
        } else if (ev.type === 'tool_ended' && !this.hasActiveRootTools()) {
          this.resolveWaiters(this.rootToolsIdleWaiters);
        }
      }
      const foldedAfterFrame = this.checkpoints.snapshot().state;
      if (
        foldedAfterFrame.lifecycle === 'running' &&
        (this.steerState.phase === 'idle' || this.steerState.phase === 'settled')
      ) {
        this.turnGeneration += 1;
        this.steerState = reduceSteerCancel(this.steerState, {
          type: 'turn_started',
          inputId: foldedAfterFrame.activeInputId ?? `spontaneous:${record.seq}`,
        }).state;
      }
    } else if (record.kind === 'response' && record.agentPath.length === 0 && record.body.status === 'exited') {
      this.steerState = reduceSteerCancel(this.steerState, { type: 'turn_settled' }).state;
      this.resolveTurnSettled(null);
      this.resolveWaiters(this.rootToolsIdleWaiters);
    }

    if (this.checkpoints.snapshot().state.lifecycle === 'idle' && !this.hasActiveRootTools()) {
      this.resolveWaiters(this.rootToolsIdleWaiters);
    }

    this.notifyQueue.push(record);
    this.drainNotifications();
  }

  private drainNotifications(): void {
    if (this.publishing) return;
    this.publishing = true;
    try {
      while (this.notifyQueue.length > 0) {
        const record = this.notifyQueue.shift()!;
        for (const obs of [...this.rawObservers]) {
          if (!this.rawObservers.has(obs) || record.seq <= obs.highWater) continue;
          if (obs.replaying) {
            obs.pendingLive?.push(record);
          } else {
            this.safeInvoke(obs.fn, record);
          }
        }
        const events = expandFrameEvents(record);
        if (events.length > 0) {
          for (const obs of [...this.eventObservers]) {
            if (!this.eventObservers.has(obs) || record.seq <= obs.highWater) continue;
            if (obs.replaying) {
              if (obs.pendingLive) {
                for (const ev of events) obs.pendingLive.push(ev);
              }
            } else {
              for (const ev of events) {
                if (!this.eventObservers.has(obs)) break;
                this.deliverEventToObserver(obs, ev);
              }
            }
          }
        }
      }
    } finally {
      this.publishing = false;
    }
  }

  private safeInvoke<T>(fn: (arg: T) => void, arg: T): void {
    try { fn(arg); } catch { /* isolate observer errors */ }
  }

  private deliverEventToObserver(obs: EventObserverEntry, ev: HarnessEvent): void {
    if (!this.eventObservers.has(obs)) return;
    if (obs.coalesceTextMs <= 0) { this.safeInvoke(obs.fn, ev); return; }
    const prev = obs.pendingText;
    const sameStream = prev?.type === 'text_delta' && prev.sessionId === ev.sessionId &&
      prev.agentPath.length === ev.agentPath.length && prev.agentPath.every((p, i) => p === ev.agentPath[i]);
    if (ev.type === 'stream_reset' && sameStream) {
      // Pending text was never delivered, so the observer must retract only the published prefix.
      this.discardCoalesced(obs);
      this.safeInvoke(obs.fn, { ...ev, textLength: Math.max(0, ev.textLength - prev.text.length) });
      return;
    }
    if (ev.type === 'text_delta' && !ev.provisional) {
      if (sameStream) {
        obs.pendingText = { ...ev, text: prev.text + ev.text };
      } else {
        this.flushCoalesced(obs);
        if (!this.eventObservers.has(obs)) return;
        obs.pendingText = ev;
        obs.timer = setTimeout(() => {
          if (this.eventObservers.has(obs)) this.flushCoalesced(obs);
          else this.discardCoalesced(obs);
        }, obs.coalesceTextMs);
        obs.timer.unref();
      }
      return;
    }
    this.flushCoalesced(obs);
    if (!this.eventObservers.has(obs)) return;
    this.safeInvoke(obs.fn, ev);
  }

  private flushCoalesced(obs: EventObserverEntry): void {
    if (obs.timer) { clearTimeout(obs.timer); obs.timer = null; }
    if (obs.pendingText) {
      const pending = obs.pendingText;
      obs.pendingText = null;
      this.safeInvoke(obs.fn, pending);
    }
  }

  private discardCoalesced(obs: EventObserverEntry): void {
    if (obs.timer) { clearTimeout(obs.timer); obs.timer = null; }
    obs.pendingText = null;
  }

  private hasActiveRootTools(): boolean {
    const tools = this.checkpoints.snapshot().state.activeTools;
    return Object.keys(tools).some((k) => tools[k].sessionId === this.rootSessionId && tools[k].agentPath.length === 0);
  }

  private clearReclaimTimer(): void {
    if (this.reclaimTimer) {
      clearTimeout(this.reclaimTimer);
      this.reclaimTimer = null;
    }
  }

  private armReclaimTimer(minDelayMs = 0): void {
    this.clearReclaimTimer();
    if (this.isClosingOrSealed() || this.steerState.phase !== 'cancelling' || this.steerState.reclaimDeadlineMs === null) {
      return;
    }
    const armedGeneration = this.turnGeneration;
    const delayMs = Math.max(minDelayMs, this.steerState.reclaimDeadlineMs - this.now());
    this.reclaimTimer = setTimeout(() => {
      this.reclaimTimer = null;
      this.triggerReclaimTimeout(false, armedGeneration);
    }, delayMs);
    this.reclaimTimer.unref?.();
  }

  private triggerReclaimTimeout(forceDeadline: boolean, expectedGeneration?: number): void {
    if (
      this.isClosingOrSealed() ||
      this.steerState.phase !== 'cancelling' ||
      (expectedGeneration !== undefined && this.turnGeneration !== expectedGeneration)
    ) {
      return;
    }
    const nowMs = forceDeadline
      ? Math.max(this.now(), this.steerState.reclaimDeadlineMs ?? this.now())
      : this.now();
    const reclaimed = reduceSteerCancel(this.steerState, { type: 'reclaim_timeout', nowMs });
    this.steerState = reclaimed.state;
    for (const eff of reclaimed.effects) {
      if (eff.type === 'escalate_reclaim') {
        void this.spi.abort('stop').catch(() => {});
      }
    }
    if (
      !this.isClosingOrSealed() &&
      this.steerState.phase === 'cancelling' &&
      this.steerState.reclaimDeadlineMs !== null
    ) {
      this.armReclaimTimer(1);
    }
  }

  private waitForTurnSettled(opts?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<
    | { readonly status: 'settled'; readonly authorizedInputId: string | null }
    | { readonly status: 'aborted' }
    | { readonly status: 'timed_out' }
  > {
    if (this.isClosingOrSealed()) {
      return Promise.resolve({ status: 'settled', authorizedInputId: null });
    }
    if (this.status().value.state !== 'running') {
      return Promise.resolve({ status: 'settled', authorizedInputId: this.steerState.pendingSteer?.inputId ?? null });
    }
    if (opts?.signal?.aborted) {
      return Promise.resolve({ status: 'aborted' });
    }
    return new Promise((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (opts?.signal) opts.signal.removeEventListener('abort', onAbort);
        const idx = this.turnSettledWaiters.indexOf(onSettled);
        if (idx !== -1) this.turnSettledWaiters.splice(idx, 1);
      };
      const onSettled = (authorizedInputId: string | null) => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve({ status: 'settled', authorizedInputId });
      };
      const onAbort = () => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve({ status: 'aborted' });
      };
      const onTimeout = () => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve({ status: 'timed_out' });
      };
      this.turnSettledWaiters.push(onSettled);
      if (opts?.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
      if (opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
        timer = setTimeout(onTimeout, Math.floor(opts.timeoutMs));
        timer.unref?.();
      }
    });
  }

  private waitForPromiseWithDeadline(
    promise: Promise<unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<'done' | 'timed_out' | 'aborted'> {
    if (signal?.aborted) return Promise.resolve('aborted');
    return new Promise((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const finish = (outcome: 'done' | 'timed_out' | 'aborted') => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve(outcome);
      };
      const onAbort = () => finish('aborted');
      promise.then(
        () => finish('done'),
        () => finish('done'),
      );
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish('timed_out'), Math.max(0, Math.floor(timeoutMs)));
      timer.unref?.();
    });
  }

  private resolveTurnSettled(authorizedInputId: string | null): void {
    this.clearReclaimTimer();
    for (const fn of this.turnSettledWaiters.splice(0, this.turnSettledWaiters.length)) fn(authorizedInputId);
  }

  private waitForRootToolsIdle(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.isClosingOrSealed() || !this.hasActiveRootTools() || timeoutMs <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', done);
        const idx = this.rootToolsIdleWaiters.indexOf(done);
        if (idx !== -1) this.rootToolsIdleWaiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
      if (signal) signal.addEventListener('abort', done, { once: true });
      this.rootToolsIdleWaiters.push(done);
    });
  }

  private resolveWaiters(list: Array<() => void>): void { for (const fn of list.splice(0, list.length)) fn(); }
}

export function createHarnessSession(spi: HarnessSessionSpi, opts?: HarnessSessionKernelOptions): HarnessSessionKernel {
  return new HarnessSessionKernel(spi, opts);
}
