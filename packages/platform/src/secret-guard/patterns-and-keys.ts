// Secret pattern catalog, key-name classification, and quote-aware value validation helpers.
// Pure OSS: zero hardcoded private identifiers or host-specific paths.

export interface SecretPatternRule {
  readonly name: string;
  /** Case-sensitive literal present in every detect and redact match, if any. */
  readonly requiredLiteral?: string;
  readonly detect: RegExp;
  readonly redact: RegExp;
  readonly replacement: string | ((match: string, ...groups: string[]) => string);
}

// Non-whitespace credential characters for Authorization / Bearer payloads,
// stopping cleanly before quotes, backslashes (escaped JSON), and structural delimiters.
const AUTH_TOKEN_CHAR_CLASS = `[^\\s'"\`\\\\,;|<>()[\\]{}]`;
const AUTH_TOKEN_END_LOOKAHEAD = `(?![^\\s'"\`\\\\,;|<>()[\\]{}])`;
const AUTH_HEADER_BENIGN_LOOKAHEAD =
  `(?!(?:true|false|none|null|unset|required|optional|present|missing|configured|expected|invalid|expired|rejected|disabled|enabled|placeholder|\\$[A-Za-z_][A-Za-z0-9_]*|•{3,}|\\*{3,})${AUTH_TOKEN_END_LOOKAHEAD})`;
const AUTH_HEADER_SOURCE =
  `(?<![A-Za-z0-9_-])((?:Proxy-)?Authorization(?:\\\\+"|\\\\+'|["'])?[ \\t]*[:=][ \\t]*(?:\\\\+"|\\\\+'|["'])?(?:Bearer|Basic|Token|ApiKey|Api-Key)[ \\t]+)${AUTH_HEADER_BENIGN_LOOKAHEAD}(${AUTH_TOKEN_CHAR_CLASS}{8,})`;
const BEARER_TOKEN_SOURCE =
  `(?<![A-Za-z0-9])(Bearer\\s+)${AUTH_HEADER_BENIGN_LOOKAHEAD}((?:(?=${AUTH_TOKEN_CHAR_CLASS}{0,14}[0-9!@#$%^&*_+=~])${AUTH_TOKEN_CHAR_CLASS}{8,}|${AUTH_TOKEN_CHAR_CLASS}{16,}))`;

