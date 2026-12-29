// Thin slot-domain projection adapter over @leaf/harness failure classification SSOT.
// Enforces priority ordering (with optional declarative ProviderErrorRule overrides):
//   Priority 30: account_fatal (strict httpStatus === 403 gate for revoked/disabled/permanently-denied accounts)
//   Priority 20: proxy_error   (proxy 407 / tunnel connection refused / socks failures)
//   Priority 10: rate_limit    (HTTP 429 / RESOURCE_EXHAUSTED / Retry-After / "resets in ...")
//   Priority  0: auth_expired  (HTTP 401 / ACCESS_TOKEN_EXPIRED; never downgrades HTTP 403)

import {
  classifyFailure,
  extractBodyRetryAfterMs,
  extractStructuredErrorDetails,
  isNetworkOrProxyAuthFailure,
  normalizeProviderErrorRules,
  parseProviderErrorRules,
  parseProviderErrorRulesFromEnv,
  type DeclarativeRuleOutcome,
  type HarnessFailureKind,
  type ProviderErrorRule,
} from '../../harness/src/contracts/failure.ts';

export {
  isNetworkOrProxyAuthFailure,
  normalizeProviderErrorRules,
  parseProviderErrorRules,
  parseProviderErrorRulesFromEnv,
  type DeclarativeRuleOutcome,
  type ProviderErrorRule,
};

export type ProviderFailureOutcome = DeclarativeRuleOutcome | 'transient_error';

export type AuthFailureConfidence = 'high' | 'ambiguous';

export interface ClassifiedSlotFailure {
  outcome: ProviderFailureOutcome;
  httpStatus?: number;
  errorCode?: string;
  /** Distinguishes confirmed upstream auth expiry (`high`) from ambiguous startup timeouts (`ambiguous`). */
  authConfidence?: AuthFailureConfidence;
  reason: string;
  retryAfterMs?: number | null;
}

const RESETS_IN_MARGIN_MS = 15_000;

