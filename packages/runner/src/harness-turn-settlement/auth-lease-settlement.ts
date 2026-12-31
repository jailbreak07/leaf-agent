// Runtime auth-expired and model-unavailable lease settlement, A/B/C impact tiering,
// reauth command hints, and RuntimeProfile -> LocalRuntimeConfig projection.

import os from 'node:os';
import path from 'node:path';
import type { InboxPostInput } from '../../../kernel/src/index.ts';
import type { LocalRuntimeConfig } from '../local-runtime-env.ts';
import type { ClassifiedSlotFailure } from '../provider-error-classifier.ts';
import type {
  RuntimeLease,
  RuntimeLeaseSettlement,
  RuntimeProfile,
} from '../runtime-registry.ts';
import type { ActorRecord } from '../store-ro.ts';

export const SINGLE_RUNTIME_AUTH_RETRY_AFTER_MS = 60_000;

/** Canonical single projection from RuntimeProfile -> LocalRuntimeConfig (no hand-copied duplicates). */
export function toLocalRuntimeConfig(rt: RuntimeProfile): LocalRuntimeConfig {
  return {
    id: rt.id,
    seedHomeDir: rt.seedHomeDir,
    ...(rt.upstreamProxyUrl ? { upstreamProxyUrl: rt.upstreamProxyUrl } : {}),
    ...(rt.credentialSyncPaths?.length ? { credentialSyncPaths: rt.credentialSyncPaths } : {}),
    ...(rt.errorRules?.length ? { errorRules: rt.errorRules } : {}),
  };
}

export type RuntimeAuthImpactTier = 'A' | 'B' | 'C';

export function buildReauthCommandHint(opts: {
  rawCli: string;
  seedHomeDir?: string | null;
}): string {
  const canonical = opts.rawCli
    .trim()
    .toLowerCase()
    .replace(/^(?:delegate|pool):/i, '')
    .replace(/-cli$/i, '');
  const seed = opts.seedHomeDir?.trim();
  switch (canonical) {
    case 'codex':
      return seed
        ? `env HOME=${seed} CODEX_HOME=${path.join(seed, '.codex')} codex login --device-auth`
        : 'codex login --device-auth';
    case 'claude':
      return seed
        ? `env HOME=${seed} CLAUDE_CONFIG_DIR=${path.join(seed, '.claude')} claude auth login`
        : 'claude auth login';
    case 'agy':
      return seed ? `env HOME=${seed} agy` : 'agy';
    case 'devin':
      return seed ? `env HOME=${seed} devin auth login` : 'devin auth login';
    case 'kimi':
      return seed ? `env HOME=${seed} KIMI_CODE_HOME=${path.join(seed, '.kimi-code')} kimi login` : 'kimi login';
    case 'pi':
      return seed ? `env HOME=${seed} PI_CODING_AGENT_DIR=${path.join(seed, '.pi', 'agent')} pi auth login <provider>` : 'pi auth login <provider>';
    case 'gemini':
      return seed ? `env HOME=${seed} gemini` : 'gemini';
    default:
      return `${opts.rawCli.trim() || 'cli'} login`;
  }
}

export function resolveRuntimeAuthImpactTier(opts: {
  actor: Pick<ActorRecord, 'id' | 'parentId'> & { kind?: ActorRecord['kind'] };
  engine: string;
  remainingHealthy: number;
  poolExhausted?: boolean;
  isRootControlOutage?: boolean;
}): RuntimeAuthImpactTier {
  const isZeroHealthy = opts.poolExhausted === true || opts.remainingHealthy === 0;
  if (!isZeroHealthy) return 'C';
  if (opts.isRootControlOutage === true) return 'A';
  if (opts.isRootControlOutage === false) return 'B';
  const isRootActor =
    opts.actor.kind !== undefined
      ? opts.actor.kind === 'root'
      : opts.actor.parentId === null && !opts.engine.trim().toLowerCase().startsWith('delegate:');
  return isRootActor ? 'A' : 'B';
}

