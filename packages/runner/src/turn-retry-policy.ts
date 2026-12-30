// Bounded at-least-once turn retry policy for non-429 failures & involuntary interruptions:
//   - Tracks per-seq retry attempts durably via Kernel's `turn_attempts` + `turn_attempt_inbox` tables (survives restarts).
//   - Computes exponential backoff (default 5s / 15s / 45s, configurable via env/options).
//   - Builds the interrupted-turn inspection banner warning the actor about potential partial side effects.
//   - Builds the retry-exhausted escalation alert posted to parentId (or active root / 'user' fallback).

import {
  classifyFailure,
  isBillingFailure,
  isManagedNonConfigFailureKind,
  isNetworkOrProxyAuthFailure,
  type HarnessFailureKind,
} from '../../harness/src/contracts/failure.ts';
import { findPriorAttemptsBySeqInDb } from '../../kernel/src/scheduler/turn-attempts/retry-history.ts';
import {
  isShutdownInterruption,
  type KernelPriorTurnRetry,
  type KernelSeqPriorRetry,
  type PerSeqSettlementErrorMeta,
  type TurnAttemptStatus,
} from '../../kernel/src/scheduler/turn-attempts/types.ts';
import type { TurnRecoverySource } from '../../kernel/src/index.ts';
import type { ReadOnlyLocalStore } from './store-ro.ts';
import { isHardStopFatalReason, isNonRetryableInterruptReason } from './turn-retry-policy/turn-outcome.ts';

export {
  DELIVERY_HINT_INBOX_KIND, buildInboxPreview, inspectCompletedIssueMutationSteps,
  inspectZeroDeliveryToolErrors, isHardStopFatalReason, isImmediateCtxPostEndInboxRecord,
  isIntentionalPreemptionInterruptReason, isMeaningfulInboxDeliveryKind, isNonRetryableInterruptReason,
  isPassiveCcInboxMessage, isRetryExhaustedAlertBatch, isScheduledOrDelayedInboxRecord,
  isUserStopInterruptReason, normalizeIssueRefId, ownerReplyThread, resolveEscalationTargetActorId,
  sanitizeApiPlainTextReply, shellTimeoutRecoveryReason, unansweredOwnerThreads,
  type FailedIssueSayTarget, type FailedWritebackSummary, type InboxPreviewItem, type ZeroDeliveryToolStep,
} from './turn-retry-policy/turn-outcome.ts';
export {
  DEFAULT_DELIVERY_HINT_TEXT, DEFAULT_RETRY_ALERT_DETAIL_MAX_CHARS,
  buildInterruptedTurnRecoveryBanner, buildRetryExhaustedAlert, evaluateApiRootPlainTextFallback,
  evaluateApiWorkerParentFallback, evaluateZeroDeliveryGuard, formatRetryAlertDetail,
  type ZeroDeliveryGuardDecision,
} from './turn-retry-policy/recovery-messages.ts';

export const DEFAULT_MAX_TURN_RETRY_ATTEMPTS = 3;
export const DEFAULT_TURN_RETRY_BACKOFF_MS: readonly number[] = [5_000, 15_000, 45_000];
export const DEFAULT_MAX_CONSECUTIVE_SAME_ERROR_ATTEMPTS = 2;

export interface TurnRetryRecord {
  attempt: number;
  maxAttempts: number;
  inboxSeqs: number[];
  seqAttempts?: Record<string, number>;
  /** Strictly per-seq independent retry & error history. */
  perSeqPrior?: Record<string, KernelSeqPriorRetry>;
  reason: string;
  interrupted: boolean;
  exhausted: boolean;
  backoffMs?: number;
  recoverySource?: 'harness_turn' | TurnRecoverySource | 'runner_loop';
  errorSignature?: string;
  consecutiveSameErrorCount?: number;
  hadProgress?: boolean;
  nonTransient?: boolean;
  circuitBreakerTripped?: boolean;
  ts: number;
}

export interface TurnRetryPolicy {
  maxAttempts: number;
  backoffMs: readonly number[];
  maxConsecutiveSameErrorAttempts: number;
}

export interface TurnRetryPolicyOptions {
  maxAttempts?: number;
  backoffMs?: readonly number[];
  maxConsecutiveSameErrorAttempts?: number;
  env?: NodeJS.ProcessEnv;
}

function parseBackoffScheduleEnv(raw: string | undefined): number[] | null {
  if (!raw || !raw.trim()) return null;
  const nums = raw
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return nums.length > 0 ? nums : null;
}

