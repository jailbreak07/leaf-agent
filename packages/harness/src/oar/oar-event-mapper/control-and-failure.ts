// Pure OAR-to-Leaf failure classifier and control outcome/request translator.
// Zero top-level await.

import { randomUUID } from 'node:crypto';
import {
  classifyFailure,
  extractBodyRetryAfterMs,
  isManagedNonConfigFailureKind,
  isRetryableFailure,
  redactSecrets,
  type ClassifiedFailure,
  type HarnessFailureKind,
} from '../../contracts/failure.ts';
import type { ControlRequestBody, ControlResponseStatusCode } from '../../contracts/records.ts';
import type { ControlOutcome } from '../../contracts/session.ts';
import { asObj, type SecretScrubber } from './scrubber.ts';

export interface ExternalOarControlResult {
  readonly request: { readonly id: string };
  readonly response: {
    readonly body: {
      readonly kind: string;
      readonly code?: string;
      readonly reason?: string;
      readonly failure?: string;
    };
  };
}

function mapOarRejectionCode(code: string | undefined): ControlResponseStatusCode {
  if (code === 'busy' || code === 'no_active_turn' || code === 'not_queued' || code === 'unsupported') {
    return code;
  }
  if (
    code === 'runtime_exited' ||
    code === 'session_released' ||
    code === 'disposed' ||
    code === 'session_not_found'
  ) {
    return 'unreachable';
  }
  return 'invalid';
}

function mapOarFailureClass(oarClass: string | undefined): HarnessFailureKind | null {
  switch (oarClass) {
    case 'auth':
    case 'billing':
    case 'quota':
    case 'rate_limited':
    case 'model_unavailable':
    case 'overloaded':
    case 'provider':
    case 'runtime_exited':
      return oarClass;
    case 'input_too_large':
      return 'context_length';
    default:
      return null;
  }
}

function extractNativeErrorDetail(rawError: unknown): string | undefined {
  if (typeof rawError === 'string') {
    const trimmed = rawError.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const err = asObj(rawError);
  if (!err) return undefined;
  const parts: string[] = [];
  for (const candidate of [err.message, err.additionalDetails, err.detail, err.error_description]) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed && !parts.includes(trimmed)) parts.push(trimmed);
    }
  }
  if (parts.length > 0) return parts.join(': ');
  if (err.error !== undefined) return extractNativeErrorDetail(err.error);
  return undefined;
}

/**
 * Merges verbatim terminal error prose from `ctx.native` (such as Codex `turn/completed`
 * `turn.error.message` / `additionalDetails`) when OAR's projected `outcome.reason` dropped
 * it (e.g. standalone `error` notification was absent or truncated).
 */
export function resolveOarTurnFailureReason(
  oarReason: string | undefined,
  native: unknown,
): string | undefined {
  const trimmedReason = typeof oarReason === 'string' ? oarReason.trim() : '';
  const nativeObj = asObj(native);
  const turnObj = asObj(nativeObj?.turn);
  const nativeDetail =
    extractNativeErrorDetail(turnObj?.error) ??
    extractNativeErrorDetail(nativeObj?.error);
  if (!nativeDetail) return trimmedReason || undefined;
  if (!trimmedReason) return nativeDetail;
  if (trimmedReason.includes(nativeDetail)) return trimmedReason;
  return `${trimmedReason}: ${nativeDetail}`;
}

