// Authoritative turn retryability, per-seq circuit-breaker partition, login/billing holds,
// mixed-batch partial drain, escalation alerts, and turnAttemptSettlement computation.

import { isBillingFailure } from '../../../harness/src/index.ts';
import type {
  BoundaryQuarantineInput,
  InboxPostInput,
  TurnAttemptSettlementInput,
} from '../../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/index.ts';
import { groupOwnerThreads } from '../boundary-client.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import {
  DELIVERY_HINT_INBOX_KIND,
  buildRetryExhaustedAlert,
  isIntentionalPreemptionInterruptReason,
  isRetryableNon429Failure,
  isRetryExhaustedAlertBatch,
  isTerminalCliFailureReason,
  isUserStopInterruptReason,
  partitionSeqsByRetryDecision,
  resolveEscalationTargetActorId,
  type PerSeqRetryPartition,
  type TurnRetryPolicy,
  type TurnRetryRecord,
} from '../turn-retry-policy.ts';
import { TERMINAL_ACTOR_STATUSES } from './spend-fallback.ts';

function buildLoginHold(actorId: string, cli: string, reason: string) {
  const holdReason = `auth_required:${cli}`;
  const alert: InboxPostInput = {
    targetActorId: 'user', senderId: 'system', kind: 'alert', readUrgency: 'now',
    dedupKey: `runner_auth_hold:${actorId}:${cli}`,
    payload: {
      event: 'runner.actor.auth_held', priority: 'high', severity: 'critical',
      actorId, actorKind: 'root', held: true, tag: 'auth_required', holdReason, cli, reason,
      text: `【登录状态已过期，任务已暂停】当前使用的 ${cli} 登录凭证已失效，请在「设置 → 模型与凭据」重新完成登录，恢复后即可继续对话。`,
    },
  };
  return { quarantine: { reason: holdReason, fatal: true, countTowardsGlobalCb: false }, alert };
}

function buildBillingHold(
  store: ReadOnlyLocalStore,
  actor: Pick<ActorRecord, 'id' | 'parentId' | 'kind'>,
  cli: string,
  reason: string,
) {
  const holdReason = `billing_required:${cli}`;
  const targetActorId = resolveEscalationTargetActorId(store, actor as ActorRecord);
  const text = `当前使用的 ${cli} 账户余额或账单额度不足（HTTP 402），任务已暂停以避免继续消耗重试次数。请补充余额或调整账单配置，然后在设置中恢复运行即可继续。`;
  const alert: InboxPostInput = {
    targetActorId,
    senderId: 'system',
    kind: 'alert',
    readUrgency: 'now',
    dedupKey: `runner_billing_hold:${actor.id}:${cli}`,
    payload: {
      event: 'runner.actor.billing_held',
      priority: 'high',
      severity: 'critical',
      actorId: actor.id,
      actorKind: actor.kind,
      held: true,
      tag: 'billing_required',
      holdReason,
      cli,
      reason: reason.slice(0, 320),
      text,
    },
  };
  return { quarantine: { reason: holdReason, fatal: true, countTowardsGlobalCb: false }, alert };
}