// Keep short, plain usernames (e.g. ssh://git@host) visible. Git credentials
// can occupy either side of ':' or be a single percent-encoded userinfo field.
const CREDENTIALED_URL_RE =
  /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)(?:[A-Za-z0-9._~-]{16,}|[^\s/@:'"\\]*:[^\s/@'"\\]*|[^\s/@%?#'"\\]*%[0-9a-f]{2}[^\s/@?#'"\\]*)@/i;

export const PEM_PRIVATE_KEY = {
  name: 'pem_private_key',
  requiredLiteral: '-----',
  detect: /-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----/i,
  redact: /-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----|$)/gi,
  replacement: '[REDACTED_PRIVATE_KEY]',
} as const;

const keepPrefixReplacement = (_m: string, prefix: string): string => `${prefix}[REDACTED]`;

function tokenRule(
  name: string,
  detect: RegExp,
  requiredLiteral?: string,
  replacement: SecretPatternRule['replacement'] = '[REDACTED]',
): SecretPatternRule {
  const flags = detect.flags.includes('g') ? detect.flags : `${detect.flags}g`;
  return {
    name,
    ...(requiredLiteral !== undefined ? { requiredLiteral } : {}),
    detect,
    redact: new RegExp(detect.source, flags),
    replacement,
  };
}

export const SECRET_RULES: readonly SecretPatternRule[] = [
  PEM_PRIVATE_KEY,
  tokenRule('anthropic_api_key', /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/, 'sk-' + 'ant-'),
  tokenRule(
    'openai_or_sk_api_key',
    /(?<![A-Za-z0-9])sk-(?:(?:or-v1|proj|svcacct|admin|live|test|org|kimi)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_]{16,})(?![A-Za-z0-9_-])/,
    'sk-',
  ),
  tokenRule(
    'stripe_secret_key',
    /(?<![A-Za-z0-9])(?:(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}|whsec_[0-9A-Za-z]{16,})(?![0-9A-Za-z_-])/,
    '_',
  ),
  tokenRule('groq_api_key', /(?<![A-Za-z0-9])gsk_[0-9A-Za-z]{20,}(?![0-9A-Za-z_-])/, 'gsk_'),
  tokenRule('xai_api_key', /(?<![A-Za-z0-9])xai-[0-9A-Za-z_-]{20,}(?![0-9A-Za-z_-])/, '-'),
  tokenRule('perplexity_api_key', /(?<![A-Za-z0-9])pplx-[0-9A-Za-z]{20,}(?![0-9A-Za-z_-])/, 'pplx-'),
  tokenRule('huggingface_token', /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/, 'hf_'),
  tokenRule('gitlab_token', /(?<![A-Za-z0-9])glpat[-_][0-9A-Za-z_-]{16,}(?![0-9A-Za-z_-])/, 'glpat'),
  tokenRule('tavily_api_key', /(?<![A-Za-z0-9])tvly-[0-9A-Za-z_-]{16,}(?![0-9A-Za-z_-])/, 'tvly-'),
  tokenRule('google_api_key', /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{12,}(?![0-9A-Za-z_-])/, 'AIza'),
  tokenRule('google_oauth_token', /(?<![A-Za-z0-9])ya29\.[0-9A-Za-z._-]{8,}(?![0-9A-Za-z._-])/, 'ya29.'),
  tokenRule('google_oauth_refresh_token', /(?<![A-Za-z0-9_./:-])1\/\/[0-9A-Za-z_-]{20,}(?![0-9A-Za-z_/-])/, '1//'),
  tokenRule(
    'github_token',
    /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{16,})(?![A-Za-z0-9_])/,
    '_',
  ),
  tokenRule('slack_token', /(?<![A-Za-z0-9])xox[bpasr]-[A-Za-z0-9-]{8,}(?![A-Za-z0-9-])/, '-'),
  tokenRule('aws_access_key_id', /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/, 'IA'),
  tokenRule('aliyun_access_key_id', /(?<![A-Za-z0-9])LTAI[A-Za-z0-9]{12,}(?![A-Za-z0-9])/, 'LTAI'),
  tokenRule(
    'feishu_webhook_url',
    /(https?:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/)([0-9A-Za-z_-]{12,})(?![0-9A-Za-z_-])/i,
    '://',
    keepPrefixReplacement,
  ),
  tokenRule(
    'slack_webhook_url',
    /(https?:\/\/hooks\.slack\.com\/services\/T[0-9A-Z]{6,}\/B[0-9A-Z]{6,}\/)([0-9A-Za-z_-]{12,})(?![0-9A-Za-z_-])/i,
    '://',
    keepPrefixReplacement,
  ),
  tokenRule(
    'discord_webhook_url',
    /(https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/)([0-9A-Za-z_-]{16,})(?![0-9A-Za-z_-])/i,
    '://',
    keepPrefixReplacement,
  ),
  tokenRule('credentialed_url', CREDENTIALED_URL_RE, '://', (_m: string, scheme: string) => `${scheme}[REDACTED]@`),
  tokenRule(
    'url_query_key',
    /([?&]key=)(?!\[REDACTED(?:[:_][^\]]+)?\]|(?:true|false|none|null|unset|required|optional|present|missing|configured)(?:$|[&#\s'"\\|,;<>()[\]{}])|-?\d{1,7}(?:\.\d+)?(?:$|[&#\s'"\\|,;<>()[\]{}])|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^<>]+>|•{3,}|\*{3,})([^&#\s'"\\|,;<>()[\]{}]{8,})/i,
    '=',
    keepPrefixReplacement,
  ),
  tokenRule('authorization_header', new RegExp(AUTH_HEADER_SOURCE, 'i'), undefined, keepPrefixReplacement),
  tokenRule('bearer_token', new RegExp(BEARER_TOKEN_SOURCE, 'i'), undefined, keepPrefixReplacement),
  tokenRule(
    'jwt_token',
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})(?![A-Za-z0-9_-])/,
    'eyJ',
  ),
  tokenRule('leaf_pairing_code', /(?<![A-Za-z0-9_-])lp_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/, 'lp_'),
  tokenRule(
    'leaf_session_token',
    /(?<![A-Za-z0-9_.-])(?:owner|editor)\.\d{1,16}(?:\.[0-9a-f]{16,64})?\.[0-9a-f]{64}(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/i,
    '.',
  ),
];

const SECRET_SINGLE_WORDS = new Set([
  'secret', 'secrets', 'password', 'passwd', 'passphrase', 'credential', 'credentials',
  'apikey', 'accesskey', 'privatekey', 'signingkey', 'encryptkey', 'secretkey',
  'sessionkey', 'refreshkey', 'authtoken', 'apitoken', 'accesstoken', 'refreshtoken',
]);