const AMBIGUOUS_AUTH_TIMEOUT_RE =
  /\b(?:(?:auth(?:entication)?|login|sign[\s-]?in)\s+(?:failed(?:\s+or\s+timed?\s*out|\s*[:(\-,;.]\s*(?:[^\n.;]{0,40}\s+)?(?:timed?\s*out|time[\s-]?out))|(?:handshake\s+)?(?:timed?\s*out|time[\s-]?out))|(?:timed?\s*out|time[\s-]?out)\s+(?:during|while(?:\s+waiting\s+for)?|waiting\s+for)\s+(?:auth(?:entication)?|login|sign[\s-]?in)|(?:oauth|token)\s+refresh\s+(?:failed\s*[:(\-,;.]?\s*)?(?:timed?\s*out|time[\s-]?out))\b/i;

// Explicit missing-login prompts (covers generic "please log in" in addition to harness SSOT).
const EXPLICIT_MISSING_LOGIN_SIGNAL_RE =
  /\b(?:not\s+(?:signed|logged)\s+in|please\s+(?:log|sign)\s+in|login\s+required|re-?login\s+required|missing\s+(?:api[_ ]?key|credentials?))\b|run\s+(?:[`'"]?agy[`'"]?\s+to\s+log\s+in|[`'"]?devin\s+auth\s+login[`'"]?|[`'"]?codex\s+login[`'"]?)|\bset\s+codex_api_key\b/i;

const EXPLICIT_AUTH_SIGNAL_RE =
  /\b(?:http(?:\s+status)?\s*[:=]?\s*401|status(?:\s+code)?\s*[:=]?\s*401|unauthorized|unauthenticated|access_token_expired|invalid[_\s-]?grant|refresh[_\s-]?token[_\s-]?reused|invalidated\s+(?:oauth\s+|access\s+|refresh\s+)?token|token[_\s-]+expired|expired\s+(?:oauth\s+|access\s+|refresh\s+)?token|not\s+(?:signed|logged)\s+in|please\s+(?:log|sign)\s+in|authentication\s+required|login\s+required|re-?login\s+required|invalid[_ ](?:oauth[_ ])?(?:api[_ ]?key|token|credentials?)|api[_ ]?key[_ ]?(?:invalid|expired)|api\s+key\s+not\s+valid|invalid\s+x-api-key|missing\s+(?:api[_ ]?key|credentials?))\b|run\s+(?:[`'"]?agy[`'"]?\s+to\s+log\s+in|[`'"]?devin\s+auth\s+login[`'"]?|[`'"]?codex\s+login[`'"]?)|\bset\s+codex_api_key\b/i;

const EXPLICIT_AUTH_ERROR_CODES = new Set([
  'UNAUTHENTICATED',
  'ACCESS_TOKEN_EXPIRED',
  'AUTH_REQUIRED',
  'API_KEY_INVALID',
  'API_KEY_EXPIRED',
  'INVALID_GRANT',
  'REFRESH_TOKEN_REUSED',
]);

const NETWORK_OR_PROXY_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'DEADLINE_EXCEEDED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_TUNNEL_CONNECTION_FAILED',
  'ERR_SOCKS_CONNECTION_FAILED',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_NETWORK',
  'PROXY_ERROR',
  'PROXY_TUNNEL_FAILED',
]);

/**
 * Returns true when an auth failure matches an ambiguous startup handshake timeout
 * (such as `"authentication failed or timed out"` with AppArmor/namespace startup warnings)
 * without an explicit HTTP 401 status, explicit auth error code, or clear server token-revocation /
 * login-required signal. Such failures must NOT trigger permanent `auth_required` holds,
 * 4-hour quarantines, or panic user alerts.
 */
export function isAmbiguousAuthTimeoutFailure(opts: {
  text?: string;
  stderr?: string;
  httpStatus?: number;
  errorCode?: string;
}): boolean {
  if (opts.httpStatus === 401) return false;
  const normCode = opts.errorCode?.trim().toUpperCase();
  if (normCode && EXPLICIT_AUTH_ERROR_CODES.has(normCode)) return false;
  const combined = `${opts.text ?? ''}\n${opts.stderr ?? ''}`.trim();
  if (!combined) return false;
  return AMBIGUOUS_AUTH_TIMEOUT_RE.test(combined) && !EXPLICIT_AUTH_SIGNAL_RE.test(combined);
}

export function parseSlotRetryAfterMs(text: string, details?: readonly Record<string, unknown>[]): number | null {
  const effectiveDetails = details ?? extractStructuredErrorDetails(text).details;
  return extractBodyRetryAfterMs(text, { details: effectiveDetails, marginMs: RESETS_IN_MARGIN_MS }) ?? null;
}

export function classifySlotFailure(opts: {
  text?: string;
  stderr?: string;
  httpStatus?: number;
  errorCode?: string;
  rules?: readonly ProviderErrorRule[];
  env?: NodeJS.ProcessEnv;
}): ClassifiedSlotFailure {
  const combined = `${opts.text ?? ''}\n${opts.stderr ?? ''}`.trim();
  const h = classifyFailure({
    message: combined,
    httpStatus: opts.httpStatus,
    code: opts.errorCode,
    rules: opts.rules,
    env: opts.env ?? process.env,
  });
  const reason = combined.slice(0, 400);

  if (h.ruleOutcome) {
    return {
      outcome: h.ruleOutcome,
      ...(h.httpStatus !== undefined ? { httpStatus: h.httpStatus } : {}),
      errorCode: h.code,
      reason: reason || h.ruleOutcome,
      ...(h.ruleOutcome === 'rate_limit' ? { retryAfterMs: parseSlotRetryAfterMs(combined) } : {}),
    };
  }

  // Priority 30: generic account_fatal fallback — strictly requires httpStatus === 403 + explicit fatal signal.
  if (h.kind === 'account_fatal' && h.httpStatus === 403 && h.explicitAccountFatal) {
    const errorCode =
      h.code && h.code.toLowerCase() !== 'account_fatal' ? h.code.toUpperCase() : 'ACCOUNT_FATAL_403';
    return {
      outcome: 'account_fatal',
      httpStatus: 403,
      errorCode,
      reason: reason || 'account_fatal_403',
    };
  }

  // Priority 20: proxy_error (proxy 407 / tunnel connection refused / socks failures)
  if (h.proxyError) {
    return {
      outcome: 'proxy_error',
      ...(h.httpStatus !== undefined ? { httpStatus: h.httpStatus } : {}),
      errorCode: h.code ?? (h.httpStatus === 407 ? 'PROXY_AUTH_REQUIRED' : 'PROXY_ERROR'),
      reason: reason || 'proxy_error',
    };
  }

  // Priority 10: rate_limit (429 / RESOURCE_EXHAUSTED / quota exceeded / resets in)
  if (h.kind === 'rate_limited' || h.kind === 'quota' || h.httpStatus === 429) {
    return {
      outcome: 'rate_limit',
      httpStatus: h.httpStatus ?? 429,
      errorCode: 'RATE_LIMIT',
      reason: reason || 'rate_limited_429',
      retryAfterMs: parseSlotRetryAfterMs(combined),
    };
  }

  const effectiveHttpStatus = opts.httpStatus ?? h.httpStatus;
  const effectiveErrorCode = opts.errorCode ?? h.code;
  const normEffectiveCode = effectiveErrorCode?.trim().toUpperCase();

  // Network/proxy/timeout auth-request failures (e.g. "authentication failed or timed out",
  // ETIMEDOUT, ECONNRESET, proxy disconnect, fetch failed, socket hang up) are retryable
  // transient failures — never classify them as permanent `auth_expired` / `auth_required`.
  const networkOrProxyAuth =
    effectiveHttpStatus !== 403 &&
    isNetworkOrProxyAuthFailure({
      text: opts.text,
      stderr: opts.stderr,
      httpStatus: effectiveHttpStatus,
      errorCode: effectiveErrorCode,
    });
  if (networkOrProxyAuth) {
    const ambiguous = isAmbiguousAuthTimeoutFailure({
      text: opts.text,
      stderr: opts.stderr,
      httpStatus: effectiveHttpStatus,
      errorCode: effectiveErrorCode,
    });
    const resolvedTransientCode =
      normEffectiveCode &&
      (NETWORK_OR_PROXY_ERROR_CODES.has(normEffectiveCode) || normEffectiveCode.startsWith('UND_ERR_'))
        ? normEffectiveCode
        : ambiguous
          ? 'AUTH_TIMEOUT_TRANSIENT'
          : h.kind === 'auth' || /\b(?:auth(?:entication)?|login|sign[\s-]?in|oauth|token)\b/i.test(combined)
            ? 'AUTH_NETWORK_TRANSIENT'
            : undefined;
    return {
      outcome: 'transient_error',
      ...(effectiveHttpStatus !== undefined ? { httpStatus: effectiveHttpStatus } : {}),
      ...(resolvedTransientCode ? { errorCode: resolvedTransientCode } : {}),
      reason: reason || (ambiguous ? 'auth_timeout_transient' : 'transient_error'),
    };
  }

  // Priority 0: auth_expired (401 / ACCESS_TOKEN_EXPIRED / confirmed invalid or missing CLI login; never downgrade HTTP 403)
  const explicitMissingLogin =
    effectiveHttpStatus !== 403 && combined.length > 0 && EXPLICIT_MISSING_LOGIN_SIGNAL_RE.test(combined);
  if ((h.kind === 'auth' || explicitMissingLogin) && effectiveHttpStatus !== 403) {
    return {
      outcome: 'auth_expired',
      httpStatus: h.httpStatus ?? 401,
      errorCode: h.credential === 'missing' || explicitMissingLogin ? 'AUTH_REQUIRED' : 'AUTH_EXPIRED',
      authConfidence: 'high',
      reason: reason || 'auth_expired',
    };
  }

  return {
    outcome: 'transient_error',
    ...(h.httpStatus !== undefined ? { httpStatus: h.httpStatus } : {}),
    reason: reason || 'transient_error',
  };
}

/**
 * Detects whether a failed CLI turn exited due to a confirmed slot-level missing/expired login
 * (e.g. `Error: authentication required. Run 'agy' to log in, then retry.`, `not logged in`,
 * `please log in`, `invalid_grant`, `refresh_token_reused`, or HTTP 401), strictly distinct from
 * `account_fatal` (HTTP 403 / ToS ban), `proxy_error`, `rate_limit`, and transient network/proxy
 * auth timeouts (such as `authentication failed or timed out`, `ETIMEDOUT`, `ECONNRESET`,
 * `fetch failed`, `socket hang up`).
 */
export function detectSlotAuthExpiredFailure(opts: {
  exitCode: number | null;
  timedOut?: boolean;
  aborted?: boolean;
  diagText?: string;
  stderr?: string;
  primaryText?: string;
  httpStatus?: number;
  errorCode?: string;
  failureKind?: HarnessFailureKind;
  toolCallsCount?: number;
  endedByCtxPost?: boolean;
  rules?: readonly ProviderErrorRule[];
  env?: NodeJS.ProcessEnv;
}): ClassifiedSlotFailure | null {
  if (opts.exitCode === 0 || opts.exitCode === null || opts.timedOut || opts.aborted) return null;
  if (opts.endedByCtxPost || (opts.toolCallsCount ?? 0) > 0) return null;
  const diag = (opts.diagText ?? '').trim();
  const stderr = (opts.stderr ?? '').trim();
  const hasStructuredSignal =
    opts.httpStatus !== undefined || Boolean(opts.errorCode) || opts.failureKind === 'auth';
  if (!diag && !stderr && !hasStructuredSignal) return null;
  const classified = classifySlotFailure({
    text: diag,
    stderr,
    httpStatus: opts.httpStatus,
    errorCode: opts.errorCode,
    rules: opts.rules,
    env: opts.env,
  });
  if (classified.outcome === 'auth_expired') return classified;
  if (
    classified.outcome === 'transient_error' &&
    opts.failureKind === 'auth' &&
    opts.httpStatus !== 403 &&
    classified.httpStatus !== 403
  ) {
    if (
      isNetworkOrProxyAuthFailure({
        text: diag,
        stderr,
        httpStatus: opts.httpStatus ?? classified.httpStatus,
        errorCode: opts.errorCode,
      })
    ) {
      return null;
    }
    const missingLogin = EXPLICIT_MISSING_LOGIN_SIGNAL_RE.test(`${diag}\n${stderr}`);
    return {
      outcome: 'auth_expired',
      httpStatus: opts.httpStatus ?? 401,
      errorCode: missingLogin ? 'AUTH_REQUIRED' : 'AUTH_EXPIRED',
      authConfidence: 'high',
      reason: classified.reason || diag || stderr || 'auth_expired',
    };
  }
  return null;
}

/**
 * Two-way normalization between raw CLI fatal detectors and strict `classifySlotFailure`
 * for Kernel-managed slots: downgrades non-403 / non-fatal proxy errors AND promotes
 * confirmed account_fatal failures (generic HTTP 403 or declarative error rules).
 */
export function reconcileKernelAccountFatal(opts: {
  existing: { reason: string; errorCode?: string; httpStatus?: number } | null;
  exitCode: number | null;
  timedOut: boolean;
  text: string;
  stderr: string;
  httpStatus?: number;
  errorCode?: string;
  rules?: readonly ProviderErrorRule[];
  env?: NodeJS.ProcessEnv;
}): { reason: string; errorCode: string; httpStatus: number } | null {
  if (!opts.existing && (opts.exitCode === 0 || opts.exitCode === null || opts.timedOut)) return null;
  const classified = classifySlotFailure({
    text: opts.existing ? `${opts.existing.reason}\n${opts.text}` : opts.text,
    stderr: opts.stderr,
    httpStatus: opts.existing?.httpStatus ?? opts.httpStatus,
    errorCode: opts.existing?.errorCode ?? opts.errorCode,
    rules: opts.rules,
    env: opts.env,
  });
  if (classified.outcome !== 'account_fatal') return null;
  const existingCode = opts.existing?.errorCode?.trim();
  const isGenericFallbackCode = !classified.errorCode || classified.errorCode === 'ACCOUNT_FATAL_403';
  const errorCode =
    isGenericFallbackCode &&
    existingCode &&
    existingCode.toUpperCase() !== 'ACCOUNT_FATAL' &&
    existingCode.toUpperCase() !== 'HTTP_403'
      ? existingCode
      : (classified.errorCode ?? existingCode ?? 'ACCOUNT_FATAL_403');
  return {
    reason: opts.existing?.reason || classified.reason,
    errorCode,
    httpStatus: classified.httpStatus ?? 403,
  };
}