export function buildRuntimeAuthRequiredAlert(opts: {
  actor: Pick<ActorRecord, 'id' | 'parentId'> & { kind?: ActorRecord['kind'] };
  engine: string;
  rawCli: string;
  runtimeId: string;
  reason: string;
  errorCode: string;
  remainingHealthy: number;
  quarantinedUntil: number;
  poolExhausted?: boolean;
  hostname?: string;
  seedHomeDir?: string;
  impactTier?: RuntimeAuthImpactTier;
  isRootControlOutage?: boolean;
  nowMs?: number;
}): InboxPostInput {
  const nowMs = opts.nowMs ?? Date.now();
  const cleanReason = opts.reason.replace(/\s+/g, ' ').trim().slice(0, 320);
  const isPoolExhausted = opts.poolExhausted === true;
  const isZeroHealthy = isPoolExhausted || opts.remainingHealthy === 0;
  const impactTier =
    opts.impactTier ??
    resolveRuntimeAuthImpactTier({
      actor: opts.actor,
      engine: opts.engine,
      remainingHealthy: opts.remainingHealthy,
      poolExhausted: isPoolExhausted,
      isRootControlOutage: opts.isRootControlOutage,
    });
  const hostLabel = opts.hostname?.trim() || os.hostname();
  const reauthCommand = buildReauthCommandHint({
    rawCli: opts.rawCli,
    seedHomeDir: opts.seedHomeDir,
  });

  const dedupKey = isPoolExhausted
    ? `runtime_auth_exhausted:${opts.rawCli}`
    : `runtime_auth_required:${opts.runtimeId}`;
  const basePayload = {
    event: 'runner.runtime.auth_required',
    impactTier,
    engine: opts.engine,
    runtimeId: opts.runtimeId,
    hostname: hostLabel,
    reauthCommand,
    remainingHealthy: opts.remainingHealthy,
    actorId: opts.actor.id,
    reason: cleanReason,
    errorCode: opts.errorCode,
    quarantinedAt: nowMs,
    quarantinedUntil: opts.quarantinedUntil,
  };

  if (impactTier === 'B') {
    const text = `仅 ${opts.rawCli} 子模型池暂不可用，主控与其他模型正常运行（主机：${hostLabel}，槽位：${opts.runtimeId}）。请执行以下命令恢复登录：${reauthCommand}；登录完成后将自动恢复。`;
    return {
      targetActorId: 'user',
      senderId: 'system',
      kind: 'system_alert',
      readUrgency: 'soon',
      dedupKey,
      payload: {
        priority: 'normal',
        severity: 'warning',
        source: 'runner',
        title: `仅 ${opts.rawCli} 子模型池暂不可用`,
        detail: text,
        ...basePayload,
        poolExhausted: true,
        text,
      },
    };
  }

  if (impactTier === 'A') {
    const text = `主控使用的 ${opts.rawCli} 当前所有可用账号的登录认证都已失效，主对话和相关任务会暂时停住（主机：${hostLabel}，槽位：${opts.runtimeId}）。请先执行以下命令重新登录：${reauthCommand}；也可在设置中切换引擎。`;
    return {
      targetActorId: 'user',
      senderId: 'system',
      kind: 'alert',
      readUrgency: 'now',
      dedupKey,
      payload: {
        priority: 'high',
        severity: 'critical',
        ...basePayload,
        poolExhausted: true,
        text,
      },
    };
  }

  const text = `${opts.rawCli} 槽位 ${opts.runtimeId}（主机：${hostLabel}）的登录认证已失效，系统已自动将其临时停用，目前还有 ${opts.remainingHealthy} 个可用账号继续接管，暂不影响使用；方便时可执行 ${reauthCommand} 重新登录。`;
  return {
    targetActorId: 'user',
    senderId: 'system',
    kind: 'alert',
    readUrgency: isZeroHealthy ? 'now' : 'soon',
    dedupKey,
    payload: {
      priority: 'normal',
      severity: 'warn',
      ...basePayload,
      text,
    },
  };
}

/**
 * Single atomic auth-expired settlement path for a RuntimeLease:
 * atomically quarantines + releases the slot via `lease.settle({ kind: 'auth_required', ... })`
 * and applies A/B/C impact-tiered alert routing:
 * - Tier C (`remainingHealthy > 0`): suppresses noisy `user` panic alerts, emitting a structured log instead.
 * - Tier B (non-root sub-pool exhausted): emits a non-panic `system_alert` with hostname, slot ID, and
 *   actionable one-step reauth guidance, plus an internal `parentAlert` so Master can route around it.
 * - Tier A (root/master pool exhausted): emits a high-priority `alert` to `user` with hostname, slot ID,
 *   and actionable reauth guidance.
 */
