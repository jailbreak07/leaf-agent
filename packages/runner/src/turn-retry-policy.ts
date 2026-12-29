// Bounded at-least-once turn retry policy for non-429 failures & involuntary interruptions:
//   - Tracks per-seq retry attempts durably via Kernel's `turn_attempts` + `turn_attempt_inbox` tables (survives restarts).
//   - Computes exponential backoff (default 5s / 15s / 45s, configurable via env/options).
//   - Builds the interrupted-turn inspection banner warning the actor about potential partial side effects.
//   - Builds the retry-exhausted escalation alert posted to parentId (or active root / 'user' fallback).

import { groupOwnerThreads } from './boundary-client.ts';
import type { TurnTimeoutSnapshot } from './turn-watchdog.ts';
import {
  chatStopScope,
  isSyntheticInboxKind,
} from '../../platform/src/owner-inbox.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../platform/src/turn-target.ts';
import {
  classifyFailure,
  isDeterministicConfigRefusal,
  isBillingFailure,
  isManagedNonConfigFailureKind,
  isNetworkOrProxyAuthFailure,
  redactSecrets,
  type HarnessFailureKind,
} from '../../harness/src/contracts/failure.ts';
import {
  findPriorAttemptsBySeqInDb,
  isShutdownInterruption,
  type KernelPriorTurnRetry,
  type KernelSeqPriorRetry,
  type PerSeqSettlementErrorMeta,
  type TurnAttemptStatus,
} from '../../kernel/src/scheduler/turn-attempts.ts';
import type { InboxPostInput, TurnRecoverySource } from '../../kernel/src/index.ts';
import { EXCLUDED_USER_REPLY_KINDS } from '../../store/src/owner-inbox.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from './store-ro.ts';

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

const HARD_STOP_FATAL_REASON_RE =
  /^(?:account_fatal|engine_halted_fatal|engine\.halt|engine_halt)(?:$|[^a-z0-9])/i;

const TRANSIENT_TURN_FAILURE_RE =
  /(?:^|[^a-z0-9])(?:turn_timeout|timeout|timed?\s*out|watchdog|econnreset|econnrefused|econnaborted|etimedout|esockettimedout|epipe|enetunreach|ehostunreach|enetdown|eai_again|enotfound|deadline[_\s]+exceeded|fetch\s+failed|other\s+side\s+closed|premature\s+close|broken\s+pipe|unexpected\s+eof|no\s+route\s+to\s+host|und_err_[a-z0-9_]+|connection_failed|socket\s+(?:closed|hang\s*up|error|disconnected)|stream\s+input\s+cancelled|context\s+canceled|context\s+cancelled|upstream\s+network\s+error|connection\s+(?:reset|closed|refused|dropped|lost|failed)|temporarily\s+unavailable|service\s+unavailable|bad\s+gateway|gateway\s+timeout|overloaded|internal\s+server\s+error|http\s*50[0234]|50[234]|proxy[_-](?:error|timeout|failed|connect|tunnel)|socks[45]a?|execd_disconnected|kernel_restart_mid_turn|runner_disconnect|sigterm|sigkill|aborted|interrupted|session_in_use|already\s+has\s+an?\s+active\s+writer|sessionunavailableerror[^\n]*in_use)(?:$|[^a-z0-9])/i;

export function isHardStopFatalReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return HARD_STOP_FATAL_REASON_RE.test(reason.trim());
}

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

export function shellTimeoutRecoveryReason(snapshot?: TurnTimeoutSnapshot): string | undefined {
  if (snapshot?.reason !== 'turn_timeout:no_output' && snapshot?.reason !== 'turn_timeout:hard_limit') return;
  const shell = snapshot.activeTools.findLast(t => ['run_command', 'commandExecution', 'bash', 'Bash'].includes(t.toolName));
  if (!shell) return;
  // Only the watchdog's allowlisted summary may enter prompts or parent alerts.
  const limit = snapshot.reason === 'turn_timeout:hard_limit' ? 'turn reached its limit of' : 'no runner activity for';
  return `${snapshot.reason} [shell] ${shell.toolName} ${shell.inputSummary}, ${limit} ${snapshot.thresholdMs / 1000}s. Check partial results. Split or time-box the command, or report the blocker. Do not replay unchanged.`;
}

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

export function isIntentionalPreemptionInterruptReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  const r = reason.trim();
  return r === 'user_input_interrupt' || r === 'inbox_interrupt';
}

const USER_STOP_INTERRUPT_REASONS = new Set([
  'owner_stop_preview',
  'owner_stop_worker',
  'stopped',
  'cancelled',
  'canceled',
  'aborted',
]);

/**
 * Returns true when `reason` is an explicit user/Owner stop or cancellation reason
 * (e.g. Console Stop `owner_stop`/`owner_stopped`/`user_stop`/`owner_stop_preview`,
 * or terminal stop reasons `stopped`/`cancelled`/`aborted`) that must NEVER be
 * auto-retried and must drain the claimed trigger inbox batch.
 */
export function isUserStopInterruptReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  const r = reason.trim().toLowerCase();
  return chatStopScope(r) !== null || USER_STOP_INTERRUPT_REASONS.has(r);
}

export function isNonRetryableInterruptReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  const r = reason.trim();
  return (
    isIntentionalPreemptionInterruptReason(r) ||
    isUserStopInterruptReason(r) ||
    isHardStopFatalReason(r) ||
    r === 'tool_call_during_handshake' ||
    r === 'max_steps_reached' ||
    r === 'actor_killed' ||
    r === 'actor_closed' ||
    r === 'actor_missing' ||
    r === 'killed'
  );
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

export function buildInterruptedTurnRecoveryBanner(params: {
  attempt: number;
  maxAttempts: number;
  priorReason: string;
  inboxSeqs: readonly number[];
  interrupted?: boolean;
  perSeqPrior?: Record<string, KernelSeqPriorRetry>;
}): string {
  const seqLabel = params.inboxSeqs.join(', ');
  const sanitizeReason = (r: string) => r.replace(/\s+/g, ' ').trim().slice(0, 240);

  // Group affected seqs by their individual prior history so heterogeneous failures
  // (e.g., seq A failed with X, seq B interrupted with Y) are never misattributed to one shared reason.
  type BannerGroup = {
    seqs: number[];
    attempt: number;
    interrupted: boolean;
    reason: string;
  };
  const groups: BannerGroup[] = [];
  if (params.perSeqPrior && params.inboxSeqs.length > 0) {
    const groupMap = new Map<string, BannerGroup>();
    for (const seq of params.inboxSeqs) {
      const sp = params.perSeqPrior[String(seq)];
      if (!sp) continue;
      const seqAttempt = Math.max(1, sp.attempt + 1);
      const seqInterrupted = Boolean(sp.interrupted);
      const seqReason = sanitizeReason(sp.reason || params.priorReason);
      const key = `${seqAttempt}|${seqInterrupted ? '1' : '0'}|${seqReason}`;
      const existing = groupMap.get(key);
      if (existing) {
        existing.seqs.push(seq);
      } else {
        const next: BannerGroup = {
          seqs: [seq],
          attempt: seqAttempt,
          interrupted: seqInterrupted,
          reason: seqReason,
        };
        groupMap.set(key, next);
        groups.push(next);
      }
    }
  }

  if (groups.length > 1) {
    const breakdown = groups.map((g) => {
      const gKind = g.interrupted ? 'was interrupted' : 'failed';
      return `- seq [${g.seqs.join(', ')}]: ${gKind} (attempt ${g.attempt}/${params.maxAttempts}; prior failure: ${g.reason})`;
    });
    return [
      '<interrupted-turn-recovery>',
      `WARNING: Previous turn attempts did not complete (max attempt ${params.attempt}/${params.maxAttempts}).`,
      `Affected inbox seq(s): [${seqLabel}].`,
      ...breakdown,
      'Partial side effects from the prior attempt (such as git commits, file edits, sent messages, or issue updates) MAY ALREADY HAVE TAKEN EFFECT.',
      'Before re-running any action, you MUST inspect current live state (e.g. git status/log, modified files, recent messages, and issue status) and avoid duplicating already-completed work.',
      '</interrupted-turn-recovery>',
    ].join('\n');
  }

  const single = groups.length === 1 ? groups[0]! : null;
  const effectiveInterrupted = single ? single.interrupted : Boolean(params.interrupted);
  const effectiveAttempt = single ? single.attempt : params.attempt;
  const cleanReason = single ? single.reason : sanitizeReason(params.priorReason);
  const kind = effectiveInterrupted ? 'was interrupted' : 'failed';
  return [
    '<interrupted-turn-recovery>',
    `WARNING: The previous turn attempt ${kind} (attempt ${effectiveAttempt}/${params.maxAttempts}; prior failure: ${cleanReason}).`,
    `Affected inbox seq(s): [${seqLabel}].`,
    'Partial side effects from the prior attempt (such as git commits, file edits, sent messages, or issue updates) MAY ALREADY HAVE TAKEN EFFECT.',
    'Before re-running any action, you MUST inspect current live state (e.g. git status/log, modified files, recent messages, and issue status) and avoid duplicating already-completed work.',
    '</interrupted-turn-recovery>',
  ].join('\n');
}