export function resolveTurnRetryPolicy(opts: TurnRetryPolicyOptions = {}): TurnRetryPolicy {
  const env = opts.env ?? process.env;
  let maxAttempts = DEFAULT_MAX_TURN_RETRY_ATTEMPTS;
  if (typeof opts.maxAttempts === 'number' && Number.isFinite(opts.maxAttempts) && opts.maxAttempts >= 1) {
    maxAttempts = Math.floor(opts.maxAttempts);
  } else if (env.LEAF_TURN_RETRY_MAX_ATTEMPTS?.trim()) {
    const parsed = Number.parseInt(env.LEAF_TURN_RETRY_MAX_ATTEMPTS.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 1) maxAttempts = parsed;
  }

  let backoffMs: readonly number[] = DEFAULT_TURN_RETRY_BACKOFF_MS;
  if (Array.isArray(opts.backoffMs) && opts.backoffMs.length > 0) {
    const cleaned = opts.backoffMs
      .map((n) => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : -1))
      .filter((n) => n >= 0);
    if (cleaned.length > 0) backoffMs = cleaned;
  } else {
    const fromEnv = parseBackoffScheduleEnv(env.LEAF_TURN_RETRY_BACKOFF_MS);
    if (fromEnv) backoffMs = fromEnv;
  }

  let maxConsecutiveSameErrorAttempts = DEFAULT_MAX_CONSECUTIVE_SAME_ERROR_ATTEMPTS;
  if (
    typeof opts.maxConsecutiveSameErrorAttempts === 'number' &&
    Number.isFinite(opts.maxConsecutiveSameErrorAttempts) &&
    opts.maxConsecutiveSameErrorAttempts >= 1
  ) {
    maxConsecutiveSameErrorAttempts = Math.floor(opts.maxConsecutiveSameErrorAttempts);
  } else if (env.LEAF_TURN_RETRY_MAX_SAME_ERROR_ATTEMPTS?.trim()) {
    const parsed = Number.parseInt(env.LEAF_TURN_RETRY_MAX_SAME_ERROR_ATTEMPTS.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 1) maxConsecutiveSameErrorAttempts = parsed;
  }

  return { maxAttempts, backoffMs, maxConsecutiveSameErrorAttempts };
}

export function computeTurnRetryBackoffMs(
  attempt: number,
  backoffSchedule: readonly number[] = DEFAULT_TURN_RETRY_BACKOFF_MS,
): number {
  const schedule = backoffSchedule.length > 0 ? backoffSchedule : DEFAULT_TURN_RETRY_BACKOFF_MS;
  const idx = Math.max(0, Math.min(schedule.length - 1, Math.floor(attempt) - 1));
  return schedule[idx]!;
}

export function priorRetryFromKernelAcquire(
  priorRetry: KernelPriorTurnRetry | null | undefined,
): TurnRetryRecord | null {
  // An interrupted turn can have side effects even when it cost no retries.
  if (!priorRetry || !Number.isFinite(priorRetry.attempt) || priorRetry.attempt < 0 ||
      (priorRetry.attempt === 0 && !priorRetry.interrupted)) return null;
  const seqAttempts =
    priorRetry.seqAttempts && typeof priorRetry.seqAttempts === 'object'
      ? { ...priorRetry.seqAttempts }
      : undefined;
  const perSeqPrior =
    priorRetry.perSeqPrior && typeof priorRetry.perSeqPrior === 'object'
      ? { ...priorRetry.perSeqPrior }
      : undefined;
  return {
    attempt: Math.floor(priorRetry.attempt),
    maxAttempts: Math.max(1, Math.floor(priorRetry.maxAttempts || DEFAULT_MAX_TURN_RETRY_ATTEMPTS)),
    inboxSeqs: Array.isArray(priorRetry.inboxSeqs) ? [...priorRetry.inboxSeqs] : [],
    ...(seqAttempts && Object.keys(seqAttempts).length > 0 ? { seqAttempts } : {}),
    ...(perSeqPrior && Object.keys(perSeqPrior).length > 0 ? { perSeqPrior } : {}),
    reason: priorRetry.reason || 'previous_attempt_failed',
    interrupted: Boolean(priorRetry.interrupted),
    exhausted: Boolean(priorRetry.exhausted),
    ...(priorRetry.errorSignature ? { errorSignature: priorRetry.errorSignature } : {}),
    ...(typeof priorRetry.consecutiveSameErrorCount === 'number'
      ? { consecutiveSameErrorCount: priorRetry.consecutiveSameErrorCount }
      : {}),
    ...(typeof priorRetry.hadProgress === 'boolean' ? { hadProgress: priorRetry.hadProgress } : {}),
    ...(priorRetry.recoverySource
      ? { recoverySource: priorRetry.recoverySource as TurnRetryRecord['recoverySource'] }
      : {}),
    ts: priorRetry.ts ?? 0,
  };
}

