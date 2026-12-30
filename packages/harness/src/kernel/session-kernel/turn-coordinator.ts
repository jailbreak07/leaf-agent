// Steer/cancel turn lifecycle coordinator: optimistic prompt/abort transitions,
// record-driven steer-cancel state synchronization, reclaim escalation timers,
// and bounded turn-settle / root-tool-idle waiters.

import { randomUUID } from 'node:crypto';
import type { SteerCapability } from '../../contracts/driver.ts';
import type { ArtifactRef, RawRecord } from '../../contracts/records.ts';
import type {
  CancelReason, ControlOutcome, HarnessSessionSpi, HarnessStatus, QueryResult, ResolvedPromptInput,
} from '../../contracts/session.ts';
import type { FoldCheckpointStore } from '../fold-state.ts';
import {
  createInitialSteerCancelState, reduceSteerCancel,
  type SteerCancelEffect, type SteerCancelState, type SteerCancelTransition,
} from '../steer-cancel.ts';

export function sealedOutcome(requestId: string): ControlOutcome {
  return { ok: false, code: 'unreachable', message: 'Session is already sealed', requestId };
}

export interface SessionTurnCoordinatorDeps {
  readonly spi: HarnessSessionSpi;
  readonly rootSessionId: string;
  readonly checkpoints: FoldCheckpointStore;
  readonly cancelGraceMs: number;
  readonly now: () => number;
  readonly isClosingOrSealed: () => boolean;
  readonly getStatus: () => QueryResult<HarnessStatus>;
  readonly getHighWaterSeq: () => number;
}

export type TurnSettledWaitResult =
  | { readonly status: 'settled'; readonly authorizedInputId: string | null }
  | { readonly status: 'aborted' }
  | { readonly status: 'timed_out' };

export class SessionTurnCoordinator {
  private readonly deps: SessionTurnCoordinatorDeps;
  steerState: SteerCancelState = createInitialSteerCancelState();
  private turnGeneration = 0;
  private reclaimTimer: ReturnType<typeof setTimeout> | null = null;
  private turnSettledWaiters: Array<(authorizedInputId: string | null) => void> = [];
  private rootToolsIdleWaiters: Array<() => void> = [];

  constructor(deps: SessionTurnCoordinatorDeps) {
    this.deps = deps;
  }

  getGeneration(): number { return this.turnGeneration; }

  beginSeal(): void {
    this.turnGeneration += 1;
    this.clearReclaimTimer();
  }

  resolveAllWaitersOnSeal(): void {
    this.resolveTurnSettled(null);
    this.resolveWaiters(this.rootToolsIdleWaiters);
  }

  clearPendingSteer(inputId: string): void {
    if (this.steerState.pendingSteer?.inputId === inputId) {
      this.steerState = { ...this.steerState, pendingSteer: null };
    }
  }

  requestInterruptSteer(
    payload: { readonly inputId: string; readonly text: string; readonly artifacts?: readonly ArtifactRef[] },
    mode: SteerCapability,
  ): SteerCancelTransition {
    const transition = reduceSteerCancel(this.steerState, {
      type: 'request_steer',
      ...payload,
      mode,
      nowMs: this.deps.now(),
      graceMs: this.deps.cancelGraceMs,
    });
    this.steerState = transition.state;
    return transition;
  }