export interface InboxPreviewItem {
  seq: number;
  senderId: string;
  kind: string;
  preview: string;
}

export function buildInboxPreview(peekedInbox: readonly InboxRecord[], maxItems = 8): InboxPreviewItem[] {
  return peekedInbox.slice(0, maxItems).map((item) => {
    const raw =
      typeof item.payload.goal === 'string'
        ? item.payload.goal
        : typeof item.payload.text === 'string'
          ? item.payload.text
          : JSON.stringify(item.payload);
    return {
      seq: item.seq,
      senderId: item.senderId,
      kind: item.kind,
      preview: raw.replace(/\s+/g, ' ').trim().slice(0, 200),
    };
  });
}

export function isRetryExhaustedAlertBatch(
  peekedInbox: readonly Pick<InboxRecord, 'kind' | 'payload'>[],
): boolean {
  return (
    peekedInbox.length > 0 &&
    peekedInbox.every((item) => item.kind === 'alert' && item.payload?.event === 'turn.retry_exhausted')
  );
}

export function resolveEscalationTargetActorId(
  store: ReadOnlyLocalStore,
  actor: Pick<ActorRecord, 'id' | 'kind' | 'parentId'>,
): string {
  const parent = actor.parentId?.trim();
  if (parent && parent !== actor.id) {
    try {
      const parentRow = store.db
        .prepare(
          `SELECT id FROM actors WHERE id = ? AND status NOT IN ('exited', 'killed', 'closed', 'held')`,
        )
        .get(parent) as { id: string } | undefined;
      if (parentRow?.id) return parentRow.id;
    } catch {
      // Fall through to active root / 'user' fallback
    }
  }
  if (actor.kind !== 'root') {
    try {
      const rootRow = store.db
        .prepare(
          `SELECT id FROM actors WHERE kind = 'root' AND status NOT IN ('exited', 'killed', 'closed', 'held') ORDER BY updated_at DESC LIMIT 1`,
        )
        .get() as { id: string } | undefined;
      if (rootRow?.id && rootRow.id !== actor.id) return rootRow.id;
    } catch {
      // Fallback to 'user' if root lookup fails
    }
  }
  return 'user';
}

export const DEFAULT_RETRY_ALERT_DETAIL_MAX_CHARS = 280;

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const NON_WHITESPACE_CTRL_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const RETRY_ALERT_EXTRA_REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b((?:set-)?cookie)\s*:\s*[^\r\n]+/gi, '$1: [REDACTED]'],
  [/\b(cookie)\s*=\s*[^\s;,]+/gi, '$1=[REDACTED]'],
  [/\b(Bearer)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]'],
  [/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g, '[REDACTED]'],
  [/(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{10,}(?![0-9A-Za-z_-])/g, '[REDACTED]'],
];

/**
 * Extracts a concise, single-paragraph, ANSI-stripped, secret-redacted diagnostic excerpt
 * from CLI/provider stderr or diagText for retry-exhausted alert cards.
 */
export function formatRetryAlertDetail(
  rawDetail: string | null | undefined,
  reason?: string | null,
  maxChars = DEFAULT_RETRY_ALERT_DETAIL_MAX_CHARS,
): string | undefined {
  if (typeof rawDetail !== 'string' || rawDetail.trim().length === 0) return undefined;
  const stripped = rawDetail.replace(ANSI_ESCAPE_RE, '').replace(NON_WHITESPACE_CTRL_RE, '');
  let redacted = redactSecrets(stripped);
  for (const [pattern, replacement] of RETRY_ALERT_EXTRA_REDACT_RULES) {
    redacted = redacted.replace(pattern, replacement);
  }
  const collapsed = redacted.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  const normalizedReason = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  if (normalizedReason && collapsed.toLowerCase() === normalizedReason.toLowerCase()) {
    return undefined;
  }
  const limit = Math.max(16, Math.floor(maxChars));
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, Math.max(1, limit - 3)).trimEnd()}...`;
}

export function buildRetryExhaustedAlert(params: {
  issueId?: string | null;
  actor: Pick<ActorRecord, 'id' | 'name' | 'kind' | 'parentId'>;
  targetActorId: string;
  reason: string;
  detail?: string | null;
  attempts: number;
  maxAttempts: number;
  peekedInbox: readonly InboxRecord[];
  circuitBreakerTripped?: boolean;
  consecutiveSameErrorCount?: number;
  errorSignature?: string;
  ts?: number;
}): InboxPostInput {
  const inboxSeqs = params.peekedInbox.map((i) => i.seq);
  const inboxPreview = buildInboxPreview(params.peekedInbox);
  const cleanReason = params.reason.replace(/\s+/g, ' ').trim().slice(0, 400);
  const cleanDetail = formatRetryAlertDetail(params.detail, cleanReason);
  const previewText = inboxPreview
    .map((p) => `#${p.seq} (${p.senderId}/${p.kind}): ${p.preview || '(empty)'}`)
    .join('; ');
  const actorLabel =
    params.actor.name && params.actor.name !== params.actor.id
      ? `${params.actor.name} (${params.actor.id})`
      : params.actor.id;
  const breakerSuffix = params.circuitBreakerTripped
    ? ` [same-error no-progress circuit breaker tripped after ${params.consecutiveSameErrorCount ?? params.attempts} consecutive identical failures]`
    : '';
  const detailSegment = cleanDetail
    ? ` Details: ${cleanDetail}${cleanDetail.endsWith('.') ? '' : '.'}`
    : '';
  const isUserTarget = params.targetActorId === 'user' || params.targetActorId === 'owner';
  const firstPreview = inboxPreview
    .map((p) => p.preview.trim())
    .find((p) => p.length > 0 && !p.startsWith('{') && !p.startsWith('['));
  const userPreviewSuffix = firstPreview
    ? `\n\n未完成的消息：${firstPreview.length > 120 ? `${firstPreview.slice(0, 117).trimEnd()}...` : firstPreview}`
    : '';
  const isOutputTruncated = cleanReason === 'output_truncated';
  const missing = /^cli_not_found(?::([a-z0-9_-]+))?$/i.exec(cleanReason);
  const auth = /^(?:([a-z0-9_-]+)_cli_auth_required|delegate_auth_required:([a-z0-9_-]+)|cli_auth_required(?::([a-z0-9_-]+))?)$/i.exec(cleanReason);
  const cli = missing?.[1] || auth?.[1] || auth?.[2] || auth?.[3] || '当前引擎';
  const userText = missing
    ? `找不到 ${cli} 命令。请在运行 Leaf 的电脑上安装该 CLI 并检查 PATH，或在设置中切换到已就绪的引擎，然后重新发送消息。${userPreviewSuffix}`
    : auth
    ? `${cli} 未登录或登录已失效。请重新登录，或在设置中切换到已就绪的引擎，然后重新发送消息。${userPreviewSuffix}`
    : isOutputTruncated
    ? `模型输出达到长度上限被截断（stopReason=length），为避免返回残缺内容，系统已停止本轮重试。建议将请求拆分或要求精简输出后重试。${userPreviewSuffix}`
    : params.circuitBreakerTripped
      ? `刚才的消息连续多次遇到相同故障，系统已自动停止重试，避免持续空转。请检查引擎安装和登录状态，或在设置中切换引擎后重发。${userPreviewSuffix}`
      : `刚才的消息在自动重试 ${params.attempts} 次后仍未能成功处理，系统已停止本轮重试。建议稍后重新发送一次请求；如果持续出现，再检查运行环境或账号状态。${userPreviewSuffix}`;
  const internalText = `ALERT: Turn retry exhausted for ${actorLabel} after ${params.attempts}/${params.maxAttempts} attempts${breakerSuffix} (reason: ${cleanReason}).${detailSegment} Affected inbox seq(s): [${inboxSeqs.join(', ')}]. Preview: ${previewText}`;
  return {
    targetActorId: params.targetActorId,
    senderId: params.actor.id,
    kind: 'alert',
    readUrgency: 'now',
    ...(params.issueId ? { refId: params.issueId } : {}),
    dedupKey: `turn_retry_exhausted:${params.actor.id}:${inboxSeqs.slice(0, 32).join(',')}`,
    payload: {
      event: 'turn.retry_exhausted',
      ...(params.issueId ? { issueId: params.issueId } : {}),
      priority: 'high',
      actorId: params.actor.id,
      actorName: params.actor.name,
      parentId: params.actor.parentId,
      reason: cleanReason,
      ...(cleanDetail ? { detail: cleanDetail } : {}),
      attempts: params.attempts,
      maxAttempts: params.maxAttempts,
      ...(params.circuitBreakerTripped
        ? {
            circuitBreakerTripped: true,
            consecutiveSameErrorCount: params.consecutiveSameErrorCount ?? params.attempts,
            ...(params.errorSignature ? { errorSignature: params.errorSignature } : {}),
          }
        : {}),
      inboxSeqs,
      inboxPreview,
      ts: params.ts ?? Date.now(),
      text: isUserTarget ? userText : internalText,
    },
  };
}