export interface TurnRetryAndDrainDispositionInput {
  readonly store: ReadOnlyLocalStore;
  readonly actor: ActorRecord;
  readonly peekedInbox: readonly InboxRecord[];
  readonly pendingDrainSeqs: readonly number[];
  readonly retryPolicy: TurnRetryPolicy;
  readonly priorRetry?: TurnRetryRecord | null;
  readonly currentAttempt: number;
  readonly seqPriorAttempts?: Readonly<Record<string, number>>;
  readonly recoverySource: 'harness_turn' | 'runner_loop';
  readonly isHandshake?: boolean;
  readonly toolCallDuringHandshake?: boolean;
  readonly accountFatal?: unknown;
  readonly isQuotaOrRateLimit: boolean;
  readonly isSlotAuthExpired?: boolean;
  /** Only set for CLI login failures before any tool execution or delivery. */
  readonly loginRequiredCli?: string;
  readonly apiRejection?: 'auth_error' | 'model_access_denied' | 'model_404' | 'ssrf_blocked' | 'invalid_provider_url';
  /** CLI family used to build an actionable billing hold. */
  readonly billingCli?: string;
  /** True only when a healthy failover slot exists in a runtime pool (safe to release without burning turn retries). */
  readonly hasAuthFailoverSlot?: boolean;
  readonly isFailoverAtCapacity?: boolean;
  readonly effectiveInterrupted: boolean;
  readonly interruptReason?: string | null;
  /**
   * True ONLY when an intentional preemption (`user_input_interrupt` / `inbox_interrupt`) has
   * positive ingest proof (`persistedSessionId !== null` + substantive post-turn-start output),
   * allowing the already-ingested batch to be drained and persisted instead of re-injected.
   */
  readonly confirmedIngestedPreempt?: boolean;
  readonly aborted?: boolean;
  readonly effectiveTimedOut: boolean;
  readonly exitCode: number | null;
  readonly turnSucceeded: boolean;
  readonly reason?: string | null;
  readonly fallbackReason?: string;
  readonly detail?: string | null;
  readonly recoveryReason?: string;
  readonly alertDetail?: string | null;
  readonly errorCode?: string | null;
  readonly hadProgress: boolean;
  readonly observedProgressSteps?: number;
  readonly isNonRetryableStop?: boolean;
  readonly isEngineHaltedInterrupt?: boolean;
  readonly nonRetryableConfigError?: boolean;
  readonly structuredFailure?: {
    readonly kind?: string;
    readonly code?: string;
    readonly message?: string;
    readonly httpStatus?: number;
    readonly nonRetryable?: boolean;
    readonly invalidRequest?: boolean;
    readonly configRefused?: boolean;
  } | null;
  readonly nowMs?: number;
}

export interface TurnRetryAndDrainDisposition {
  readonly liveActorStatus: string;
  readonly isLiveHeld: boolean;
  readonly isLiveTerminal: boolean;
  readonly isCleanSuccess: boolean;
  readonly retryableFailure: boolean;
  readonly retryPartition: PerSeqRetryPartition | null;
  readonly retryExhausted: boolean;
  readonly exhaustedSeqs: number[];
  readonly willRetry: boolean;
  readonly retryCircuitBreakerTripped: boolean;
  readonly retryAfterMs?: number;
  readonly turnRetryMeta?: TurnRetryRecord;
  /** Harness callers receive a single escalation. API turns may fail multiple Owner threads. */
  readonly retryExhaustedAlert?: InboxPostInput;
  readonly retryExhaustedAlerts: InboxPostInput[];
  readonly apiHold?: BoundaryQuarantineInput;
  readonly loginHold?: { quarantine: BoundaryQuarantineInput; alert: InboxPostInput };
  readonly billingHold?: { quarantine: BoundaryQuarantineInput; alert: InboxPostInput };
  readonly preserveInbox: boolean;
  readonly effectiveDrainInboxSeqs: number[] | undefined;
  readonly turnAttemptSettlement: TurnAttemptSettlementInput;
}

/**
 * Single authoritative calculation of turn retryability, per-seq circuit-breaker partition,
 * mixed-batch partial drain (`exhaustedSeqs` only while retrying remaining seqs), retry-exhausted
 * escalation alert, and `turnAttemptSettlement` shared across API and Harness.
 */