export function findPriorTurnRetryFromStore(
  store: ReadOnlyLocalStore,
  actorId: string,
  pendingSeqs: readonly number[],
): TurnRetryRecord | null {
  if (pendingSeqs.length === 0) return null;
  const { priorRetry } = findPriorAttemptsBySeqInDb(store.db, actorId, pendingSeqs);
  return priorRetryFromKernelAcquire(priorRetry);
}

export interface PerSeqRetryPartition {
  exhaustedSeqs: number[];
  retryingSeqs: number[];
  seqAttempts: Record<string, number>;
  perSeqStatus: Record<string, TurnAttemptStatus>;
  /** Independent per-seq error signature, consecutive count, progress, and reason for turn_attempt_inbox. */
  perSeqErrorMeta: Record<string, PerSeqSettlementErrorMeta>;
  allExhausted: boolean;
  anyExhausted: boolean;
  willRetryAny: boolean;
  maxExhaustedAttempt: number;
  retryAfterMs?: number;
  circuitBreakerTripped: boolean;
  errorSignature: string;
  isTransient: boolean;
  hadProgress: boolean;
  consecutiveSameErrorCount: number;
}

/**
 * Authoritative per-seq retry budget & circuit-breaker evaluation:
 * Evaluates EACH seq against its OWN independent error history (`perSeqPrior[seq]`), so:
 * - Fresh seq B (prior=0) batched with failing seq A retains its own full budget.
 * - Seq B with prior error Y batched with seq A with prior error X is NEVER circuit-broken
 *   by seq A's consecutive-X history!
 */
