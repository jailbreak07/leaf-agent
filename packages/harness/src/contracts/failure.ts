// Canonical 15-state vendor-neutral failure classifier (SSOT), declarative ProviderErrorRule engine,
// Retry-After / reset-delay parser, and secret/credential redaction helpers.

import { isSecretKeyName, redactSecrets as redactPlatformSecrets } from '../../../platform/src/secret-guard.ts';

export const HARNESS_FAILURE_KINDS = [
  'account_fatal',
  'auth',
  'quota',
  'rate_limited',
  'billing',
  'overloaded',
  'model_unavailable',
  'context_length',
  'session_poisoned',
  'session_lost',
  'cwd_mismatch',
  'provider',
  'runtime_exited',
  'cancelled',
  'unknown',
] as const;

export type HarnessFailureKind = (typeof HARNESS_FAILURE_KINDS)[number];
export type DeclarativeRuleOutcome = 'account_fatal' | 'proxy_error' | 'rate_limit' | 'auth_expired';

export interface ProviderErrorRule {
  readonly priority?: number;
  readonly outcome: DeclarativeRuleOutcome;
  readonly requireHttpStatus?: number;
  readonly rpcReasons?: readonly string[];
  readonly messagePatterns?: readonly string[];
}

export interface DetectAccountFatalOptions {
  readonly extraFatalPatterns?: readonly (string | RegExp)[];
  readonly env?: NodeJS.ProcessEnv;
  readonly includeSupplementaryPermissionPatterns?: boolean;
}

export interface ExtractRetryAfterOptions {
  readonly details?: readonly Record<string, unknown>[];
  readonly marginMs?: number;
  readonly nowMs?: number;
}

export interface StructuredErrorDetails {
  readonly httpStatus?: number;
  readonly codes: readonly string[];
  readonly details: ReadonlyArray<Record<string, unknown>>;
}

export interface ClassifiedFailure {
  readonly kind: HarnessFailureKind;
  readonly message: string;
  readonly retryable: boolean;
  readonly code?: string;
  readonly httpStatus?: number;
  readonly resetsAtMs?: number;
  readonly retryAfterMs?: number;
  readonly credential?: 'missing' | 'rejected';
  readonly needsHandoff?: boolean;
  readonly proxyError?: boolean;
  readonly authAmbiguous?: boolean;
  readonly invalidRequest?: boolean;
  readonly configRefused?: boolean;
  readonly refusedOption?: string;
  readonly explicitAccountFatal?: boolean;
  readonly ruleOutcome?: DeclarativeRuleOutcome;
  readonly cancellationSource?: 'explicit' | 'prose';
}

export interface FailureClassificationInput {
  readonly message?: string;
  readonly code?: string | number;
  readonly httpStatus?: number;
  readonly rpcCode?: number;
  readonly errorKind?: string;
  readonly data?: unknown;
  readonly exitCode?: number | null;
  readonly signal?: NodeJS.Signals | string | null;
  readonly aborted?: boolean;
  readonly cause?: unknown;
  readonly observedAtMs?: number;
  readonly rules?: readonly ProviderErrorRule[];
  readonly env?: NodeJS.ProcessEnv;
}

const RETRYABLE_KINDS: ReadonlySet<HarnessFailureKind> = new Set(['rate_limited', 'overloaded', 'provider']);
const VALID_RULE_OUTCOMES = new Set<string>(['account_fatal', 'proxy_error', 'rate_limit', 'auth_expired']);
const DEFAULT_OUTCOME_PRIORITY: Record<DeclarativeRuleOutcome, number> = {
  account_fatal: 30,
  proxy_error: 20,
  rate_limit: 10,
  auth_expired: 0,
};
const DEFAULT_OUTCOME_ERROR_CODE: Record<DeclarativeRuleOutcome, string> = {
  account_fatal: 'ACCOUNT_FATAL_403',
  proxy_error: 'PROXY_ERROR',
  rate_limit: 'RATE_LIMIT',
  auth_expired: 'AUTH_EXPIRED',
};