export const DELIVERY_HINT_INBOX_KIND = 'delivery_hint' as const;

export const DEFAULT_DELIVERY_HINT_TEXT =
  'Previous turn ended without calling `ctx post --to user` or `ctx issue say <Ixxxx> --to user`, so nothing was delivered to the Owner. Send your reply explicitly via `ctx post --to user` (for main chat) or `ctx issue say <Ixxxx> --to user` (for issue threads) instead of bare text output.';

const NON_DELIVERY_INBOX_KINDS = new Set([
  'alarm',
  'idle_sweep',
  'wait.satisfied',
  'issue.read',
  'drain',
  'seen',
  'compact',
  'memory.changed',
  'settings.update',
  DELIVERY_HINT_INBOX_KIND,
]);

export interface ZeroDeliveryToolStep {
  readonly kind?: string;
  readonly status?: string;
  readonly toolName?: string;
  readonly summary?: string;
  readonly detail?: string;
  readonly output?: string;
}

export interface FailedIssueSayTarget {
  /** Normalized issue ID (e.g. `I42`), or `null` when the target issue could not be parsed statically. */
  readonly issueId: string | null;
  /** Whether the failed `ctx issue say` explicitly targeted `user`/`owner`, explicitly targeted a non-user actor, or left `--to` implicit. */
  readonly toScope: 'user' | 'implicit' | 'non_user';
}

export interface FailedWritebackSummary {
  readonly totalWritebackErrors: number;
  readonly failedPostCount: number;
  readonly failedPostToUserCount: number;
  readonly failedIssueSayCount: number;
  readonly failedIssueSayTargets: readonly FailedIssueSayTarget[];
  readonly sampleError: string | null;
}

const ISSUE_SAY_VALUE_FLAGS = new Set([
  '--to',
  '--cc',
  '--handoff',
  '--reply-to',
  '--resolve',
  '--idempotency-key',
  '--file',
  '--body-file',
  '-f',
  '--text',
  '--body',
  '--message',
  '-m',
]);

const DIRECT_ISSUE_SAY_TOOL_RE = /^(?:issue_say|ctx_issue_say|leaf_ctx_issue_say|issue_reply|issue_comment)$/i;
const DIRECT_ISSUE_MUTATION_TOOL_RE =
  /^(?:(?:leaf_)?ctx_)?issue_(?:set|create|update|close|reopen|say|comment|reply|approve|reject)$/i;
const DIRECT_POST_TOOL_RE = /^(?:post|post_message|ctx_post|leaf_ctx_post)$/i;
const SHELL_WRAPPER_RE =
  /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)|env|exec)\s+)*(?:[^\s"'`;&|()]*\/)?(?:ba|z|da|a)?sh\s+-[a-zA-Z]*c[a-zA-Z]*\s+(['"])([\s\S]*)\1\s*$/i;