  async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
    if (this.deps.isClosingOrSealed()) return sealedOutcome(input.inputId);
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
        this.deps.checkpoints.snapshot().state.lifecycle !== 'running'
      ) {
        this.steerState = reduceSteerCancel(this.steerState, {
          type: 'turn_settled',
          inputId: input.inputId,
        }).state;
        this.resolveTurnSettled(null);
      }
    };
    try {
      const outcome = await this.deps.spi.prompt(input);
      if (!outcome.ok) rollback();
      return outcome;
    } catch (err) {
      rollback();
      throw err;
    }
  }

  async abort(reason: CancelReason = 'stop'): Promise<ControlOutcome> {
    if (this.deps.isClosingOrSealed()) return sealedOutcome(randomUUID());
    const currentStatus = this.deps.getStatus().value;
    if (
      currentStatus.state === 'running' &&
      this.steerState.cancelDispatchedForInputId === null &&
      (!this.steerState.activeInputId || this.steerState.phase === 'idle' || this.steerState.phase === 'settled')
    ) {
      this.turnGeneration += 1;
      this.steerState = reduceSteerCancel(this.steerState, {
        type: 'turn_started',
        inputId: currentStatus.activeInputId ?? `running:${this.deps.getHighWaterSeq()}`,
      }).state;
    }
    if (reason === 'close' || reason === 'stop') {
      this.turnGeneration += 1;
    }
    const res = reduceSteerCancel(this.steerState, {
      type: 'request_cancel', reason, nowMs: this.deps.now(), graceMs: this.deps.cancelGraceMs,
    });
    this.steerState = res.state;
    if (this.steerState.phase === 'cancelling') this.armReclaimTimer();
    const cancelEffect = res.effects.find(
      (e): e is Extract<SteerCancelEffect, { type: 'dispatch_cancel' }> => e.type === 'dispatch_cancel',
    );
    if (cancelEffect) return await this.deps.spi.abort(cancelEffect.reason);
    const reclaimEffect = res.effects.find(
      (e): e is Extract<SteerCancelEffect, { type: 'escalate_reclaim' }> => e.type === 'escalate_reclaim',
    );
    if (reclaimEffect) return await this.deps.spi.abort(reclaimEffect.reason);
    if (this.deps.getStatus().value.state !== 'running') {
      return { ok: true, code: 'no_active_turn', message: 'No active turn to abort', requestId: randomUUID() };
    }
    if (this.steerState.cancelDispatchedForInputId === null) {
      return await this.deps.spi.abort(reason);
    }
    return {
      ok: true,
      message: `Cancellation already dispatched (active reason: ${this.steerState.activeReason ?? reason})`,
      requestId: randomUUID(),
    };
  }

  onRecordIngested(record: RawRecord): void {
    const { rootSessionId, checkpoints } = this.deps;
    if (record.kind === 'request' && record.sessionId === rootSessionId && record.agentPath.length === 0) {
      if (record.body.op === 'prompt' && (this.steerState.phase === 'idle' || this.steerState.phase === 'settled')) {
        this.turnGeneration += 1;
        this.steerState = reduceSteerCancel(this.steerState, {
          type: 'turn_started',
          inputId: record.body.inputId,
        }).state;
      }
    } else if (record.kind === 'response' && record.sessionId === rootSessionId && record.agentPath.length === 0) {
      if (
        record.body.status === 'rejected' &&
        (this.steerState.phase === 'active' || this.steerState.phase === 'cancelling' || this.steerState.phase === 'reclaiming') &&
        this.steerState.activeInputId === record.requestId &&
        checkpoints.snapshot().state.lifecycle !== 'running'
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
    } else if (record.kind === 'frame' && record.sessionId === rootSessionId && record.agentPath.length === 0) {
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
      const foldedAfterFrame = checkpoints.snapshot().state;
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

    if (checkpoints.snapshot().state.lifecycle === 'idle' && !this.hasActiveRootTools()) {
      this.resolveWaiters(this.rootToolsIdleWaiters);
    }
  }

  hasActiveRootTools(): boolean {
    const tools = this.deps.checkpoints.snapshot().state.activeTools;
    return Object.keys(tools).some(
      (k) => tools[k].sessionId === this.deps.rootSessionId && tools[k].agentPath.length === 0,
    );
  }

  clearReclaimTimer(): void {
    if (this.reclaimTimer) {
      clearTimeout(this.reclaimTimer);
      this.reclaimTimer = null;
    }
  }

  armReclaimTimer(minDelayMs = 0): void {
    this.clearReclaimTimer();
    if (
      this.deps.isClosingOrSealed() ||
      this.steerState.phase !== 'cancelling' ||
      this.steerState.reclaimDeadlineMs === null
    ) {
      return;
    }
    const armedGeneration = this.turnGeneration;
    const delayMs = Math.max(minDelayMs, this.steerState.reclaimDeadlineMs - this.deps.now());
    this.reclaimTimer = setTimeout(() => {
      this.reclaimTimer = null;
      this.triggerReclaimTimeout(false, armedGeneration);
    }, delayMs);
    this.reclaimTimer.unref?.();
  }

  triggerReclaimTimeout(forceDeadline: boolean, expectedGeneration?: number): void {
    if (
      this.deps.isClosingOrSealed() ||
      this.steerState.phase !== 'cancelling' ||
      (expectedGeneration !== undefined && this.turnGeneration !== expectedGeneration)
    ) {
      return;
    }
    const nowMs = forceDeadline
      ? Math.max(this.deps.now(), this.steerState.reclaimDeadlineMs ?? this.deps.now())
      : this.deps.now();
    const reclaimed = reduceSteerCancel(this.steerState, { type: 'reclaim_timeout', nowMs });
    this.steerState = reclaimed.state;
    for (const eff of reclaimed.effects) {
      if (eff.type === 'escalate_reclaim') {
        void this.deps.spi.abort('stop').catch(() => {});
      }
    }
    if (
      !this.deps.isClosingOrSealed() &&
      this.steerState.phase === 'cancelling' &&
      this.steerState.reclaimDeadlineMs !== null
    ) {
      this.armReclaimTimer(1);
    }
  }

  waitForTurnSettled(opts?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<TurnSettledWaitResult> {
    if (this.deps.isClosingOrSealed()) {
      return Promise.resolve({ status: 'settled', authorizedInputId: null });
    }
    if (this.deps.getStatus().value.state !== 'running') {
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

  waitForPromiseWithDeadline(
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

  waitForRootToolsIdle(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.deps.isClosingOrSealed() || !this.hasActiveRootTools() || timeoutMs <= 0 || signal?.aborted) {
      return Promise.resolve();
    }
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

  private resolveTurnSettled(authorizedInputId: string | null): void {
    this.clearReclaimTimer();
    for (const fn of this.turnSettledWaiters.splice(0, this.turnSettledWaiters.length)) fn(authorizedInputId);
  }

  private resolveWaiters(list: Array<() => void>): void {
    for (const fn of list.splice(0, list.length)) fn();
  }
}
