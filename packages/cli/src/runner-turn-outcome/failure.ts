import {
  classifyError,
  isFatalActorRequestError,
  type BoundaryClient,
  type ModelProvider,
  type ReadOnlyLocalStore,
} from '../../../runner/src/index.ts';
import {
  classifyRunnerFailureTag,
  computeFailureBackoffMs,
  isExecdDisconnectedReason,
  isFatalClient400Reason,
  isPermanentFailureReason,
  isProviderCircuitBreakerReason,
  isProviderHttpFailureReason,
  MAX_RETRY_AFTER_MS,
  PERMANENT_FAILURE_BACKOFF_MS,
  quarantineActor,
  type QuarantineActorResult,
  reportActorFailureVisibility,
} from '../runner-daemon-helpers.ts';
import { getFastFailoverHopsMap, type RunnerTurnState, type TurnFailureFlags } from './state.ts';

export function clampRetryAfterMs(raw: number | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(raw))
    : 0;
}

export function createGuardedModelProvider(opts: {
  actorId: string;
  effectiveProvider: ModelProvider | undefined;
  provider?: string;
  client: BoundaryClient;
  actorFailures: Map<string, number>;
  flags: TurnFailureFlags;
}): ModelProvider | undefined {
  const { actorId, effectiveProvider, client, actorFailures, flags } = opts;
  if (!effectiveProvider) return undefined;
  const resolvedProvider = opts.provider || (effectiveProvider.kind ? `api:${effectiveProvider.kind}` : undefined);
  // Preserve the concrete provider prototype so the controlled proxy can
  // still reach PiAiModelProvider.controlledEndpoint and KeyPoolModelProvider
  // slot metadata after adding failure settlement around generate().
  const guarded = Object.assign(
    Object.create(Object.getPrototypeOf(effectiveProvider)) as ModelProvider,
    effectiveProvider,
  ) as ModelProvider & { generate: NonNullable<ModelProvider['generate']> };
  guarded.generate = async (req, signal) => {
      try {
        return await effectiveProvider.generate(req, signal);
      } catch (err) {
        const errReason = err instanceof Error ? err.message : String(err);
        const classified = classifyError(err);
        // The API boundary settles these atomically. A transient quarantine here
        // would publish a spurious retry before the permanent hold.
        if (classified.status === 404 || classified.kind === 'auth') throw err;
        const isNonFatalKind =
          /\b(http\s*404|model_404|model_not_found)\b/i.test(errReason) ||
          classified.kind === 'context_length' ||
          classified.kind === 'throttle';
        if (
          !isNonFatalKind &&
          (isFatalActorRequestError(err) || isFatalClient400Reason(errReason))
        ) {
          flags.circuitBrokenDuringTurn = true;
          flags.quarantinedDuringTurn = true;
          const qRes = await quarantineActor(client, {
            actorId,
            reason: errReason,
            fatal: true,
            countTowardsGlobalCb: isProviderCircuitBreakerReason(errReason),
            ...(resolvedProvider ? { provider: resolvedProvider } : {}),
          });
          if (qRes?.providerCircuitOpen) flags.providerCircuitOpenDuringTurn = true;
        } else if (isProviderHttpFailureReason(errReason)) {
          flags.quarantinedDuringTurn = true;
          const retryHint = clampRetryAfterMs(classified.retryAfterMs);
          const nextBackoffMs = Math.max(computeFailureBackoffMs((actorFailures.get(actorId) ?? 0) + 1), retryHint);
          flags.quarantinedBackoffMs = nextBackoffMs;
          const qRes = await quarantineActor(client, {
            actorId,
            reason: errReason,
            fatal: false,
            backoffMs: nextBackoffMs,
            countTowardsGlobalCb: isProviderCircuitBreakerReason(errReason),
            ...(resolvedProvider ? { provider: resolvedProvider } : {}),
          });
          if (qRes?.providerCircuitOpen) flags.providerCircuitOpenDuringTurn = true;
        }
        throw err;
      }
    };
  return guarded;
}