const CTX_CMD_START_RE =
  /^(?:(?:if|!)\s+)?(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)|env|exec)\s+)*(?:[^\s"'`;&|()]*\/)?ctx(?:\s+([\s\S]*))?$/i;

export function isPassiveCcInboxMessage(item: Pick<InboxRecord, 'payload'>): boolean {
  return item.payload?.cc === true;
}

export function isMeaningfulInboxDeliveryKind(kind: string | null | undefined): boolean {
  const norm = (kind ?? '').trim().toLowerCase();
  return norm.length > 0 && !NON_DELIVERY_INBOX_KINDS.has(norm);
}

type TurnDelivery = Pick<InboxPostInput, 'targetActorId' | 'kind' | 'refId' | 'payload' | 'deliverAt' | 'ownerSignal'> & {
  seq?: number;
};

/** null denotes main chat. undefined means no visible Owner reply. */
export function ownerReplyThread(m: TurnDelivery): string | null | undefined {
  if (m.targetActorId.trim() !== 'user') return undefined;
  const kind = m.kind.trim().toLowerCase();
  if (EXCLUDED_USER_REPLY_KINDS.has(kind) || !isMeaningfulInboxDeliveryKind(kind)) return undefined;
  if (kind !== 'issue.closed' && isSyntheticInboxKind(kind)) return undefined;
  if (m.deliverAt && m.deliverAt > Date.now()) return undefined;
  const payload = m.payload as Record<string, unknown> | undefined;
  if (payload?.when || payload?._schedule || payload?.cancelled) return undefined;
  // A close notification is inserted by issue.close itself, never a pending post.
  if (kind === 'issue.closed' && (!m.seq || !Number.isSafeInteger(payload?.closeEventId))) return undefined;
  if (payload && kind !== 'issue.closed' && ![payload.text, payload.body].some(v => typeof v === 'string' && v.trim())) {
    return undefined;
  }
  if (payload?.cc || m.ownerSignal === 'quiet' || payload?.signal === 'quiet') return undefined;
  // The main feed excludes *all* references and non-empty about fields.
  // Quotes belong in payload.replyTo. Issue replies are selected by ref_id.
  const ref = m.refId?.trim();
  if (ref) return /^I\d+$/i.test(ref) ? ref.toUpperCase() : undefined;
  if (kind === 'issue_say' || kind === 'issue.closed' || String(payload?.about ?? '').trim()) return undefined;
  return null;
}

/** Match committed and pending replies to their originating conversation, including State-A resumes. */
export function unansweredOwnerThreads(
  inputs: readonly InboxRecord[], deliveries: readonly TurnDelivery[], sampledAfter?: ReadonlyMap<number, number>,
) {
  const threads = groupOwnerThreads(inputs);
  for (const m of deliveries) {
    if (!threads.size) break;
    const issueId = ownerReplyThread(m);
    if (issueId === undefined) continue;
    const rows = threads.get(issueId);
    if (!rows) continue;
    // Only fresh inserts have no seq. Replays retain their original sampling cutoff.
    const replySeq = m.seq;
    const later = replySeq === undefined ? [] : rows.filter(row => (sampledAfter?.get(row.seq) ?? row.seq) >= replySeq);
    if (later.length) threads.set(issueId, later);
    else threads.delete(issueId);
  }
  return threads;
}

function splitShellCommandSegments(raw: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        cur += raw[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && raw[i + 1] === '&') || (ch === '|' && raw[i + 1] === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function normalizeStaticIssueId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const m = /^#?(?:I)?(\d+)$/i.exec(trimmed);
  return m?.[1] ? `I${m[1]}` : null;
}

export function normalizeIssueRefId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  return normalizeStaticIssueId(trimmed) ?? trimmed.toUpperCase();
}

function tokenizeShellArgs(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let inToken = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        cur += raw[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      cur += raw[++i]!;
      inToken = true;
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

function parseIssueSayArgs(rawArgs: string): FailedIssueSayTarget {
  const tokens = tokenizeShellArgs(rawArgs);
  let issueId: string | null = null;
  let sawFirstPositional = false;
  let hasUserTarget = false;
  let hasExplicitTo = false;

  const inspectToValue = (val: string) => {
    const recipients = val
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (recipients.length > 0) {
      hasExplicitTo = true;
      if (recipients.some((r) => r === 'user' || r === 'owner')) {
        hasUserTarget = true;
      }
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!tok) continue;
    if (/^(?:\d*<<|\d*>>?|<)/.test(tok)) {
      if ((tok === '<<' || tok === '<<-' || tok === '>' || tok === '>>' || tok === '<') && i + 1 < tokens.length) {
        i += 1;
      }
      continue;
    }
    if (tok === '--') {
      if (!sawFirstPositional && i + 1 < tokens.length) {
        sawFirstPositional = true;
        issueId = normalizeStaticIssueId(tokens[i + 1]);
      }
      break;
    }
    if (tok.startsWith('-')) {
      const eqIdx = tok.indexOf('=');
      const flagName = (eqIdx >= 0 ? tok.slice(0, eqIdx) : tok).toLowerCase();
      const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined;
      if (flagName === '--to') {
        const val = inlineVal ?? (i + 1 < tokens.length ? tokens[++i]! : '');
        inspectToValue(val);
        continue;
      }
      if (flagName === '--handoff') {
        const val = (inlineVal ?? (i + 1 < tokens.length ? tokens[++i]! : '')).trim().toLowerCase();
        if (val === 'user' || val === 'owner') {
          hasUserTarget = true;
        }
        continue;
      }
      if (flagName === '--notify' || flagName === '--needs-reply' || flagName === '--needs-decision') {
        hasUserTarget = true;
        continue;
      }
      if (ISSUE_SAY_VALUE_FLAGS.has(flagName)) {
        if (inlineVal === undefined && i + 1 < tokens.length) {
          i += 1;
        }
        continue;
      }
      continue;
    }
    if (!sawFirstPositional) {
      sawFirstPositional = true;
      issueId = normalizeStaticIssueId(tok);
    }
  }

  const toScope: FailedIssueSayTarget['toScope'] = hasUserTarget
    ? 'user'
    : hasExplicitTo
      ? 'non_user'
      : 'implicit';
  return { issueId, toScope };
}

function parseDirectIssueSayTarget(commandText: string): FailedIssueSayTarget {
  const idMatch = /"(?:issueId|issue_id|refId|id)"\s*:\s*"([^"]+)"/i.exec(commandText);
  const issueId = normalizeStaticIssueId(idMatch?.[1]);
  const hasUserTarget =
    /"(?:to|targetActorId|handoff)"\s*:\s*"(?:[^"]*,\s*)?(?:user|owner)(?:\s*,[^"]*)?"/i.test(commandText) ||
    /"(?:needsReply|needs_reply|notify)"\s*:\s*true/i.test(commandText);
  const hasExplicitTo = /"(?:to|targetActorId)"\s*:\s*"[^"]+"/i.test(commandText);
  const toScope: FailedIssueSayTarget['toScope'] = hasUserTarget
    ? 'user'
    : hasExplicitTo
      ? 'non_user'
      : 'implicit';
  return { issueId, toScope };
}

function dedupeFailedIssueSayTargets(targets: readonly FailedIssueSayTarget[]): FailedIssueSayTarget[] {
  const seen = new Set<string>();
  const out: FailedIssueSayTarget[] = [];
  for (const t of targets) {
    const key = `${t.issueId ?? ''}:${t.toScope}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

function classifyCtxCommandString(rawCmd: string): {
  failedPost: boolean;
  failedPostToUser: boolean;
  failedIssueSay: boolean;
  failedIssueSayTargets: FailedIssueSayTarget[];
  issueMutation: boolean;
} {
  let failedPost = false;
  let failedPostToUser = false;
  let failedIssueSay = false;
  const failedIssueSayTargets: FailedIssueSayTarget[] = [];
  let issueMutation = false;
  const queue = splitShellCommandSegments(rawCmd);
  let inspected = 0;
  while (queue.length > 0 && inspected < 32) {
    inspected += 1;
    const rawSeg = queue.shift()!.replace(/^\(\s*/, '').trim();
    if (!rawSeg) continue;
    const shellMatch = SHELL_WRAPPER_RE.exec(rawSeg);
    if (shellMatch?.[2]) {
      queue.push(...splitShellCommandSegments(shellMatch[2]));
      continue;
    }
    const ctxMatch = CTX_CMD_START_RE.exec(rawSeg);
    if (!ctxMatch) continue;
    const rest = (ctxMatch[1] ?? '').trim();
    const sayMatch = /^issue\s+(?:say|comment|reply)(?:\s+([\s\S]*))?$/i.exec(rest);
    if (sayMatch) {
      failedIssueSay = true;
      issueMutation = true;
      failedIssueSayTargets.push(parseIssueSayArgs(sayMatch[1] ?? ''));
      continue;
    }
    if (/^issue\s+(?:set|create|update|close|reopen|approve|reject)(?=\s|$)/i.test(rest)) {
      issueMutation = true;
      continue;
    }
    if (/^post(?=\s|$)/i.test(rest)) {
      const postArgs = rest.slice(4);
      const hasToFlag = /(?:^|\s)--to(?=\s|=|$)/i.test(postArgs);
      const hasWaitsFlag = /(?:^|\s)--waits(?=\s|=|$)/i.test(postArgs);
      if (hasWaitsFlag && !hasToFlag) continue;
      failedPost = true;
      const toMatches = postArgs.matchAll(/(?:^|\s)--to(?:=|\s+)["']?([^\s"'`;&|]+)/gi);
      for (const m of toMatches) {
        const recipients = (m[1] ?? '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        if (recipients.some((r) => r === 'user' || r === 'owner')) {
          failedPostToUser = true;
        }
      }
    }
  }
  return { failedPost, failedPostToUser, failedIssueSay, failedIssueSayTargets, issueMutation };
}

/**
 * Detects whether a turn successfully completed at least one mutating issue operation
 * (e.g. `ctx issue set|create|close|reopen|say` or direct `issue_*` tool) so internal
 * issue-management turns never false-positive as "zero delivery".
 */
export function inspectCompletedIssueMutationSteps(
  toolSteps: readonly ZeroDeliveryToolStep[],
): boolean {
  for (const step of toolSteps) {
    if (step.kind !== undefined && step.kind !== 'tool') continue;
    if (step.status !== 'done') continue;
    const toolName = (step.toolName ?? '').trim();
    if (DIRECT_ISSUE_MUTATION_TOOL_RE.test(toolName)) {
      return true;
    }
    const commandParts = [step.summary, step.detail].filter(
      (s): s is string => typeof s === 'string' && s.trim().length > 0,
    );
    if (commandParts.length > 0 && classifyCtxCommandString(commandParts.join('\n')).issueMutation) {
      return true;
    }
  }
  return false;
}

/**
 * Inspects failed tool steps in a turn to distinguish writeback failures (`ctx post`, `ctx issue say`,
 * and direct post/issue_say tools) from unrelated non-writeback tool errors (e.g. `rg` exit 1).
 */
