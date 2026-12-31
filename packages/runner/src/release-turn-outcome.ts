// Fail-closed 4-value `outcomeClass` classifier and best-effort emitter for `release_turn_outcomes`.
// Also owns the minimal zero-tool system prompt constant for the `__leaf_release_canary__` handshake.

import { classifyFailure, isRetryableAgyGrpcError, type ClassifiedFailure } from '../../harness/src/contracts/failure.ts';
import type {
  ReleaseTurnOutcomeClass,
  ReleaseTurnOutcomeInput,
} from '../../kernel/src/index.ts';
import { chatStopScope } from '../../platform/src/owner-inbox.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../platform/src/turn-target/model-specs.ts';
import { resolveCurrentReleaseSha } from '../../platform/src/turn-target/release-sha.ts';
import type { BoundaryClient } from './boundary-client.ts';
import { classifyError, ProviderHttpError, StreamTruncatedError } from './pi-core/classify.ts';

export const HANDSHAKE_SYSTEM_PROMPT =
  'You are running an internal release health check. NEVER call any tool or run any command. Reply immediately with only the exact word requested by the user.';

export interface ClassifyReleaseTurnOutcomeInput {
  readonly status?: 'completed' | 'failed' | 'interrupted' | 'blocked' | 'busy' | 'idle';
  readonly exitCode?: number | null;
  readonly failed?: boolean;
  readonly timedOut?: boolean;
  readonly aborted?: boolean;
  readonly isUserAbort?: boolean;
  readonly isActorTerminatedOrHeld?: boolean;
  readonly isNonTransientApiError?: boolean;
  readonly isQuotaOrRateLimit?: boolean;
  readonly accountFatal?: boolean;
  readonly toolCallDuringHandshake?: boolean;
  readonly failureKind?: string | null;
  readonly credential?: 'missing' | 'rejected' | null;
  readonly httpStatus?: number | null;
  readonly errorCode?: string | null;
  readonly reason?: string | null;
  readonly errorMessage?: string | null;
  readonly stderr?: string | null;
  readonly stepsCompleted?: number;
  readonly streamEventsCount?: number;
  readonly error?: unknown;
}

export interface ClassifiedReleaseTurnOutcome {
  readonly outcomeClass: ReleaseTurnOutcomeClass;
  readonly failureKind: string | null;
}