export function partitionSeqsByRetryDecision(params: {
  pendingSeqs: readonly number[];
  seqPriorAttempts?: Readonly<Record<string, number>>;
  fallbackCurrentAttempt: number;
  retryPolicy: TurnRetryPolicy;
  priorRetry: TurnRetryRecord | null;
  reason: string;
  detail?: string | null;
  errorCode?: string | null;
  interrupted?: boolean;
  timedOut?: boolean;
  hadProgress?: boolean;
}): PerSeqRetryPartition {
  const exhaustedSeqs: number[] = [];
  const retryingSeqs: number[] = [];
  const seqAttempts: Record<string, number> = {};
  const perSeqStatus: Record<string, TurnAttemptStatus> = {};
  const perSeqErrorMeta: Record<string, PerSeqSettlementErrorMeta> = {};
  let maxExhaustedAttempt = 0;
  let retryAfterMs: number | undefined;
  let anyCircuitBreakerTripped = false;
  let maxConsecutiveSameError = 0;

  const baseDecision = evaluateTurnRetryCircuitBreaker({
    currentAttempt: params.fallbackCurrentAttempt,
    retryPolicy: params.retryPolicy,
    priorRetry: params.priorRetry,
    reason: params.reason,
    detail: params.detail,
    errorCode: params.errorCode,
    interrupted: params.interrupted,
    timedOut: params.timedOut,
    hadProgress: params.hadProgress,
  });

  const nonExhaustedStatus: TurnAttemptStatus = params.interrupted ? 'interrupted' : 'failed';
  const hasPerSeqData = Boolean(
    (params.seqPriorAttempts && Object.keys(params.seqPriorAttempts).length > 0) ||
      (params.priorRetry?.seqAttempts && Object.keys(params.priorRetry.seqAttempts).length > 0) ||
      (params.priorRetry?.perSeqPrior && Object.keys(params.priorRetry.perSeqPrior).length > 0),
  );

  for (const seq of params.pendingSeqs) {
    const key = String(seq);
    const seqPriorRecord = params.priorRetry?.perSeqPrior?.[key];
    let seqAttemptNum: number;
    let priorForSeq: number;
    if (hasPerSeqData) {
      priorForSeq =
        params.seqPriorAttempts?.[key] ??
        seqPriorRecord?.attempt ??
        params.priorRetry?.seqAttempts?.[key] ??
        (params.priorRetry && params.priorRetry.inboxSeqs.includes(seq) ? params.priorRetry.attempt : 0);
      seqAttemptNum = priorForSeq + 1;
    } else if (params.priorRetry && !params.priorRetry.inboxSeqs.includes(seq)) {
      priorForSeq = 0;
      seqAttemptNum = 1;
    } else {
      priorForSeq = Math.max(0, params.fallbackCurrentAttempt - 1);
      seqAttemptNum = params.fallbackCurrentAttempt;
    }

    // Strictly use THIS seq's own prior error history (never share another seq's signature/count).
    let effectiveSeqPrior: TurnRetryRecord | null = null;
    if (priorForSeq > 0) {
      if (seqPriorRecord) {
        effectiveSeqPrior = {
          attempt: seqPriorRecord.attempt,
          maxAttempts: params.priorRetry?.maxAttempts ?? params.retryPolicy.maxAttempts,
          inboxSeqs: [seq],
          reason: seqPriorRecord.reason,
          interrupted: seqPriorRecord.interrupted,
          exhausted: seqPriorRecord.exhausted,
          ...(seqPriorRecord.errorSignature ? { errorSignature: seqPriorRecord.errorSignature } : {}),
          ...(seqPriorRecord.consecutiveSameErrorCount !== undefined
            ? { consecutiveSameErrorCount: seqPriorRecord.consecutiveSameErrorCount }
            : {}),
          ...(seqPriorRecord.hadProgress !== undefined ? { hadProgress: seqPriorRecord.hadProgress } : {}),
          ts: seqPriorRecord.ts,
        };
      } else if (
        params.priorRetry &&
        !params.priorRetry.perSeqPrior &&
        params.priorRetry.inboxSeqs.length === 1 &&
        params.priorRetry.inboxSeqs[0] === seq
      ) {
        effectiveSeqPrior = params.priorRetry;
      }
    }

    const seqDecision = evaluateTurnRetryCircuitBreaker({
      currentAttempt: seqAttemptNum,
      retryPolicy: params.retryPolicy,
      priorRetry: effectiveSeqPrior,
      reason: params.reason,
      detail: params.detail,
      errorCode: params.errorCode,
      interrupted: params.interrupted,
      timedOut: params.timedOut,
      hadProgress: params.hadProgress,
    });
    seqAttempts[key] = seqAttemptNum;
    perSeqErrorMeta[key] = {
      errorSignature: seqDecision.errorSignature,
      consecutiveSameErrorCount: seqDecision.consecutiveSameErrorCount,
      hadProgress: seqDecision.hadProgress,
      failureReason: params.reason.slice(0, 240),
    };
    if (seqDecision.consecutiveSameErrorCount > maxConsecutiveSameError) {
      maxConsecutiveSameError = seqDecision.consecutiveSameErrorCount;
    }
    if (seqDecision.circuitBreakerTripped) {
      anyCircuitBreakerTripped = true;
    }
    if (seqDecision.retryExhausted) {
      exhaustedSeqs.push(seq);
      perSeqStatus[key] = 'exhausted';
      if (seqAttemptNum > maxExhaustedAttempt) maxExhaustedAttempt = seqAttemptNum;
    } else {
      retryingSeqs.push(seq);
      perSeqStatus[key] = nonExhaustedStatus;
      if (
        seqDecision.retryAfterMs !== undefined &&
        (retryAfterMs === undefined || seqDecision.retryAfterMs < retryAfterMs)
      ) {
        retryAfterMs = seqDecision.retryAfterMs;
      }
    }
  }

  return {
    exhaustedSeqs,
    retryingSeqs,
    seqAttempts,
    perSeqStatus,
    perSeqErrorMeta,
    allExhausted: exhaustedSeqs.length > 0 && retryingSeqs.length === 0,
    anyExhausted: exhaustedSeqs.length > 0,
    willRetryAny: retryingSeqs.length > 0,
    maxExhaustedAttempt: maxExhaustedAttempt || params.fallbackCurrentAttempt,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    circuitBreakerTripped: anyCircuitBreakerTripped,
    errorSignature: baseDecision.errorSignature,
    isTransient: baseDecision.isTransient,
    hadProgress: baseDecision.hadProgress,
    consecutiveSameErrorCount: maxConsecutiveSameError || baseDecision.consecutiveSameErrorCount,
  };
}