export function inspectZeroDeliveryToolErrors(
  toolSteps: readonly ZeroDeliveryToolStep[],
): FailedWritebackSummary {
  let failedPostCount = 0;
  let failedPostToUserCount = 0;
  let failedIssueSayCount = 0;
  const failedIssueSayTargets: FailedIssueSayTarget[] = [];
  let sampleError: string | null = null;

  for (const step of toolSteps) {
    if (step.kind !== undefined && step.kind !== 'tool') continue;
    if (step.status !== 'error') continue;
    const toolName = (step.toolName ?? '').trim();
    const detailText = typeof step.detail === 'string' && step.detail.trim().length > 0 ? step.detail : '';
    const summaryText = typeof step.summary === 'string' && step.summary.trim().length > 0 ? step.summary : '';
    const commandText = [detailText, summaryText].filter(Boolean).join('\n');
    let isPost = false;
    let isPostToUser = false;
    let isIssueSay = false;
    const stepIssueSayTargets: FailedIssueSayTarget[] = [];

    if (DIRECT_ISSUE_SAY_TOOL_RE.test(toolName)) {
      isIssueSay = true;
      stepIssueSayTargets.push(parseDirectIssueSayTarget(commandText));
    } else if (DIRECT_POST_TOOL_RE.test(toolName)) {
      isPost = true;
      if (/(?:"(?:to|targetActorId)"\s*:\s*"(?:[^"]*,\s*)?(?:user|owner)(?:\s*,[^"]*)?")/i.test(commandText)) {
        isPostToUser = true;
      }
    }

    if (detailText || summaryText) {
      // Prefer full `detail` over potentially truncated `summary`; only fall back to `summary`
      // when `detail` is absent or does not contain a writeback command.
      const primary = detailText ? classifyCtxCommandString(detailText) : null;
      const primaryHasWriteback = Boolean(primary && (primary.failedPost || primary.failedIssueSay));
      const classified = primaryHasWriteback
        ? primary!
        : summaryText
          ? classifyCtxCommandString(summaryText)
          : primary!;
      if (classified.failedPost) isPost = true;
      if (classified.failedPostToUser) isPostToUser = true;
      if (classified.failedIssueSay) {
        isIssueSay = true;
        stepIssueSayTargets.push(...classified.failedIssueSayTargets);
      }
    } else if (typeof step.output === 'string' && step.output.trim()) {
      // Fallback only when neither summary nor detail is present on the tool step.
      const outSayMatch = /\bctx\s+issue\s+(?:say|comment|reply)\b([^\n;&|]*)/i.exec(step.output);
      if (outSayMatch) {
        isIssueSay = true;
        stepIssueSayTargets.push(parseIssueSayArgs(outSayMatch[1] ?? ''));
      }
      if (/\bctx\s+post\b/i.test(step.output)) {
        isPost = true;
        if (/--to(?:=|\s+)(?:user|owner)\b/i.test(step.output)) isPostToUser = true;
      }
    }

    if (isPost || isIssueSay) {
      if (isPost) failedPostCount += 1;
      if (isPostToUser) failedPostToUserCount += 1;
      if (isIssueSay) {
        failedIssueSayCount += 1;
        failedIssueSayTargets.push(...stepIssueSayTargets);
      }
      if (!sampleError) {
        const excerpt = (step.output ?? step.detail ?? step.summary ?? '').trim();
        if (excerpt) sampleError = excerpt.slice(0, 400);
      }
    }
  }

  return {
    totalWritebackErrors: failedPostCount + failedIssueSayCount,
    failedPostCount,
    failedPostToUserCount,
    failedIssueSayCount,
    failedIssueSayTargets: dedupeFailedIssueSayTargets(failedIssueSayTargets),
    sampleError,
  };
}

export interface ZeroDeliveryGuardDecision {
  readonly triggered: boolean;
  readonly reason?:
    | 'zero_delivery_after_tool_error'
    | 'zero_delivery_clean_exit'
    | 'writeback_delivery_failed';
  readonly alerts?: InboxPostInput[];
  /** Corrective hint injected into the actor's own inbox on `zero_delivery_clean_exit` (1-shot waking `now` on first miss, `next` if already hinted). */
  readonly deliveryHint?: InboxPostInput;
  readonly failedWriteback?: FailedWritebackSummary;
}

function buildDeliveryHintText(targets: ReadonlyArray<{ issueId: string | null | undefined; seqs: readonly number[] }>): string {
  const describe = (t: { issueId: string | null | undefined; seqs: readonly number[] }) => {
    const seqSuffix = t.seqs.length > 0 ? ` (inbox seq ${t.seqs.join(', ')})` : '';
    return t.issueId ? `${t.issueId}${seqSuffix}` : `main chat${seqSuffix}`;
  };
  if (targets.length === 1) {
    const only = targets[0]!;
    if (only.issueId) {
      return `Previous turn ended without sending an explicit reply to the Owner on ${describe(only)}. Nothing was shown to the Owner. Reply now via \`ctx issue say ${only.issueId} --to user\` (or if you delegated work, send a brief progress note or register \`ctx wait\`).`;
    }
    return `Previous turn ended without sending an explicit reply to the Owner in ${describe(only)}. Nothing was shown to the Owner. Reply now via \`ctx post --to user\` (or if you delegated work, send a brief progress note or register \`ctx wait\`).`;
  }
  if (targets.length > 1) {
    const list = targets.map(describe).join('; ');
    return `Previous turn ended without sending explicit replies to the Owner for: ${list}. Nothing was shown to the Owner. Send each missing reply via \`ctx post --to user\` (for main chat) or \`ctx issue say <Ixxxx> --to user\` (for issue threads).`;
  }
  return DEFAULT_DELIVERY_HINT_TEXT;
}

/**
 * Shared observability guardrail for turns (Harness, Delegate, & API) that finish cleanly
 * (exitCode=0 / final step) with missing or failed outbound writeback:
 * - For `root`, check direct Owner inputs separately for main chat and each issue. Internal
 *   activity, issue mutations and ending the turn do not acknowledge another conversation.
 * - For `root` triggered by a non-Owner message (worker report, timer/alarm, child `issue_say`),
 *   fires when a writeback tool error caused zero outbound delivery (never on clean empty returns
 *   or unrelated non-writeback tool errors).
 * - For `delegate:*` workers with a `parentId`, fires when `ctx issue say` failed with zero
 *   `issue_say` delivery (even if `ctx post --to parent` ran) or `ctx post` failed with zero delivery
 *   to parent/issue (never on normal clean delegate exits without writeback failures).
 * - For other non-root actors with a `parentId`, fires when tool error(s) occurred with zero
 *   meaningful outbound deliveries, or when `ctx issue say` failed without `issue_say` delivery.
 */
