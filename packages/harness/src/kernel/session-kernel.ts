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
import { DEFAULT_CANCEL_GRACE_MS, type SteerCancelState } from './steer-cancel.ts';
import { executeDeliver } from './session-kernel/deliver.ts';
import { SessionObserverHub } from './session-kernel/observer-hub.ts';
import { sealedOutcome, SessionTurnCoordinator } from './session-kernel/turn-coordinator.ts';

export {
  DEFAULT_MAX_RETAINED_ENTRIES, DEFAULT_RETAINED_BYTES, estimateRawRecordBytes,
  type RetainedWindowStats,
};

export interface HarnessSessionKernelOptions {
  /** A sandbox spawner may own the provider's HOME outside the driver's env. */
  readonly readTranscript?: HarnessSessionSpi['readTranscript'];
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

export class HarnessSessionKernel implements HarnessSession {
  private readonly spi: HarnessSessionSpi;
  readonly readTranscript?: HarnessSessionSpi['readTranscript'];
  private readonly spiRootSessionId: string | undefined;
  readonly rootSessionId: string;
  private readonly cancelGraceMs: number;
  private readonly now: () => number;
  private readonly checkpoints: FoldCheckpointStore;
  private readonly sealer: SessionSealer;
  private readonly retained: RetainedRecordBuffer;
  private readonly observers = new SessionObserverHub();
  private readonly turns: SessionTurnCoordinator;
  private highWaterSeq = 0;
  private unsubscribeSpi: (() => void) | null = null;

  constructor(spi: HarnessSessionSpi, opts: HarnessSessionKernelOptions = {}) {
    this.spi = spi;
    this.readTranscript = spi.readTranscript ?? opts.readTranscript;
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
    this.turns = new SessionTurnCoordinator({
      spi: this.spi,
      rootSessionId: this.rootSessionId,
      checkpoints: this.checkpoints,
      cancelGraceMs: this.cancelGraceMs,
      now: this.now,
      isClosingOrSealed: () => this.isClosingOrSealed(),
      getStatus: () => this.status(),
      getHighWaterSeq: () => this.highWaterSeq,
    });
    this.sealer = createSessionSealer({
      driverId: spi.driverId,
      getState: () => this.checkpoints.snapshot().state,
      getExternalSessionId: () => this.spi.externalSessionId ?? this.checkpoints.snapshot().state.externalSessionId,
      now: this.now,
      onSeal: async () => {
        this.turns.beginSeal();
        if (this.unsubscribeSpi) { this.unsubscribeSpi(); this.unsubscribeSpi = null; }
        this.observers.closeAll();
        this.turns.resolveAllWaitersOnSeal();
        await this.spi.dispose();
      },
    });
    this.unsubscribeSpi = this.spi.subscribeRaw((rec) => this.ingestRawRecord(rec), { afterSeq: 0 });
    this.spi.useKernelReplay?.(this.retained);
  }

  private isClosingOrSealed(): boolean {
    return this.sealer.isSealed() || this.sealer.isSealing();
  }

  private get steerState(): SteerCancelState { return this.turns.steerState; }
  private set steerState(next: SteerCancelState) { this.turns.steerState = next; }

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

  prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
    return this.turns.prompt(input);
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

  abort(reason: CancelReason = 'stop'): Promise<ControlOutcome> {
    return this.turns.abort(reason);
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
    return this.observers.subscribeRaw(observer, opts, this.highWaterSeq, this.retained);
  }

  /** Race-free subscribe-then-replay over flattened HarnessEvents with optional text coalescing. */
  events(observer: (event: HarnessEvent) => void, opts?: EventSubscribeOptions): () => void {
    return this.observers.subscribeEvents(observer, opts, this.highWaterSeq, this.retained);
  }

  records(): readonly RawRecord[] { return this.retained.records(); }

  retentionStats(): RetainedWindowStats { return this.retained.stats(this.highWaterSeq); }

  deliver(options: DeliverOptions): Promise<DeliverOutcome> {
    return executeDeliver(
      {
        spi: this.spi,
        capabilities: this.capabilities,
        checkpoints: this.checkpoints,
        cancelGraceMs: this.cancelGraceMs,
        now: this.now,
        isClosingOrSealed: () => this.isClosingOrSealed(),
        getStatus: () => this.status(),
        prompt: (input) => this.prompt(input),
        steer: (input) => this.steer(input),
        queue: (input) => this.queue(input),
        turns: this.turns,
      },
      options,
    );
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
    this.turns.onRecordIngested(record);
    this.observers.enqueueAndDrain(record);
  }
}

export function createHarnessSession(spi: HarnessSessionSpi, opts?: HarnessSessionKernelOptions): HarnessSessionKernel {
  return new HarnessSessionKernel(spi, opts);
}