const TRANSIENT_TURN_FAILURE_RE =
  /(?:^|[^a-z0-9])(?:turn_timeout|timeout|timed?\s*out|watchdog|econnreset|econnrefused|econnaborted|etimedout|esockettimedout|epipe|enetunreach|ehostunreach|enetdown|eai_again|enotfound|deadline[_\s]+exceeded|fetch\s+failed|other\s+side\s+closed|premature\s+close|broken\s+pipe|unexpected\s+eof|no\s+route\s+to\s+host|und_err_[a-z0-9_]+|connection_failed|socket\s+(?:closed|hang\s*up|error|disconnected)|stream\s+input\s+cancelled|context\s+canceled|context\s+cancelled|upstream\s+network\s+error|connection\s+(?:reset|closed|refused|dropped|lost|failed)|temporarily\s+unavailable|service\s+unavailable|bad\s+gateway|gateway\s+timeout|overloaded|internal\s+server\s+error|http\s*50[0234]|50[234]|proxy[_-](?:error|timeout|failed|connect|tunnel)|socks[45]a?|execd_disconnected|kernel_restart_mid_turn|runner_disconnect|sigterm|sigkill|aborted|interrupted|session_in_use|already\s+has\s+an?\s+active\s+writer|sessionunavailableerror[^\n]*in_use)(?:$|[^a-z0-9])/i;