const SECRET_KEY_PREFIXES = new Set([
  'api', 'access', 'private', 'signing', 'encrypt', 'encryption', 'secret',
  'openai', 'anthropic', 'gemini', 'master', 'client', 'auth', 'bearer', 'oauth',
  'session', 'refresh',
]);

const SAFE_KEY_NAMES = new Set([
  'session_id', 'session_timeout_ms', 'session_ttl_ms', 'refresh_interval_ms', 'refresh_ms',
]);

const NUMERIC_SECRET_KEY_WORDS = new Set([
  'password', 'passwd', 'passphrase', 'pin', 'secret', 'secrets', 'secretkey',
]);

const BENIGN_TOKEN_QUALIFIERS = new Set([
  'count', 'counts', 'limit', 'limits', 'budget', 'budgets', 'usage', 'rate', 'rates',
  'cost', 'costs', 'price', 'window', 'threshold', 'ratio', 'estimate', 'estimated',
  'length', 'size', 'stats', 'metric', 'metrics', 'max', 'min', 'total', 'prompt',
  'completion', 'input', 'output', 'cached', 'context', 'compact', 'avg',
  'mean', 'used', 'remaining', 'per', 'second', 'minute', 'day', 'billable', 'reasoning',
  'type', 'kind', 'format', 'encoding', 'mode',
]);

export const REDACTED_MARKER_SOURCE = '\\[REDACTED(?:[:_\\s][^\\]\\r\\n]{1,64})?\\]';
export const REDACTED_VALUE_BOUNDARY_LOOKAHEAD =
  '(?=$|[\\s\'",;|`)\\]\\}>*]|[.:!?]+(?=$|[\\s\'",;|`)\\]\\}>*]))';
export const REDACTED_VALUE_BOUNDARY_RE = new RegExp(`^${REDACTED_VALUE_BOUNDARY_LOOKAHEAD}`);
const REDACTED_OR_PLACEHOLDER_RE = new RegExp(
  `^(?:${REDACTED_MARKER_SOURCE}|•{3,}|\\*{3,}|<[^<>]{1,64}>|\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}|\\$[A-Za-z_][A-Za-z0-9_]*|\\{\\{[^{}]{1,64}\\}\\})$`,
  'i',
);
const BENIGN_STATUS_VALUES = new Set([
  'true', 'false', 'none', 'null', 'unset', 'required', 'optional', 'present', 'missing', 'configured',
]);
const NON_SECRET_FLAG_SUFFIXES = new Set([
  'stdin', 'env', 'envvar', 'file', 'path', 'dir', 'fingerprint',
]);
const SPACE_FLAG_PROSE_STOPWORDS = new Set([
  'or', 'and', 'is', 'are', 'was', 'not', 'must', 'cannot', 'should',
  'in', 'on', 'to', 'for', 'from', 'with', 'via', 'instead', 'only',
  'before', 'after', 'when', 'if', 'as', 'at', 'by', 'of',
]);
const COOKIE_ATTR_NAMES = new Set([
  'samesite', 'httponly', 'secure', 'partitioned', 'path', 'domain', 'max-age', 'expires', 'priority',
]);

const PURE_SMALL_NUMBER_RE = /^-?\d{1,7}(?:\.\d+)?$/;
const BARE_TOKEN_COUNT_RE = /^\d{1,7}(?:\.\d{1,2})?[kKmM]?(?:\/\d{1,7}(?:\.\d{1,2})?[kKmM]?)?$/;
export const SECRET_KEY_HINT_RE = /secret|passw|passph|cred|token|key|pin|cookie|leaf[-_]?session/i;