const MISSING_CREDENTIAL_RE =
  /\bno\s+api\s+key\b|\bmissing\s+(?:api[_ ]?key|credentials?|seed\s+home|auth\s+token)\b|\bseed\s*home\b.*(?:missing|not\s+found|does\s+not\s+exist|unreadable)|\bnot\s+(?:signed|logged)\s+in\b|\bauthentication\s+required\b|\b(?:[a-z0-9_]+_cli_auth_required|delegate_auth_required)\b|run\s+['"]?agy['"]?\s+to\s+log\s+in/i;

const LOCAL_INFRA_RE =
  /\b(?:ENOENT|EACCES|EPERM|EROFS|ENOTDIR|EISDIR|WORKTREE_REJECTED|WRITE_SCOPE_VIOLATION|SANDBOX_ERROR|delegate_sandbox_required|execd_disconnected|kernel\.sock|unknown\s+option|unrecognized\s+option|invalid\s+flag|Cannot\s+resolve\s+@earendil-works\/pi-ai)\b/i;

const EXPLICIT_UPSTREAM_PROVIDER_RE =
  /\b(?:http\s*5\d\d|status(?:\s+code)?\s*[:=]?\s*5\d\d|500|502|503|504|529|econnreset|etimedout|eai_again|ehostunreach|enetunreach|und_err_|socket\s+hang\s+up|bad\s+gateway|gateway\s+timeout|service\s+unavailable|internal\s+server\s+error|stream\s+truncated|premature\s+close|upstream\s+(?:error|failure|overloaded|timeout)|there\s+was\s+a\s+network\s+issue\s+connecting\s+to\s+the\s+server)\b|\b(?:post|get|put|delete|patch|head)\s+\\?"https?:\/\/(?!localhost\b|127\.0\.0\.1\b|\[::1\])[^\s"'\\]+\\?":\s*(?:unexpected\s+)?eof\b/i;

const USER_ABORT_REASON_RE =
  /\b(?:actor_killed|actor_closed|actor_held|actor_terminal|actor_terminated|user_input_interrupt|inbox_interrupt|owner_stop|owner_stopped|owner_stop_preview|owner_stop_worker|user_stop|stopped|turn_cancelled|runner_sigterm|runner_sigint|node_sigterm|node_sigint|drain_timeout|turn_not_owned|attempt_already_settled|cancelled|canceled|aborted)\b/i;

const ATTEMPT_ALREADY_SETTLED_RE =
  /\battempt_already_settled\b|\bTurnAttempt\s+\S+\s+for\s+actor\s+\S+\s+is\s+already\s+terminal\s*\(status=[a-z_]+\)/i;

const CLIENT_400_RE =
  /\b(?:client_400|invalid_request_error|http\s*400|status(?:\s+code)?\s*[:=]?\s*400|bad\s+request|malformed)\b/i;

const MODEL_404_RE =
  /\b(?:model_404|model_not_found|model_unavailable|http\s*404|status(?:\s+code)?\s*[:=]?\s*404)\b/i;

function combineDiagText(input: ClassifyReleaseTurnOutcomeInput): string {
  const parts: string[] = [];
  if (input.reason) parts.push(input.reason);
  if (input.errorMessage) parts.push(input.errorMessage);
  if (input.stderr) parts.push(input.stderr);
  if (input.error instanceof Error) parts.push(input.error.message);
  else if (typeof input.error === 'string') parts.push(input.error);
  return parts.filter(Boolean).join('\n').trim();
}

function extractHttpStatus(input: ClassifyReleaseTurnOutcomeInput): number | undefined {
  if (typeof input.httpStatus === 'number' && Number.isInteger(input.httpStatus)) {
    return input.httpStatus;
  }
  if (input.error instanceof ProviderHttpError) return input.error.status;
  if (input.error && typeof input.error === 'object') {
    const rec = input.error as { status?: unknown; httpStatus?: unknown };
    if (typeof rec.httpStatus === 'number' && Number.isInteger(rec.httpStatus)) return rec.httpStatus;
    if (typeof rec.status === 'number' && Number.isInteger(rec.status)) return rec.status;
  }
  return undefined;
}

/**
 * Fail-closed 4-value outcome classifier for `release_turn_outcomes`:
 * - `'ok'`: clean turn completion
 * - `'user_abort'`: user/parent interrupt, actor killed/closed/held, or `cancelled`
 * - `'upstream_fault'` (STRICT ALLOWLIST ONLY): `rate_limited`, `overloaded`, `quota`, `billing`,
 *   `account_fatal`, `auth` ONLY when `credential === 'rejected'`, or `provider` (explicit HTTP 5xx
 *   or transient network `ECONNRESET`/`ETIMEDOUT`/`EAI_AGAIN`/`EHOSTUNREACH`/HTTP 529)
 * - `'local_fault'` (FAIL-CLOSED DEFAULT for everything else): missing credentials/seed home,
 *   `model_unavailable` (404), `runtime_exited`, `cwd_mismatch`, `session_poisoned`, `client_400`/
 *   `request`, `isNonTransientApiError`, step-0 / `streamEventsCount === 0` timeout,
 *   `tool_call_during_handshake`, or `unknown` / unhandled exception.
 */
export function classifyReleaseTurnOutcome(
  input: ClassifyReleaseTurnOutcomeInput,
): ClassifiedReleaseTurnOutcome {
  if (input.toolCallDuringHandshake || input.failureKind === 'tool_call_during_handshake') {
    return { outcomeClass: 'local_fault', failureKind: 'tool_call_during_handshake' };
  }

  const isCleanOk =
    !input.failed &&
    !input.timedOut &&
    !input.aborted &&
    !input.accountFatal &&
    !input.isNonTransientApiError &&
    !input.isQuotaOrRateLimit &&
    (input.status === 'completed' ||
      (input.status === undefined && (input.exitCode === 0 || input.exitCode === undefined) && !input.error && !input.failureKind));

  if (isCleanOk) {
    return { outcomeClass: 'ok', failureKind: null };
  }

  const diagText = combineDiagText(input);
  const explicitKind = input.failureKind?.trim().toLowerCase() || '';
  const errorCode =
    input.errorCode?.trim() ||
    (input.error instanceof Error ? String((input.error as NodeJS.ErrnoException).code ?? '') : '') ||
    (input.error && typeof input.error === 'object' && typeof (input.error as { code?: unknown }).code === 'string'
      ? (input.error as { code: string }).code.trim()
      : '');
  const upperErrorCode = errorCode.toUpperCase();
  const isAttemptAlreadySettled =
    upperErrorCode === 'ATTEMPT_ALREADY_SETTLED' ||
    upperErrorCode === 'TURN_NOT_OWNED' ||
    ATTEMPT_ALREADY_SETTLED_RE.test(diagText);

  // User/operator abort, terminal actor state, or late side-effect on an already-settled attempt
  if (
    !input.timedOut &&
    !input.accountFatal &&
    !input.isNonTransientApiError &&
    (input.isUserAbort ||
      input.isActorTerminatedOrHeld ||
      input.aborted ||
      input.status === 'interrupted' ||
      explicitKind === 'cancelled' ||
      chatStopScope(input.reason) !== null ||
      USER_ABORT_REASON_RE.test(input.reason ?? '') ||
      isAttemptAlreadySettled)
  ) {
    return { outcomeClass: 'user_abort', failureKind: 'cancelled' };
  }

  // Timeout: step-0 / zero stream events (and fail-closed timeout default) -> local_fault
  if (input.timedOut) {
    const zeroProgress = (input.stepsCompleted ?? 0) === 0 || (input.streamEventsCount ?? 0) === 0;
    return {
      outcomeClass: 'local_fault',
      failureKind: zeroProgress ? 'timeout_step0' : 'timeout',
    };
  }

  // Explicit local infrastructure faults (CLI ENOENT, bad flags, sandbox/worktree, execd)
  if (LOCAL_INFRA_RE.test(diagText)) {
    return { outcomeClass: 'local_fault', failureKind: 'runtime_exited' };
  }

  // Missing local credentials / seed home -> ALWAYS local_fault
  if (input.credential === 'missing' || MISSING_CREDENTIAL_RE.test(diagText)) {
    return { outcomeClass: 'local_fault', failureKind: 'auth_missing' };
  }

  // Explicit non-transient API errors (400, 404, missing creds, fatal actor request) -> local_fault
  if (input.isNonTransientApiError) {
    if (MODEL_404_RE.test(diagText) || extractHttpStatus(input) === 404) {
      return { outcomeClass: 'local_fault', failureKind: 'model_unavailable' };
    }
    if (CLIENT_400_RE.test(diagText) || extractHttpStatus(input) === 400) {
      return { outcomeClass: 'local_fault', failureKind: 'client_400' };
    }
    return { outcomeClass: 'local_fault', failureKind: explicitKind || 'request' };
  }

  const httpStatus = extractHttpStatus(input);

  const harnessClassified: ClassifiedFailure = classifyFailure({
    message: diagText,
    code: errorCode || undefined,
    httpStatus,
    exitCode: input.exitCode,
  });
  const piClassified = input.error !== undefined ? classifyError(input.error) : null;

  const effectiveKind = explicitKind || harnessClassified.kind;
  const effectiveStatus = httpStatus ?? harnessClassified.httpStatus ?? piClassified?.status;
  const effectiveCredential = input.credential ?? harnessClassified.credential ?? null;

  // Explicit local failure kinds
  if (
    effectiveKind === 'model_unavailable' ||
    effectiveKind === 'cwd_mismatch' ||
    effectiveKind === 'session_poisoned' ||
    effectiveKind === 'request' ||
    effectiveKind === 'client_400' ||
    effectiveStatus === 404 ||
    effectiveStatus === 400 ||
    MODEL_404_RE.test(diagText) ||
    CLIENT_400_RE.test(diagText)
  ) {
    const fk =
      effectiveKind === 'model_unavailable' || effectiveStatus === 404 || MODEL_404_RE.test(diagText)
        ? 'model_unavailable'
        : effectiveKind === 'cwd_mismatch' || effectiveKind === 'session_poisoned'
          ? effectiveKind
          : 'client_400';
    return { outcomeClass: 'local_fault', failureKind: fk };
  }

  // STRICT UPSTREAM ALLOWLIST
  if (input.accountFatal || effectiveKind === 'account_fatal') {
    return { outcomeClass: 'upstream_fault', failureKind: 'account_fatal' };
  }
  if (
    input.isQuotaOrRateLimit ||
    effectiveKind === 'rate_limited' ||
    effectiveStatus === 429 ||
    piClassified?.kind === 'throttle'
  ) {
    const fk = effectiveKind === 'quota' ? 'quota' : 'rate_limited';
    return { outcomeClass: 'upstream_fault', failureKind: fk };
  }
  if (effectiveKind === 'quota') {
    return { outcomeClass: 'upstream_fault', failureKind: 'quota' };
  }
  if (effectiveKind === 'overloaded' || effectiveStatus === 503 || effectiveStatus === 529) {
    return { outcomeClass: 'upstream_fault', failureKind: 'overloaded' };
  }
  if (effectiveKind === 'billing' || effectiveStatus === 402) {
    return { outcomeClass: 'upstream_fault', failureKind: 'billing' };
  }
  if (effectiveKind === 'auth' || piClassified?.kind === 'auth') {
    // ONLY upstream when an existing credential was rejected (e.g. upstream 401)
    if (effectiveCredential === 'rejected' && !MISSING_CREDENTIAL_RE.test(diagText)) {
      return { outcomeClass: 'upstream_fault', failureKind: 'auth' };
    }
    return { outcomeClass: 'local_fault', failureKind: 'auth_missing' };
  }
  if (
    effectiveKind === 'provider' ||
    piClassified?.kind === 'transport' ||
    input.error instanceof StreamTruncatedError ||
    (effectiveStatus !== undefined && effectiveStatus >= 500 && effectiveStatus <= 599)
  ) {
    const isExplicitUpstreamNetOr5xx =
      input.error instanceof StreamTruncatedError ||
      (effectiveStatus !== undefined && effectiveStatus >= 500 && effectiveStatus <= 599) ||
      ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(
        errorCode.toUpperCase(),
      ) ||
      EXPLICIT_UPSTREAM_PROVIDER_RE.test(diagText) ||
      isRetryableAgyGrpcError(diagText);
    if (isExplicitUpstreamNetOr5xx) {
      return { outcomeClass: 'upstream_fault', failureKind: 'provider' };
    }
  }

  // Fail-closed default -> local_fault
  if (effectiveKind === 'output_truncated' || input.reason?.trim() === 'output_truncated') {
    return { outcomeClass: 'local_fault', failureKind: 'output_truncated' };
  }
  if (effectiveKind === 'runtime_exited' || (typeof input.exitCode === 'number' && input.exitCode !== 0)) {
    return { outcomeClass: 'local_fault', failureKind: 'runtime_exited' };
  }
  return { outcomeClass: 'local_fault', failureKind: effectiveKind || 'unknown' };
}

export async function emitReleaseTurnOutcomeBestEffort(
  client: Pick<BoundaryClient, 'recordReleaseTurnOutcome'> | { recordReleaseTurnOutcome?: BoundaryClient['recordReleaseTurnOutcome'] },
  outcome: Omit<ReleaseTurnOutcomeInput, 'releaseSha'> & { releaseSha?: string; env?: NodeJS.ProcessEnv },
): Promise<void> {
  if (typeof client?.recordReleaseTurnOutcome !== 'function') return;
  const { env, ...rest } = outcome;
  const payload: ReleaseTurnOutcomeInput = {
    ...rest,
    releaseSha: rest.releaseSha?.trim() || resolveCurrentReleaseSha(env ?? process.env),
    isHandshake: rest.isHandshake ?? rest.actorId === RELEASE_CANARY_ACTOR_ID,
    ...(rest.replyExcerpt ? { replyExcerpt: rest.replyExcerpt.slice(0, 256) } : {}),
  };
  try {
    await client.recordReleaseTurnOutcome(payload);
  } catch {
    // Non-fatal: older kernels or disconnected sockets must never break turn settlement
  }
}

export function createTurnOutcomeRecorder(base: {
  client: Pick<BoundaryClient, 'recordReleaseTurnOutcome'> | { recordReleaseTurnOutcome?: BoundaryClient['recordReleaseTurnOutcome'] };
  turnId: string;
  actorId: string;
  actorKind: string;
  isHandshake: boolean;
  startedAt: number;
  env: NodeJS.ProcessEnv;
}) {
  return (
    clsInput: ClassifyReleaseTurnOutcomeInput,
    extra: { stepsCompleted?: number; toolCallsCount?: number; streamEventsCount?: number; replyExcerpt?: string | null } = {},
  ): Promise<void> => {
    const classified = classifyReleaseTurnOutcome(clsInput);
    return emitReleaseTurnOutcomeBestEffort(base.client, {
      turnId: base.turnId,
      actorId: base.actorId,
      actorKind: base.actorKind,
      outcomeClass: classified.outcomeClass,
      failureKind: classified.failureKind,
      isHandshake: base.isHandshake,
      stepsCompleted: extra.stepsCompleted ?? 0,
      toolCallsCount: extra.toolCallsCount ?? 0,
      streamEventsCount: extra.streamEventsCount ?? 0,
      replyExcerpt: extra.replyExcerpt ?? null,
      startedAt: base.startedAt,
      settledAt: Date.now(),
      env: base.env,
    });
  };
}