export function evaluateZeroDeliveryGuard(params: {
  actor: Pick<ActorRecord, 'id' | 'name' | 'kind' | 'parentId'>;
  turnId: string;
  peekedInbox: readonly InboxRecord[];
  pendingDrainSeqs: readonly number[];
  ownerProgress?: {
    hasOwnerInput: boolean;
    missing: Map<string | null, InboxRecord[]>;
    deferredThreads?: () => Set<string | null>;
  };
  sentDuringTurn: readonly TurnDelivery[];
  pendingOutboundInbox: readonly TurnDelivery[];
  replyText?: string | null;
  syntheticFallbackText?: string | null;
  toolErrorCount: number;
  toolSteps?: readonly ZeroDeliveryToolStep[];
  isDelegate?: boolean;
  isHandshake?: boolean;
  endedByPost?: boolean;
  issueId?: string | null;
}): ZeroDeliveryGuardDecision {
  if (params.isHandshake || params.actor.id === RELEASE_CANARY_ACTOR_ID) {
    return { triggered: false };
  }
  const isDream = params.actor.kind === 'worker' && params.actor.id.startsWith('dream-');
  if (isDream) return { triggered: false };

  const isMeaningfulDelivery = isMeaningfulInboxDeliveryKind;
  const allDeliveries = [...params.sentDuringTurn, ...params.pendingOutboundInbox];
  const hasAnySentDelivery = allDeliveries.some((m) => isMeaningfulDelivery(m.kind));
  const ownerReplies = new Set(allDeliveries.map(ownerReplyThread));
  ownerReplies.delete(undefined);
  const hasUserChatDelivery = ownerReplies.has(null);
  const hasOwnerFacingDelivery = ownerReplies.size > 0;
  const deliveredIssueSayIds = new Set<string>();
  const deliveredUserIssueSayIds = new Set<string>();
  let hasAnyIssueSayDelivery = false;
  let hasAnyUserIssueSayDelivery = false;
  for (const m of allDeliveries) {
    if ((m.kind ?? '').trim().toLowerCase() !== 'issue_say') continue;
    hasAnyIssueSayDelivery = true;
    const isUserTarget = ownerReplyThread(m) !== undefined;
    if (isUserTarget) hasAnyUserIssueSayDelivery = true;
    const normRef = normalizeIssueRefId(m.refId);
    if (normRef) {
      deliveredIssueSayIds.add(normRef);
      if (isUserTarget) deliveredUserIssueSayIds.add(normRef);
    }
  }
  const hasParentDelivery = Boolean(
    params.actor.parentId &&
      allDeliveries.some(
        (m) => isMeaningfulDelivery(m.kind) && m.targetActorId === params.actor.parentId,
      ),
  );

  const hasToolSteps = params.toolSteps !== undefined;
  const failedWriteback = inspectZeroDeliveryToolErrors(params.toolSteps ?? []);
  const hasCompletedIssueMutation = inspectCompletedIssueMutationSteps(params.toolSteps ?? []);
  const hasEffectiveTurnDelivery = hasAnySentDelivery || hasCompletedIssueMutation;
  const hasWritebackToolError = failedWriteback.totalWritebackErrors > 0;
  const isFailedIssueSayRecovered = (target: FailedIssueSayTarget): boolean => {
    if (target.issueId) {
      return target.toScope === 'user'
        ? deliveredUserIssueSayIds.has(target.issueId)
        : deliveredIssueSayIds.has(target.issueId);
    }
    return target.toScope === 'user' ? hasAnyUserIssueSayDelivery : hasAnyIssueSayDelivery;
  };
  const hasUnrecoveredIssueSayFailure =
    failedWriteback.failedIssueSayTargets.length > 0
      ? failedWriteback.failedIssueSayTargets.some((t) => !isFailedIssueSayRecovered(t))
      : failedWriteback.failedIssueSayCount > 0 && !hasAnyIssueSayDelivery;
  const hasUnrecoveredOwnerFacingIssueSayFailure =
    failedWriteback.failedIssueSayTargets.some(
      (t) => t.toScope !== 'non_user' && !isFailedIssueSayRecovered(t),
    );
  const hasUnrecoveredUserPostFailure =
    failedWriteback.failedPostToUserCount > 0 && !hasUserChatDelivery;

  let missing = params.ownerProgress?.missing ?? unansweredOwnerThreads(
    params.actor.kind === 'root' ? params.peekedInbox : [], allDeliveries,
  );
  const hasOwnerInput = params.ownerProgress?.hasOwnerInput ?? (groupOwnerThreads(params.peekedInbox).size > 0);
  const hasNonSyntheticInput = params.peekedInbox.some(
    (m) => !isPassiveCcInboxMessage(m) && !isSyntheticInboxKind(m.kind),
  );

  let triggered = false;
  let reason: ZeroDeliveryGuardDecision['reason'];
  let targetActorId: string | null = null;
  let failureScope: 'root_zero' | 'root_owner_masked' | 'delegate_writeback' | 'child_zero' = 'root_zero';

  if (params.isDelegate) {
    if (params.actor.parentId) {
      if (hasUnrecoveredIssueSayFailure) {
        triggered = true;
        reason = 'writeback_delivery_failed';
        targetActorId = params.actor.parentId;
        failureScope = 'delegate_writeback';
      } else if (
        failedWriteback.failedPostCount > 0 &&
        !hasParentDelivery &&
        !hasAnyIssueSayDelivery &&
        !params.endedByPost
      ) {
        triggered = true;
        reason = 'writeback_delivery_failed';
        targetActorId = params.actor.parentId;
        failureScope = 'delegate_writeback';
      }
    }
  } else if (params.actor.kind === 'root') {
    // Once every direct question is covered, unrelated or recovered tool errors
    // cannot manufacture an alert on another conversation.
    if (hasOwnerInput && !missing.size) return { triggered: false };
    if (
      hasEffectiveTurnDelivery &&
      (hasUnrecoveredUserPostFailure ||
        hasUnrecoveredOwnerFacingIssueSayFailure ||
        (!hasOwnerFacingDelivery &&
          (hasUnrecoveredIssueSayFailure ||
            (missing.size > 0 && params.toolErrorCount > 0 && (!hasToolSteps || hasWritebackToolError)))))
    ) {
      triggered = true;
      reason = 'writeback_delivery_failed';
      targetActorId = 'user';
      failureScope = 'root_owner_masked';
    } else if (missing.size > 0) {
      const hasRelevantToolError = hasWritebackToolError || (!hasToolSteps && params.toolErrorCount > 0);
      if (!hasRelevantToolError && params.ownerProgress?.deferredThreads) {
        missing = new Map(missing);
        for (const thread of params.ownerProgress.deferredThreads()) missing.delete(thread);
        if (!missing.size) return { triggered: false };
      }
      triggered = true;
      reason = hasRelevantToolError ? 'zero_delivery_after_tool_error' : 'zero_delivery_clean_exit';
      targetActorId = 'user';
    } else if (
      !params.endedByPost &&
      !hasEffectiveTurnDelivery &&
      (hasWritebackToolError || (!hasToolSteps && params.toolErrorCount > 0 && hasNonSyntheticInput))
    ) {
      triggered = true;
      reason = 'zero_delivery_after_tool_error';
      targetActorId = 'user';
      failureScope = 'root_zero';
    }
  } else if (params.actor.parentId) {
    if (hasUnrecoveredIssueSayFailure) {
      triggered = true;
      reason = 'writeback_delivery_failed';
      targetActorId = params.actor.parentId;
      failureScope = 'delegate_writeback';
    } else if (
      failedWriteback.failedPostCount > 0 &&
      !hasParentDelivery &&
      !hasAnyIssueSayDelivery &&
      !params.endedByPost
    ) {
      triggered = true;
      reason = 'writeback_delivery_failed';
      targetActorId = params.actor.parentId;
      failureScope = 'delegate_writeback';
    } else if (!params.endedByPost && params.toolErrorCount > 0 && hasNonSyntheticInput && !hasEffectiveTurnDelivery) {
      triggered = true;
      reason = 'zero_delivery_after_tool_error';
      targetActorId = params.actor.parentId;
      failureScope = 'child_zero';
    }
  }

  if (!triggered || !reason || !targetActorId) {
    return { triggered: false };
  }

  const isUserTarget = targetActorId === 'user' || targetActorId === 'owner';

  // Keep receipt attribution local to each missing conversation. Never redirect main chat
  // via a worker binding, telemetry, or a passive reminder about an earlier issue.
  const targets = isUserTarget && missing.size
    ? Array.from(missing, ([issueId, rows]) => ({ issueId, seqs: rows.map(row => row.seq) }))
    : [{ issueId: params.issueId, seqs: params.pendingDrainSeqs }];
  const issueId = targets.length === 1 ? targets[0]!.issueId : null;
  if (reason === 'zero_delivery_clean_exit') {
    // Clean-exit missing replies are an internal model delivery miss, never a user-facing
    // system alert. Hint the model itself (1-shot waking `now` on first miss; downgrade to `next`
    // if this turn already received a `delivery_hint` so repeated misses can never self-wake loop).
    const hadPriorDeliveryHint = params.peekedInbox.some(
      (m) => (m.kind ?? '').trim().toLowerCase() === DELIVERY_HINT_INBOX_KIND,
    );
    // A corrective reply is a continuation of the original CLI task. Carry
    // only a reference so a hint can never supply its own filesystem path.
    const task = params.peekedInbox.find(m => m.senderId === 'user' && m.kind === 'issue_say' &&
      m.payload.taskCwd !== undefined && m.refId === issueId);
    const deliveryHint: InboxPostInput = {
      targetActorId: params.actor.id,
      senderId: 'system',
      kind: DELIVERY_HINT_INBOX_KIND,
      readUrgency: hadPriorDeliveryHint ? 'next' : 'now',
      ...(issueId ? { refId: issueId } : {}),
      dedupKey: `${DELIVERY_HINT_INBOX_KIND}:${params.actor.id}`,
      payload: {
        event: 'turn.delivery_hint',
        ...(task ? { taskInputSeq: task.seq } : {}),
        reason,
        actorId: params.actor.id,
        turnId: params.turnId,
        ...(issueId ? { issueId } : {}),
        inboxSeqs: targets.flatMap((t) => t.seqs),
        unansweredThreads: targets.map(({ issueId: tid, seqs }) => ({
          issueId: tid ?? null,
          inboxSeqs: [...seqs],
        })),
        text: buildDeliveryHintText(targets),
      },
    };
    return {
      triggered: true,
      reason,
      deliveryHint,
    };
  }

  const rawReply = (params.replyText ?? '').trim();
  const isSynthetic =
    rawReply.length === 0 ||
    (params.syntheticFallbackText ? rawReply === params.syntheticFallbackText.trim() : false);
  const replyExcerpt = isSynthetic ? '' : rawReply.slice(0, 1500);

  let text: string;
  if (isUserTarget) {
    // Owner-facing messages require explicit delivery; never forward unposted internal drafts to user.
    text =
      failureScope === 'root_owner_masked'
        ? '后台处理已推进，但给你的回复未能正常发出。系统已自动收尾，你可以稍后重发一次，或直接问我当前进展。'
        : '本轮处理过程中出现异常，未能正常发出回复。系统已自动结束本轮以避免卡住，无需额外操作；如需继续，请再发一次消息。';
  } else {
    const actorLabel =
      params.actor.name && params.actor.name !== params.actor.id
        ? `${params.actor.name} (${params.actor.id})`
        : params.actor.id;
    const failedOps: string[] = [];
    if (failedWriteback.failedIssueSayCount > 0) failedOps.push('ctx issue say');
    if (failedWriteback.failedPostCount > 0) failedOps.push('ctx post');
    const failedOpsLabel = failedOps.length > 0 ? failedOps.join(' / ') : 'outbound writeback';

    const header =
      failureScope === 'delegate_writeback'
        ? `ALERT: ${actorLabel} exited cleanly (exitCode=0), but ${failedOpsLabel} failed without delivering the expected writeback.`
        : `ALERT: ${actorLabel} exited cleanly (exitCode=0) after ${params.toolErrorCount} tool error(s) without delivering an outbound reply.`;

    const sections: string[] = [header];
    if (failedWriteback.sampleError) {
      sections.push(`Writeback error detail:\n${failedWriteback.sampleError}`);
    }
    if (replyExcerpt) {
      sections.push(`Unposted turn output:\n${replyExcerpt}`);
    }
    text = sections.join('\n\n');
  }

  return {
    triggered: true,
    reason,
    ...(hasWritebackToolError ? { failedWriteback } : {}),
    alerts: targets.map(({ issueId, seqs }) => ({
      targetActorId,
      senderId: params.actor.id,
      kind: 'alert',
      readUrgency: 'now',
      ...(issueId ? { refId: issueId } : {}),
      dedupKey: `zero_delivery_guard:${params.actor.id}:${params.turnId}:${issueId ?? 'main'}`,
      payload: {
        event: 'turn.zero_delivery_guard',
        priority: 'high',
        zeroDeliveryGuard: true,
        reason,
        errorCode: reason,
        actorId: params.actor.id,
        actorName: params.actor.name,
        toolErrorCount: params.toolErrorCount,
        ...(!isUserTarget && hasWritebackToolError ? { failedWriteback } : {}),
        inboxSeqs: [...seqs],
        ...(issueId ? { issueId } : {}),
        text,
      },
    })),
  };
}

