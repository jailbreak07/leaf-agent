import { parseCliDispatchBlockCode } from '../../../node/src/index.ts';
import { isShutdownInterruption } from '../../../kernel/src/scheduler/turn-attempts/types.ts';
import { isIntentionalPreemptionInterruptReason } from '../../../runner/src/index.ts';
import {
  clearActorFailureStatusLine,
  isActorBudgetExceededReason,
  isSchedulerSkipReason,
  isRateLimitBackoffReason,
  isSlotAuthBackoffReason,
  MAX_RETRY_AFTER_MS,
} from '../runner-daemon-helpers.ts';
import { getBudgetBlockedMap, getFastFailoverHopsMap, type TurnFailureFlags, type TurnSummaryOptions } from './state.ts';
import { handleRunnerTurnFailure } from './failure.ts';
import { settleActorBudgetBlock, settleWorkspaceBudgetBlock } from './budget.ts';
import { createBackoffHandlers } from './backoff.ts';

const RUNNER_ERROR_STATUS_PREFIX_RE =
  /^\[(?:circuit_open|model_404|fatal_4xx|turn_failed(?:_exhausted)?|cooldown|at_capacity|retrying|budget_exceeded)\b/;

export async function settleRunnerTurnSummary(opts: TurnSummaryOptions): Promise<void> {
  const {
    summary,
    actorId,
    actorName,
    actorKind,
    parentId,
    client,
    store,
    runnerId,
    pollMs,
    busySkipCooldownMs,
    signalWakeup,
    state,
    flags,
    provider,
  } = opts;
  const emit = (event: Record<string, unknown>) => opts.emit(
    summary.failureDetail ? { ...event, failureDetail: summary.failureDetail } : event,
  );
  const emitTurnEvent = (fields: Record<string, unknown>, ts: number = Date.now()) => {
    emit({
      event: 'runner.turn',
      ts,
      runnerId,
      actorId,
      ...fields,
      stepsCompleted: summary.stepsCompleted,
    });
  };
  const markRetryExhaustedStatus = async (): Promise<void> => {
    const attempts = summary.retryAttempt ?? summary.retryMaxAttempts ?? 3;
    const cleanReason = (summary.reason ?? summary.status).replace(/\s+/g, ' ').trim().slice(0, 160);
    const detail = summary.failureDetail ? ` — ${summary.failureDetail}` : '';
    const exhaustedStatusLine = `[turn_failed_exhausted x${attempts}] ${cleanReason || 'turn retry exhausted'}${detail}`.slice(0, 200);
    await client.request({ op: 'actor.patch', actorId, patch: { statusLine: exhaustedStatusLine } }).catch(() => {});
    actorErrorStatusVisible.add(actorId);
  };
  const { actorCooldownUntil, actorFailures, actorErrorStatusVisible } = state;
  const actorFastFailoverHops = getFastFailoverHopsMap(state);
  const actorBudgetBlocked = getBudgetBlockedMap(state);
  const settlement = { opts, actorFastFailoverHops, actorBudgetBlocked, emitTurnEvent };

  const denial = summary.status === 'blocked' && parseCliDispatchBlockCode(summary.reason);
  if (denial) {
    actorFailures.delete(actorId);
    actorFastFailoverHops.delete(actorId);
    actorCooldownUntil.delete(actorId);
    actorBudgetBlocked.delete(actorId);
    await client.request({ op: 'actor.patch', actorId, patch: { statusLine: '[turn_failed] ' + denial } }).catch(() => {});
    actorErrorStatusVisible.add(actorId);
    emitTurnEvent({ status: 'blocked', reason: denial, backoffMs: 0 });
    return;
  }

  if (summary.workspaceBudgetBlocked) {
    return settleWorkspaceBudgetBlock(settlement);
  }

  if (summary.status === 'blocked' && isActorBudgetExceededReason(summary.reason)) {
    return settleActorBudgetBlock(settlement);
  }

  if (summary.reason && /^ENGINE_HALTED_FATAL\b/i.test(summary.reason.trim())) {
    actorFastFailoverHops.delete(actorId);
    const haltBackoffMs = Math.max(pollMs, 5_000);
    actorCooldownUntil.set(actorId, Date.now() + haltBackoffMs);
    emitTurnEvent({
      status: 'blocked',
      reason: summary.reason,
      backoffMs: haltBackoffMs,
    });
    return;
  }

  if (summary.apiConfigHeld || summary.cliAuthHeld) {
    // The kernel owns the hold and its single alert. Explicit resume should
    // work immediately on this daemon too.
    actorFailures.delete(actorId);
    actorFastFailoverHops.delete(actorId);
    actorCooldownUntil.delete(actorId);
    actorErrorStatusVisible.add(actorId);
    emitTurnEvent({ status: 'held', reason: summary.reason, ...(summary.cliAuthHeld ? { holdReason: summary.cliAuthHeld } : {}), backoffMs: 0, circuitBroken: true });
    return;
  }

  const backoff = createBackoffHandlers(settlement);
  if (isSlotAuthBackoffReason(summary.reason)) {
    return backoff.settleSlotAuth();
  }

  if (isRateLimitBackoffReason(summary.reason)) {
    return backoff.settleRateLimit();
  }

  if (
    summary.status === 'idle' ||
    summary.status === 'busy' ||
    isSchedulerSkipReason(summary.reason)
  ) {
    return backoff.settleSchedulerSkip();
  }

  if (summary.status === 'interrupted') {
    actorFailures.delete(actorId);
    actorFastFailoverHops.delete(actorId);
    let interruptBackoffMs = 0;
    if (isIntentionalPreemptionInterruptReason(summary.reason) || isShutdownInterruption(summary.reason)) {
      actorCooldownUntil.delete(actorId);
    } else if (
      typeof summary.retryAfterMs === 'number' &&
      Number.isFinite(summary.retryAfterMs) &&
      summary.retryAfterMs >= 0
    ) {
      interruptBackoffMs = Math.min(MAX_RETRY_AFTER_MS, Math.floor(summary.retryAfterMs));
      if (interruptBackoffMs > 0) {
        await backoff.applyCooldownAndQuarantine(interruptBackoffMs, summary.reason ?? 'interrupted', true);
      } else {
        actorCooldownUntil.delete(actorId);
      }
    } else if (summary.retryExhausted) {
      actorCooldownUntil.delete(actorId);
      await markRetryExhaustedStatus();
    } else {
      actorCooldownUntil.set(actorId, Date.now() + busySkipCooldownMs);
    }
    signalWakeup();
    emitTurnEvent({
      status: 'interrupted',
      ...(summary.reason ? { reason: summary.reason } : {}),
      backoffMs: interruptBackoffMs,
      ...(summary.retryAttempt !== undefined ? { retryAttempt: summary.retryAttempt } : {}),
      ...(summary.retryMaxAttempts !== undefined ? { retryMaxAttempts: summary.retryMaxAttempts } : {}),
      ...(summary.retryExhausted ? { retryExhausted: true } : {}),
    });
    return;
  }

  if (summary.status === 'completed') {
    actorFailures.delete(actorId);
    actorFastFailoverHops.delete(actorId);
    actorBudgetBlocked.delete(actorId);
    actorCooldownUntil.delete(actorId);
    const hadInMemoryErrorStatus = actorErrorStatusVisible.has(actorId);
    let persistedStatusLine: string | null | undefined;
    try {
      persistedStatusLine = store?.actors?.get?.(actorId)?.statusLine;
    } catch {
      persistedStatusLine = undefined;
    }
    const hasPersistedErrorStatus =
      typeof persistedStatusLine === 'string' && RUNNER_ERROR_STATUS_PREFIX_RE.test(persistedStatusLine);
    if (hasPersistedErrorStatus) {
      await clearActorFailureStatusLine(client, actorId, persistedStatusLine);
      actorErrorStatusVisible.delete(actorId);
    } else if (hadInMemoryErrorStatus) {
      if (persistedStatusLine === undefined) {
        await clearActorFailureStatusLine(client, actorId, '[turn_failed]');
      }
      actorErrorStatusVisible.delete(actorId);
    }
    signalWakeup();
    emitTurnEvent({
      status: summary.status,
      ...(summary.reason ? { reason: summary.reason } : {}),
      backoffMs: 0,
    });
    return;
  }

  if (summary.retryExhausted) {
    actorFailures.delete(actorId);
    actorFastFailoverHops.delete(actorId);
    actorCooldownUntil.delete(actorId);
    await markRetryExhaustedStatus();
    signalWakeup();
    emitTurnEvent({
      status: summary.status,
      ...(summary.reason ? { reason: summary.reason } : {}),
      backoffMs: 0,
      retryExhausted: true,
      ...(summary.retryAttempt !== undefined ? { retryAttempt: summary.retryAttempt } : {}),
      ...(summary.retryMaxAttempts !== undefined ? { retryMaxAttempts: summary.retryMaxAttempts } : {}),
    });
    return;
  }

  const effectiveFlags: TurnFailureFlags = summary.quarantinedAtCommit
    ? {
        ...flags,
        quarantinedDuringTurn: true,
        quarantinedBackoffMs: Math.max(
          flags.quarantinedBackoffMs ?? 0,
          summary.quarantinedBackoffMs ?? 0,
        ),
        providerCircuitOpenDuringTurn: Boolean(
          flags.providerCircuitOpenDuringTurn || summary.providerCircuitOpenAtCommit,
        ),
      }
    : flags;

  await handleRunnerTurnFailure({
    client,
    store,
    runnerId,
    emit,
    state,
    actorId,
    actorName,
    actorKind,
    parentId,
    reason: summary.reason || summary.status,
    failureDetail: summary.failureDetail,
    flags: effectiveFlags,
    isError: false,
    status: summary.status,
    stepsCompleted: summary.stepsCompleted,
    ...(typeof summary.retryAfterMs === 'number' && Number.isFinite(summary.retryAfterMs) && summary.retryAfterMs >= 0
      ? { overrideBackoffMs: summary.retryAfterMs }
      : {}),
    ...(provider ? { provider } : {}),
  });
}
