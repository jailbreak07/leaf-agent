import {
  computeRateLimitBackoffMs,
  isRootActorIdentity,
  MAX_RETRY_AFTER_MS,
  PERMANENT_FAILURE_BACKOFF_MS,
  quarantineActor,
  reportActorFailureVisibility,
} from '../runner-daemon-helpers.ts';
import { clampRetryAfterMs } from './failure.ts';
import type { TurnSettlement } from './state.ts';

const MAX_FAST_FAILOVER_HOPS = 3;

function extractAuthRequiredCli(reason: string): string {
  const trimmed = reason.trim();
  const delMatch = /^delegate_auth_required:([a-z0-9._-]+)/i.exec(trimmed);
  if (delMatch?.[1]) return delMatch[1].toLowerCase();
  const nativeMatch = /^([a-z0-9_-]+)_cli_auth_required\b/i.exec(trimmed);
  if (nativeMatch?.[1]) return nativeMatch[1].toLowerCase();
  return 'cli';
}

export function createBackoffHandlers({ opts, actorFastFailoverHops, emitTurnEvent }: TurnSettlement) {
  const {
    summary, actorId, actorName, actorKind, parentId, client, store, provider,
    pollMs, busySkipCooldownMs, signalWakeup, flags, state,
  } = opts;
  const { actorCooldownUntil, actorFailures, actorErrorStatusVisible } = state;
  const applyCooldownAndQuarantine = async (
    backoffMs: number,
    reason: string,
    includeProvider: boolean,
  ): Promise<number> => {
    const effectiveBackoff = summary.quarantinedAtCommit
      ? Math.max(backoffMs, summary.quarantinedBackoffMs ?? 0)
      : backoffMs;
    actorCooldownUntil.set(actorId, Date.now() + effectiveBackoff);
    if (!(summary.quarantinedAtCommit && (summary.quarantinedBackoffMs ?? 0) >= effectiveBackoff)) {
      await quarantineActor(client, {
        actorId,
        reason,
        fatal: false,
        backoffMs: effectiveBackoff,
        countTowardsGlobalCb: false,
        ...(includeProvider && provider ? { provider } : {}),
      });
    }
    return effectiveBackoff;
  };
  const tryApplyFastFailoverBackoff = async (
    explicitRetryMs: number,
    quarantineReason: string,
    emitReason: string | undefined,
  ): Promise<boolean> => {
    const isFastFailoverHint = explicitRetryMs > 0 && explicitRetryMs <= 5_000;
    const hops = actorFastFailoverHops.get(actorId) ?? 0;
    if (!isFastFailoverHint || hops >= MAX_FAST_FAILOVER_HOPS) return false;
    actorFastFailoverHops.set(actorId, hops + 1);
    const baseBackoff = Math.max(1_000, explicitRetryMs);
    const jittered = Math.round(baseBackoff * (0.8 + Math.random() * 0.4));
    await applyCooldownAndQuarantine(jittered, quarantineReason, true);
    emitTurnEvent({
      status: 'backoff',
      reason: emitReason,
      backoffMs: jittered,
      fastFailoverHop: hops + 1,
      consecutiveFailures: actorFailures.get(actorId) ?? 0,
    });
    return true;
  };

  const settleSlotAuth = async (): Promise<void> => {
    const authReason = summary.reason ?? 'auth_required';
    const explicitRetryMs = clampRetryAfterMs(summary.retryAfterMs);
    if (await tryApplyFastFailoverBackoff(explicitRetryMs, authReason, authReason)) return;

    // Human-login failure with no healthy authenticated failover slot available
    // (or bounded fast-failover hops exhausted): hold the actor immediately on the
    // first failure so multi-runner daemons never spin-retry an unauthenticated CLI.
    actorFastFailoverHops.delete(actorId);
    actorFailures.delete(actorId);
    actorCooldownUntil.set(actorId, Date.now() + PERMANENT_FAILURE_BACKOFF_MS);
    const cli = extractAuthRequiredCli(authReason);
    const holdReason = `auth_required:${cli}`;
    const wasAlreadyHeld = (() => {
      try {
        return store?.actors?.get?.(actorId)?.status === 'held';
      } catch {
        return false;
      }
    })();
    await quarantineActor(client, {
      actorId,
      reason: holdReason,
      fatal: true,
      countTowardsGlobalCb: false,
      ...(provider ? { provider } : {}),
    });
    const statusLine = `[turn_failed] ${holdReason}: CLI '${cli}' authentication required; log in and resume`.slice(0, 200);
    await client
      .request({
        op: 'actor.patch',
        actorId,
        patch: { statusLine },
      })
      .catch(() => {});
    const isRootActor = isRootActorIdentity(actorId, actorKind, store);
    const alertTarget = isRootActor ? 'user' : (parentId?.trim() || 'root');
    // Always post the auth-required login alert regardless of prior non-auth `actorErrorStatusVisible`;
    // duplicate auth-hold alerts are deduplicated cleanly by kernel inbox `dedupKey` and `wasAlreadyHeld`.
    if (alertTarget && alertTarget !== actorId && !(isRootActor && wasAlreadyHeld)) {
      const actorLabel = actorName && actorName !== actorId ? `${actorName} (${actorId})` : actorId;
      const isUserTarget = alertTarget === 'user';
      const normalizedProvider = provider?.trim().replace(/^(?:pool|cli):/i, '') ?? '';
      const engineLabel =
        normalizedProvider && normalizedProvider.toLowerCase() !== cli.toLowerCase()
          ? `${cli}（${normalizedProvider}）`
          : cli;
      const alertText = isUserTarget
        ? `【登录状态已过期，任务已暂停】当前使用的 ${engineLabel} 登录凭证已失效，请在「设置 → 模型与凭据」重新完成登录，恢复后即可继续对话。`
        : `Actor ${actorLabel} held (${holdReason}): CLI '${cli}' requires login (no healthy authenticated failover slot available). Please authenticate '${cli}' and resume this actor.`;
      await client
        .request({
          op: 'inbox.post',
          message: {
            targetActorId: alertTarget,
            senderId: isUserTarget ? 'system' : actorId,
            kind: 'alert',
            readUrgency: 'now',
            dedupKey: `runner_auth_hold:${actorId}:${cli}`,
            payload: {
              ...(isUserTarget
                ? {
                    event: 'runner.actor.auth_held',
                    priority: 'high',
                    severity: 'critical',
                    actorKind: 'root',
                    held: true,
                    ...(provider ? { provider } : {}),
                  }
                : {}),
              text: alertText,
              actorId,
              tag: 'auth_required',
              holdReason,
              cli,
              reason: authReason.slice(0, 500),
            },
          },
        })
        .catch(() => {});
      actorErrorStatusVisible.add(actorId);
    }
    emitTurnEvent({
      status: 'held',
      reason: authReason,
      holdReason,
      backoffMs: 0,
      circuitBroken: true,
    });
  };

  const settleRateLimit = async (): Promise<void> => {
    const explicitRetryMs = clampRetryAfterMs(summary.retryAfterMs);
    if (
      await tryApplyFastFailoverBackoff(
        explicitRetryMs,
        summary.reason ?? 'rate_limited_429',
        summary.reason,
      )
    ) {
      return;
    }
    if (!(explicitRetryMs > 0 && explicitRetryMs <= 5_000)) {
      actorFastFailoverHops.delete(actorId);
    }
    const streak = (actorFailures.get(actorId) ?? 0) + 1;
    actorFailures.set(actorId, streak);
    const baseBackoff = Math.min(
      MAX_RETRY_AFTER_MS,
      Math.max(explicitRetryMs, computeRateLimitBackoffMs(streak)),
    );
    const jittered =
      explicitRetryMs > 5_000
        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(explicitRetryMs, Math.round(baseBackoff * (1 + Math.random() * 0.05))))
        : Math.round(baseBackoff * (0.8 + Math.random() * 0.4));
    await applyCooldownAndQuarantine(jittered, summary.reason ?? 'rate_limited_429', false);
    if (streak >= 5 && (!actorErrorStatusVisible.has(actorId) || streak % 5 === 0)) {
      await reportActorFailureVisibility(client, {
        actorId,
        actorName,
        actorKind,
        parentId,
        store,
        reason: summary.reason ?? 'rate_limited_429',
        tag: 'turn_failed',
        failures: streak,
        provider,
      });
      actorErrorStatusVisible.add(actorId);
    }
    emitTurnEvent({
      status: 'backoff',
      reason: summary.reason,
      backoffMs: jittered,
      consecutiveFailures: streak,
    });
  };

  const settleSchedulerSkip = async (): Promise<void> => {
    const explicitSkipRetryMs = clampRetryAfterMs(summary.retryAfterMs);
    if (
      summary.reason &&
      /^(?:provider_circuit_open|provider_circuit_half_open_busy)\b/i.test(summary.reason.trim())
    ) {
      const rawCircuitState = (summary as { circuitState?: unknown }).circuitState;
      const isHalfOpenProbeBusy =
        rawCircuitState === 'half_open' ||
        /^provider_circuit_half_open_busy\b/i.test(summary.reason.trim()) ||
        (rawCircuitState !== 'open' &&
          !flags.providerCircuitOpenDuringTurn &&
          explicitSkipRetryMs > 0 &&
          explicitSkipRetryMs <= 5_000);
      if (isHalfOpenProbeBusy) {
        const probeWaitMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(pollMs, explicitSkipRetryMs || 2_500));
        actorCooldownUntil.set(actorId, Date.now() + probeWaitMs);
        signalWakeup();
        return;
      }
      if (!actorErrorStatusVisible.has(actorId)) {
        await reportActorFailureVisibility(client, {
          actorId,
          actorName,
          actorKind,
          parentId,
          store,
          reason: summary.reason,
          tag: 'circuit_open',
          provider,
        });
        actorErrorStatusVisible.add(actorId);
      }
      const circuitCooldownMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(pollMs, 5_000, explicitSkipRetryMs));
      actorCooldownUntil.set(actorId, Date.now() + circuitCooldownMs);
      signalWakeup();
      return;
    }
    if (summary.reason && /^(actor_terminal|actor_killed|actor_closed)\b/i.test(summary.reason)) {
      actorFailures.delete(actorId);
      actorFastFailoverHops.delete(actorId);
    }
    // Respect kernel quarantine/cooldown retryAfterMs (up to MAX_RETRY_AFTER_MS) so runner never
    // hard-polls every 1s/5s during a long cooldown, while still waking the dispatcher for other actors.
    // A lost acquire race may clear within one poll. The store already filters running actors.
    const lostRace = summary.status === 'busy' && /^actor_busy(?:$|:)/.test(summary.reason ?? '');
    const skipCooldownMs = Math.max(explicitSkipRetryMs, lostRace ? Math.min(pollMs, 100) : busySkipCooldownMs);
    const retryAt = Date.now() + skipCooldownMs;
    actorCooldownUntil.set(actorId, retryAt);
    if (
      summary.status === 'busy' &&
      summary.reason &&
      /\b(runtime_at_capacity|all_at_capacity)\b/i.test(summary.reason) &&
      typeof client.publishLive === 'function'
    ) {
      const nowTs = Date.now();
      client.publishLive({
        actorId,
        kind: 'status',
        text: 'at_capacity',
        ts: nowTs,
        meta: {
          runtimeState: {
            kind: 'at_capacity',
            reason: summary.reason,
            retryAt,
            updatedAt: nowTs,
          },
        },
      });
    }
    signalWakeup();
  };

  return { applyCooldownAndQuarantine, settleSlotAuth, settleRateLimit, settleSchedulerSkip };
}