function normalizeKeyToSnake(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function splitKeyWords(key: string): string[] {
  return normalizeKeyToSnake(key)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function allowsNumericSecretValue(keyName?: string): boolean {
  if (!keyName) return false;
  return splitKeyWords(keyName).some((w) => NUMERIC_SECRET_KEY_WORDS.has(w));
}

export function isPinSecretKey(keyName?: string): boolean {
  if (!keyName) return false;
  const words = splitKeyWords(keyName);
  return words.length > 0 && words[words.length - 1] === 'pin';
}

function isBareTokenKey(keyName?: string): boolean {
  if (!keyName) return false;
  const words = splitKeyWords(keyName);
  return words.length === 1 && words[0] === 'token';
}

export function isCookieHeaderKey(key: string): boolean {
  if (!/cookie/i.test(key)) return false;
  const joined = splitKeyWords(key).join('_');
  return joined === 'cookie' || joined === 'set_cookie';
}

export function isAuthorizationHeaderKey(key: string): boolean {
  if (!/authorization/i.test(key)) return false;
  const joined = splitKeyWords(key).join('_');
  return joined === 'authorization' || joined === 'proxy_authorization';
}

export function isSecretKeyName(key: string): boolean {
  if (key.length < 3 || !SECRET_KEY_HINT_RE.test(key)) return false;
  const words = splitKeyWords(key);
  if (words.length === 0) return false;
  const joined = words.join('_');
  if (SAFE_KEY_NAMES.has(joined)) return false;
  if (joined === 'cookie' || joined === 'set_cookie') return true;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (SECRET_SINGLE_WORDS.has(w)) return true;
    if (w === 'pin' && i === words.length - 1) return true;
    // Leaf session cookie key (`leaf_session`, `leafSession`, `gateway_leaf_session`),
    // never benign metadata like `leaf_session_ttl_ms`.
    if (w === 'session' && i > 0 && words[i - 1] === 'leaf' && i === words.length - 1) {
      return true;
    }
    // Explicit secret-bearing cookie keys (`auth_cookie`, `session_cookie`),
    // never benign config like `cookie_name`, `cookie_domain`, `session_cookie_name`.
    if (w === 'cookie' && i > 0 && SECRET_KEY_PREFIXES.has(words[i - 1]!) && i === words.length - 1) {
      return true;
    }
    // Singular secret-bearing `token` only (never plural `tokens` or metric/count qualifiers like `token_count`).
    if (w === 'token') {
      const hasBenignQualifier = words.some((other) => BENIGN_TOKEN_QUALIFIERS.has(other));
      if (!hasBenignQualifier) return true;
    }
    if ((w === 'key' || w === 'keys') && i > 0 && SECRET_KEY_PREFIXES.has(words[i - 1]!)) {
      return true;
    }
  }
  return false;
}

export function unquoteAssignmentValue(rawVal: string, quoteToken?: string | null): string {
  if (
    quoteToken &&
    rawVal.length >= quoteToken.length * 2 &&
    rawVal.startsWith(quoteToken) &&
    rawVal.endsWith(quoteToken)
  ) {
    return rawVal.slice(quoteToken.length, rawVal.length - quoteToken.length);
  }
  if (
    rawVal.length >= 2 &&
    ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'")))
  ) {
    return rawVal.slice(1, -1);
  }
  return rawVal;
}

export function matchQuotedKeyAssignedValue(
  text: string,
  startIndex: number,
  quoteToken: string,
): string | null {
  if (startIndex >= text.length) return null;
  const bsLen = quoteToken.length - 1;
  if (bsLen === 0) {
    const first = text[startIndex]!;
    if (first === '"' || first === "'") {
      let i = startIndex + 1;
      while (i < text.length) {
        const ch = text[i]!;
        if (ch === '\r' || ch === '\n') return null;
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === first) {
          return text.slice(startIndex, i + 1);
        }
        i += 1;
      }
      return null;
    }
  } else {
    const quoteChar = quoteToken[quoteToken.length - 1]!;
    if (text.startsWith(quoteToken, startIndex)) {
      const stride = 2 * (bsLen + 1);
      let i = startIndex + quoteToken.length;
      while (i < text.length) {
        const ch = text[i]!;
        if (ch === '\r' || ch === '\n') return null;
        if (ch === quoteChar) {
          let bs = 0;
          while (i - 1 - bs >= startIndex + quoteToken.length && text[i - 1 - bs] === '\\') {
            bs += 1;
          }
          if (bs >= bsLen && (bs - bsLen) % stride === 0) {
            return text.slice(startIndex, i + 1);
          }
        }
        i += 1;
      }
      return null;
    }
  }
  let end = startIndex;
  while (end < text.length) {
    const ch = text[end]!;
    if (
      ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' ||
      ch === '\'' || ch === '"' || ch === ',' || ch === ';' ||
      ch === '&' || ch === '#' || ch === '|' || ch === '{' ||
      ch === '}' || ch === '[' || ch === ']' || (bsLen > 0 && ch === '\\')
    ) {
      break;
    }
    end += 1;
  }
  return end > startIndex ? text.slice(startIndex, end) : null;
}