const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|x[-_]?api[-_]?key|api[-_]?key|access[-_]?key|secret[-_]?key|signing[-_]?key|session[-_]?key|refresh[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|bearer[-_]?token|client[-_]?secret|secret|password|passwd|passphrase|pin|credential|credentials|private[-_]?key|session[-_]?token)$/i;
const TRACE_OVERLAY_REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(authorization|proxy-authorization)\s*:\s*(bearer|basic|token)\s+[^\s"',;#]+/gi, '$1: $2 [REDACTED]'],
  [/\b(x-api-key|cookie|set-cookie)\s*:\s*[^\r\n;]+/gi, '$1: [REDACTED]'],
  [/\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer [REDACTED]'],
  [/([?&](?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|session[_-]?key|refresh[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|key|secret|password|passwd|passphrase|pin|sig|signature)=)[^&\s"'#]+/gi, '$1[REDACTED]'],
  [/("(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|session[_-]?key|refresh[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|authorization|proxy[_-]?authorization|cookie|password|passwd|passphrase|pin|secret|token)"\s*:\s*")([^"]*)(")/gi, '$1[REDACTED]$3'],
];

const DURATION = /(?=\d)(?:(\d+(?:\.\d+)?)\s*d(?:ays?)?(?![a-z])\s*)?(?:(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?(?![a-z])\s*)?(?:(\d+(?:\.\d+)?)\s*m(?:in(?:utes?|s)?)?(?![a-z])\s*)?(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?|s)?)?(?![a-z]))?/;
const RELATIVE_DURATION_RE = new RegExp(
  /\b(?:resets?\s+in|try\s+again\s+in|wait(?:\s+for)?)\s+/.source + DURATION.source, 'gi',
);
const RETRY_AFTER_DURATION_RE = new RegExp(/\bretry[- ]?after\s*[:=]?\s*/.source + DURATION.source, 'i');
const RETRY_DELAY_JSON_RE = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)(ms|s)"/i;
const RETRY_DELAY_PROSE_RE = /\bretry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|seconds?|secs?|s)(?![a-z])/i;
const RETRY_AFTER_DATE_RE =
  /\bretry[- ]?after\s*[:=]\s*([A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT|\d{4}-\d{2}-\d{2}T[^\s,;}"']+)/i;
const RETRY_AFTER_NUM_RE =
  /\bretry[- ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)(?![-T\d])(?:\s*(ms)(?![a-z]))?/i;
const HTTP_STATUS_RE = /\b(?:http(?:\s+status)?|status(?:\s+code)?|returned)\s*[:=]?\s*([45]\d{2})\b/i;
const MAX_PARSED_RETRY_AFTER_MS = 365 * 24 * 60 * 60 * 1_000;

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
const AUTH_MISSING_RE =
  /\b(?:missing\s+(?:api[_ ]?key|credentials?)|not\s+(?:signed|logged)\s+in|please\s+log\s+in\s+to\s+use\s+devin|authentication\s+required|login\s+required|re-?login\s+required)\b|run\s+(?:[`'"]?agy[`'"]?\s+to\s+log\s+in|[`'"]?devin\s+auth\s+login[`'"]?|[`'"]?codex\s+login[`'"]?)|\bset\s+codex_api_key\b/i;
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
const AGY_ERROR_PREFIX_RE = /\bAGY_ERROR\s*:/gi;
const INVALID_REQUEST_RE =
  /\b(?:client_400_non_retryable|invalid_request_error|incomplete\s+tool\s+history|tool_history_incomplete|unexpected\s+[`']?tool_use_id[`']?|tool_use_id\b[^\n]*\bnot\s+found|tool_use\b[^\n]*\bwithout\b[^\n]*\btool_result|tool_result\b[^\n]*\bwithout\b[^\n]*\btool_use)\b/i;
const UNSUPPORTED_OPTION_TEXT_RE = /\bUnsupported\s+session\s+option\s+["']?([a-zA-Z0-9_.-]+)["']?/i;
const EFFORT_REFUSAL_RE =
  /(?:session\/set_config_option\s+\S+\s+was\s+refused|session\/set_config_option\s+left\s+\S+\s+at\s+[^\n]+?\s+although\s+effort\s+\S+\s+was\s+requested|advertises\s+no\s+thought_level\s+config\s+option|\beffort\s+\S+\s+conflicts\s+with\s+\S+\s+in\s+model\b|\bclaude\s+sends\s+no\s+effort\b[^\n]*\bwould\s+be\s+dropped\b|\b(?:claude\s+)?applies\s+effort\s+[^\n]+?\s+although\s+\S+\s+was\s+requested\b|\bclaude(?:'s\s+get_settings\s+answer|\s+could\s+not\s+report\s+the\s+effort)[^\n]*\beffort\s+\S+\s+cannot\s+be\s+confirmed\b|\bcodex\s+thread\/(?:start|resume|fork|settings\/update)\b[^\n]*\beffort\b[^\n]*\b(?:was\s+requested|failed|cannot\s+be\s+confirmed)\b|\bunknown\s+--effort\s+value\b|\b(?:unknown|invalid|unsupported)\s+(?:reasoning[_\s-]?effort|effort(?:\s+(?:level|value))?|thought[_\s-]?level)\b|\beffortFallback\s+(?:requires\s+effort|must\s+be)\b)/i;
const LOCAL_CANCEL_PROSE_RE =
  /\b(?:user_abort|user_cancell?ed|(?:operation|request|turn)\s+(?:was\s+)?(?:aborted|cancell?ed)|(?:aborted|cancell?ed|interrupted)\s+by\s+(?:user|caller|signal))\b/i;
const UPSTREAM_CANCEL_PROSE_RE = /\bby\s+(?:upstream|server|peer|remote)\b/i;

export function isRetryableFailure(kind: HarnessFailureKind): boolean {
  return RETRYABLE_KINDS.has(kind);
}

/** True when a raw driver/OAR diagnostic message represents a deterministic effort-level refusal. */
export function isEffortRefusalMessage(text: string): boolean {
  return typeof text === 'string' && text.length > 0 && EFFORT_REFUSAL_RE.test(text);
}

const MANAGED_NON_CONFIG_FAILURE_KINDS = new Set<HarnessFailureKind>([
  'auth',
  'account_fatal',
  'billing',
  'quota',
  'rate_limited',
  'overloaded',
  'provider',
  'context_length',
  'session_lost',
  'session_poisoned',
  'cwd_mismatch',
  'cancelled',
]);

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

/** True when `kind` is an upstream/domain failure category that must never be misclassified as a local config refusal. */
export function isManagedNonConfigFailureKind(kind: unknown): boolean {
  return typeof kind === 'string' && MANAGED_NON_CONFIG_FAILURE_KINDS.has(kind as HarnessFailureKind);
}

/** True when a classified failure is a deterministic non-transient config/model/option refusal (never retry). */
export function isDeterministicConfigRefusal(failure: ClassifiedFailure): boolean {
  if (failure.retryable !== false) return false;
  if (failure.configRefused === true || failure.kind === 'model_unavailable') return true;
  if (isManagedNonConfigFailureKind(failure.kind)) return false;
  return failure.invalidRequest === true;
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

export function redactSecrets(input: string): string {
  if (!input) return input;
  let out = redactPlatformSecrets(input);
  for (const [pattern, replacement] of TRACE_OVERLAY_REDACT_RULES) out = out.replace(pattern, replacement);
  return out;
}

export function redactValue(value: unknown, maxDepth = 8): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSecrets(value);
  if (typeof value !== 'object') return value;
  if (maxDepth <= 0) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.map((item) => redactValue(item, maxDepth - 1));
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY_RE.test(key) || isSecretKeyName(key) ? '[REDACTED]' : redactValue(val, maxDepth - 1);
  }
  return out;
}

export function parseRetryAfterHeaderMs(value: string | null | undefined, nowMs = Date.now()): number | undefined {
  const s = value?.trim();
  if (!s) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const secs = Number(s);
    const ms = Math.ceil(secs * 1_000);
    return Number.isFinite(secs) && secs >= 0 && Number.isFinite(ms) && ms <= MAX_PARSED_RETRY_AFTER_MS ? ms : undefined;
  }
  const parsedDate = Date.parse(s);
  if (!Number.isFinite(parsedDate)) return undefined;
  const delta = Math.max(0, parsedDate - nowMs);
  return Number.isFinite(delta) && delta <= MAX_PARSED_RETRY_AFTER_MS ? delta : undefined;
}

function parseUnitDelayMs(numStr: string, unit: string, marginMs: number, requirePositive = false): number | undefined {
  const val = Number(numStr);
  if (!Number.isFinite(val) || (requirePositive ? val <= 0 : val < 0)) return undefined;
  const u = unit.toLowerCase();
  const baseMs = u === 'ms' ? Math.ceil(val) : Math.ceil(val * 1_000);
  if (!Number.isFinite(baseMs) || baseMs > MAX_PARSED_RETRY_AFTER_MS) return undefined;
  const total = baseMs + (baseMs > 0 ? marginMs : 0);
  return Number.isFinite(total) && total <= MAX_PARSED_RETRY_AFTER_MS ? total : undefined;
}

export function extractBodyRetryAfterMs(
  text: string | null | undefined,
  opts?: ExtractRetryAfterOptions,
): number | undefined {
  const marginMs = opts?.marginMs ?? 0;
  for (const d of opts?.details ?? []) {
    const dm = typeof d.retryDelay === 'string' ? /^(\d+(?:\.\d+)?)(ms|s)$/i.exec(d.retryDelay.trim()) : null;
    const ms = dm ? parseUnitDelayMs(dm[1]!, dm[2]!, marginMs, true) : undefined;
    if (ms !== undefined) return ms;
  }
  if (!text) return undefined;
  const jm = RETRY_DELAY_JSON_RE.exec(text);
  if (jm) {
    const ms = parseUnitDelayMs(jm[1]!, jm[2]!, marginMs, true);
    if (ms !== undefined) return ms;
  }
  // HTTP Retry-After (RFC 7231 HTTP-date, ISO-8601, or numeric seconds) is authoritative server delay — never inflated by marginMs.
  const raDate = RETRY_AFTER_DATE_RE.exec(text);
  if (raDate) {
    const ms = parseRetryAfterHeaderMs(raDate[1], opts?.nowMs);
    if (ms !== undefined && ms > 0) return ms;
  }
  const duration = RETRY_AFTER_DURATION_RE.exec(text);
  if (duration && duration.slice(1).some(Boolean)) return durationMs(duration, 0);
  const ra = RETRY_AFTER_NUM_RE.exec(text);
  if (ra) {
    const ms = parseUnitDelayMs(ra[1]!, ra[2] ?? 's', 0, true);
    if (ms !== undefined) return ms;
  }
  for (const rm of text.matchAll(RELATIVE_DURATION_RE)) {
    const ms = durationMs(rm, marginMs);
    if (ms !== undefined) return ms;
  }
  const pm = RETRY_DELAY_PROSE_RE.exec(text);
  return pm ? parseUnitDelayMs(pm[1]!, pm[2]!, marginMs) : undefined;
}

function durationMs([, days, hours, minutes, seconds]: RegExpMatchArray, marginMs: number): number | undefined {
  const totalMinutes = (Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes ?? 0);
  const totalMs = Math.round(totalMinutes * 60_000) + Math.ceil(Number(seconds ?? 0) * 1_000);
  const withMargin = totalMs + marginMs;
  return totalMs > 0 && Number.isFinite(withMargin) && withMargin <= MAX_PARSED_RETRY_AFTER_MS ? withMargin : undefined;
}

export function normalizeProviderErrorRules(raw: unknown): ProviderErrorRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: ProviderErrorRule[] = [];
  const collectUnique = (arr: unknown, single: unknown): string[] => {
    const seen = new Set<string>();
    for (const v of [...(Array.isArray(arr) ? arr : []), single]) {
      const t = typeof v === 'string' ? v.trim() : '';
      if (t) seen.add(t);
    }
    return [...seen];
  };
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawOutcome = typeof rec.outcome === 'string' ? rec.outcome.trim() : '';
    const outcome = rawOutcome === 'credential_fatal' ? 'account_fatal' : rawOutcome;
    if (!VALID_RULE_OUTCOMES.has(outcome)) continue;
    const rpcReasons = collectUnique(rec.rpcReasons, rec.errorCode);
    const messagePatterns = collectUnique(rec.messagePatterns, rec.pattern);
    if (rpcReasons.length === 0 && messagePatterns.length === 0) continue;
    const priority = typeof rec.priority === 'number' && Number.isFinite(rec.priority) ? rec.priority : undefined;
    const rawStatus = rec.requireHttpStatus ?? rec.httpStatus;
    const requireHttpStatus =
      typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
        ? rawStatus
        : undefined;
    rules.push({
      ...(priority !== undefined ? { priority } : {}),
      outcome: outcome as DeclarativeRuleOutcome,
      ...(requireHttpStatus !== undefined ? { requireHttpStatus } : {}),
      ...(rpcReasons.length > 0 ? { rpcReasons } : {}),
      ...(messagePatterns.length > 0 ? { messagePatterns } : {}),
    });
  }
  return rules;
}

export function parseProviderErrorRules(raw?: string | null): ProviderErrorRule[] {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return [];
  try {
    return normalizeProviderErrorRules(JSON.parse(trimmed) as unknown);
  } catch {
    return [];
  }
}

export function parseProviderErrorRulesFromEnv(env: NodeJS.ProcessEnv = process.env): ProviderErrorRule[] {
  return parseProviderErrorRules(env.LEAF_PROVIDER_ERROR_RULES_JSON);
}

export function parseFatalPatterns(
  env: NodeJS.ProcessEnv = process.env,
  extraFatalPatterns?: readonly (string | RegExp)[],
): RegExp[] {
  const out: RegExp[] = [];
  const compile = (raw: string | RegExp) => {
    if (raw instanceof RegExp) return void out.push(raw);
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      out.push(new RegExp(trimmed, 'i'));
    } catch {
      // Ignore malformed operator regex entries
    }
  };
  const rawEnv = env.LEAF_DELEGATE_FATAL_PATTERNS?.trim();
  if (rawEnv) {
    let tokens: string[] | null = null;
    if (rawEnv.startsWith('[')) {
      try {
        const parsed = JSON.parse(rawEnv) as unknown;
        if (Array.isArray(parsed)) tokens = parsed.filter((x): x is string => typeof x === 'string');
      } catch {
        // Fall back to newline/comma splitting on malformed JSON
      }
    }
    for (const token of tokens ?? rawEnv.split(/[\n,]+/)) compile(token);
  }
  for (const pat of extraFatalPatterns ?? []) compile(pat);
  return out;
}

function parseEmbeddedJsonObject(trimmed: string, jsonStart: number): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(trimmed.slice(jsonStart)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    // Handle concatenated `JSON\nstderr` payloads by slicing the first balanced `{...}` object.
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = jsonStart; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(trimmed.slice(jsonStart, i + 1)) as unknown;
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }
}

export function extractStructuredErrorDetails(rawText: string): StructuredErrorDetails {
  const codes: string[] = [];
  const details: Array<Record<string, unknown>> = [];
  let httpStatus: number | undefined;
  const trimmed = rawText.trim();
  const jsonStart = trimmed.indexOf('{');
  const parsed = jsonStart !== -1 ? parseEmbeddedJsonObject(trimmed, jsonStart) : null;
  if (parsed) {
    const errObj = (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed) as Record<string, unknown>;
    const rawStatus = [errObj.code, errObj.status, errObj.statusCode].find(
      (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599,
    );
    if (rawStatus !== undefined) httpStatus = rawStatus;
    if (typeof errObj.status === 'string') codes.push(errObj.status.toUpperCase());
    if (typeof errObj.reason === 'string') codes.push(errObj.reason.toUpperCase());
    const rawDetails = [
      ...(Array.isArray(errObj.details) ? errObj.details : []),
      ...(parsed !== errObj && Array.isArray(parsed.details) ? parsed.details : []),
    ];
    for (const item of rawDetails) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      details.push(rec);
      if (typeof rec.reason === 'string') codes.push(rec.reason.toUpperCase());
      if (typeof rec.errorCode === 'string') codes.push(rec.errorCode.toUpperCase());
    }
  }
  if (httpStatus === undefined) {
    const m = HTTP_STATUS_RE.exec(rawText);
    if (m?.[1]) httpStatus = Number.parseInt(m[1], 10);
  }
  return { httpStatus, codes, details };
}

function isRetryableGrpcJsonObject(obj: Record<string, unknown> | null): boolean {
  return Boolean(
    obj &&
      typeof obj.code_kind === 'string' &&
      obj.code_kind.trim().toLowerCase() === 'grpc' &&
      obj.retryable === true,
  );
}

/**
 * Detects structured retryable upstream gRPC errors emitted by `agy` CLI
 * (e.g. `AGY_ERROR: {"short_error":"... Post \"https://...\": EOF","status":"UNKNOWN","error_code":2,"code_kind":"grpc","retryable":true}`).
 */
export function isRetryableAgyGrpcError(rawText: string): boolean {
  if (!rawText) return false;
  const trimmed = rawText.trimStart();
  if (trimmed.startsWith('{') && isRetryableGrpcJsonObject(parseEmbeddedJsonObject(trimmed, 0))) {
    return true;
  }
  AGY_ERROR_PREFIX_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AGY_ERROR_PREFIX_RE.exec(rawText)) !== null) {
    const afterPrefix = match.index + match[0].length;
    const lineEndIdx = rawText.indexOf('\n', afterPrefix);
    const lineEnd = lineEndIdx === -1 ? rawText.length : lineEndIdx;
    const braceIdx = rawText.indexOf('{', afterPrefix);
    if (braceIdx === -1 || braceIdx >= lineEnd) continue;
    const parsed = parseEmbeddedJsonObject(rawText, braceIdx);
    if (parsed) {
      if (isRetryableGrpcJsonObject(parsed)) return true;
      continue;
    }
    const lineSlice = rawText.slice(braceIdx, lineEnd);
    if (
      /"code_kind"\s*:\s*"grpc"/i.test(lineSlice) &&
      /"retryable"\s*:\s*true\b/i.test(lineSlice) &&
      !/"retryable"\s*:\s*false\b/i.test(lineSlice)
    ) {
      return true;
    }
  }
  return false;
}

function buildFailure(
  kind: HarnessFailureKind,
  rawMessage: string,
  extra: Partial<Omit<ClassifiedFailure, 'kind' | 'message' | 'retryable'>> = {},
): ClassifiedFailure {
  return {
    kind,
    message: redactSecrets(rawMessage.trim() || `Harness failure (${kind})`),
    retryable: isRetryableFailure(kind),
    ...extra,
  };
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

function matchDeclarativeRule(
  rules: readonly ProviderErrorRule[],
  text: string,
  codeSet: ReadonlySet<string>,
  httpStatus: number | undefined,
  details: ReadonlyArray<Record<string, unknown>>,
  nowMs: number,
): ClassifiedFailure | null {
  if (rules.length === 0) return null;
  const sorted = [...rules].sort(
    (a, b) => (b.priority ?? DEFAULT_OUTCOME_PRIORITY[b.outcome]) - (a.priority ?? DEFAULT_OUTCOME_PRIORITY[a.outcome]),
  );
  for (const rule of sorted) {
    if (!VALID_RULE_OUTCOMES.has(rule.outcome)) continue;
    if (rule.requireHttpStatus !== undefined && httpStatus !== rule.requireHttpStatus) continue;
    const matchedReason = (rule.rpcReasons ?? [])
      .map((r) => r.trim().toUpperCase())
      .find((u) => u && (codeSet.has(u) || new RegExp(`\\b${u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)));
    const matchedPattern =
      !matchedReason &&
      (rule.messagePatterns ?? []).some((pat) => {
        try { return new RegExp(pat, 'i').test(text); } catch { return false; }
      });
    if (!matchedReason && !matchedPattern) continue;

    const resolvedStatus = httpStatus ?? (rule.outcome === 'rate_limit' ? 429 : rule.outcome === 'auth_expired' ? 401 : undefined);
    const shared = {
      code: matchedReason ?? DEFAULT_OUTCOME_ERROR_CODE[rule.outcome],
      ruleOutcome: rule.outcome,
      ...(resolvedStatus !== undefined ? { httpStatus: resolvedStatus } : {}),
    };
    if (rule.outcome === 'account_fatal') return buildFailure('account_fatal', text || rule.outcome, { ...shared, explicitAccountFatal: true });
    if (rule.outcome === 'proxy_error') return buildFailure('provider', text || rule.outcome, { ...shared, proxyError: true });
    if (rule.outcome === 'rate_limit') {
      const delayMs = extractBodyRetryAfterMs(text, { details, nowMs });
      return buildFailure('rate_limited', text || rule.outcome, {
        ...shared,
        ...(delayMs !== undefined ? { retryAfterMs: delayMs, resetsAtMs: nowMs + delayMs } : {}),
      });
    }
    return buildFailure('auth', text || rule.outcome, { ...shared, credential: AUTH_MISSING_RE.test(text) ? 'missing' : 'rejected' });
  }
  return null;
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