export function normalizeTurnErrorSignature(params: {
  reason?: string | null;
  detail?: string | null;
  errorCode?: string | null;
}): string {
  const clean = (raw: string | null | undefined): string => {
    if (!raw) return '';
    return raw
      .trim()
      .toLowerCase()
      .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/g, '<ts>')
      .replace(
        /\b(?:gw-turn-[a-z0-9:._-]+|(?:turn|sess|session|req|request|trace|pid)_id[:=#][a-z0-9:._-]+|(?:turn|sess|session|req|request|trace|pid)[=#][a-z0-9:._-]+|pid[:_-]\d+|(?:turn|sess|session|req|request|trace)[:-](?=[a-z0-9:._-]*(?:\d|[0-9a-f]{8}))[a-z0-9:._-]{3,}|(?:turn|sess|session|req|request|trace)_(?:(?=[a-z0-9.-]*\d)[a-z0-9.-]{3,}|[0-9a-f]{8,})(?:[_:.-][a-z0-9:._-]+)?)\b/g,
        '<id>',
      )
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
      .replace(/\bafter\s+\d+(?:\.\d+)?\s*(?:ms|s|m|h|sec(?:onds?)?)\b/g, 'after <dur>')
      .replace(/\b0x[0-9a-f]{4,}\b/g, '<hex>')
      .replace(/\b\d{9,}\b/g, '<num>')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
  };

  const parts: string[] = [];
  const codePart = clean(params.errorCode);
  const reasonPart = clean(params.reason);
  const detailPart = clean(params.detail);
  if (codePart) parts.push(`code=${codePart}`);
  if (reasonPart) parts.push(`reason=${reasonPart}`);
  if (detailPart && detailPart !== reasonPart) parts.push(`detail=${detailPart}`);
  return parts.join('|') || 'unknown_failure';
}

export function isTransientTurnFailure(params: {
  reason?: string | null;
  detail?: string | null;
  interrupted?: boolean;
  timedOut?: boolean;
}): boolean {
  if (params.interrupted || params.timedOut) return true;
  // Unrecoverable CLI auth-required failures are never transient network blips (even when
  // CLI stderr says "authentication failed or timed out").
  if (isTerminalCliFailureReason(params.reason)) return false;
  const combined = `${params.reason ?? ''}\n${params.detail ?? ''}`;
  return TRANSIENT_TURN_FAILURE_RE.test(combined);
}

export interface TurnRetryCircuitBreakerInput {
  currentAttempt: number;
  seqPriorAttempts?: Readonly<Record<string, number>>;
  retryPolicy: TurnRetryPolicy;
  priorRetry: TurnRetryRecord | null;
  reason: string;
  detail?: string | null;
  errorCode?: string | null;
  interrupted?: boolean;
  timedOut?: boolean;
  hadProgress?: boolean;
}

export interface TurnRetryCircuitBreakerDecision {
  errorSignature: string;
  isTransient: boolean;
  hadProgress: boolean;
  consecutiveSameErrorCount: number;
  circuitBreakerTripped: boolean;
  retryExhausted: boolean;
  willRetry: boolean;
  retryAfterMs?: number;
}

const SHELL_TIMEOUT_PREFIX = /^turn_timeout:(?:no_output|hard_limit) \[shell\] /;

export function evaluateTurnRetryCircuitBreaker(
  input: TurnRetryCircuitBreakerInput,
): TurnRetryCircuitBreakerDecision {
  const errorSignature = normalizeTurnErrorSignature({
    reason: input.reason,
    detail: input.detail,
    errorCode: input.errorCode,
  });
  const isTransient = isTransientTurnFailure({
    reason: input.reason,
    detail: input.detail,
    interrupted: input.interrupted,
    timedOut: input.timedOut,
  });
  const hadProgress = Boolean(input.hadProgress);

  const priorSignature =
    input.priorRetry?.errorSignature ??
    (input.priorRetry ? normalizeTurnErrorSignature({ reason: input.priorRetry.reason }) : null);
  const priorHadProgress = input.priorRetry?.hadProgress === true;
  const priorConsecutive =
    input.priorRetry && !priorHadProgress && priorSignature === errorSignature
      ? typeof input.priorRetry.consecutiveSameErrorCount === 'number' &&
        Number.isFinite(input.priorRetry.consecutiveSameErrorCount)
        ? Math.max(0, Math.floor(input.priorRetry.consecutiveSameErrorCount))
        : 1
      : 0;
  const consecutiveSameErrorCount = hadProgress ? 0 : priorConsecutive + 1;

  const maxSameError = Math.max(
    1,
    input.retryPolicy.maxConsecutiveSameErrorAttempts ?? DEFAULT_MAX_CONSECUTIVE_SAME_ERROR_ATTEMPTS,
  );
  const circuitBreakerTripped =
    !isTransient && !hadProgress && consecutiveSameErrorCount >= maxSameError;
  // Allow one guided retry per inbox item, even if earlier steps made progress.
  // Keep the ordinary transient and no-progress classifications intact.
  const repeatedShellTimeout = input.timedOut && SHELL_TIMEOUT_PREFIX.test(input.reason) &&
    SHELL_TIMEOUT_PREFIX.test(input.priorRetry?.reason ?? '');
  const shutdown = input.interrupted && isShutdownInterruption(input.reason);
  const retryExhausted = !shutdown &&
    (repeatedShellTimeout || circuitBreakerTripped || input.currentAttempt >= input.retryPolicy.maxAttempts);
  const willRetry = !retryExhausted;
  const retryAfterMs = willRetry && !shutdown
    ? computeTurnRetryBackoffMs(input.currentAttempt, input.retryPolicy.backoffMs)
    : undefined;

  return {
    errorSignature,
    isTransient,
    hadProgress,
    consecutiveSameErrorCount,
    circuitBreakerTripped,
    retryExhausted,
    willRetry,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

export function isTerminalCliFailureReason(reason: string | null | undefined): boolean {
  return /^(?:cli_not_found|cli_auth_required|[a-z0-9_-]+_cli_auth_required|delegate_auth_required)(?:$|:)/i.test(reason?.trim() ?? '');
}

const DETERMINISTIC_CONFIG_REJECTION_REASON_RE =
  /^(?:cli_not_found|cli_auth_required|unsupported_option|model_confirmation_failed|model_unavailable|model_404|unsupported_effort|invalid_config_option|client_400_non_retryable)(?:$|:)/i;

const DETERMINISTIC_EFFORT_REFUSAL_RE =
  /session\/set_config_option\b[^\n]*\bwas\s+refused\b|\bapplies\s+effort\b[^\n]*\balthough\b[^\n]*\bwas\s+requested\b|\b(?:unsupported|invalid|unknown|refused|rejected)\s+(?:reasoning[\s_]+)?effort\b|\beffort\b[^\n]{0,80}\b(?:not\s+supported|unsupported|refused|rejected|invalid)\b/i;

const DETERMINISTIC_UNSUPPORTED_OPTION_RE =
  /\bUnsupportedOptionError\b|\bUnsupported\s+session\s+option\s+"[^"]+"/i;

const DETERMINISTIC_MODEL_CONFIRMATION_RE =
  /\bModelConfirmationError\b|\brequested\s+model\s+["'`]?[^"'`\n]+["'`]?\s*,?\s*but\b[^\n]*\b(?:reported|confirmed|applied|running)\b/i;

const DETERMINISTIC_MODEL_UNAVAILABLE_RE =
  /\b(?:model_404|model_not_found|model_unavailable|invalid\s+model\s+selection|model\s+(?:not\s+found|unavailable|does\s+not\s+exist|not\s+supported|not\s+recognized)|model\s+[^\n]{1,80}\bis\s+not\s+(?:available|supported|found|recognized)|unknown\s+model|unsupported\s+model|no\s+matching\s+model)\b/i;

const DETERMINISTIC_INVALID_REQUEST_RE =
  /\b(?:client_400_non_retryable|invalid_request_error)\b/i;

export interface DeterministicConfigRejectionInfo {
  readonly code: string;
  readonly reason: string;
  readonly detail: string;
}

export function isDeterministicConfigRejectionReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return DETERMINISTIC_CONFIG_REJECTION_REASON_RE.test(reason.trim());
}

function sanitizeConfigRejectionSummary(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 180);
}

/**
 * Detects deterministic configuration/capability rejection errors (UnsupportedOptionError,
 * ModelConfirmationError, model_unavailable, effort refusal, invalid_request_error) that must
 * fail fast on attempt 1 with a clear actionable reason instead of blind backoff retry.
 */
export function detectDeterministicConfigRejection(params: {
  structuredFailure?: {
    readonly kind?: string;
    readonly code?: string;
    readonly message?: string;
    readonly httpStatus?: number;
    readonly nonRetryable?: boolean;
    readonly invalidRequest?: boolean;
    readonly configRefused?: boolean;
  } | null;
  reason?: string | null;
  diagText?: string | null;
  stderr?: string | null;
}): DeterministicConfigRejectionInfo | null {
  const sf = params.structuredFailure ?? null;
  const reasonTrim = params.reason?.trim() ?? '';
  const combined = [sf?.message, params.diagText, params.stderr, reasonTrim]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join('\n');
  const detail = sanitizeConfigRejectionSummary(sf?.message || params.diagText || params.stderr || reasonTrim);

  const sfCode = sf?.code?.trim() ?? '';
  // Only match launcher diagnostics. Missing files inside a tool call and DNS failures are unrelated.
  if (/^(?:not_found|(?:[a-z0-9_-]+_)?cli_not_found)$/i.test(sfCode) ||
      /\bRuntime "[^"\n]+" is unavailable \(not_found\)|^(?:[a-z0-9_-]+_)?cli_not_found\b|^not_found$/im.test(combined) ||
      /(?:^|\s)spawn(?:Sync)?\s+(?:[^\n]*[/\\])?(?:claude|codex|agy|opencode|devin|kimi|pi)(?:\.exe)?\s+ENOENT\b/im.test(combined) ||
      /\b(?:claude|codex|agy|opencode|devin|kimi|pi): (?:command )?not found\b/i.test(combined)) {
    return { code: 'cli_not_found', reason: 'cli_not_found', detail };
  }
  const isAuthCandidate =
    sf?.kind === 'auth' ||
    /^(?:auth_required|cli_auth_required|unauthenticated)$/i.test(sfCode) ||
    /^cli_auth_required(?:$|:)/i.test(reasonTrim);
  const isTransientAuthNetworkOrProxy =
    isAuthCandidate &&
    isNetworkOrProxyAuthFailure({
      text: [sf?.message, params.diagText, reasonTrim].filter(Boolean).join('\n'),
      stderr: params.stderr ?? undefined,
      httpStatus: sf?.httpStatus,
      errorCode: sfCode || undefined,
    });
  if (isTransientAuthNetworkOrProxy) {
    return null;
  }
  if (sf?.kind === 'auth' || /^(?:auth_required|cli_auth_required|unauthenticated)$/i.test(sfCode)) {
    return { code: 'cli_auth_required', reason: 'cli_auth_required', detail };
  }
  if (sfCode && DETERMINISTIC_CONFIG_REJECTION_REASON_RE.test(sfCode)) {
    const reason = detail ? `${sfCode}:${detail}` : sfCode;
    return { code: sfCode, reason: reason.slice(0, 240), detail };
  }
  if (sf?.kind === 'model_unavailable') {
    const code = sfCode || 'model_unavailable';
    const reason = detail ? `${code}:${detail}` : code;
    return { code, reason: reason.slice(0, 240), detail };
  }
  const isManagedDomainFailure =
    (typeof sf?.kind === 'string' && isManagedNonConfigFailureKind(sf.kind as HarnessFailureKind)) ||
    (combined.length > 0 &&
      isManagedNonConfigFailureKind(
        classifyFailure({ message: combined, ...(sfCode ? { code: sfCode } : {}) }).kind,
      ));
  if (
    sf?.configRefused === true ||
    (!isManagedDomainFailure && (sf?.nonRetryable === true || sf?.invalidRequest === true))
  ) {
    const code = sfCode || (DETERMINISTIC_EFFORT_REFUSAL_RE.test(combined) ? 'unsupported_effort' : 'invalid_config_option');
    const reason = detail ? `${code}:${detail}` : code;
    return { code, reason: reason.slice(0, 240), detail };
  }
  if (reasonTrim && isDeterministicConfigRejectionReason(reasonTrim)) {
    const code = reasonTrim.split(':')[0] ?? 'invalid_config_option';
    return { code, reason: reasonTrim.slice(0, 240), detail: detail || reasonTrim };
  }
  if (!combined) return null;

  if (DETERMINISTIC_UNSUPPORTED_OPTION_RE.test(combined)) {
    const optMatch = /Unsupported\s+session\s+option\s+"([^"]+)"/i.exec(combined);
    const code = optMatch?.[1] ? `unsupported_option:${optMatch[1]}` : 'unsupported_option';
    return { code, reason: `${code}:${detail}`.slice(0, 240), detail };
  }
  if (DETERMINISTIC_MODEL_CONFIRMATION_RE.test(combined)) {
    const code = 'model_confirmation_failed';
    return { code, reason: `${code}:${detail}`.slice(0, 240), detail };
  }
  if (DETERMINISTIC_EFFORT_REFUSAL_RE.test(combined)) {
    const code = 'unsupported_effort';
    return { code, reason: `${code}:${detail}`.slice(0, 240), detail };
  }
  if (DETERMINISTIC_MODEL_UNAVAILABLE_RE.test(combined)) {
    const code = 'model_unavailable';
    return { code, reason: `${code}:${detail}`.slice(0, 240), detail };
  }
  if (!isManagedDomainFailure && DETERMINISTIC_INVALID_REQUEST_RE.test(combined)) {
    const code = 'invalid_config_option';
    return { code, reason: `${code}:${detail}`.slice(0, 240), detail };
  }
  return null;
}

export const NON_RETRYABLE_ACTOR_STATUSES = new Set(['killed', 'closed', 'exited', 'held']);

export function isRetryableNon429Failure(params: {
  accountFatal: unknown;
  isQuotaOrRateLimit: boolean;
  isSlotAuthExpired?: boolean;
  /** True only when a healthy failover slot exists in a runtime pool (safe to release without burning turn retries). */
  hasAuthFailoverSlot?: boolean;
  toolCallDuringHandshake?: boolean;
  effectiveInterrupted: boolean;
  interruptReason?: string | null;
  reason?: string | null;
  effectiveTimedOut: boolean;
  exitCode: number | null;
  actorStatus?: string;
  nonRetryableConfigError?: boolean;
  structuredFailure?: {
    readonly kind?: string;
    readonly code?: string;
    readonly message?: string;
    readonly httpStatus?: number;
    readonly nonRetryable?: boolean;
    readonly invalidRequest?: boolean;
    readonly configRefused?: boolean;
  } | null;
}): boolean {
  // Credit/billing exhaustion is deterministic until the account is changed.
  // Keep the pending inbox for an explicit resume instead of burning retries.
  if (isBillingFailure(params.structuredFailure)) return false;
  const sfIsTransientAuthNetworkOrProxy = Boolean(
    params.structuredFailure &&
      (params.structuredFailure.kind === 'auth' ||
        /^(?:auth_required|cli_auth_required|unauthenticated)(?:$|:)/i.test(params.structuredFailure.code?.trim() ?? '')) &&
      isNetworkOrProxyAuthFailure({
        text: params.structuredFailure.message,
        httpStatus: params.structuredFailure.httpStatus,
        errorCode: params.structuredFailure.code,
      }),
  );
  if (
    params.toolCallDuringHandshake ||
    params.nonRetryableConfigError ||
    params.reason?.trim() === 'tool_call_during_handshake' ||
    params.interruptReason?.trim() === 'tool_call_during_handshake' ||
    params.reason?.trim() === 'context_length' ||
    params.accountFatal ||
    params.isQuotaOrRateLimit ||
    params.isSlotAuthExpired ||
    isTerminalCliFailureReason(params.reason) ||
    isHardStopFatalReason(params.reason) ||
    isHardStopFatalReason(params.interruptReason) ||
    isDeterministicConfigRejectionReason(params.reason) ||
    isDeterministicConfigRejectionReason(params.interruptReason) ||
    Boolean(
      params.structuredFailure &&
        !sfIsTransientAuthNetworkOrProxy &&
        (params.structuredFailure.configRefused === true ||
          params.structuredFailure.kind === 'model_unavailable' ||
          isDeterministicConfigRejectionReason(params.structuredFailure.code) ||
          (!(
            typeof params.structuredFailure.kind === 'string' &&
            isManagedNonConfigFailureKind(params.structuredFailure.kind as HarnessFailureKind)
          ) &&
            (params.structuredFailure.nonRetryable === true ||
              params.structuredFailure.invalidRequest === true))),
    )
  ) {
    return false;
  }
  if (params.actorStatus && NON_RETRYABLE_ACTOR_STATUSES.has(params.actorStatus)) {
    return false;
  }
  if (params.effectiveInterrupted) {
    return !isNonRetryableInterruptReason(params.interruptReason ?? params.reason);
  }
  return Boolean(params.effectiveTimedOut || params.exitCode !== 0);
}