export function isScheduledOrDelayedInboxRecord(m: {
  readonly deliverAt?: number;
  readonly createdAt?: number;
  readonly payload?: Record<string, unknown> | null;
}): boolean {
  const payload = m.payload;
  if (payload) {
    const rawWhen = payload.when;
    if (typeof rawWhen === 'string' ? rawWhen.trim().length > 0 : rawWhen !== undefined && rawWhen !== null) {
      return true;
    }
    if (payload._schedule !== undefined && payload._schedule !== null) {
      return true;
    }
  }
  if (
    typeof m.deliverAt === 'number' &&
    Number.isFinite(m.deliverAt) &&
    typeof m.createdAt === 'number' &&
    Number.isFinite(m.createdAt) &&
    m.deliverAt > m.createdAt
  ) {
    return true;
  }
  return false;
}

export function isImmediateCtxPostEndInboxRecord(
  m: {
    readonly targetActorId: string;
    readonly kind?: string;
    readonly deliverAt?: number;
    readonly createdAt?: number;
    readonly payload?: Record<string, unknown> | null;
  },
  opts?: {
    readonly senderActorId?: string;
    readonly senderKind?: ActorRecord['kind'] | string | null;
    readonly parentId?: string | null;
    readonly isRootActorId?: (actorId: string) => boolean;
  },
): boolean {
  const payload = m.payload;
  if (!payload) return false;
  const hasEndFlag =
    payload.end === true || payload.endTurn === true || payload.ctxPostEnd === true;
  if (!hasEndFlag) return false;
  if (isScheduledOrDelayedInboxRecord(m)) return false;
  if (opts?.senderActorId && m.targetActorId === opts.senderActorId) return false;
  if (opts?.senderKind === 'worker' && opts.parentId) {
    const parentId = opts.parentId;
    const targetsParent =
      m.targetActorId === parentId ||
      (parentId === 'root' && (m.targetActorId === 'root' || opts.isRootActorId?.(m.targetActorId) === true)) ||
      (m.targetActorId === 'root' && opts.isRootActorId?.(parentId) === true);
    if (!targetsParent) return false;
  }
  return true;
}

/**
 * Mirrors native CLI delegate fallback (`harness-turn-finalize.ts:631-651`) for API-mode workers:
 * when a worker finishes a turn cleanly without calling `post(to=parent)` / `ctx post --to parent`
 * / `ctx issue say --to parent` (and `evaluateZeroDeliveryGuard` did not already emit an alert),
 * auto-relay its unposted reply (or explicit empty-reply notice on non-synthetic input) to `parentId`
 * so the parent never silently loses a worker's report.
 */
