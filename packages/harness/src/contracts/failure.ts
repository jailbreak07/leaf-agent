// Canonical 15-state vendor-neutral failure classifier (SSOT), declarative ProviderErrorRule engine,
// Retry-After / reset-delay parser, and secret/credential redaction helpers.

import {
  AUTH_MISSING_RE,
  buildFailure,
  extractBodyRetryAfterMs,
  extractStructuredErrorDetails,
  isRetryableAgyGrpcError,
  matchDeclarativeRule,
  normalizeProviderErrorRules,
  parseFatalPatterns,
  parseProviderErrorRulesFromEnv,
} from './failure/rules-and-parsing.ts';
import type {
  ClassifiedFailure,
  DetectAccountFatalOptions,
  FailureClassificationInput,
} from './failure/types.ts';

export type {
  ClassifiedFailure,
  DeclarativeRuleOutcome,
  DetectAccountFatalOptions,
  ExtractRetryAfterOptions,
  FailureClassificationInput,
  HarnessFailureKind,
  ProviderErrorRule,
  StructuredErrorDetails,
} from './failure/types.ts';
export {
  HARNESS_FAILURE_KINDS,
  extractBodyRetryAfterMs,
  extractStructuredErrorDetails,
  isDeterministicConfigRefusal,
  isManagedNonConfigFailureKind,
  isRetryableAgyGrpcError,
  isRetryableFailure,
  normalizeProviderErrorRules,
  parseFatalPatterns,
  parseProviderErrorRules,
  parseProviderErrorRulesFromEnv,
  parseRetryAfterHeaderMs,
  redactSecrets,
  redactValue,
} from './failure/rules-and-parsing.ts';

const ACCOUNT_FATAL_TEXT_RE =
  /\b(?:account\s+(?:is\s+|has\s+been\s+)?(?:revoked|suspended|disabled|banned|terminated|deactivated|blocked|locked|not\s+permitted)|access\s+(?:revoked|permanently\s+denied)|permanently\s+denied|account_fatal(?:_[a-z0-9]+)?)\b/i;
const ACCOUNT_FATAL_CODE_RE =
  /(?:^|[^a-z0-9])(?:account_fatal(?:_[a-z0-9]+)?|account_revoked|account_suspended|account_disabled|account_banned|account_terminated|access_revoked|permission_denied_permanent)(?:$|[^a-z0-9])/i;
const SUPPLEMENTARY_FATAL_CODE_RE = /\b(?:permission_error|permission_denied|credential_revoked)\b/i;
const SUPPLEMENTARY_FATAL_TEXT_RE =
  /(?:credential[\s_-]+(?:revok(?:ed|ing)|disabl(?:ed|ing))|\b(?:permission_error|permission_denied|credential_revoked)\b)/i;
const NON_ACCOUNT_TOOL_403_RE =
  /\b(?:curl\s*:|npm\s+err!|yarn\s+err\b|pnpm\s+err\b|pip\s+error\b|wget\s*:|fatal:\s+unable\s+to\s+access\b|remote:\s+permission\s+denied\b)/i;

const PROXY_ERROR_CODES = new Set(['PROXY_AUTH_REQUIRED', 'PROXY_TUNNEL_FAILED']);
const PROXY_ERROR_TEXT_RE =
  /\b(?:proxy\s+authentication\s+required|tunneling\s+socket\s+could\s+not\s+be\s+established|socks\d?.*(?:refused|failed|rejected))\b/i;
const SUBSCRIPTION_CANCELLED_RE =
  /\bsubscription\s+(?:expired|(?:has\s+been\s+|is\s+)?cancell?ed)\b/i;
const BILLING_TEXT_RE =
  /\b(?:payment\s+required|insufficient\s+(?:balance|credits?|funds|acus?)|out\s+of\s+acus?|billing\s+(?:error|disabled|required)|subscription\s+(?:expired|(?:has\s+been\s+|is\s+)?cancell?ed)|credit\s+balance\s+(?:is\s+)?too\s+low|(?:api[_\s-]?key|organization|project|gateway|workspace|monthly|account)[_\s-]+spend[_\s-]+limit[_\s-]+(?:exceeded|reached)|(?:apiKey|project|organization|gateway)SpendLimitExceeded|session[_\s-]*budget[_\s-]*exceeded|sessionBudgetExceeded)\b/i;