export function isSecretValue(
  rawVal: string,
  unquote = false,
  keyName?: string,
  quoteToken?: string | null,
): boolean {
  const cleaned = (unquote ? unquoteAssignmentValue(rawVal, quoteToken) : rawVal).trim();
  if (cleaned.length === 0) return false;
  // PIN credentials are numeric by contract. Restricting this branch to four
  // through twelve digits keeps inline JavaScript/CSS such as `pin:{...}` or
  // `pin=${...}` intact while still covering quoted and unquoted assignments.
  if (isPinSecretKey(keyName)) return /^\d{4,12}$/.test(cleaned);
  // Negative sentinel values are common in source code (`pin = -1`, cursor
  // indexes, and similar state markers). They cannot be credentials and must
  // remain intact when HTML or source files pass through redaction.
  if (/^-\d+$/.test(cleaned)) return false;
  if (PURE_SMALL_NUMBER_RE.test(cleaned) && !allowsNumericSecretValue(keyName)) return false;
  if (isBareTokenKey(keyName) && BARE_TOKEN_COUNT_RE.test(cleaned.replace(/[.,)\]]+$/, ''))) return false;
  if (REDACTED_OR_PLACEHOLDER_RE.test(cleaned)) return false;
  if (BENIGN_STATUS_VALUES.has(cleaned.toLowerCase())) return false;
  return true;
}

function isNonSecretReferenceFlag(key: string): boolean {
  const words = splitKeyWords(key);
  return words.length >= 2 && NON_SECRET_FLAG_SUFFIXES.has(words[words.length - 1]!);
}

export function detectEscapedQuoteTokenAt(text: string, startIndex: number): string | null {
  if (startIndex >= text.length || text[startIndex] !== '\\') return null;
  let i = startIndex;
  while (i < text.length && text[i] === '\\') i += 1;
  const q = text[i];
  return q === '"' || q === "'" ? text.slice(startIndex, i + 1) : null;
}

export function isBenignSpaceFlagToken(key: string, rawVal: string, valQuoteToken?: string | null): boolean {
  if (valQuoteToken || rawVal.startsWith('"') || rawVal.startsWith("'")) return false;
  if (rawVal.startsWith('-')) return true;
  if (isNonSecretReferenceFlag(key)) return true;
  return SPACE_FLAG_PROSE_STOPWORDS.has(rawVal.toLowerCase());
}

function redactPreservingCookieValueQuotes(rawVal: string): string {
  const escapedQuote = detectEscapedQuoteTokenAt(rawVal, 0);
  if (escapedQuote && rawVal.length >= escapedQuote.length * 2 && rawVal.endsWith(escapedQuote)) {
    return `${escapedQuote}[REDACTED]${escapedQuote}`;
  }
  if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) return '"[REDACTED]"';
  if (rawVal.length >= 2 && rawVal.startsWith("'") && rawVal.endsWith("'")) return "'[REDACTED]'";
  return '[REDACTED]';
}

export function redactCookieValueList(rawList: string): { changed: boolean; value: string } {
  let changed = false;
  const parts = rawList.split(/([ \t]*;[ \t]*)/);
  for (let i = 0; i < parts.length; i += 2) {
    const item = parts[i]!;
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq <= 0) continue;
    const name = item.slice(0, eq).trim();
    if (!name || COOKIE_ATTR_NAMES.has(name.toLowerCase())) continue;
    const val = item.slice(eq + 1);
    const innerQuote = detectEscapedQuoteTokenAt(val, 0);
    const unquoted = unquoteAssignmentValue(val, innerQuote).trim();
    if (
      unquoted.length === 0 ||
      REDACTED_OR_PLACEHOLDER_RE.test(unquoted) ||
      BENIGN_STATUS_VALUES.has(unquoted.toLowerCase())
    ) {
      continue;
    }
    parts[i] = `${item.slice(0, eq + 1)}${redactPreservingCookieValueQuotes(val)}`;
    changed = true;
  }
  return { changed, value: changed ? parts.join('') : rawList };
}

export function hasCookieObjectValueSecret(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (trimmed.includes('=')) {
    return redactCookieValueList(trimmed).changed;
  }
  for (const part of trimmed.split(/[ \t]*;[ \t]*/)) {
    const cleaned = part.trim();
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (
      COOKIE_ATTR_NAMES.has(lower) ||
      BENIGN_STATUS_VALUES.has(lower) ||
      REDACTED_OR_PLACEHOLDER_RE.test(cleaned)
    ) {
      continue;
    }
    return true;
  }
  return false;
}