export function buildClassifiedFailureFromOar(
  input: {
    readonly failure?: string;
    readonly reason?: string;
    readonly status?: number;
    readonly credential?: string;
    readonly resetsAt?: string;
    readonly rateLimitType?: string;
  },
  receivedAt: number,
  scrubber?: SecretScrubber,
): ClassifiedFailure {
  const rawReason = input.reason ?? 'Turn failed';
  const reason = scrubber ? scrubber.redactText(rawReason) : redactSecrets(rawReason);
  const classified = classifyFailure(
    {
      message: reason,
      ...(typeof input.status === 'number' ? { httpStatus: input.status } : {}),
      ...(typeof input.rateLimitType === 'string' ? { code: input.rateLimitType } : {}),
    },
    receivedAt,
  );

  let kind: HarnessFailureKind = classified.kind;
  const lockedFatal = kind === 'account_fatal' && classified.explicitAccountFatal === true;
  if (
    !lockedFatal &&
    kind !== 'session_lost' &&
    kind !== 'cwd_mismatch' &&
    kind !== 'session_poisoned'
  ) {
    const oarKind = mapOarFailureClass(input.failure);
    if (oarKind) {
      if (oarKind === 'provider') {
        if (
          (classified.kind === 'unknown' || classified.kind === 'provider') &&
          !classified.invalidRequest &&
          !classified.configRefused
        ) {
          kind = oarKind;
        }
      } else {
        kind = oarKind;
      }
    }
  }

  let resetsAtMs = classified.resetsAtMs;
  let retryAfterMs = classified.retryAfterMs;
  if (typeof input.resetsAt === 'string' && input.resetsAt.trim()) {
    const parsed = Date.parse(input.resetsAt);
    if (Number.isFinite(parsed)) {
      resetsAtMs = parsed;
      retryAfterMs = Math.max(0, parsed - receivedAt);
    }
  } else if (
    retryAfterMs === undefined &&
    (kind === 'rate_limited' || kind === 'quota' || kind === 'overloaded')
  ) {
    const parsedDelayMs = extractBodyRetryAfterMs(reason, { nowMs: receivedAt });
    if (parsedDelayMs !== undefined) {
      retryAfterMs = parsedDelayMs;
      resetsAtMs = receivedAt + parsedDelayMs;
    }
  }

  const credential =
    input.credential === 'missing' || input.credential === 'rejected'
      ? input.credential
      : classified.credential;
  const httpStatus = typeof input.status === 'number' ? input.status : classified.httpStatus;
  const code = typeof input.rateLimitType === 'string' ? input.rateLimitType : classified.code;

  const keepInvalidRequest = Boolean(classified.invalidRequest) && !isManagedNonConfigFailureKind(kind);

  return {
    kind,
    message: reason,
    retryable: isRetryableFailure(kind),
    ...(code ? { code } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(credential ? { credential } : {}),
    ...(kind === 'account_fatal' && classified.explicitAccountFatal !== undefined
      ? { explicitAccountFatal: classified.explicitAccountFatal }
      : {}),
    ...(classified.needsHandoff ? { needsHandoff: true } : {}),
    ...(keepInvalidRequest ? { invalidRequest: true } : {}),
    ...(classified.configRefused || kind === 'model_unavailable' ? { configRefused: true } : {}),
    ...(classified.refusedOption ? { refusedOption: classified.refusedOption } : {}),
  };
}

export function mapOarControlOutcome(
  res: ExternalOarControlResult,
  scrubber?: SecretScrubber,
): ControlOutcome {
  const body = res.response.body;
  if (body.kind === 'accepted') return { ok: true, requestId: res.request.id };
  const code = mapOarRejectionCode(body.code);
  const rawMsg = body.reason ?? 'External OAR rejected control';
  const message = scrubber ? scrubber.redactText(rawMsg) : redactSecrets(rawMsg);
  const failure =
    body.failure || body.code === 'runtime_refused'
      ? buildClassifiedFailureFromOar({ failure: body.failure, reason: message }, Date.now(), scrubber)
      : undefined;
  return {
    ok: false,
    code,
    message,
    ...(failure ? { failure } : {}),
    requestId: res.request.id,
  };
}

export function mapOarRequestBody(body: Record<string, unknown>): ControlRequestBody | null {
  const kind = typeof body.kind === 'string' ? body.kind : '';
  switch (kind) {
    case 'prompt':
      return {
        op: 'prompt',
        inputId: typeof body.inputId === 'string' ? body.inputId : randomUUID(),
        text: typeof body.input === 'string' ? body.input : '',
      };
    case 'steer':
      return {
        op: 'steer',
        inputId: typeof body.inputId === 'string' ? body.inputId : randomUUID(),
        text: typeof body.input === 'string' ? body.input : '',
      };
    case 'queue':
      return {
        op: 'queue',
        inputId: typeof body.inputId === 'string' ? body.inputId : randomUUID(),
        text: typeof body.input === 'string' ? body.input : '',
      };
    case 'withdraw':
      return typeof body.inputId === 'string' ? { op: 'withdraw', inputId: body.inputId } : null;
    case 'abort':
      return { op: 'abort', reason: 'stop' };
    case 'stop_task':
      return typeof body.taskId === 'string' ? { op: 'stop_task', taskId: body.taskId } : null;
    case 'dispose':
      return { op: 'dispose' };
    default:
      return null;
  }
}