export async function handleRunnerTurnFailure(opts: {
  client: BoundaryClient;
  store: ReadOnlyLocalStore;
  runnerId: string;
  emit: (ev: Record<string, unknown>) => void;
  state: RunnerTurnState;
  actorId: string;
  actorName?: string | null;
  actorKind?: string | null;
  parentId?: string | null;
  reason: string;
  failureDetail?: string;
  flags: TurnFailureFlags;
  isError: boolean;
  status: string;
  stepsCompleted: number;
  overrideBackoffMs?: number;
  provider?: string;
}): Promise<void> {
  const {
    client,
    store,
    runnerId,
    emit,
    state,
    actorId,
    actorName,
    actorKind,
    parentId,
    reason,
    flags,
    isError,
    status,
    stepsCompleted,
    overrideBackoffMs,
    provider,
  } = opts;
  const { actorCooldownUntil, actorFailures, actorErrorStatusVisible } = state;
  getFastFailoverHopsMap(state).delete(actorId);

  if (flags.circuitBrokenDuringTurn || isFatalClient400Reason(reason)) {
    const wasAlreadyHeld = (() => {
      try {
        return store?.actors?.get?.(actorId)?.status === 'held';
      } catch {
        return false;
      }
    })();
    let qRes: QuarantineActorResult | null = null;
    if (!flags.circuitBrokenDuringTurn) {
      qRes = await quarantineActor(client, {
        actorId,
        reason,
        fatal: true,
        countTowardsGlobalCb: isProviderCircuitBreakerReason(reason),
        ...(provider ? { provider } : {}),
      });
    }
    const tag = classifyRunnerFailureTag(reason, {
      circuitBroken: true,
      providerCircuitOpen: Boolean(flags.providerCircuitOpenDuringTurn || qRes?.providerCircuitOpen),
    });
    await reportActorFailureVisibility(client, {
      actorId,
      actorName,
      actorKind,
      parentId,
      store,
      reason: opts.failureDetail ? `${reason} — ${opts.failureDetail}` : reason,
      tag,
      held: true,
      wasAlreadyHeld: !flags.circuitBrokenDuringTurn && wasAlreadyHeld,
      provider,
    });
    actorErrorStatusVisible.add(actorId);
    actorFailures.delete(actorId);
    actorCooldownUntil.set(actorId, Date.now() + PERMANENT_FAILURE_BACKOFF_MS);
    emit({
      event: 'runner.turn',
      ts: Date.now(),
      runnerId,
      actorId,
      status: isError ? 'failed' : status,
      reason,
      circuitBroken: true,
      backoffMs: 0,
      stepsCompleted: isError ? 0 : stepsCompleted,
    });
    return;
  }

  const failures = (actorFailures.get(actorId) ?? 0) + 1;
  const permanent = isPermanentFailureReason(reason);
  if (permanent) {
    actorFailures.delete(actorId);
  } else {
    actorFailures.set(actorId, failures);
  }
  const hasOverrideBackoff =
    typeof overrideBackoffMs === 'number' && Number.isFinite(overrideBackoffMs) && overrideBackoffMs >= 0;
  const backoffMs = permanent
    ? PERMANENT_FAILURE_BACKOFF_MS
    : hasOverrideBackoff
      ? Math.min(MAX_RETRY_AFTER_MS, Math.floor(overrideBackoffMs))
      : computeFailureBackoffMs(failures);
  if (backoffMs > 0) {
    actorCooldownUntil.set(actorId, Date.now() + backoffMs);
  } else {
    actorCooldownUntil.delete(actorId);
  }

  let qRes: QuarantineActorResult | null = null;
  const needsQuarantineExtension =
    flags.quarantinedDuringTurn &&
    hasOverrideBackoff &&
    backoffMs > (flags.quarantinedBackoffMs ?? 0);
  if ((!flags.quarantinedDuringTurn || needsQuarantineExtension) && !permanent && backoffMs > 0) {
    qRes = await quarantineActor(client, {
      actorId,
      reason,
      fatal: false,
      backoffMs,
      countTowardsGlobalCb: needsQuarantineExtension ? false : isProviderCircuitBreakerReason(reason),
      ...(provider ? { provider } : {}),
    });
  }
  const providerCircuitOpen = Boolean(
    flags.providerCircuitOpenDuringTurn || qRes?.providerCircuitOpen,
  );
  const tag = classifyRunnerFailureTag(reason, { providerCircuitOpen });
  if (
    providerCircuitOpen ||
    tag === 'model_404' ||
    tag === 'circuit_open' ||
    permanent ||
    opts.failureDetail ||
    failures >= 2 ||
    isExecdDisconnectedReason(reason)
  ) {
    await reportActorFailureVisibility(client, {
      actorId,
      actorName,
      actorKind,
      parentId,
      store,
      reason: opts.failureDetail ? `${reason} — ${opts.failureDetail}` : reason,
      tag,
      failures,
      provider,
    });
    actorErrorStatusVisible.add(actorId);
  }

  if (isError) {
    emit({
      event: 'runner.turn_error',
      ts: Date.now(),
      runnerId,
      actorId,
      error: reason,
      reason,
      backoffMs,
      consecutiveFailures: failures,
    });
    return;
  }

  let deadLetteredSeqs: number[] = [];
  if (permanent && /^(actor_not_found|actor not found)\b/i.test(reason.trim())) {
    try {
      const poisoned = store.inbox.peek(actorId, 64);
      if (poisoned.length > 0) {
        const seqs = poisoned.map((item) => item.seq);
        await client.request({ op: 'inbox.drain', seqs });
        deadLetteredSeqs = seqs;
      }
    } catch {
      // Best-effort dead-letter drain; 300s cooldown still protects healthy actors
    }
  }

  emit({
    event: 'runner.turn',
    ts: Date.now(),
    runnerId,
    actorId,
    status,
    reason,
    backoffMs,
    consecutiveFailures: failures,
    ...(deadLetteredSeqs.length > 0 ? { deadLetteredSeqs } : {}),
    stepsCompleted,
  });
}
