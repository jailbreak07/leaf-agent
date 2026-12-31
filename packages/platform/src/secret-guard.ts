// Shared secret detection & redaction guard for non-secret runtime policy, logs, and RPC payloads.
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

const PEM_PRIVATE_KEY = {
  name: 'pem_private_key',
  requiredLiteral: '-----',
  detect: /-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----/i,
  redact: /-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----|$)/gi,
  replacement: '[REDACTED_PRIVATE_KEY]',
};

const SECRET_RULES: readonly SecretPatternRule[] = [
  PEM_PRIVATE_KEY,
  {
    name: 'anthropic_api_key',
    requiredLiteral: 'sk-ant-',
    detect: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/,
    redact: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'openai_or_sk_api_key',
    requiredLiteral: 'sk-',
    detect: /(?<![A-Za-z0-9])sk-(?:(?:or-v1|proj|svcacct|admin|live|test|org|kimi)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_]{16,})(?![A-Za-z0-9_-])/,
    redact: /(?<![A-Za-z0-9])sk-(?:(?:or-v1|proj|svcacct|admin|live|test|org|kimi)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_]{16,})(?![A-Za-z0-9_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'stripe_secret_key',
    requiredLiteral: '_',
    detect: /(?<![A-Za-z0-9])(?:(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}|whsec_[0-9A-Za-z]{16,})(?![0-9A-Za-z_-])/,
    redact: /(?<![A-Za-z0-9])(?:(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}|whsec_[0-9A-Za-z]{16,})(?![0-9A-Za-z_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'groq_api_key',
    requiredLiteral: 'gsk_',
    detect: /(?<![A-Za-z0-9])gsk_[0-9A-Za-z]{20,}(?![0-9A-Za-z_-])/,
    redact: /(?<![A-Za-z0-9])gsk_[0-9A-Za-z]{20,}(?![0-9A-Za-z_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'xai_api_key',
    requiredLiteral: '-',
    detect: /(?<![A-Za-z0-9])xai-[0-9A-Za-z_-]{20,}(?![0-9A-Za-z_-])/,
    redact: /(?<![A-Za-z0-9])xai-[0-9A-Za-z_-]{20,}(?![0-9A-Za-z_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'perplexity_api_key',
    requiredLiteral: 'pplx-',
    detect: /(?<![A-Za-z0-9])pplx-[0-9A-Za-z]{20,}(?![0-9A-Za-z_-])/,
    redact: /(?<![A-Za-z0-9])pplx-[0-9A-Za-z]{20,}(?![0-9A-Za-z_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'huggingface_token',
    requiredLiteral: 'hf_',
    detect: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/,
    redact: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'gitlab_token',
    requiredLiteral: 'glpat',
    detect: /(?<![A-Za-z0-9])glpat[-_][0-9A-Za-z_-]{16,}(?![0-9A-Za-z_-])/,
    redact: /(?<![A-Za-z0-9])glpat[-_][0-9A-Za-z_-]{16,}(?![0-9A-Za-z_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'tavily_api_key',
    requiredLiteral: 'tvly-',
    detect: /(?<![A-Za-z0-9])tvly-[0-9A-Za-z_-]{16,}(?![0-9A-Za-z_-])/,
    redact: /(?<![A-Za-z0-9])tvly-[0-9A-Za-z_-]{16,}(?![0-9A-Za-z_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'google_api_key',
    requiredLiteral: 'AIza',
    detect: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{12,}(?![0-9A-Za-z_-])/,
    redact: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{12,}(?![0-9A-Za-z_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'google_oauth_token',
    requiredLiteral: 'ya29.',
    detect: /(?<![A-Za-z0-9])ya29\.[0-9A-Za-z._-]{8,}(?![0-9A-Za-z._-])/,
    redact: /(?<![A-Za-z0-9])ya29\.[0-9A-Za-z._-]{8,}(?![0-9A-Za-z._-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'google_oauth_refresh_token',
    requiredLiteral: '1//',
    detect: /(?<![A-Za-z0-9_./:-])1\/\/[0-9A-Za-z_-]{20,}(?![0-9A-Za-z_/-])/,
    redact: /(?<![A-Za-z0-9_./:-])1\/\/[0-9A-Za-z_-]{20,}(?![0-9A-Za-z_/-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'github_token',
    requiredLiteral: '_',
    detect: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{16,})(?![A-Za-z0-9_])/,
    redact: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{16,})(?![A-Za-z0-9_])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'slack_token',
    requiredLiteral: '-',
    detect: /(?<![A-Za-z0-9])xox[bpasr]-[A-Za-z0-9-]{8,}(?![A-Za-z0-9-])/,
    redact: /(?<![A-Za-z0-9])xox[bpasr]-[A-Za-z0-9-]{8,}(?![A-Za-z0-9-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'aws_access_key_id',
    requiredLiteral: 'IA',
    detect: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/,
    redact: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'aliyun_access_key_id',
    requiredLiteral: 'LTAI',
    detect: /(?<![A-Za-z0-9])LTAI[A-Za-z0-9]{12,}(?![A-Za-z0-9])/,
    redact: /(?<![A-Za-z0-9])LTAI[A-Za-z0-9]{12,}(?![A-Za-z0-9])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'feishu_webhook_url',
    requiredLiteral: '://',
    detect: /(https?:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/)([0-9A-Za-z_-]{12,})(?![0-9A-Za-z_-])/i,
    redact: /(https?:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/)([0-9A-Za-z_-]{12,})(?![0-9A-Za-z_-])/gi,
    replacement: (_m: string, prefix: string) => `${prefix}[REDACTED]`,
  },
  {
    name: 'slack_webhook_url',
    requiredLiteral: '://',
    detect: /(https?:\/\/hooks\.slack\.com\/services\/T[0-9A-Z]{6,}\/B[0-9A-Z]{6,}\/)([0-9A-Za-z_-]{12,})(?![0-9A-Za-z_-])/i,
    redact: /(https?:\/\/hooks\.slack\.com\/services\/T[0-9A-Z]{6,}\/B[0-9A-Z]{6,}\/)([0-9A-Za-z_-]{12,})(?![0-9A-Za-z_-])/gi,
    replacement: (_m: string, prefix: string) => `${prefix}[REDACTED]`,
  },
  {
    name: 'discord_webhook_url',
    requiredLiteral: '://',
    detect: /(https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/)([0-9A-Za-z_-]{16,})(?![0-9A-Za-z_-])/i,
    redact: /(https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/)([0-9A-Za-z_-]{16,})(?![0-9A-Za-z_-])/gi,
    replacement: (_m: string, prefix: string) => `${prefix}[REDACTED]`,
  },
  {
    name: 'credentialed_url',
    requiredLiteral: '://',
    detect: CREDENTIALED_URL_RE,
    redact: new RegExp(CREDENTIALED_URL_RE.source, 'gi'),
    replacement: (_m: string, scheme: string) => `${scheme}[REDACTED]@`,
  },
  {
    name: 'url_query_key',
    requiredLiteral: '=',
    detect:
      /([?&]key=)(?!\[REDACTED(?:[:_][^\]]+)?\]|(?:true|false|none|null|unset|required|optional|present|missing|configured)(?:$|[&#\s'"\\|,;<>()[\]{}])|-?\d{1,7}(?:\.\d+)?(?:$|[&#\s'"\\|,;<>()[\]{}])|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^<>]+>|•{3,}|\*{3,})([^&#\s'"\\|,;<>()[\]{}]{8,})/i,
    redact:
      /([?&]key=)(?!\[REDACTED(?:[:_][^\]]+)?\]|(?:true|false|none|null|unset|required|optional|present|missing|configured)(?:$|[&#\s'"\\|,;<>()[\]{}])|-?\d{1,7}(?:\.\d+)?(?:$|[&#\s'"\\|,;<>()[\]{}])|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^<>]+>|•{3,}|\*{3,})([^&#\s'"\\|,;<>()[\]{}]{8,})/gi,
    replacement: (_m: string, prefix: string) => `${prefix}[REDACTED]`,
  },
  {
    name: 'authorization_header',
    detect: new RegExp(AUTH_HEADER_SOURCE, 'i'),
    redact: new RegExp(AUTH_HEADER_SOURCE, 'gi'),
    replacement: (_m: string, prefix: string) => `${prefix}[REDACTED]`,
  },
  {
    name: 'bearer_token',
    detect: new RegExp(BEARER_TOKEN_SOURCE, 'i'),
    redact: new RegExp(BEARER_TOKEN_SOURCE, 'gi'),
    replacement: (_m: string, prefix: string) => `${prefix}[REDACTED]`,
  },
  {
    name: 'jwt_token',
    requiredLiteral: 'eyJ',
    detect:
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})(?![A-Za-z0-9_-])/,
    redact:
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})(?![A-Za-z0-9_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'leaf_pairing_code',
    requiredLiteral: 'lp_',
    detect: /(?<![A-Za-z0-9_-])lp_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/,
    redact: /(?<![A-Za-z0-9_-])lp_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replacement: '[REDACTED]',
  },
  {
    name: 'leaf_session_token',
    requiredLiteral: '.',
    detect:
      /(?<![A-Za-z0-9_.-])(?:owner|editor)\.\d{1,16}(?:\.[0-9a-f]{16,64})?\.[0-9a-f]{64}(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/i,
    redact:
      /(?<![A-Za-z0-9_.-])(?:owner|editor)\.\d{1,16}(?:\.[0-9a-f]{16,64})?\.[0-9a-f]{64}(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/gi,
    replacement: '[REDACTED]',
  },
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

const REDACTED_MARKER_SOURCE = '\\[REDACTED(?:[:_\\s][^\\]\\r\\n]{1,64})?\\]';
const REDACTED_VALUE_BOUNDARY_LOOKAHEAD =
  '(?=$|[\\s\'",;|`)\\]\\}>*]|[.:!?]+(?=$|[\\s\'",;|`)\\]\\}>*]))';
const REDACTED_VALUE_BOUNDARY_RE = new RegExp(`^${REDACTED_VALUE_BOUNDARY_LOOKAHEAD}`);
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
const SECRET_KEY_HINT_RE = /secret|passw|passph|cred|token|key|pin|cookie|leaf[-_]?session/i;
const COOKIE_HEADER_KEY_SOURCE =
  '(?:(?<![A-Za-z0-9_-])(?:(--)?((?:set[-_]?)?cookie)([ \\t]*=[ \\t]*|[ \\t]*:(?!\\/\\/)[ \\t]*)|(--)((?:set[-_]?)?cookie)([ \\t]+))|(?<!\\\\)(?:"((?:set[-_]?)?cookie)"|\'((?:set[-_]?)?cookie)\')([ \\t]*:[ \\t]*)|(?:(\\\\+)"((?:set[-_]?)?cookie)\\10"|(\\\\+)\'((?:set[-_]?)?cookie)\\12\')([ \\t]*:[ \\t]*))';
const UNQUOTED_COOKIE_ITEM_SOURCE =
  `(?:expires=[^;\\r\\n|"'<>\\\\\`]+|[A-Za-z0-9_.~-]+=(?:"(?:[^"\\\\\\r\\n]|\\\\.)*"|'(?:[^'\\\\\\r\\n]|\\\\.)*'|${REDACTED_MARKER_SOURCE}${REDACTED_VALUE_BOUNDARY_LOOKAHEAD}|[^;\\s|"'<>\\\\\`,()]+)|[^\\s'",;|<>()[\\]{}\\\\\`]+)`;
const UNQUOTED_COOKIE_LIST_SOURCE = `${UNQUOTED_COOKIE_ITEM_SOURCE}(?:[ \\t]*;[ \\t]*${UNQUOTED_COOKIE_ITEM_SOURCE})*`;
const SECRET_ASSIGN_OR_FLAG_SOURCE =
  '(?:(?<![A-Za-z0-9_-])(?:(--)?([A-Za-z0-9][A-Za-z0-9_-]{2,})(\\s*=\\s*|\\s*:(?!\\/\\/)\\s*)|(--)([A-Za-z0-9][A-Za-z0-9_-]{2,})([ \\t]+))|(?<!\\\\)(?:"([A-Za-z0-9][A-Za-z0-9_-]{2,})"|\'([A-Za-z0-9][A-Za-z0-9_-]{2,})\')(\\s*:\\s*)|(?:(\\\\+)"([A-Za-z0-9][A-Za-z0-9_-]{2,})\\10"|(\\\\+)\'([A-Za-z0-9][A-Za-z0-9_-]{2,})\\12\')(\\s*:\\s*))';
const ENV_ASSIGN_VALUE_SOURCE =
  `("(?:[^"\\\\\\r\\n]|\\\\.)*"|'(?:[^'\\\\\\r\\n]|\\\\.)*'|${REDACTED_MARKER_SOURCE}${REDACTED_VALUE_BOUNDARY_LOOKAHEAD}|(?:(?!\\\\+["'])[^\\s'",;&#|])+)`;
const HEADER_ASSIGN_VALUE_SOURCE =
  `("(?:[^"\\\\\\r\\n]|\\\\.)*"|'(?:[^'\\\\\\r\\n]|\\\\.)*'|${REDACTED_MARKER_SOURCE}${REDACTED_VALUE_BOUNDARY_LOOKAHEAD}|(?:(?!\\\\+["'])[^\\s'",;|])+)`;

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

function allowsNumericSecretValue(keyName?: string): boolean {
  if (!keyName) return false;
  return splitKeyWords(keyName).some((w) => NUMERIC_SECRET_KEY_WORDS.has(w));
}

function isPinSecretKey(keyName?: string): boolean {
  if (!keyName) return false;
  const words = splitKeyWords(keyName);
  return words.length > 0 && words[words.length - 1] === 'pin';
}

function isBareTokenKey(keyName?: string): boolean {
  if (!keyName) return false;
  const words = splitKeyWords(keyName);
  return words.length === 1 && words[0] === 'token';
}

function isCookieHeaderKey(key: string): boolean {
  if (!/cookie/i.test(key)) return false;
  const joined = splitKeyWords(key).join('_');
  return joined === 'cookie' || joined === 'set_cookie';
}

function isAuthorizationHeaderKey(key: string): boolean {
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

function unquoteAssignmentValue(rawVal: string, quoteToken?: string | null): string {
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

function matchQuotedKeyAssignedValue(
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

function isSecretValue(rawVal: string, unquote = false, keyName?: string, quoteToken?: string | null): boolean {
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

const JS_IDENT_SOURCE = '[A-Za-z_$][A-Za-z0-9_$]*';
const JS_MEMBER_CHAIN_SOURCE = `${JS_IDENT_SOURCE}(?:\\??\\.${JS_IDENT_SOURCE})*`;
const JS_MEMBER_CHAIN_RE = new RegExp(`^${JS_MEMBER_CHAIN_SOURCE}$`);
const JS_CALL_OR_INDEX_RE = new RegExp(
  `^${JS_MEMBER_CHAIN_SOURCE}(?:\\([^()]*\\)|\\[[^\\]]+\\])(?:\\??\\.${JS_IDENT_SOURCE}|\\([^()]*\\)|\\[[^\\]]+\\])*$`,
);
const JS_SPLIT_CALL_RE = new RegExp(`^${JS_MEMBER_CHAIN_SOURCE}\\(${JS_MEMBER_CHAIN_SOURCE}$`);

function trimUnbalancedClosingDelimiters(rawVal: string): string {
  if (rawVal.length === 0) return rawVal;
  const last = rawVal[rawVal.length - 1];
  if (last !== ')' && last !== ']' && last !== '}') return rawVal;
  if (REDACTED_OR_PLACEHOLDER_RE.test(rawVal)) return rawVal;

  let prefixEnd = rawVal.length;
  while (prefixEnd > 0) {
    const ch = rawVal[prefixEnd - 1];
    if (ch !== ')' && ch !== ']' && ch !== '}') break;
    prefixEnd -= 1;
  }

  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = 0; i < prefixEnd; i += 1) {
    const ch = rawVal[i];
    if (ch === '(') paren += 1;
    else if (ch === ')' && paren > 0) paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']' && bracket > 0) bracket -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}' && brace > 0) brace -= 1;
  }

  let end = prefixEnd;
  while (end < rawVal.length) {
    const ch = rawVal[end];
    if (ch === ')' && paren > 0) paren -= 1;
    else if (ch === ']' && bracket > 0) bracket -= 1;
    else if (ch === '}' && brace > 0) brace -= 1;
    else break;
    end += 1;
  }
  return end === rawVal.length ? rawVal : rawVal.slice(0, end);
}

// Deliverable HTML and JavaScript pass through this guard as text. An
// unquoted value beside a secret-looking key is ambiguous there because it
// may be a live JavaScript expression rather than a credential. Keep those
// expressions intact. Quoted values still go through the normal high-entropy
// checks, and plain unquoted environment assignments remain redactable.
function isLikelyExecutableJsValue(
  text: string,
  keyIndex: number,
  rawVal: string,
  endIndex: number,
  operator: string | undefined,
): boolean {
  const before = text.slice(Math.max(0, keyIndex - 256), keyIndex);
  const after = text.slice(endIndex, endIndex + 8);
  const declaration = /\b(?:const|let|var)\s+$/.test(before);
  const isQuotedLiteral =
    rawVal.length >= 2 &&
    ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'")));
  const objectProperty =
    !isQuotedLiteral &&
    Boolean(operator?.includes(':')) &&
    (/\{\s*$/.test(before) || (/,\s*$/.test(before) && before.includes('{'))) &&
    /^\s*[,}]/.test(after);
  if (declaration || objectProperty) return true;
  // Unambiguous executable JS syntax (calls, bracket indexing, optional chaining).
  // Never classify stray delimiters or dots inside opaque credentials as JS.
  if (rawVal.includes('?.') && JS_MEMBER_CHAIN_RE.test(rawVal)) return true;
  if ((rawVal.includes('(') || rawVal.includes('[')) && JS_CALL_OR_INDEX_RE.test(rawVal)) return true;
  if (rawVal.includes('(') && /^[,\s]/.test(after) && JS_SPLIT_CALL_RE.test(rawVal)) return true;
  return false;
}

function isNonSecretReferenceFlag(key: string): boolean {
  const words = splitKeyWords(key);
  return words.length >= 2 && NON_SECRET_FLAG_SUFFIXES.has(words[words.length - 1]!);
}

function detectEscapedQuoteTokenAt(text: string, startIndex: number): string | null {
  if (startIndex >= text.length || text[startIndex] !== '\\') return null;
  let i = startIndex;
  while (i < text.length && text[i] === '\\') i += 1;
  const q = text[i];
  return q === '"' || q === "'" ? text.slice(startIndex, i + 1) : null;
}

function isBenignSpaceFlagToken(key: string, rawVal: string, valQuoteToken?: string | null): boolean {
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

function redactCookieValueList(rawList: string): { changed: boolean; value: string } {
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

function hasCookieObjectValueSecret(val: string): boolean {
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

function redactCookieObjectValue(val: string): string {
  const pass1 = redactSecrets(val);
  if (pass1.includes('=')) {
    const res = redactCookieValueList(pass1);
    return res.changed ? res.value : pass1;
  }
  return hasCookieObjectValueSecret(pass1) ? '[REDACTED]' : pass1;
}

function scanCookieHeaders(
  text: string,
  onSecret: (match: { index: number; prefix: string; redactedVal: string; endIndex: number }) => boolean,
): void {
  if (!/cookie/i.test(text)) return;
  const keyRe = new RegExp(COOKIE_HEADER_KEY_SOURCE, 'gi');
  const listRe = new RegExp(UNQUOTED_COOKIE_LIST_SOURCE, 'yi');
  let keyMatch: RegExpExecArray | null;
  while ((keyMatch = keyRe.exec(text)) !== null) {
    let quotedKeyQuote: string | null = null;
    if (keyMatch[7] !== undefined) quotedKeyQuote = '"';
    else if (keyMatch[8] !== undefined) quotedKeyQuote = "'";
    else if (keyMatch[11] !== undefined) quotedKeyQuote = `${keyMatch[10]!}"`;
    else if (keyMatch[13] !== undefined) quotedKeyQuote = `${keyMatch[12]!}'`;
    const isSpaceFlag = Boolean(keyMatch[4]);
    const isEqAssign = Boolean(keyMatch[3]?.includes('='));
    const nextChar = text[keyRe.lastIndex];
    const escapedValQuote = quotedKeyQuote ? null : detectEscapedQuoteTokenAt(text, keyRe.lastIndex);
    const directValQuote = !quotedKeyQuote && !escapedValQuote && (nextChar === '"' || nextChar === "'") ? nextChar : null;
    const effectiveValQuote = quotedKeyQuote ?? escapedValQuote ?? directValQuote;

    let rawVal: string;
    let endIndex: number;
    if (effectiveValQuote) {
      const matchedVal = matchQuotedKeyAssignedValue(text, keyRe.lastIndex, effectiveValQuote);
      if (!matchedVal) continue;
      rawVal = matchedVal;
      endIndex = keyRe.lastIndex + matchedVal.length;
    } else {
      listRe.lastIndex = keyRe.lastIndex;
      const listMatch = listRe.exec(text);
      if (!listMatch) continue;
      rawVal = listMatch[0]!;
      endIndex = listRe.lastIndex;
    }

    const inner = effectiveValQuote ? unquoteAssignmentValue(rawVal, effectiveValQuote) : rawVal;
    const isWrappedByQuote =
      Boolean(effectiveValQuote) &&
      rawVal.length >= effectiveValQuote!.length * 2 &&
      rawVal.startsWith(effectiveValQuote!) &&
      rawVal.endsWith(effectiveValQuote!);

    let redactedInner: string | null = null;
    if (inner.includes('=')) {
      const listResult = redactCookieValueList(inner);
      if (listResult.changed) {
        redactedInner = listResult.value;
      }
    } else if (isEqAssign && !isSpaceFlag) {
      if (isSecretValue(rawVal, true, 'cookie', effectiveValQuote)) {
        redactedInner = '[REDACTED]';
      }
    } else if (quotedKeyQuote && isWrappedByQuote && hasCookieObjectValueSecret(inner)) {
      redactedInner = '[REDACTED]';
    }

    if (redactedInner === null) continue;
    keyRe.lastIndex = endIndex;
    const redactedVal = isWrappedByQuote
      ? `${effectiveValQuote!}${redactedInner}${effectiveValQuote!}`
      : redactedInner;
    if (onSecret({ index: keyMatch.index, prefix: keyMatch[0], redactedVal, endIndex })) {
      return;
    }
  }
}

function hasCookieHeaderSecret(text: string): boolean {
  let found = false;
  scanCookieHeaders(text, () => {
    found = true;
    return true;
  });
  return found;
}

function redactCookieHeaders(text: string): string {
  let out = '';
  let cursor = 0;
  scanCookieHeaders(text, ({ index, prefix, redactedVal, endIndex }) => {
    out += text.slice(cursor, index) + `${prefix}${redactedVal}`;
    cursor = endIndex;
    return false;
  });
  return cursor === 0 ? text : out + text.slice(cursor);
}

function scanSecretEnvAssignments(
  text: string,
  onSecret: (match: {
    index: number;
    prefix: string;
    rawVal: string;
    endIndex: number;
    quotedKeyQuote: string | null;
    escapedValQuote: string | null;
  }) => boolean,
): void {
  if ((!text.includes('=') && !text.includes(':') && !text.includes('--')) || !SECRET_KEY_HINT_RE.test(text)) {
    return;
  }
  const keyRe = new RegExp(SECRET_ASSIGN_OR_FLAG_SOURCE, 'g');
  const valRe = new RegExp(ENV_ASSIGN_VALUE_SOURCE, 'yi');
  const headerValRe = new RegExp(HEADER_ASSIGN_VALUE_SOURCE, 'yi');
  let keyMatch: RegExpExecArray | null;
  while ((keyMatch = keyRe.exec(text)) !== null) {
    let quotedKeyQuote: string | null = null;
    if (keyMatch[7] !== undefined) quotedKeyQuote = '"';
    else if (keyMatch[8] !== undefined) quotedKeyQuote = "'";
    else if (keyMatch[11] !== undefined) quotedKeyQuote = `${keyMatch[10]!}"`;
    else if (keyMatch[13] !== undefined) quotedKeyQuote = `${keyMatch[12]!}'`;
    const key = (keyMatch[2] ?? keyMatch[5] ?? keyMatch[7] ?? keyMatch[8] ?? keyMatch[11] ?? keyMatch[13])!;
    const isSpaceFlag = Boolean(keyMatch[4]);
    if (isCookieHeaderKey(key) || !isSecretKeyName(key)) continue;
    // The assignment scanner also sees the first `=` in JavaScript equality
    // operators such as `pin === value`. Only a single assignment operator is
    // eligible for redaction. Without this guard, replacing the apparent
    // secret value corrupts executable HTML and causes a syntax error.
    if (!isSpaceFlag && keyMatch[3] !== undefined) {
      const afterOperator = text.slice(keyMatch.index + keyMatch[0].length);
      if (afterOperator.startsWith('=')) continue;
    }
    let rawVal: string;
    let endIndex: number;
    const escapedValQuote = quotedKeyQuote ? null : detectEscapedQuoteTokenAt(text, keyRe.lastIndex);
    const effectiveValQuote = quotedKeyQuote ?? escapedValQuote;
    if (effectiveValQuote) {
      const matchedVal = matchQuotedKeyAssignedValue(text, keyRe.lastIndex, effectiveValQuote);
      if (!matchedVal) continue;
      rawVal = matchedVal;
      endIndex = keyRe.lastIndex + matchedVal.length;
    } else {
      const activeValRe = !isSpaceFlag && Boolean(keyMatch[3]?.includes(':')) ? headerValRe : valRe;
      activeValRe.lastIndex = keyRe.lastIndex;
      const valMatch = activeValRe.exec(text);
      if (!valMatch) continue;
      rawVal = valMatch[1]!;
      endIndex = activeValRe.lastIndex;
      const trimmedVal = trimUnbalancedClosingDelimiters(rawVal);
      if (trimmedVal.length === 0) continue;
      if (trimmedVal.length < rawVal.length) {
        endIndex -= rawVal.length - trimmedVal.length;
        rawVal = trimmedVal;
      }
    }
    if (isSpaceFlag && isBenignSpaceFlagToken(key, rawVal, escapedValQuote)) continue;
    keyRe.lastIndex = endIndex;
    if (!effectiveValQuote && isLikelyExecutableJsValue(text, keyMatch.index, rawVal, endIndex, keyMatch[3])) continue;
    // A JS router may assign its current fragment to a variable named token.
    // Recognize complete reads only, never quoted values, bare identifiers or flags.
    if (key === 'token' && !keyMatch[1] && keyMatch[3]?.includes('=')) {
      const declaration = /\b(?:const|let|var)\s+$/.test(text.slice(Math.max(0, keyMatch.index - 32), keyMatch.index));
      if (declaration && /^(?:[\w$]+\.)*[a-zA-Z_$][\w$]*\(\d*\)$/.test(rawVal)) continue;
      if ((declaration || text[endIndex] === ';' || text[endIndex] === ',') &&
          /^(?:(?:window|document)\.)?location\.(?:hash|search)(?:\.(?:slice|substring)\(1\))?$/.test(rawVal)) continue;
    }
    if (!isSecretValue(rawVal, true, key, effectiveValQuote)) continue;
    if (onSecret({ index: keyMatch.index, prefix: keyMatch[0], rawVal, endIndex, quotedKeyQuote, escapedValQuote })) {
      return;
    }
  }
}

function hasSecretEnvAssignment(text: string): boolean {
  let found = false;
  scanSecretEnvAssignments(text, () => {
    found = true;
    return true;
  });
  return found;
}

function redactSecretEnvAssignments(text: string): string {
  let out = '';
  let cursor = 0;
  scanSecretEnvAssignments(text, ({ index, prefix, rawVal, endIndex, quotedKeyQuote, escapedValQuote }) => {
    let redactedVal = '[REDACTED]';
    if (quotedKeyQuote) {
      if (quotedKeyQuote.length === 1 && rawVal.startsWith('"') && rawVal.endsWith('"')) redactedVal = '"[REDACTED]"';
      else if (quotedKeyQuote.length === 1 && rawVal.startsWith("'") && rawVal.endsWith("'")) redactedVal = "'[REDACTED]'";
      else redactedVal = `${quotedKeyQuote}[REDACTED]${quotedKeyQuote}`;
    } else if (!REDACTED_VALUE_BOUNDARY_RE.test(text.slice(endIndex))) {
      // Preserve outer quotes when a quoted value is immediately followed by non-boundary
      // characters (e.g. `api_key="foo"password="bar"` or `api_key="foo"/path`) so stripping
      // quotes cannot glue `[REDACTED]` into an unredacted-looking token on subsequent scans.
      if (escapedValQuote && rawVal.length >= escapedValQuote.length * 2 && rawVal.startsWith(escapedValQuote) && rawVal.endsWith(escapedValQuote)) {
        redactedVal = `${escapedValQuote}[REDACTED]${escapedValQuote}`;
      } else if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
        redactedVal = '"[REDACTED]"';
      } else if (rawVal.length >= 2 && rawVal.startsWith("'") && rawVal.endsWith("'")) {
        redactedVal = "'[REDACTED]'";
      }
    }
    out += text.slice(cursor, index) + `${prefix}${redactedVal}`;
    cursor = endIndex;
    return false;
  });
  return cursor === 0 ? text : out + text.slice(cursor);
}

function findStringSecretRule(text: string): string | null {
  for (const rule of SECRET_RULES) {
    if (rule.requiredLiteral && !text.includes(rule.requiredLiteral)) continue;
    if (rule.detect.test(text)) {
      return rule.name;
    }
  }
  if (hasCookieHeaderSecret(text)) {
    return 'cookie_header';
  }
  if (hasSecretEnvAssignment(text)) {
    return 'secret_env_assignment';
  }
  return null;
}

/**
 * Recursively inspects strings, arrays, and plain objects for secret material
 * (API keys, OAuth/GitHub/Slack tokens, JWTs, PEM private keys, credentialed proxy URLs,
 * Leaf session tokens, Cookie/Set-Cookie headers, Authorization headers,
 * `*_SECRET=` / `*_TOKEN=` / `*_API_KEY=` assignments, and secret-named object keys with non-empty values).
 *
 * Returns a redacted violation message including the offending path (never the secret itself),
 * or `null` when clean.
 */
export function findSecretViolation(value: unknown, pathPrefix = '$'): string | null {
  const seen = new WeakSet<object>();

  const visit = (node: unknown, currentPath: string): string | null => {
    if (typeof node === 'string') {
      const ruleName = findStringSecretRule(node);
      if (ruleName) {
        return `Secret pattern "${ruleName}" forbidden at ${currentPath}`;
      }
      return null;
    }
    if (node === null || node === undefined || typeof node !== 'object') {
      return null;
    }
    if (seen.has(node)) return null;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const hit = visit(node[i], `${currentPath}[${i}]`);
        if (hit) return hit;
      }
      return null;
    }

    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const keyHit = findStringSecretRule(key);
      if (keyHit) {
        return `Secret pattern "${keyHit}" forbidden in key at ${currentPath}`;
      }
      const nextPath = currentPath === '$' ? key : `${currentPath}.${key}`;
      if (isCookieHeaderKey(key)) {
        if (typeof val === 'string' && hasCookieObjectValueSecret(val)) {
          return `Secret key "${key}" forbidden at ${nextPath}`;
        }
        if (Array.isArray(val)) {
          for (let i = 0; i < val.length; i += 1) {
            if (typeof val[i] === 'string' && hasCookieObjectValueSecret(val[i] as string)) {
              return `Secret key "${key}" forbidden at ${nextPath}[${i}]`;
            }
          }
        }
      } else if (isAuthorizationHeaderKey(key) && typeof val === 'string') {
        const authHit = findStringSecretRule(`${key}: ${val}`);
        if (authHit) {
          return `Secret pattern "${authHit}" forbidden at ${nextPath}`;
        }
      } else if (typeof val === 'string' && isSecretKeyName(key) && isSecretValue(val, false, key)) {
        return `Secret key "${key}" forbidden at ${nextPath}`;
      }
      const valHit = visit(val, nextPath);
      if (valHit) return valHit;
    }
    return null;
  };

  return visit(value, pathPrefix);
}

/**
 * Redacts all known secret patterns from free-form text (logs, diagnostics, error output).
 * With preserveLines, keep one result line per input line for structured views such as patches.
 */
export function redactSecrets(text: string, options?: { preserveLines?: boolean }): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = text;
  for (const rule of SECRET_RULES) {
    if (rule.requiredLiteral && !out.includes(rule.requiredLiteral)) continue;
    if (options?.preserveLines && rule === PEM_PRIVATE_KEY) {
      out = out.replace(rule.redact, block => block.replace(/[^\r\n]+/g, PEM_PRIVATE_KEY.replacement));
    } else if (typeof rule.replacement === 'string') {
      out = out.replace(rule.redact, rule.replacement);
    } else {
      out = out.replace(rule.redact, rule.replacement);
    }
  }
  out = redactCookieHeaders(out);
  // An empty assignment must not consume the following line as its value.
  if (options?.preserveLines) return out.split('\n').map(redactSecretEnvAssignments).join('\n');
  return redactSecretEnvAssignments(out);
}

const MAX_REDACT_VALUE_DEPTH = 32;

/**
 * Recursively redacts secret strings and secret-bearing structured fields (including
 * Cookie/Set-Cookie/Authorization headers and secret-named keys) inside JSON-compatible values
 * without breaking JSON serialization or mutating non-secret structured metadata.
 */
export function redactSecretValue<T>(
  value: T,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  stringMemo?: Map<string, string>,
): T {
  if (typeof value === 'string') {
    const cached = stringMemo?.get(value);
    if (cached !== undefined) return cached as T;
    const redacted = redactSecrets(value);
    stringMemo?.set(value, redacted);
    return redacted as T;
  }
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_VALUE_DEPTH) return '[REDACTED_DEPTH_LIMIT]' as T;
  if (seen.has(value)) return '[REDACTED_CIRCULAR]' as T;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSecretValue(item, depth + 1, seen, stringMemo)) as T;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isCookieHeaderKey(k)) {
        if (typeof v === 'string') {
          out[k] = redactCookieObjectValue(v);
        } else if (Array.isArray(v)) {
          out[k] = v.map((item) =>
            typeof item === 'string' ? redactCookieObjectValue(item) : redactSecretValue(item, depth + 1, seen, stringMemo),
          );
        } else {
          out[k] = redactSecretValue(v, depth + 1, seen, stringMemo);
        }
      } else if (isAuthorizationHeaderKey(k) && typeof v === 'string') {
        const prefix = `${k}: `;
        const redacted = redactSecrets(prefix + v);
        out[k] = redacted.startsWith(prefix) ? redacted.slice(prefix.length) : redactSecrets(v);
      } else if (isSecretKeyName(k) && typeof v === 'string' && isSecretValue(v, false, k)) {
        out[k] = '[REDACTED]';
      } else if (
        isSecretKeyName(k) &&
        typeof v === 'number' &&
        (isPinSecretKey(k) ? isSecretValue(String(v), false, k) : allowsNumericSecretValue(k))
      ) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecretValue(v, depth + 1, seen, stringMemo);
      }
    }
    return out as T;
  } finally {
    seen.delete(value);
  }
}