// High-confidence hard auth signals (excludes ambiguous timeout prose like "authentication failed or timed out").
const AUTH_TEXT_RE =
  /\b(?:unauthorized|unauthenticated|(?:(?:access|refresh|id|oauth)_)?token[_\s-]+expired|invalid[_\s-]?grant|refresh[_\s-]?token[_\s-]?reused|invalidated\s+(?:oauth\s+|access\s+|refresh\s+)?token|not\s+(?:signed|logged)\s+in|please\s+log\s+in\s+to\s+use\s+devin|login\s+required|re-?login\s+required|authentication\s+required|authentication_error|permission_(?:denied|error)|api[_ ]?key[_ ]?(?:invalid|expired)|api\s+key\s+not\s+valid|invalid\s+x-api-key|invalid[_ ](?:oauth[_ ])?(?:api[_ ]?key|token|credentials?)|expired\s+(?:oauth\s+|access\s+|refresh\s+)?token|missing\s+(?:api[_ ]?key|credentials?))\b|run\s+(?:[`'"]?agy[`'"]?\s+to\s+log\s+in|[`'"]?devin\s+auth\s+login[`'"]?|[`'"]?codex\s+login[`'"]?)|\bset\s+codex_api_key\b/i;
// Unambiguous credential-invalidation or missing-login signals that prove credentials truly need re-auth
// rather than experiencing a transient proxy/network/5xx outage.
const HARD_CREDENTIAL_INVALID_SIGNAL_RE =
  /\b(?:http(?:\s+status)?\s*[:=]?\s*401|status(?:\s+code)?\s*[:=]?\s*401|invalid[_\s-]?grant|refresh[_\s-]?token[_\s-]?reused|invalidated\s+(?:oauth\s+|access\s+|refresh\s+)?token|not\s+(?:signed|logged)\s+in|please\s+(?:log|sign)\s+in|login\s+required|re-?login\s+required|invalid[_ ](?:oauth[_ ])?(?:api[_ ]?key|credentials?)|api[_ ]?key[_ ]?(?:invalid|expired)|api\s+key\s+not\s+valid|invalid\s+x-api-key|missing\s+(?:api[_ ]?key|credentials?))\b|run\s+(?:[`'"]?agy[`'"]?\s+to\s+log\s+in|[`'"]?devin\s+auth\s+login[`'"]?|[`'"]?codex\s+login[`'"]?)|\bset\s+codex_api_key\b/i;
const HARD_CREDENTIAL_ERROR_CODES = new Set([
  'API_KEY_INVALID',
  'API_KEY_EXPIRED',
  'INVALID_GRANT',
  'REFRESH_TOKEN_REUSED',
]);
const AUTH_FAILED_PROSE_RE = /\bauthentication\s+failed\b/i;
const AUTH_CONTEXT_PROSE_RE = /\b(?:auth(?:entication)?|login|sign[\s-]?in|oauth|token)\b/i;
// Ambiguous auth/handshake timeout prose (CLI startup handshake timeout / AppArmor jitter) -> retryable provider (`authAmbiguous: true`).
const AMBIGUOUS_AUTH_TIMEOUT_RE =
  /\b(?:(?:auth(?:entication)?|login|sign[\s-]?in)\s+(?:failed(?:\s+or\s+timed?\s*out|\s*[:(\-,;.]\s*(?:[^\n.;]{0,40}\s+)?(?:timed?\s*out|time[\s-]?out))|(?:handshake\s+)?(?:timed?\s*out|time[\s-]?out))|(?:timed?\s*out|time[\s-]?out)\s+(?:during|while(?:\s+waiting\s+for)?|waiting\s+for)\s+(?:auth(?:entication)?|login|sign[\s-]?in)|(?:oauth|token)\s+refresh\s+(?:failed\s*[:(\-,;.]?\s*)?(?:timed?\s*out|time[\s-]?out))\b/i;
const AUTH_TIMEOUT_CODES = new Set(['ETIMEDOUT', 'DEADLINE_EXCEEDED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const AUTH_TIMEOUT_QUALIFIER_RE =
  /\b(?:or\s+timed?\s*out|timed\s+out|etimedout|deadline[_\s]+exceeded|und_err_[a-z0-9_]*timeout|(?:auth(?:entication)?|handshake|login|sign[\s-]?in|connect(?:ion)?|request|gateway|read|socket|startup|rpc)\s+timeout|timeout\s+(?:exceeded|reached|expired|error|waiting|while|during))\b|authentication\s+failed\s*[:(\-,;.]\s*timeout\b/i;
const AUTH_CODES = new Set([
  'UNAUTHENTICATED', 'ACCESS_TOKEN_EXPIRED', 'TOKEN_EXPIRED', 'INVALID_GRANT', 'REFRESH_TOKEN_REUSED',
  'AUTH_REQUIRED', 'AUTH_EXPIRED', 'API_KEY_INVALID', 'API_KEY_EXPIRED', 'PERMISSION_DENIED', 'PERMISSION_ERROR',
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
const NETWORK_OR_PROXY_HTTP_STATUSES = new Set([408, 502, 503, 504]);
const CONCRETE_NETWORK_OR_PROXY_FAILURE_RE =
  /\b(?:etimedout|esockettimedout|econnrefused|econnreset|econnaborted|epipe|enotfound|eai_again|enetunreach|ehostunreach|enetdown|deadline[_\s]+exceeded|und_err_[a-z0-9_]+|err_(?:proxy|tunnel|socks|connection|network)[a-z0-9_]*|i\/o\s+timeout|client\.timeout\s+exceeded|(?:connect(?:ion)?|request|socket|read|write|handshake|tls(?:\s+handshake)?|proxy|gateway|startup|rpc)\s+(?:timed?\s*out|time[\s-]?out)|fetch\s+failed|socket\s+hang\s*up|network\s+(?:error|issue|unreachable|timeout|failure)|connection\s+(?:refused|reset|timed\s+out|aborted|closed|dropped|lost|failed|error)|premature\s+close|other\s+side\s+closed|unexpected\s+eof|broken\s+pipe|no\s+route\s+to\s+host|dns\s+(?:lookup\s+)?(?:failed|error|timeout)|getaddrinfo\s+(?:enotfound|eai_again)|bad\s+gateway|gateway\s+timeout|tunneling\s+socket\s+could\s+not\s+be\s+established|socks[45]a?|(?:http|https|all|socks)_proxy|proxy[_-](?:error|timeout|failed|auth|connect|tunnel|url|host|port))\b|(?:^|[^a-z0-9_-])proxy\b/i;
const CONTEXT_LENGTH_RE =
  /\b(?:context_length_exceeded|contextWindowExceeded|context[._]overflow|context\s+(?:length|window)\s+exceeded|maximum\s+context\s+length|too\s+many\s+tokens|prompt\s+(?:is\s+)?too\s+long|input\s+(?:is\s+)?too\s+long|request\s+too\s+large|exceeds\s+the\s+maximum(?:\s+number\s+of)?\s+tokens?|input\s+exceeds\s+(?:max|maximum)\s+tokens?|(?:input|prompt|request|messages?)\s+exceeds?\s+the\s+context\s+(?:window|length|limit)|exceeds?\s+the\s+context\s+window(?:\s+of\s+this\s+model)?|max_tokens[^\n]*exceed)\b/i;
const MODEL_UNAVAILABLE_RE =
  /\b(?:model_404|model_not_found|model_unavailable|model_confirmation_failed|invalid\s+model\s+selection|model\s+(?:not\s+found|unavailable|does\s+not\s+exist|not\s+supported|not\s+recognized)|model\s+[^\n]{1,80}\bis\s+not\s+(?:available|supported|found|recognized)|unknown\s+model|unsupported\s+model|no\s+matching\s+model|could\s+not\s+confirm\s+model|kept\s+model\s+\S+\s+although\s+\S+\s+was\s+requested)\b/i;
const QUOTA_RE =
  /\b(?:quota[_\s-]+(?:exceeded|reached|exhausted|depleted|limit)|usageLimitExceeded|insufficient[_\s-]+quota|exceeded\s+your\s+(?:current\s+)?quota|(?:specified\s+)?(?:api\s+)?usage\s+limits?(?:\s+(?:reached|exceeded))?|reached\s+your\s+(?:specified\s+)?(?:api\s+)?usage\s+limits?|daily\s+limit\s+reached|acu\s+limit|individual\s+quota\s+reached)\b|(?:you've|you\s+have)\s+hit\s+your(?:\s+(?:usage|plan|rate|session|weekly|daily|monthly))?\s+limits?\b|\bresets?\s+in\s+\d+/i;
const RATE_LIMIT_RE =
  /\b(?:rate[_\s-]?limit(?:ed|s|_error|_exceeded)?|ratelimit(?:error)?|too\s+many\s+requests|throttl(?:ed|ing)|requests?\s+per\s+minute|resource_exhausted|capacity\s+exhausted|model\s+capacity)\b/i;
const OVERLOADED_RE =
  /\b(?:overloaded(?:_error)?|service[_\s]unavailable|temporarily\s+unavailable|at\s+capacity|server\s+busy|try\s+again\s+later|high\s+demand)\b|"status"\s*:\s*"UNAVAILABLE"/i;
const PROVIDER_NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'DEADLINE_EXCEEDED',
]);
const PROVIDER_NETWORK_RE =
  /\b(?:internal\s+server\s+error|server_error|bad[_\s]gateway|gateway[_\s]timeout|upstream\s+(?:error|failure)|network\s+error|there\s+was\s+a\s+network\s+issue\s+connecting\s+to\s+the\s+server|connection\s+(?:refused|reset|timed\s+out|aborted|error)|request\s+timed\s+out|socket\s+hang\s+up|fetch\s+failed|premature\s+close|other\s+side\s+closed|stream\s+(?:truncated|ended\s+(?:without|before)|cancell?ed)|context\s+(?:cancell?ed|deadline[_\s]+exceeded)|deadline[_\s]+exceeded|econnreset|econnrefused|etimedout|epipe|eai_again|enotfound|enetunreach|ehostunreach|und_err_[a-z0-9_]+)\b|\b(?:post|get|put|delete|patch|head)\s+\\?"https?:\/\/(?!localhost\b|127\.0\.0\.1\b|\[::1\])[^\s"'\\]+\\?":\s*(?:unexpected\s+)?eof\b|rpc\s+error:\s*code\s*=\s*(?:cancell?ed|unavailable|deadline_?exceeded|internal|unknown)\b|^terminated$/i;
const INVALID_REQUEST_RE =
  /\b(?:client_400_non_retryable|invalid_request_error|incomplete\s+tool\s+history|tool_history_incomplete|unexpected\s+[`']?tool_use_id[`']?|tool_use_id\b[^\n]*\bnot\s+found|tool_use\b[^\n]*\bwithout\b[^\n]*\btool_result|tool_result\b[^\n]*\bwithout\b[^\n]*\btool_use)\b/i;
const UNSUPPORTED_OPTION_TEXT_RE = /\bUnsupported\s+session\s+option\s+["']?([a-zA-Z0-9_.-]+)["']?/i;
const EFFORT_REFUSAL_RE =
  /(?:session\/set_config_option\s+\S+\s+was\s+refused|session\/set_config_option\s+left\s+\S+\s+at\s+[^\n]+?\s+although\s+effort\s+\S+\s+was\s+requested|advertises\s+no\s+thought_level\s+config\s+option|\beffort\s+\S+\s+conflicts\s+with\s+\S+\s+in\s+model\b|\bclaude\s+sends\s+no\s+effort\b[^\n]*\bwould\s+be\s+dropped\b|\b(?:claude\s+)?applies\s+effort\s+[^\n]+?\s+although\s+\S+\s+was\s+requested\b|\bclaude(?:'s\s+get_settings\s+answer|\s+could\s+not\s+report\s+the\s+effort)[^\n]*\beffort\s+\S+\s+cannot\s+be\s+confirmed\b|\bcodex\s+thread\/(?:start|resume|fork|settings\/update)\b[^\n]*\beffort\b[^\n]*\b(?:was\s+requested|failed|cannot\s+be\s+confirmed)\b|\bunknown\s+--effort\s+value\b|\b(?:unknown|invalid|unsupported)\s+(?:reasoning[_\s-]?effort|effort(?:\s+(?:level|value))?|thought[_\s-]?level)\b|\beffortFallback\s+(?:requires\s+effort|must\s+be)\b)/i;
const LOCAL_CANCEL_PROSE_RE =
  /\b(?:user_abort|user_cancell?ed|(?:operation|request|turn)\s+(?:was\s+)?(?:aborted|cancell?ed)|(?:aborted|cancell?ed|interrupted)\s+by\s+(?:user|caller|signal))\b/i;
const UPSTREAM_CANCEL_PROSE_RE = /\bby\s+(?:upstream|server|peer|remote)\b/i;

/** True when a raw driver/OAR diagnostic message represents a deterministic effort-level refusal. */
export function isEffortRefusalMessage(text: string): boolean {
  return typeof text === 'string' && text.length > 0 && EFFORT_REFUSAL_RE.test(text);
}

/**
 * Returns true for provider billing/credit exhaustion failures. Billing is a
 * durable operator action, so callers must hold the turn until the account is
 * reconfigured or explicitly resumed instead of spending retry budget.
 */
export function isBillingFailure(failure: unknown): boolean {
  if (typeof failure === 'string') {
    return /\b(?:http(?:\s+status)?\s*[:=]?\s*402|status(?:\s+code)?\s*[:=]?\s*402)\b/i.test(failure) || BILLING_TEXT_RE.test(failure);
  }
  if (!failure || typeof failure !== 'object') return false;
  const record = failure as Record<string, unknown>;
  const kind = typeof record.kind === 'string' ? record.kind.trim().toLowerCase() : '';
  if (kind === 'billing') return true;
  const status = record.httpStatus ?? record.status ?? record.statusCode;
  if (status === 402) return true;
  const text = [record.message, record.reason, record.detail, record.stderr]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
  return text.length > 0 && (
    /\b(?:http(?:\s+status)?\s*[:=]?\s*402|status(?:\s+code)?\s*[:=]?\s*402)\b/i.test(text) ||
    BILLING_TEXT_RE.test(text)
  );
}

/**
 * Single source of truth for transient network, timeout, proxy, or upstream 5xx failures
 * occurring during authentication or token refresh (without HTTP 401/403 or hard credential
 * invalidation / missing-login signals). Shared across `@leaf/harness`, slot auth classification,
 * and runner turn-retry / settlement so all classifiers agree that these failures are retryable.
 */
export function isNetworkOrProxyAuthFailure(opts: {
  text?: string;
  stderr?: string;
  httpStatus?: number;
  errorCode?: string;
  rpcCode?: number;
}): boolean {
  if (opts.httpStatus === 401 || opts.httpStatus === 403 || opts.rpcCode === -32000) return false;
  const combined = `${opts.text ?? ''}\n${opts.stderr ?? ''}`.trim();
  const parsed = combined ? extractStructuredErrorDetails(combined) : null;
  const effectiveHttpStatus = opts.httpStatus ?? parsed?.httpStatus;
  if (effectiveHttpStatus === 401 || effectiveHttpStatus === 403) return false;

  const normCode = opts.errorCode?.trim().toUpperCase();
  const codeSet = new Set<string>(parsed?.codes ?? []);
  if (normCode) codeSet.add(normCode);
  if ([...codeSet].some((c) => HARD_CREDENTIAL_ERROR_CODES.has(c))) return false;
  if (combined && HARD_CREDENTIAL_INVALID_SIGNAL_RE.test(combined)) return false;

  if (effectiveHttpStatus !== undefined && NETWORK_OR_PROXY_HTTP_STATUSES.has(effectiveHttpStatus)) return true;
  if ([...codeSet].some((c) => NETWORK_OR_PROXY_ERROR_CODES.has(c) || c.startsWith('UND_ERR_'))) return true;
  if (!combined) return false;
  if (CONCRETE_NETWORK_OR_PROXY_FAILURE_RE.test(combined)) return true;
  if ([...codeSet].some((c) => AUTH_CODES.has(c)) || AUTH_TEXT_RE.test(combined)) return false;
  return (
    AMBIGUOUS_AUTH_TIMEOUT_RE.test(combined) ||
    (AUTH_FAILED_PROSE_RE.test(combined) && AUTH_TIMEOUT_QUALIFIER_RE.test(combined))
  );
}

/**
 * Vendor-neutral account-fatal detector (SSOT).
 * Bare `HTTP 403` / `status code 403` text (e.g. curl/npm/git tool output or generic resource forbidden)
 * does NOT trigger `account_fatal`; requires explicit account-level fatal semantics, operator-configured
 * fatal patterns, or a structured upstream HTTP 403 status that is not routine tool output.
 */
export function detectAccountFatal(
  text: string,
  httpStatus?: number,
  code?: string,
  options?: DetectAccountFatalOptions,
): ClassifiedFailure | null {
  const parsed = extractStructuredErrorDetails(text);
  const resolvedStatus = httpStatus ?? parsed.httpStatus;
  if (resolvedStatus !== undefined && resolvedStatus !== 403) return null;
  const isRoutineTool = NON_ACCOUNT_TOOL_403_RE.test(text);
  const normalizedText = text.replace(/[_-]+/g, ' ');
  const isFatalText =
    !isRoutineTool &&
    (ACCOUNT_FATAL_TEXT_RE.test(text) ||
      (normalizedText !== text && ACCOUNT_FATAL_TEXT_RE.test(normalizedText)) ||
      (resolvedStatus === 403 && SUBSCRIPTION_CANCELLED_RE.test(text)));
  const isFatalCode = typeof code === 'string' && ACCOUNT_FATAL_CODE_RE.test(code);
  const supp = Boolean(options?.includeSupplementaryPermissionPatterns);
  const isSupp = supp && ((typeof code === 'string' && SUPPLEMENTARY_FATAL_CODE_RE.test(code)) || (!isRoutineTool && SUPPLEMENTARY_FATAL_TEXT_RE.test(text)));
  const effectiveEnv = options?.env ?? process.env;
  const isExtra =
    !isRoutineTool &&
    Boolean(options?.extraFatalPatterns?.length || effectiveEnv.LEAF_DELEGATE_FATAL_PATTERNS) &&
    parseFatalPatterns(effectiveEnv, options?.extraFatalPatterns).some((re) => re.test(text));
  const explicitAccountFatal = isFatalText || isFatalCode || isSupp || isExtra;
  if (!explicitAccountFatal) {
    if (httpStatus !== 403 || isRoutineTool) return null;
    const codeSet = new Set<string>(parsed.codes);
    if (code) codeSet.add(code.toUpperCase());
    const isProxy =
      [...codeSet].some((c) => PROXY_ERROR_CODES.has(c)) ||
      code === 'ECONNREFUSED' ||
      /\bECONNREFUSED\b/i.test(text) ||
      PROXY_ERROR_TEXT_RE.test(text);
    const isRateLimitOrQuota =
      codeSet.has('RESOURCE_EXHAUSTED') ||
      codeSet.has('RATE_LIMIT_EXCEEDED') ||
      codeSet.has('USAGELIMITEXCEEDED') ||
      RATE_LIMIT_RE.test(text) ||
      QUOTA_RE.test(text);
    const isNonFatalBillingOrOverload =
      (BILLING_TEXT_RE.test(text) && !SUBSCRIPTION_CANCELLED_RE.test(text)) ||
      OVERLOADED_RE.test(text) ||
      codeSet.has('POLICYCAPACITYUNAVAILABLE') ||
      codeSet.has('SERVEROVERLOADED');
    if (isProxy || isRateLimitOrQuota || isNonFatalBillingOrOverload) return null;
  }
  const inferredStatus = resolvedStatus ?? (/\b403\b/.test(text) ? 403 : undefined);
  return buildFailure('account_fatal', text || 'Account fatal error (HTTP 403)', {
    code: typeof code === 'string' && code.trim().length > 0 ? code.trim() : 'account_fatal',
    explicitAccountFatal,
    ...(inferredStatus !== undefined ? { httpStatus: inferredStatus } : {}),
  });
}

type NormalizedFailureInput = FailureClassificationInput & {
  readonly kind?: string;
  readonly errorName?: string;
  readonly refusedOption?: string;
};

function normalizeInput(input: FailureClassificationInput | unknown): NormalizedFailureInput {
  if (typeof input === 'string') return { message: input };
  if (input instanceof Error) {
    const r = input as Error & Record<string, unknown>;
    const explicitKind = typeof r.kind === 'string' ? r.kind : typeof r.failure === 'string' ? r.failure : undefined;
    const refusedOption = typeof r.option === 'string' && r.option.trim().length > 0 ? r.option.trim() : undefined;
    return {
      ...(explicitKind ? { kind: explicitKind } : {}),
      ...(input.name ? { errorName: input.name } : {}),
      ...(refusedOption ? { refusedOption } : {}),
      message: input.message || input.name,
      code: (r.code ?? r.errorCode) as string | number | undefined,
      httpStatus: (r.httpStatus ?? r.status) as number | undefined,
      rpcCode: r.rpcCode as number | undefined,
      ...(typeof r.errorKind === 'string' ? { errorKind: r.errorKind } : {}),
      ...(r.data !== undefined ? { data: r.data } : {}),
      exitCode: r.exitCode as number | null | undefined,
      signal: r.signal as string | null | undefined,
      aborted: input.name === 'AbortError' || r.code === 'ABORT_ERR',
      cause: input.cause,
    };
  }
  if (input && typeof input === 'object') {
    const r = input as FailureClassificationInput & {
      kind?: string;
      failure?: string;
      name?: string;
      option?: string;
      errorCode?: string | number;
      status?: number;
      statusCode?: number;
      reason?: string;
    };
    const explicitKind = typeof r.kind === 'string' ? r.kind : typeof r.failure === 'string' ? r.failure : undefined;
    const errorName = typeof r.name === 'string' && r.name.trim().length > 0 ? r.name.trim() : undefined;
    const refusedOption = typeof r.option === 'string' && r.option.trim().length > 0 ? r.option.trim() : undefined;
    return {
      ...r,
      ...(explicitKind ? { kind: explicitKind } : {}),
      ...(errorName ? { errorName } : {}),
      ...(refusedOption ? { refusedOption } : {}),
      message: r.message ?? r.reason,
      code: r.code ?? r.errorCode,
      httpStatus: r.httpStatus ?? r.status ?? r.statusCode,
    };
  }
  return { message: String(input ?? '') };
}

function isDevinSessionNotFoundRpcError(input: FailureClassificationInput, text: string, code: string | undefined): boolean {
  if (input.rpcCode !== -32016) return false;
  const dataObj = input.data && typeof input.data === 'object' && !Array.isArray(input.data) ? (input.data as Record<string, unknown>) : null;
  const rawKind =
    typeof input.errorKind === 'string'
      ? input.errorKind
      : typeof dataObj?.['cognition.ai/errorKind'] === 'string'
        ? (dataObj['cognition.ai/errorKind'] as string)
        : typeof dataObj?.errorKind === 'string'
          ? (dataObj.errorKind as string)
          : undefined;
  return (
    rawKind?.trim().toLowerCase() === 'session_not_found' ||
    code?.trim().toLowerCase() === 'session_not_found' ||
    /\b(?:session[\s_]+not[\s_]+found|conversation\s+not\s+found|unknown\s+session|session\s+(?:expired|lost|deleted))\b/i.test(text)
  );
}

export function classifyFailure(rawInput: FailureClassificationInput | unknown, observedAtMs?: number): ClassifiedFailure {
  const input = normalizeInput(rawInput);
  const nowMs = input.observedAtMs ?? observedAtMs ?? Date.now();
  const text = input.message ?? '';
  const code = input.code !== undefined ? String(input.code) : undefined;
  const parsed = extractStructuredErrorDetails(text);
  const codeSet = new Set<string>(parsed.codes);
  if (code) codeSet.add(code.toUpperCase());
  const explicitHttpStatus = typeof input.httpStatus === 'number' && Number.isInteger(input.httpStatus) ? input.httpStatus : undefined;
  const httpStatus = explicitHttpStatus ?? parsed.httpStatus;
  const baseExtra = { ...(code ? { code } : {}), ...(httpStatus !== undefined ? { httpStatus } : {}) };

  // Layer 1: declarative ProviderErrorRule[] overrides take highest priority (opt-in via input.rules or input.env)
  if (input.rules !== undefined || input.env !== undefined) {
    const normalizedExplicit = input.rules?.length ? normalizeProviderErrorRules(input.rules) : [];
    const effectiveRules = normalizedExplicit.length > 0 ? normalizedExplicit : input.env ? parseProviderErrorRulesFromEnv(input.env) : [];
    const ruleHit = matchDeclarativeRule(effectiveRules, text, codeSet, httpStatus, parsed.details, nowMs);
    if (ruleHit) return ruleHit;
  }

  // Layer 1.5: explicit cancellation / abort signals only (never hijack HTTP/billing/network prose)
  if (input.aborted || code === 'ABORT_ERR' || code === 'ERR_CANCELED') {
    return buildFailure('cancelled', text || 'Operation cancelled', { ...baseExtra, cancellationSource: 'explicit' });
  }

  // Layer 2: explicit account-fatal (already-classified or explicit ban/revocation on HTTP 403 / statusless errors)
  if (input.kind === 'account_fatal') {
    return buildFailure('account_fatal', text || 'Account fatal error', {
      code: code?.trim() || 'account_fatal',
      explicitAccountFatal: true,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    });
  }
  const matchedFatalCode = [...codeSet].find((c) => ACCOUNT_FATAL_CODE_RE.test(c));
  const fatal = detectAccountFatal(
    text,
    explicitHttpStatus,
    code ?? matchedFatalCode,
    input.env !== undefined ? { env: input.env } : undefined,
  );
  if (fatal?.explicitAccountFatal && (httpStatus === undefined || httpStatus === 403)) {
    const mergedStatus = fatal.httpStatus ?? httpStatus;
    return {
      ...fatal,
      code: fatal.code?.trim() || code?.trim() || 'account_fatal',
      ...(mergedStatus !== undefined ? { httpStatus: mergedStatus } : {}),
    };
  }

  // Layer 2.25: typed deterministic config/capability refusals (ModelConfirmationError / UnsupportedOptionError / model_unavailable)
  if (
    input.errorName === 'ModelConfirmationError' ||
    input.kind === 'model_unavailable' ||
    codeSet.has('MODEL_CONFIRMATION_FAILED') ||
    codeSet.has('MODEL_UNAVAILABLE')
  ) {
    const resolvedCode =
      code ?? (input.errorName === 'ModelConfirmationError' ? 'model_confirmation_failed' : 'model_unavailable');
    return buildFailure('model_unavailable', text || 'Model unavailable or confirmation failed', {
      ...baseExtra,
      code: resolvedCode,
      configRefused: true,
    });
  }
  const buildUnsupportedOptionFailure = (opt: string | undefined): ClassifiedFailure =>
    buildFailure('unknown', text || 'Unsupported session option', {
      ...baseExtra,
      code: code ?? 'unsupported_option',
      invalidRequest: true,
      configRefused: true,
      ...(opt ? { refusedOption: opt } : {}),
    });

  if (input.errorName === 'UnsupportedOptionError' || codeSet.has('UNSUPPORTED_OPTION')) {
    return buildUnsupportedOptionFailure(input.refusedOption ?? UNSUPPORTED_OPTION_TEXT_RE.exec(text)?.[1]);
  }

  // Layer 2.5: proxy errors (HTTP 407 / tunnel / SOCKS / ECONNREFUSED)
  const matchedProxyCode = [...codeSet].find((c) => PROXY_ERROR_CODES.has(c));
  if (matchedProxyCode || httpStatus === 407 || code === 'ECONNREFUSED' || /\bECONNREFUSED\b/i.test(text) || PROXY_ERROR_TEXT_RE.test(text)) {
    return buildFailure('provider', text || 'Proxy or upstream connection refused', {
      ...baseExtra,
      code: matchedProxyCode ?? (httpStatus === 407 ? 'PROXY_AUTH_REQUIRED' : code ?? 'PROXY_ERROR'),
      proxyError: true,
    });
  }

  // Layer 3: structured HTTP / JSON-RPC / domain patterns (strictly monotonic priority)
  // 3a: billing (402 / credit balance / spend limits — HTTP 403 subscription cancelled stays account_fatal)
  if (
    httpStatus === 402 ||
    (BILLING_TEXT_RE.test(text) && !(explicitHttpStatus === 403 && SUBSCRIPTION_CANCELLED_RE.test(text)))
  ) {
    return buildFailure('billing', text || 'Billing or credit balance error', baseExtra);
  }
  const delayMs = extractBodyRetryAfterMs(text, { details: parsed.details, nowMs });
  const timingExtra = delayMs !== undefined ? { retryAfterMs: delayMs, resetsAtMs: nowMs + delayMs } : {};
  // 3b: rate_limit / quota (beats bare 403 and auth)
  if (httpStatus === 429) {
    return buildFailure(QUOTA_RE.test(text) ? 'quota' : 'rate_limited', text || 'Rate limited', { ...baseExtra, ...timingExtra });
  }
  if (QUOTA_RE.test(text)) return buildFailure('quota', text, { ...baseExtra, ...timingExtra });
  if (codeSet.has('RESOURCE_EXHAUSTED') || codeSet.has('RATE_LIMIT_EXCEEDED') || RATE_LIMIT_RE.test(text)) {
    return buildFailure('rate_limited', text || 'Rate limited', { ...baseExtra, ...timingExtra });
  }
  // 3c: bare structured HTTP 403 (not routine tool output, not proxy_error, not rate_limit)
  if (fatal && explicitHttpStatus === 403) {
    return {
      ...fatal,
      code: fatal.code?.trim() || code?.trim() || 'account_fatal',
      httpStatus: 403,
    };
  }
  // 3d: hard auth (401 / bare text 403 / RPC -32000 / hard auth codes & prose; excludes transient network/proxy/timeout auth failures)
  const hasTimeoutCode =
    httpStatus === 408 ||
    (code !== undefined && AUTH_TIMEOUT_CODES.has(code.toUpperCase())) ||
    [...codeSet].some((c) => AUTH_TIMEOUT_CODES.has(c));
  const hasHardCredentialSignal =
    httpStatus === 401 ||
    httpStatus === 403 ||
    input.rpcCode === -32000 ||
    [...codeSet].some((c) => HARD_CREDENTIAL_ERROR_CODES.has(c)) ||
    HARD_CREDENTIAL_INVALID_SIGNAL_RE.test(text);
  const hasConcreteNetworkOrProxySignal =
    !hasHardCredentialSignal &&
    ((httpStatus !== undefined && NETWORK_OR_PROXY_HTTP_STATUSES.has(httpStatus)) ||
      [...codeSet].some((c) => NETWORK_OR_PROXY_ERROR_CODES.has(c) || c.startsWith('UND_ERR_')) ||
      CONCRETE_NETWORK_OR_PROXY_FAILURE_RE.test(text));
  const hasExplicitAuthSignal =
    hasHardCredentialSignal ||
    [...codeSet].some((c) => AUTH_CODES.has(c)) ||
    AUTH_TEXT_RE.test(text);
  const isAmbiguousAuthTimeout =
    !hasExplicitAuthSignal &&
    (AMBIGUOUS_AUTH_TIMEOUT_RE.test(text) ||
      (AUTH_FAILED_PROSE_RE.test(text) && (hasTimeoutCode || AUTH_TIMEOUT_QUALIFIER_RE.test(text))));
  const isTransientAuthNetworkOrProxy =
    hasConcreteNetworkOrProxySignal &&
    (input.kind === 'auth' || hasExplicitAuthSignal || AUTH_FAILED_PROSE_RE.test(text) || AUTH_CONTEXT_PROSE_RE.test(text));
  const isTransientNetworkOrProxyAuth = isTransientAuthNetworkOrProxy || isAmbiguousAuthTimeout;
  if (
    hasHardCredentialSignal ||
    (!isTransientNetworkOrProxyAuth && (input.kind === 'auth' || hasExplicitAuthSignal || AUTH_FAILED_PROSE_RE.test(text)))
  ) {
    return buildFailure('auth', text || 'Authentication failed', { ...baseExtra, credential: AUTH_MISSING_RE.test(text) ? 'missing' : 'rejected' });
  }
  // 3e: session / cwd domain states
  if (/\b(?:cwd\s+mismatch|working\s+directory\s+mismatch|session\s+belongs\s+to\s+(?:a\s+)?different\s+(?:directory|workspace|cwd))\b/i.test(text)) {
    return buildFailure('cwd_mismatch', text, baseExtra);
  }
  if (/\b(?:corrupted\s+(?:thought\s+signature|session|transcript|state)|poisoned\s+session|invalid\s+session\s+state)\b/i.test(text)) {
    return buildFailure('session_poisoned', text, { ...baseExtra, needsHandoff: true });
  }
  if (
    input.rpcCode === -32002 ||
    isDevinSessionNotFoundRpcError(input, text, code) ||
    /\b(?:session[\s_]+not[\s_]+found|conversation\s+not\s+found|unknown\s+(?:session|thread)|session\s+(?:expired|lost|deleted)|no\s+rollout\s+found(?:\s+for\s+thread(?:\s+id)?)?|thread(?:\s+id)?(?:\s+["'`]?[^"'`\s]+["'`]?)?\s+(?:not\s+found|does\s+not\s+exist))\b/i.test(text)
  ) {
    return buildFailure('session_lost', text, { ...baseExtra, needsHandoff: true });
  }
  // 3f: model_unavailable (404) > context_length (413) > option/effort refusal & request (400 non-retryable) > overloaded/provider (5xx/network)
  if (httpStatus === 404 || MODEL_UNAVAILABLE_RE.test(text)) {
    return buildFailure('model_unavailable', text || 'Model unavailable', { ...baseExtra, configRefused: true });
  }
  if (httpStatus === 413 || CONTEXT_LENGTH_RE.test(text)) {
    return buildFailure('context_length', text || 'Context length exceeded', baseExtra);
  }
  const unsupportedOptMatch = UNSUPPORTED_OPTION_TEXT_RE.exec(text);
  const isEffortRefusal = EFFORT_REFUSAL_RE.test(text);
  if (unsupportedOptMatch || isEffortRefusal) {
    return buildUnsupportedOptionFailure(
      input.refusedOption ?? unsupportedOptMatch?.[1] ?? (isEffortRefusal ? 'reasoningEffort' : undefined),
    );
  }
  if (INVALID_REQUEST_RE.test(text) || (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408)) {
    return buildFailure('unknown', text || `Client request error (HTTP ${httpStatus ?? 400})`, { ...baseExtra, invalidRequest: true });
  }
  if (httpStatus === 503 || httpStatus === 529 || OVERLOADED_RE.test(text)) {
    return buildFailure('overloaded', text || 'Upstream service overloaded', { ...baseExtra, ...timingExtra });
  }
  if (
    httpStatus === 408 ||
    (httpStatus !== undefined && httpStatus >= 500 && httpStatus <= 599) ||
    (code !== undefined && (PROVIDER_NETWORK_CODES.has(code) || code.startsWith('UND_ERR_'))) ||
    PROVIDER_NETWORK_RE.test(text) ||
    isRetryableAgyGrpcError(text) ||
    isTransientAuthNetworkOrProxy ||
    isAmbiguousAuthTimeout
  ) {
    return buildFailure('provider', text || 'Upstream provider or network error', {
      ...baseExtra,
      ...timingExtra,
      ...(isAmbiguousAuthTimeout ? { authAmbiguous: true } : {}),
    });
  }

  // Layer 3.5: narrow local/caller cancellation prose (never hijack upstream gRPC "context canceled" or "by upstream")
  if (LOCAL_CANCEL_PROSE_RE.test(text) && !UPSTREAM_CANCEL_PROSE_RE.test(text)) {
    return buildFailure('cancelled', text || 'Operation cancelled', { ...baseExtra, cancellationSource: 'prose' });
  }

  // Layer 4: runtime / subprocess exit
  if (
    (typeof input.exitCode === 'number' && input.exitCode !== 0) ||
    Boolean(input.signal) ||
    code === 'ENOENT' ||
    /\b(?:process\s+exited|exited\s+with\s+code|terminated\s+by\s+signal|spawn\s+\S+\s+enoent|child\s+process\s+(?:crashed|exited))\b/i.test(text)
  ) {
    const exitSummary =
      text || (input.signal ? `Runtime process terminated by signal ${input.signal}` : `Runtime process exited with code ${input.exitCode ?? 'unknown'}`);
    return buildFailure('runtime_exited', exitSummary, baseExtra);
  }

  return buildFailure('unknown', text || 'Unknown harness error', baseExtra);
}