export function settleSlotAuthExpiredLease(opts: {
  runtimeLease: RuntimeLease;
  slotAuth: ClassifiedSlotFailure;
  actor: Pick<ActorRecord, 'id' | 'parentId'> & { kind?: ActorRecord['kind'] };
  engine: string;
  rawCli?: string;
  isHandshake?: boolean;
  hostname?: string;
  isRootControlOutage?: boolean;
  onStructuredLog?: (record: Record<string, unknown>) => void;
  nowMs?: number;
}): {
  settlement: Extract<RuntimeLeaseSettlement, { kind: 'auth_required' }>;
  impactTier: RuntimeAuthImpactTier;
  suppressedUserAlert?: boolean;
  alert?: InboxPostInput;
  parentAlert?: InboxPostInput;
} {
  const rawSettlement = opts.runtimeLease.settle({
    kind: 'auth_required',
    reason: opts.slotAuth.reason,
    errorCode: opts.slotAuth.errorCode,
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
  });
  const settlement = rawSettlement as Extract<RuntimeLeaseSettlement, { kind: 'auth_required' }>;
  const rawCli = opts.rawCli || opts.runtimeLease.runtime.agentType;
  const isPoolExhausted =
    settlement.remainingHealthy === 0 && Boolean(settlement.poolExhaustedAlertEmitted);
  const isPoolAuthAlreadyExhausted =
    settlement.remainingHealthy === 0 &&
    settlement.unavailableReason !== 'all_cooldown' &&
    settlement.unavailableReason !== 'all_at_capacity' &&
    settlement.unavailableReason !== 'all_model_unavailable';
  const impactTier = resolveRuntimeAuthImpactTier({
    actor: opts.actor,
    engine: opts.engine,
    remainingHealthy: settlement.remainingHealthy,
    poolExhausted: isPoolExhausted,
    isRootControlOutage: opts.isRootControlOutage,
  });
  const hostLabel = opts.hostname?.trim() || os.hostname();
  const effectiveNowMs = opts.nowMs ?? Date.now();
  const shouldEmitAlert =
    !settlement.alreadySettled &&
    !opts.isHandshake &&
    (isPoolExhausted || (settlement.alertEmitted && !isPoolAuthAlreadyExhausted));

  // Tier C: single slot down while healthy slots remain -> silence noisy user/Feishu alert,
  // preserving internal observability via structured logging and RuntimeRegistryAlert.
  if (impactTier === 'C') {
    if (shouldEmitAlert) {
      const logRecord: Record<string, unknown> = {
        event: 'runner.runtime.auth_required.tier_c_suppressed',
        impactTier: 'C',
        ts: effectiveNowMs,
        hostname: hostLabel,
        engine: opts.engine,
        rawCli,
        runtimeId: opts.runtimeLease.runtime.id,
        actorId: opts.actor.id,
        remainingHealthy: settlement.remainingHealthy,
        quarantinedUntil: settlement.quarantinedUntil,
        errorCode: opts.slotAuth.errorCode ?? 'AUTH_REQUIRED',
        reason: opts.slotAuth.reason.replace(/\s+/g, ' ').trim().slice(0, 320),
      };
      if (opts.onStructuredLog) {
        opts.onStructuredLog(logRecord);
      } else {
        try {
          console.warn(JSON.stringify(logRecord));
        } catch {
          // Best-effort structured logging
        }
      }
    }
    return {
      settlement,
      impactTier: 'C',
      suppressedUserAlert: true,
    };
  }

  const alert = shouldEmitAlert
    ? buildRuntimeAuthRequiredAlert({
        actor: opts.actor,
        engine: opts.engine,
        rawCli,
        runtimeId: opts.runtimeLease.runtime.id,
        reason: opts.slotAuth.reason,
        errorCode: opts.slotAuth.errorCode ?? 'AUTH_REQUIRED',
        remainingHealthy: settlement.remainingHealthy,
        quarantinedUntil: settlement.quarantinedUntil,
        poolExhausted: isPoolExhausted,
        hostname: hostLabel,
        seedHomeDir: opts.runtimeLease.runtime.seedHomeDir,
        impactTier,
        isRootControlOutage: opts.isRootControlOutage,
        nowMs: effectiveNowMs,
      })
    : undefined;

  const parentAlert: InboxPostInput | undefined =
    shouldEmitAlert && impactTier === 'B' && opts.actor.parentId
      ? {
          targetActorId: opts.actor.parentId,
          senderId: 'system',
          kind: 'alert',
          readUrgency: 'soon',
          dedupKey: `runtime_auth_subpool_parent:${rawCli}`,
          payload: {
            priority: 'normal',
            severity: 'warning',
            event: 'runner.runtime.subpool_auth_exhausted',
            impactTier: 'B',
            engine: opts.engine,
            rawCli,
            runtimeId: opts.runtimeLease.runtime.id,
            hostname: hostLabel,
            reauthCommand: buildReauthCommandHint({
              rawCli,
              seedHomeDir: opts.runtimeLease.runtime.seedHomeDir,
            }),
            remainingHealthy: 0,
            actorId: opts.actor.id,
            quarantinedUntil: settlement.quarantinedUntil,
            text: `Sub-pool '${rawCli}' (host=${hostLabel}, slot=${opts.runtimeLease.runtime.id}) has 0 healthy slots (auth_required). Main control and other pools remain operational; route follow-up work to other healthy engines until re-authenticated.`,
          },
        }
      : undefined;

  return {
    settlement,
    impactTier,
    ...(alert ? { alert } : {}),
    ...(parentAlert ? { parentAlert } : {}),
  };
}

/**
 * Single atomic settlement path for a pooled slot that rejected a known model
 * family. The registry records the family-scoped incompatibility before the
 * lease releases its capacity, leaving the slot available for other families.
 */
export function settleModelUnavailableLease(opts: {
  runtimeLease: RuntimeLease;
  reason?: string;
  model?: string;
  errorCode?: string;
  modelFamily?: string;
  nowMs?: number;
}): {
  settlement: Extract<RuntimeLeaseSettlement, { kind: 'model_unavailable' }>;
} {
  const rawSettlement = opts.runtimeLease.settle({
    kind: 'model_unavailable',
    ...(opts.reason ? { reason: opts.reason } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
    ...(opts.modelFamily ? { modelFamily: opts.modelFamily } : {}),
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
  });
  return {
    settlement: rawSettlement as Extract<RuntimeLeaseSettlement, { kind: 'model_unavailable' }>,
  };
}
