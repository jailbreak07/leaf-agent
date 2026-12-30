// Post-turn runtime health settlement across fatal 403 halts, billing exhaustion,
// 429 cooldown/spin-guard alerts, auth expiry, and model-unavailable failures.

import { isBillingFailure } from '../../../harness/src/index.ts';
import type { InboxPostInput } from '../../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/index.ts';
import type { BoundaryClient } from '../boundary-client.ts';
import type { StructuredTurnFailure } from '../harness-native-registry.ts';
import type {
  DelegateAccountFatalInfo,
  DelegateExecutor,
  EngineHaltAlertEvent,
} from '../harness-turn-helpers.ts';
import { buildFatalHaltAlerts, type LocalRuntimeConfig } from '../local-runtime-env.ts';
import { classifySlotFailure, type ClassifiedSlotFailure } from '../provider-error-classifier.ts';
import { recordAllCooldownSpinAndMaybeBuildAlert } from '../rate-limit-spin-guard.ts';
import type { RuntimeLease, RuntimeLeaseSettlement } from '../runtime-registry.ts';
import type { ActorRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import {
  buildRuntimeAuthRequiredAlert,
  settleModelUnavailableLease,
  settleSlotAuthExpiredLease,
  SINGLE_RUNTIME_AUTH_RETRY_AFTER_MS,
} from './auth-lease-settlement.ts';

export async function settleHarnessTurnHealth(opts: {
  accountFatal: (DelegateAccountFatalInfo & { reason: string }) | null;
  isQuotaOrRateLimit: boolean;
  isBillingFailure?: boolean;
  isFailoverAllCooldown?: boolean;
  isFailoverAllModelUnavailable?: boolean;
  modelUnavailable?: StructuredTurnFailure | null;
  slotAuthExpired?: ClassifiedSlotFailure | null;
  rawCli?: string;
  modelFamily?: string | null;
  resolvedModel?: string | null;
  turnIssueId?: string | null;
  isHandshake?: boolean;
  failoverAlerts?: readonly InboxPostInput[];
  failoverRetryAfterMs?: number;
  failoverAuthHasHealthySlot?: boolean;
  runtimeLease: RuntimeLease | null;
  localRuntime: LocalRuntimeConfig | null;
  store?: ReadOnlyLocalStore;
  client: BoundaryClient;
  actor: ActorRecord;
  engine: string;
  replyText: string;
  diagText?: string;
  stderr: string;
  structuredFailure?: StructuredTurnFailure | null;
  env: NodeJS.ProcessEnv;
  onEngineHaltAlert?: (alert: EngineHaltAlertEvent) => void;
  delegateExec: DelegateExecutor | null;
  fallbackRetryAfterMs?: number;
  nowMs?: number;
}): Promise<{
  outboundInbox: InboxPostInput[];
  turnRetryAfterMs?: number;
  hasHealthyAuthFailoverSlot?: boolean;
  rollbackRateLimitSpinAlert?: () => void;
}> {
  const {
    accountFatal, isQuotaOrRateLimit, isBillingFailure: billingFailure, isFailoverAllCooldown, isFailoverAllModelUnavailable, modelUnavailable,
    slotAuthExpired, rawCli, modelFamily, resolvedModel,
    turnIssueId, isHandshake, failoverAlerts, failoverRetryAfterMs, failoverAuthHasHealthySlot, runtimeLease, localRuntime,
    store, client, actor, engine, replyText, diagText, stderr, structuredFailure, env, onEngineHaltAlert, delegateExec, fallbackRetryAfterMs, nowMs,
  } = opts;
  const outboundInbox: InboxPostInput[] = [...(failoverAlerts ?? [])];
  let turnRetryAfterMs: number | undefined;
  let hasHealthyAuthFailoverSlot = false;
  let rollbackRateLimitSpinAlert: (() => void) | undefined;

  const effectiveBillingFailure = Boolean(
    billingFailure || isBillingFailure(structuredFailure) || isBillingFailure(`${replyText}\n${diagText ?? ''}\n${stderr}`),
  );

  if (accountFatal) {
    const maybeKillActor =
      delegateExec && 'killActor' in delegateExec && typeof (delegateExec as { killActor?: unknown }).killActor === 'function'
        ? ((delegateExec as unknown as { killActor: (actorId: string, reason?: string) => Promise<unknown> }).killActor.bind(
            delegateExec,
          ))
        : null;
    const cancelSiblings =
      maybeKillActor || delegateExec?.cancelDelegate
        ? async (sibs: string[]) => {
            const reason = `engine_halted_fatal:${engine}`;
            await Promise.allSettled(
              sibs.map((s) => (maybeKillActor ? maybeKillActor(s, reason) : delegateExec!.cancelDelegate!(s, reason))),
            );
          }
        : undefined;
    if (runtimeLease && !runtimeLease.settled) {
      const fatalRes = runtimeLease.settle({
        kind: 'account_fatal_403',
        reason: accountFatal.reason,
        errorCode: accountFatal.errorCode,
      }) as Extract<RuntimeLeaseSettlement, { kind: 'account_fatal_403' }>;
      if (fatalRes.shouldHaltEngine) {
        outboundInbox.push(
          ...(await buildFatalHaltAlerts({
            client, actor, engine, accountFatal, onEngineHaltAlert, cancelSiblings,
          })),
        );
      } else {
        const alertTargets = new Set<string>(['user', ...(actor.parentId ? [actor.parentId] : [])]);
        const errCode = accountFatal.errorCode ?? 'ACCOUNT_FATAL_403';
        for (const targetActorId of alertTargets) {
          const isUserTarget = targetActorId === 'user' || targetActorId === 'owner';
          outboundInbox.push({
            targetActorId,
            senderId: actor.id,
            kind: 'engine_halt_alert',
            readUrgency: 'now',
            payload: {
              priority: 'high',
              event: 'runner.runtime.halted_fatal',
              engine,
              runtimeId: runtimeLease.runtime.id,
              remainingNonHalted: fatalRes.remainingNonHalted,
              actorId: actor.id,
              parentId: actor.parentId,
              reason: accountFatal.reason,
              errorCode: errCode,
              trippedAt: nowMs ?? Date.now(),
              text: isUserTarget
                ? `有一个模型运行账号触发了权限异常，系统已自动将其停用并隔离，目前还有 ${fatalRes.remainingNonHalted} 个可用账号会自动接管，暂时无需你手动处理；方便时请检查失效账号的状态。`
                : `CRITICAL: Runtime ${runtimeLease.runtime.id} (${engine}) halted_fatal (${errCode}); ${fatalRes.remainingNonHalted} runtime(s) remain operational: ${accountFatal.reason}`,
            },
          });
        }
      }
    } else {
      outboundInbox.push(
        ...(await buildFatalHaltAlerts({
          client, actor, engine, accountFatal, onEngineHaltAlert, cancelSiblings,
        })),
      );
    }
  } else if (effectiveBillingFailure) {
    // Billing exhaustion is a terminal account condition for this turn. Release
    // the runtime capacity without marking it healthy or adding a rate-limit
    // cooldown. The boundary settlement will atomically hold the actor.
    if (runtimeLease && !runtimeLease.settled) {
      runtimeLease.settle({ kind: 'neutral', ...(nowMs !== undefined ? { nowMs } : {}) });
    }
  } else if (isQuotaOrRateLimit) {
    const rateLimitText = diagText && diagText !== replyText ? `${replyText}\n${diagText}` : replyText;
    const classified = classifySlotFailure({
      text: rateLimitText,
      stderr,
      ...(structuredFailure?.httpStatus !== undefined ? { httpStatus: structuredFailure.httpStatus } : {}),
      ...(structuredFailure?.code ? { errorCode: structuredFailure.code } : {}),
      rules: localRuntime?.errorRules,
      env,
    });
    const effectiveRetryAfterMs =
      classified.retryAfterMs !== null && classified.retryAfterMs !== undefined
        ? classified.retryAfterMs
        : structuredFailure?.retryAfterMs !== undefined
          ? structuredFailure.retryAfterMs
          : structuredFailure?.resetsAtMs !== undefined
            ? Math.max(0, structuredFailure.resetsAtMs - (nowMs ?? Date.now()))
            : undefined;
    let allSlotsRateLimited = Boolean(isFailoverAllCooldown);
    if (runtimeLease && !runtimeLease.settled) {
      const rl = runtimeLease.settle({
        kind: 'rate_limit_429',
        retryAfterMs: effectiveRetryAfterMs,
        reason: replyText.slice(0, 200),
      }) as Extract<RuntimeLeaseSettlement, { kind: 'rate_limit_429' }>;
      turnRetryAfterMs = rl.retryAfterMs;
      allSlotsRateLimited = !rl.hasHealthyCoDuty && !rl.emergencyStandbyEligible;
    } else if (
      typeof failoverRetryAfterMs === 'number' &&
      Number.isFinite(failoverRetryAfterMs) &&
      failoverRetryAfterMs > 0
    ) {
      turnRetryAfterMs = failoverRetryAfterMs;
      allSlotsRateLimited = true;
    } else {
      if (
        typeof effectiveRetryAfterMs === 'number' &&
        Number.isFinite(effectiveRetryAfterMs) &&
        effectiveRetryAfterMs > 0
      ) {
        turnRetryAfterMs = effectiveRetryAfterMs;
      }
      if (!runtimeLease) {
        allSlotsRateLimited = true;
        if (turnRetryAfterMs === undefined && typeof fallbackRetryAfterMs === 'number' && fallbackRetryAfterMs > 0) {
          turnRetryAfterMs = Math.max(1_000, Math.floor(fallbackRetryAfterMs));
        }
      }
    }
    if (allSlotsRateLimited && turnRetryAfterMs === undefined && typeof fallbackRetryAfterMs === 'number' && fallbackRetryAfterMs > 0) {
      turnRetryAfterMs = Math.max(1_000, Math.floor(fallbackRetryAfterMs));
    }
    if (allSlotsRateLimited && store) {
      const spinRes = recordAllCooldownSpinAndMaybeBuildAlert({
        store,
        actor,
        engine,
        rawCli: rawCli || runtimeLease?.runtime.agentType || engine,
        modelFamily: modelFamily ?? runtimeLease?.modelFamily,
        resolvedModel,
        retryAfterMs: turnRetryAfterMs,
        issueId: turnIssueId,
        isHandshake,
        nowMs,
        env,
      });
      if (spinRes.alert) {
        outboundInbox.push(spinRes.alert);
        rollbackRateLimitSpinAlert = spinRes.rollbackAlert;
      }
    }
  } else if (slotAuthExpired) {
    if (runtimeLease && !runtimeLease.settled) {
      const { settlement, alert, parentAlert } = settleSlotAuthExpiredLease({
        runtimeLease,
        slotAuth: slotAuthExpired,
        actor,
        engine,
        rawCli,
        isHandshake,
        ...(nowMs !== undefined ? { nowMs } : {}),
      });
      turnRetryAfterMs = settlement.retryAfterMs;
      hasHealthyAuthFailoverSlot = Boolean(settlement.hasHealthyCoDuty || settlement.emergencyStandbyEligible);
      if (alert) outboundInbox.push(alert);
      if (parentAlert) outboundInbox.push(parentAlert);
    } else if (
      typeof failoverRetryAfterMs === 'number' &&
      Number.isFinite(failoverRetryAfterMs) &&
      failoverRetryAfterMs > 0
    ) {
      turnRetryAfterMs = failoverRetryAfterMs;
      hasHealthyAuthFailoverSlot = Boolean(failoverAuthHasHealthySlot);
    } else {
      hasHealthyAuthFailoverSlot = false;
      if (
        !isHandshake &&
        actor.id !== RELEASE_CANARY_ACTOR_ID &&
        slotAuthExpired.authConfidence !== 'ambiguous'
      ) {
        const effectiveNowMs = nowMs ?? Date.now();
        const effectiveCli = rawCli?.trim() || engine;
        const standaloneRuntimeId = localRuntime?.id?.trim() || `${effectiveCli}:standalone`;
        outboundInbox.push(
          buildRuntimeAuthRequiredAlert({
            actor,
            engine,
            rawCli: effectiveCli,
            runtimeId: standaloneRuntimeId,
            reason: slotAuthExpired.reason,
            errorCode: slotAuthExpired.errorCode ?? 'AUTH_REQUIRED',
            remainingHealthy: 0,
            quarantinedUntil: effectiveNowMs + SINGLE_RUNTIME_AUTH_RETRY_AFTER_MS,
            ...(localRuntime?.seedHomeDir ? { seedHomeDir: localRuntime.seedHomeDir } : {}),
            nowMs: effectiveNowMs,
          }),
        );
      }
    }
  } else if (modelUnavailable) {
    if (runtimeLease && !runtimeLease.settled) {
      settleModelUnavailableLease({
        runtimeLease,
        reason: modelUnavailable.message || diagText || stderr,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(modelUnavailable.code ? { errorCode: modelUnavailable.code } : {}),
        ...(modelFamily ? { modelFamily } : {}),
        ...(nowMs !== undefined ? { nowMs } : {}),
      });
    } else if (
      !isFailoverAllModelUnavailable &&
      typeof failoverRetryAfterMs === 'number' &&
      Number.isFinite(failoverRetryAfterMs) &&
      failoverRetryAfterMs > 0
    ) {
      turnRetryAfterMs = failoverRetryAfterMs;
    }
  }

  return {
    outboundInbox,
    turnRetryAfterMs,
    ...(slotAuthExpired ? { hasHealthyAuthFailoverSlot } : {}),
    ...(rollbackRateLimitSpinAlert ? { rollbackRateLimitSpinAlert } : {}),
  };
}
