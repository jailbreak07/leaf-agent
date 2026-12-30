// High-level input delivery routing (`now`, `after_turn`, `when_idle`, `interrupt`),
// including active root-tool settling, steer vs cancel-and-resend orchestration,
// and supersession/deadline safety checks.

import { randomUUID } from 'node:crypto';
import type { HarnessCapabilities } from '../../contracts/driver.ts';
import type {
  ControlOutcome, DeliverOptions, DeliverOutcome, HarnessSessionSpi, HarnessStatus,
  QueryResult, QueueInput, ResolvedPromptInput, SteerInput,
} from '../../contracts/session.ts';
import type { FoldCheckpointStore } from '../fold-state.ts';
import type { SessionTurnCoordinator } from './turn-coordinator.ts';

const DEFAULT_MAX_WAIT_FOR_TOOLS_MS = 2_000;

export interface SessionDeliverContext {
  readonly spi: HarnessSessionSpi;
  readonly capabilities: HarnessCapabilities;
  readonly checkpoints: FoldCheckpointStore;
  readonly cancelGraceMs: number;
  readonly now: () => number;
  readonly isClosingOrSealed: () => boolean;
  readonly getStatus: () => QueryResult<HarnessStatus>;
  readonly prompt: (input: ResolvedPromptInput) => Promise<ControlOutcome>;
  readonly steer: (input: SteerInput) => Promise<ControlOutcome>;
  readonly queue: (input: QueueInput) => Promise<ControlOutcome>;
  readonly turns: SessionTurnCoordinator;
}

export async function executeDeliver(
  ctx: SessionDeliverContext,
  options: DeliverOptions,
): Promise<DeliverOutcome> {
  const inputId = options.inputId ?? randomUUID();
  if (ctx.isClosingOrSealed() || ctx.checkpoints.snapshot().state.lifecycle === 'exited') {
    return { landed: 'rejected', code: 'sealed', message: 'Cannot deliver input to a sealed or exited session', inputId };
  }
  const when = options.when ?? 'now';
  const currentStatus = ctx.getStatus().value;
  const payload = {
    inputId,
    text: options.text,
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
  };

  const sendPrompt = async (landed: 'prompted' | 'interrupted_and_prompted'): Promise<DeliverOutcome> => {
    const res = await ctx.prompt({ ...payload, ...(options.signal ? { signal: options.signal } : {}) });
    return res.ok
      ? { landed, inputId }
      : { landed: 'rejected', code: res.code ?? 'invalid', message: res.message ?? 'Prompt rejected', inputId };
  };
  const sendQueue = async (): Promise<DeliverOutcome> => {
    const q = await ctx.queue(payload);
    return q.ok
      ? { landed: 'queued', inputId }
      : { landed: 'rejected', code: q.code ?? 'busy', message: q.message ?? 'Queue rejected', inputId };
  };

  if (when === 'after_turn' || when === 'when_idle') {
    return when === 'when_idle' && currentStatus.state === 'idle' ? sendPrompt('prompted') : sendQueue();
  }
  if (currentStatus.state === 'idle') return sendPrompt('prompted');

  if (when === 'now') {
    if ((ctx.capabilities.supportsSteer === 'native' || ctx.capabilities.supportsSteer === 'prompt_concurrent') && ctx.spi.steer) {
      const steered = await ctx.steer(payload);
      if (steered.ok) return { landed: 'steered', inputId };
    }
    return sendQueue();
  }

  // when === 'interrupt': wait briefly for active root tools, then steer or cancel+resend via steer-cancel.
  const interruptGeneration = ctx.turns.getGeneration();
  if (options.signal?.aborted) {
    return { landed: 'rejected', code: 'cancelled', message: 'Interrupt delivery aborted', inputId };
  }
  const rejectedSuperseded = (): DeliverOutcome => ({
    landed: 'rejected',
    code: 'cancelled',
    message: 'Interrupt superseded by newer turn, higher-priority cancellation, or session seal',
    inputId,
  });
  const rejectWaitFailure = (status: 'aborted' | 'timed_out', timeoutMessage: string): DeliverOutcome => {
    if (status === 'timed_out') ctx.turns.triggerReclaimTimeout(true, interruptGeneration);
    ctx.turns.clearPendingSteer(inputId);
    return status === 'aborted'
      ? { landed: 'rejected', code: 'cancelled', message: 'Interrupt delivery aborted by signal', inputId }
      : { landed: 'rejected', code: 'unreachable', message: timeoutMessage, inputId };
  };

  if (ctx.turns.hasActiveRootTools()) {
    await ctx.turns.waitForRootToolsIdle(options.maxWaitForToolsMs ?? DEFAULT_MAX_WAIT_FOR_TOOLS_MS, options.signal);
  }
  if (options.signal?.aborted) {
    return { landed: 'rejected', code: 'cancelled', message: 'Interrupt delivery aborted', inputId };
  }
  if (ctx.isClosingOrSealed() || ctx.checkpoints.snapshot().state.lifecycle === 'exited') {
    return { landed: 'rejected', code: 'sealed', message: 'Cannot deliver input to a sealed or exited session', inputId };
  }
  if (ctx.turns.getGeneration() !== interruptGeneration) return rejectedSuperseded();
  if (ctx.getStatus().value.state === 'idle') return sendPrompt('prompted');

  const rawMode = ctx.capabilities.supportsSteer === 'none' ? 'cancel_resend' : ctx.capabilities.supportsSteer;
  const effectiveMode =
    (rawMode === 'native' || rawMode === 'prompt_concurrent') && !ctx.spi.steer ? 'cancel_resend' : rawMode;
  const transition = ctx.turns.requestInterruptSteer(payload, effectiveMode);

  for (const effect of transition.effects) {
    if (effect.type === 'reject_steer') return { landed: 'rejected', code: 'cancelled', message: effect.message, inputId };
    if (effect.type === 'dispatch_steer' && ctx.spi.steer) {
      const res = await ctx.spi.steer(payload);
      return res.ok ? { landed: 'steered', inputId } : { landed: 'rejected', code: res.code ?? 'busy', message: res.message ?? 'Steer rejected', inputId };
    }
    if (effect.type === 'dispatch_prompt') {
      return sendPrompt('prompted');
    }
  }
  ctx.turns.armReclaimTimer();
  const settleTimeoutMs = Math.max(50, options.maxWaitForSettleMs ?? ctx.cancelGraceMs * 2);
  const settleDeadlineMs = ctx.now() + settleTimeoutMs;
  const settledPromise = ctx.turns.waitForTurnSettled({ timeoutMs: settleTimeoutMs, signal: options.signal });
  const abortPromises: Array<Promise<unknown>> = [];
  for (const effect of transition.effects) {
    if (effect.type === 'dispatch_cancel') {
      try {
        abortPromises.push(Promise.resolve(ctx.spi.abort(effect.reason)).catch(() => undefined));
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
  if (ctx.isClosingOrSealed()) return rejectedSuperseded();
  if (abortPromises.length > 0) {
    const remainingMs = Math.max(0, settleDeadlineMs - ctx.now());
    const abortWait = await ctx.turns.waitForPromiseWithDeadline(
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
    ctx.isClosingOrSealed() ||
    ctx.checkpoints.snapshot().state.lifecycle === 'exited' ||
    ctx.getStatus().value.state === 'running' ||
    ctx.turns.getGeneration() !== interruptGeneration ||
    settled.authorizedInputId !== inputId
  ) {
    return rejectedSuperseded();
  }
  return sendPrompt('interrupted_and_prompted');
}