export function evaluateApiWorkerParentFallback(params: {
  actor: Pick<ActorRecord, 'id' | 'name' | 'kind' | 'parentId'>;
  turnId: string;
  peekedInbox: readonly InboxRecord[];
  sentDuringTurn: readonly (Pick<InboxRecord, 'targetActorId' | 'kind' | 'payload'> &
    Partial<Pick<InboxRecord, 'deliverAt' | 'createdAt'>>)[];
  pendingOutboundInbox: readonly Pick<InboxPostInput, 'targetActorId' | 'kind'>[];
  replyText?: string | null;
  isHandshake?: boolean;
  compactedByTool?: boolean;
  endedByPost?: boolean;
  zeroDeliveryTriggered?: boolean;
  issueId?: string | null;
  resolvedParentIds?: readonly string[];
}): InboxPostInput | null {
  if (
    params.actor.kind !== 'worker' ||
    !params.actor.parentId ||
    params.isHandshake ||
    params.actor.id === RELEASE_CANARY_ACTOR_ID ||
    params.compactedByTool ||
    params.endedByPost ||
    params.zeroDeliveryTriggered
  ) {
    return null;
  }

  const endedByCtxPost = params.sentDuringTurn.some(
    (m) =>
      (m.payload?.end === true || m.payload?.endTurn === true || m.payload?.ctxPostEnd === true) &&
      !isScheduledOrDelayedInboxRecord(m),
  );
  if (endedByCtxPost) return null;

  const parentTargets = new Set<string>([params.actor.parentId, ...(params.resolvedParentIds ?? [])]);
  const sentToParent = [...params.sentDuringTurn, ...params.pendingOutboundInbox].some(
    (m) => parentTargets.has(m.targetActorId) && isMeaningfulInboxDeliveryKind(m.kind),
  );
  if (sentToParent) return null;

  const trimmedReply = (params.replyText ?? '').trim();
  const hasNonSyntheticInput = params.peekedInbox.some(
    (m) => !isPassiveCcInboxMessage(m) && !isSyntheticInboxKind(m.kind),
  );
  if (trimmedReply.length === 0 && !hasNonSyntheticInput) {
    return null;
  }

  const isDreamWorker = params.actor.kind === 'worker' && params.actor.id.startsWith('dream-');
  const actorLabel =
    params.actor.name && params.actor.name !== params.actor.id
      ? `${params.actor.name} (${params.actor.id})`
      : params.actor.id;
  const fallbackText =
    trimmedReply.length > 0
      ? trimmedReply
      : `Worker ${actorLabel} completed turn without calling post(to=parent) and produced no reply text.`;

  return {
    targetActorId: params.actor.parentId,
    senderId: params.actor.id,
    kind: 'message',
    ...(isDreamWorker ? { readUrgency: 'next' as const } : {}),
    ...(params.issueId ? { refId: params.issueId } : {}),
    dedupKey: `api_worker_parent_fallback:${params.actor.id}:${params.turnId}`,
    payload: {
      text: fallbackText,
      fallback: 'api_worker_unposted_reply',
      turnId: params.turnId,
      ...(params.issueId ? { issueId: params.issueId } : {}),
    },
  };
}

const INLINE_THOUGHT_BLOCK_RE =
  /<(think|thought|thinking|reasoning)\b[^>]*>[\s\S]*?<\/\1>|<\|(?:thought|thinking|think)\|>[\s\S]*?<\|\/(?:thought|thinking|think)\|>/gi;
const LEADING_STRAY_THOUGHT_CLOSE_RE =
  /^[\s\S]*?(?:<\/(?:think|thought|thinking|reasoning)>|<\|\/(?:thought|thinking|think)\|>)/i;
const UNCLOSED_THOUGHT_TAG_RE =
  /<(?:think|thought|thinking|reasoning)\b[^>]*>[\s\S]*$|<\|(?:thought|thinking|think)\|>[\s\S]*$/i;
const RAW_INTERNAL_PROTOCOL_OR_TOOL_RE =
  /<(?:tool_call|function_call|function_calls|invoke|ch:(?:owner|parent|worker|dream|external)|world|world-delta|sys|compact-handoff|leaf-system-context|memory|recovery-notice)\b/i;

/**
 * Strip inline model reasoning tags (`<think>`, `<thought>`, `<thinking>`, `<reasoning>`, `<|thought|>`)
 * and reject raw tool-call XML or Leaf channel envelopes so internal scratchpads never leak to the Owner.
 */
export function sanitizeApiPlainTextReply(rawText: string | null | undefined): string | null {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  let cleaned = rawText.replace(INLINE_THOUGHT_BLOCK_RE, '');
  if (LEADING_STRAY_THOUGHT_CLOSE_RE.test(cleaned)) {
    cleaned = cleaned.replace(LEADING_STRAY_THOUGHT_CLOSE_RE, '');
  }
  cleaned = cleaned.replace(UNCLOSED_THOUGHT_TAG_RE, '').trim();
  if (!cleaned) return null;
  if (RAW_INTERNAL_PROTOCOL_OR_TOOL_RE.test(cleaned)) return null;
  return cleaned;
}

/**
 * Safe plain-text delivery fallback for local / OpenAI-compatible API models (`custom` / `localFree`)
 * on `root` turns:
 * When a local or compatible model replies directly to a single unambiguous Owner thread with
 * `stopReason === 'stop'`, zero tool calls/errors, zero prior deliveries, and substantive non-thought
 * plain text, deliver that cleaned reply to `user` instead of trapping the user in a repeating
 * `turn.zero_delivery_guard` loop.
 *
 * Strictly never fires for:
 * - non-root actors, handshakes, canary, or official hosted providers (`openai`/`anthropic`/`gemini`/`mock` unless `localFree`);
 * - turns with any tool call, tool error, `endedByPost`, `compactedByTool`, or prior meaningful delivery;
 * - multi-thread batches or batches containing non-Owner active inputs;
 * - empty, whitespace-only, thinking-only, or raw tool-call/protocol markup text.
 */
export function evaluateApiRootPlainTextFallback(params: {
  actor: Pick<ActorRecord, 'id' | 'name' | 'kind' | 'parentId'>;
  turnId: string;
  providerKind: string;
  providerLocalFree?: boolean;
  stopReason: 'stop' | 'tool_calls' | 'length' | 'aborted';
  peekedInbox: readonly InboxRecord[];
  ownerProgress?: {
    hasOwnerInput: boolean;
    missing: Map<string | null, InboxRecord[]>;
    deferredThreads?: () => Set<string | null>;
  };
  sentDuringTurn: readonly TurnDelivery[];
  pendingOutboundInbox: readonly TurnDelivery[];
  replyText?: string | null;
  totalToolCallsCount: number;
  toolErrorCount: number;
  toolSteps?: readonly ZeroDeliveryToolStep[];
  isHandshake?: boolean;
  compactedByTool?: boolean;
  endedByPost?: boolean;
}): InboxPostInput | null {
  if (
    params.actor.kind !== 'root' ||
    params.isHandshake ||
    params.actor.id === RELEASE_CANARY_ACTOR_ID ||
    params.stopReason !== 'stop' ||
    params.endedByPost ||
    params.compactedByTool ||
    params.totalToolCallsCount > 0 ||
    params.toolErrorCount > 0 ||
    (params.toolSteps !== undefined && params.toolSteps.length > 0)
  ) {
    return null;
  }

  const normalizedKind = params.providerKind.trim().toLowerCase();
  const isCompatOrLocal =
    normalizedKind === 'custom' ||
    normalizedKind === 'openai-compatible' ||
    params.providerLocalFree === true;
  if (!isCompatOrLocal) return null;

  const allDeliveries = [...params.sentDuringTurn, ...params.pendingOutboundInbox];
  if (allDeliveries.some((m) => isMeaningfulInboxDeliveryKind(m.kind))) {
    return null;
  }

  const missing = new Map(
    params.ownerProgress?.missing ?? unansweredOwnerThreads(params.peekedInbox, allDeliveries),
  );
  if (params.ownerProgress?.deferredThreads) {
    for (const thread of params.ownerProgress.deferredThreads()) missing.delete(thread);
  }
  if (missing.size !== 1) return null;
  const [targetThread] = missing.keys();
  if (targetThread === undefined) return null;

  const activeInputs = params.peekedInbox.filter(
    (m) => !isPassiveCcInboxMessage(m) && !isSyntheticInboxKind(m.kind),
  );
  if (activeInputs.length === 0) return null;
  const ownerThreads = groupOwnerThreads(activeInputs);
  let ownerInputCount = 0;
  for (const rows of ownerThreads.values()) ownerInputCount += rows.length;
  if (ownerInputCount !== activeInputs.length || ownerThreads.size !== 1 || !ownerThreads.has(targetThread)) {
    return null;
  }

  const fallbackText = sanitizeApiPlainTextReply(params.replyText);
  if (!fallbackText) return null;

  return {
    targetActorId: 'user',
    senderId: params.actor.id,
    kind: targetThread ? 'issue_say' : 'message',
    readUrgency: 'now',
    ...(targetThread ? { refId: targetThread } : {}),
    dedupKey: `api_root_plaintext_fallback:${params.actor.id}:${params.turnId}:${targetThread ?? 'main'}`,
    payload: {
      text: fallbackText,
      fallback: 'api_root_plaintext_reply',
      turnId: params.turnId,
      ...(targetThread ? { issueId: targetThread } : {}),
    },
  };
}