export function computeTurnRetryAndDrainDisposition(
  input: TurnRetryAndDrainDispositionInput,
): TurnRetryAndDrainDisposition {
  const isHandshake = Boolean(input.isHandshake);
  const toolCallDuringHandshake = Boolean(input.toolCallDuringHandshake);
  const isSlotAuthExpired = Boolean(input.isSlotAuthExpired);
  const isSlotAuthFailover = isSlotAuthExpired && Boolean(input.hasAuthFailoverSlot);
  const isFailoverAtCapacity = Boolean(input.isFailoverAtCapacity);
  const liveActor = input.store.actors.get(input.actor.id);
  const liveActorStatus = liveActor ? liveActor.status : 'killed';
  const isLiveHeld = liveActorStatus === 'held';
  const isLiveTerminal = TERMINAL_ACTOR_STATUSES.has(liveActorStatus);
  // A rejected API route cannot be repaired by a CLI login or retry.
  // Settle each owner thread exactly once. Keep a worker's assignment for
  // its parent to resume after the provider configuration has been repaired.
  if (input.apiRejection && !isLiveHeld && !isLiveTerminal) {
    const { actor, pendingDrainSeqs, apiRejection: code } = input;
    const drain = actor.kind === 'root' || isHandshake;
    const reason = code === 'ssrf_blocked' || code === 'invalid_provider_url'
      ? `Base URL 无效（${code === 'ssrf_blocked' ? 'SSRF protection blocked' : 'Invalid provider URL'} HTTP 400），请检查服务商地址配置`
      : code === 'model_404'
      ? '模型或聊天接口未找到（404），请检查设置中的 API 地址和模型名称'
      : code === 'model_access_denied'
        ? '当前密钥无权调用所选模型（403），请切换其他可用模型或检查服务商后台的模型权限'
        : 'API 认证失败（401），请检查设置中的密钥是否正确或已过期';
    const text = drain
      ? `${reason}。已停止重试，修正后请重新发送消息。`
      : `${actor.name || actor.id} 已暂停。${reason}。修正后请恢复该任务，无需重发。`;
    const targetActorId = resolveEscalationTargetActorId(input.store, actor);
    const failed = input.peekedInbox.filter(row => pendingDrainSeqs.includes(row.seq));
    const threads = groupOwnerThreads(drain ? failed : []);
    if (!threads.size) threads.set(null, failed);
    const alerts = isHandshake ? [] : Array.from(threads, ([issueId, rows]): InboxPostInput => {
      const seqs = rows.map(row => row.seq);
      return {
        targetActorId, senderId: actor.id, kind: 'alert', readUrgency: 'now',
        dedupKey: `api-config:${actor.id}:${code}:${seqs.slice(0, 32).join(',')}:${issueId ?? 'main'}`,
        ...(issueId ? { refId: issueId } : {}),
        payload: {
          event: drain ? 'turn.retry_exhausted' : 'runner.actor.fatal_held', priority: 'high',
          actorId: actor.id, actorKind: actor.kind, tag: code, reason, text,
          ...(drain ? { inboxSeqs: seqs, attempts: input.currentAttempt, maxAttempts: input.retryPolicy.maxAttempts }
            : { held: true, severity: 'critical' }),
          ...(issueId ? { issueId } : {}),
        },
      };
    });
    return {
      liveActorStatus, isLiveHeld, isLiveTerminal, isCleanSuccess: false, retryableFailure: false,
      retryPartition: null, retryExhausted: drain, exhaustedSeqs: drain ? [...pendingDrainSeqs] : [],
      willRetry: false, retryCircuitBreakerTripped: false, retryExhaustedAlerts: alerts,
      preserveInbox: !drain,
      ...(drain ? { effectiveDrainInboxSeqs: [...pendingDrainSeqs] }
        : { effectiveDrainInboxSeqs: undefined, apiHold: { fatal: true, reason, countTowardsGlobalCb: false } }),
      turnAttemptSettlement: { status: drain ? 'exhausted' : 'failed', failureReason: code },
    };
  }
  const billingFailure =
    !isHandshake &&
    !input.accountFatal &&
    !input.effectiveInterrupted &&
    !input.isQuotaOrRateLimit &&
    (input.reason?.startsWith('billing_required:') || isBillingFailure(input.structuredFailure) ||
      isBillingFailure(input.detail) ||
      isBillingFailure(input.reason) ||
      isBillingFailure(input.fallbackReason));

  const retryableFailure = billingFailure || toolCallDuringHandshake || isFailoverAtCapacity
    ? false
    : isRetryableNon429Failure({
        accountFatal: input.accountFatal ?? null,
        isQuotaOrRateLimit: input.isQuotaOrRateLimit,
        isSlotAuthExpired,
        hasAuthFailoverSlot: input.hasAuthFailoverSlot,
        toolCallDuringHandshake,
        effectiveInterrupted: input.effectiveInterrupted,
        interruptReason: input.interruptReason,
        reason: input.reason,
        effectiveTimedOut: input.effectiveTimedOut,
        exitCode: input.exitCode,
        actorStatus: liveActorStatus,
        nonRetryableConfigError: input.nonRetryableConfigError,
        structuredFailure: input.structuredFailure,
      });

  const effectiveReason = input.reason ?? input.fallbackReason ?? '';
  // Keep the turn-level failure code stable. Kernel acquire rebuilds retry
  // prompts from the per-inbox failure reason, not the assistant audit record.
  const recoveryReason = input.recoveryReason ?? effectiveReason;
  // Release the original batch and suspend the root in the SAME commit. No retry
  // timer or new inbox row: only resuming the actor can make this batch runnable.
  const cli = input.loginRequiredCli;
  const loginHold = cli && !isHandshake && !isSlotAuthFailover && !isLiveHeld && !isLiveTerminal &&
    input.actor.kind === 'root' && input.actor.id !== RELEASE_CANARY_ACTOR_ID &&
    groupOwnerThreads(input.peekedInbox.filter(m => input.pendingDrainSeqs.includes(m.seq))).size > 0
    ? buildLoginHold(input.actor.id, cli, effectiveReason)
    : undefined;
  const billingHold = !loginHold && billingFailure && !isSlotAuthFailover && !isFailoverAtCapacity &&
    !isLiveHeld && !isLiveTerminal && input.pendingDrainSeqs.length > 0
    ? buildBillingHold(
        input.store,
        input.actor,
        input.billingCli?.trim() || input.loginRequiredCli?.trim() || input.actor.model?.trim()?.split('/')[0] || '当前模型',
        effectiveReason || input.detail || 'billing_required',
      )
    : undefined;
  // Record terminal CLI failures with the same durable per-message disposition and escalation as exhaustion.
  const terminalCliFailure = !loginHold && !billingHold && !isSlotAuthFailover && !input.turnSucceeded && !input.effectiveInterrupted &&
    !input.accountFatal && !input.isQuotaOrRateLimit && !isFailoverAtCapacity &&
    (isSlotAuthExpired || isTerminalCliFailureReason(effectiveReason));
  const retryPolicy = terminalCliFailure ? { ...input.retryPolicy, maxAttempts: 1 } : input.retryPolicy;
  const retryPartition = retryableFailure || terminalCliFailure
    ? partitionSeqsByRetryDecision({
        pendingSeqs: input.pendingDrainSeqs,
        seqPriorAttempts: input.seqPriorAttempts,
        fallbackCurrentAttempt: input.currentAttempt,
        retryPolicy,
        priorRetry: input.priorRetry ?? null,
        reason: recoveryReason,
        detail: input.detail ?? effectiveReason,
        errorCode: input.errorCode,
        interrupted: input.effectiveInterrupted,
        timedOut: input.effectiveTimedOut,
        hadProgress: input.hadProgress,
      })
    : null;

  const retryExhausted = Boolean(retryPartition?.allExhausted);
  const exhaustedSeqs = retryPartition?.exhaustedSeqs ?? [];
  const willRetry = Boolean(retryPartition?.willRetryAny);
  const retryCircuitBreakerTripped = Boolean(retryPartition?.circuitBreakerTripped);
  const retryAfterMs = willRetry ? retryPartition?.retryAfterMs : undefined;

  const turnRetryMeta: TurnRetryRecord | undefined =
    retryPartition
      ? {
          attempt: input.currentAttempt,
          maxAttempts: retryPolicy.maxAttempts,
          inboxSeqs: [...input.pendingDrainSeqs],
          seqAttempts: retryPartition.seqAttempts,
          reason: recoveryReason.slice(0, 240),
          interrupted: input.effectiveInterrupted,
          exhausted: retryExhausted,
          ...(retryAfterMs !== undefined ? { backoffMs: retryAfterMs } : {}),
          recoverySource: input.recoverySource,
          errorSignature: retryPartition.errorSignature,
          consecutiveSameErrorCount: retryPartition.consecutiveSameErrorCount,
          hadProgress: retryPartition.hadProgress,
          nonTransient: !retryPartition.isTransient,
          ...(retryCircuitBreakerTripped ? { circuitBreakerTripped: true } : {}),
          ts: input.nowMs ?? Date.now(),
        }
      : undefined;

  const exhaustedSet = new Set(exhaustedSeqs);
  const exhaustedInbox = input.peekedInbox.filter((i) => exhaustedSet.has(i.seq));
  // Never echo an internal correction as the Owner's unfinished question.
  const alertInbox = (exhaustedInbox.length > 0 ? exhaustedInbox : input.peekedInbox)
    .filter(row => row.kind !== DELIVERY_HINT_INBOX_KIND || row.senderId !== 'system');
  const retryExhaustedAlerts: InboxPostInput[] = [];
  if (exhaustedSeqs.length > 0 && alertInbox.length > 0 && !isHandshake && input.actor.id !== RELEASE_CANARY_ACTOR_ID && !isRetryExhaustedAlertBatch(alertInbox)) {
    const threads = groupOwnerThreads(input.recoverySource === 'runner_loop' && input.actor.kind === 'root' ? alertInbox : []);
    if (!threads.size) threads.set(null, [...alertInbox]);
    const targetActorId = resolveEscalationTargetActorId(input.store, input.actor);
    for (const [issueId, peekedInbox] of threads) {
      retryExhaustedAlerts.push(buildRetryExhaustedAlert({
        actor: input.actor,
        targetActorId,
        reason: effectiveReason,
        detail: input.alertDetail !== undefined ? input.alertDetail : input.detail,
        attempts: retryPartition?.maxExhaustedAttempt ?? input.currentAttempt,
        maxAttempts: retryPolicy.maxAttempts,
        peekedInbox, issueId,
        ...(retryCircuitBreakerTripped && retryPartition
          ? { circuitBreakerTripped: true, consecutiveSameErrorCount: retryPartition.consecutiveSameErrorCount, errorSignature: retryPartition.errorSignature }
          : {}),
        ...(input.nowMs !== undefined ? { ts: input.nowMs } : {}),
      }));
    }
  }

  const isCleanSuccess =
    input.turnSucceeded && !toolCallDuringHandshake && !input.isQuotaOrRateLimit &&
    !isSlotAuthExpired && !isFailoverAtCapacity && !retryableFailure;
  const isUserStopInterrupt = Boolean(
    input.effectiveInterrupted && isUserStopInterruptReason(input.interruptReason ?? input.reason),
  );
  const preserveInbox = !isHandshake && Boolean(
    (input.effectiveInterrupted &&
      isIntentionalPreemptionInterruptReason(input.interruptReason ?? input.reason) &&
      !input.confirmedIngestedPreempt) ||
    loginHold || billingHold || input.accountFatal || input.isQuotaOrRateLimit || isSlotAuthFailover || isFailoverAtCapacity ||
      input.isEngineHaltedInterrupt || willRetry || (!isCleanSuccess && isLiveHeld) ||
      isLiveTerminal || (input.isNonRetryableStop && !isUserStopInterrupt),
  );
  const rawDrainSeqs = toolCallDuringHandshake
    ? input.pendingDrainSeqs
    : retryableFailure && exhaustedSeqs.length > 0 && willRetry
      ? exhaustedSeqs
      : preserveInbox
        ? []
        : input.pendingDrainSeqs;
  const effectiveDrainInboxSeqs = rawDrainSeqs.length > 0 ? [...rawDrainSeqs] : undefined;

  const turnAttemptSettlement: TurnAttemptSettlementInput = toolCallDuringHandshake
    ? { status: 'failed', hadProgress: false, stepsCompleted: 0, failureReason: 'tool_call_during_handshake' }
    : retryPartition
      ? {
          status: retryExhausted ? 'exhausted' : input.effectiveInterrupted ? 'interrupted' : 'failed',
          perSeqStatus: retryPartition.perSeqStatus,
          perSeqErrorMeta: retryPartition.perSeqErrorMeta,
          hadProgress: retryPartition.hadProgress,
          ...(input.observedProgressSteps !== undefined ? { stepsCompleted: input.observedProgressSteps } : {}),
          failureReason: effectiveReason.slice(0, 240),
          errorSignature: retryPartition.errorSignature,
          consecutiveSameErrorCount: retryPartition.consecutiveSameErrorCount,
          recoverySource: input.recoverySource,
        }
      : loginHold || billingHold || input.accountFatal || input.isQuotaOrRateLimit || isSlotAuthFailover || isFailoverAtCapacity ||
          input.effectiveInterrupted || (!isCleanSuccess && isLiveHeld)
        ? { status: 'released', hadProgress: input.hadProgress, stepsCompleted: 0, ...(input.reason ? { failureReason: input.reason.slice(0, 240) } : {}) }
        : input.turnSucceeded
          ? { status: 'completed', hadProgress: true, stepsCompleted: Math.max(1, input.observedProgressSteps ?? 0) }
          : { status: 'failed', hadProgress: input.hadProgress, stepsCompleted: input.observedProgressSteps ?? 0, ...(input.reason ? { failureReason: input.reason.slice(0, 240) } : {}) };

  return {
    liveActorStatus, isLiveHeld, isLiveTerminal, isCleanSuccess, retryableFailure,
    retryPartition, retryExhausted, exhaustedSeqs, willRetry, retryCircuitBreakerTripped,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(turnRetryMeta ? { turnRetryMeta } : {}),
    retryExhaustedAlerts,
    ...(retryExhaustedAlerts.length === 1 ? { retryExhaustedAlert: retryExhaustedAlerts[0] } : {}),
    ...(loginHold ? { loginHold } : {}),
    ...(billingHold ? { billingHold } : {}),
    preserveInbox, effectiveDrainInboxSeqs, turnAttemptSettlement,
  };
}
