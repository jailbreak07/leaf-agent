import { localModelByPort, namedProviderEnvPrefixes, type LocalModelId } from './provider-descriptors.ts';

// A proxy can expose its API at any path. Infer a version prefix only for
// the default loopback roots of Ollama and LM Studio.
export function defaultLocalProvider(url: URL): LocalModelId | undefined {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return;
  if (url.search || url.hash || !/^\/(?:v1)?\/*$/.test(url.pathname)) return;
  return localModelByPort(url.port)?.id;
}

export function normalizeOpenAiBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const url = URL.parse(trimmed);
  return url?.pathname === '/' && defaultLocalProvider(url) ? `${trimmed}/v1` : trimmed;
}

const IPV4_LOOPBACK_RE = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6_MAPPED_LOOPBACK_RE = /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i;

/**
 * Returns true when `baseUrl` points to a local loopback endpoint (`127.0.0.1` / `127.x.y.z`,
 * `localhost` / `*.localhost`, or IPv6 `::1`), such as Ollama (`:11434`) or LM Studio (`:1234`).
 */
export function isLoopbackBaseUrl(baseUrl: unknown): boolean {
  if (typeof baseUrl !== 'string') return false;
  const trimmed = baseUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const rawHost = parsed.hostname.toLowerCase();
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    if (IPV4_LOOPBACK_RE.test(host)) return true;
    if (IPV6_MAPPED_LOOPBACK_RE.test(host)) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Infers a local loopback model runtime (`ollama` on `:11434` or `lmstudio` on `:1234`)
 * from a configured provider base URL.
 */
export function inferLoopbackLocalModelRuntime(
  baseUrl: string | null | undefined,
): LocalModelId | null {
  const raw = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return null;
  return localModelByPort(parsed.port)?.id ?? null;
}

const PROVIDER_API_KEY_ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PROVIDER_API_KEY_UPPER_ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{1,127}$/;

const FORBIDDEN_API_KEY_ENV_PREFIXES: readonly string[] = [
  'LEAF_',
  'AWS_',
  'GCP_',
  'GOOGLE_CLOUD_',
  'GOOGLE_APPLICATION_',
  'AZURE_',
  'GITHUB_',
  'GH_',
  'GITLAB_',
  'FORGEJO_',
  'FEISHU_',
  'LARK_',
  'LARKSUITE_',
  'SLACK_',
  'DISCORD_',
  'TELEGRAM_',
  'SSH_',
  'GPG_',
  'NPM_',
  'YARN_',
  'PNPM_',
  'PYPI_',
  'CARGO_',
  'DOCKER_',
  'KUBE',
  'DATABASE_',
  'DB_',
  'POSTGRES_',
  'MYSQL_',
  'REDIS_',
  'MONGO_',
  'STRIPE_',
  'TWILIO_',
  'SENTRY_',
  'VERCEL_',
  'CLOUDFLARE_',
  'CF_',
  'DATADOG_',
  'VAULT_',
  'JWT_',
  'OAUTH_',
];

const FORBIDDEN_API_KEY_ENV_SUBSTRINGS: readonly string[] = [
  'SECRET',
  'PASSPHRASE',
  'PASSWORD',
  'PASSWD',
  'COOKIE',
  'SESSION',
  'PRIVATE_KEY',
  'CREDENTIALS',
  'CREDENTIAL',
  'AUTH_TOKEN',
  'ACCESS_TOKEN',
  'REFRESH_TOKEN',
  'BEARER',
  'ADMIN',
  'ROOT_KEY',
  'MASTER_KEY',
  'SIGNING',
  'ENCRYPT',
  'HMAC',
  'VAULT',
];

// Plain provider keys (including custom *_LLM_API_KEY and *_PROVIDER_API_KEY)
// already match *_KEY. Only known vendor prefixes accept one additional suffix.
const NAMED_PROVIDER_ENV_PREFIXES = new Set<string>(namedProviderEnvPrefixes);
const NAMED_PROVIDER_ENV_VARIANT_RE = /^([A-Z][A-Z0-9_]*_API_KEY)_[A-Z0-9]+$/;
const ALLOWED_USER_CUSTOM_KEY_ENV_RE = /^[A-Z][A-Z0-9_]*_KEY$/;

export function validateProviderApiKeyEnv(
  rawName: string,
): { ok: true; name: string } | { ok: false; error: string } {
  const trimmed = rawName.trim();
  if (!PROVIDER_API_KEY_ENV_VAR_NAME_RE.test(trimmed)) {
    return {
      ok: false,
      error:
        'apiKeyEnv must be a valid environment variable name (use an uppercase *_API_KEY or *_KEY name such as OPENAI_API_KEY or CUSTOM_KEY)',
    };
  }
  const upper = trimmed.toUpperCase();
  for (const prefix of FORBIDDEN_API_KEY_ENV_PREFIXES) {
    if (upper.startsWith(prefix)) {
      return {
        ok: false,
        error: `apiKeyEnv "${trimmed}" is not allowed (references restricted host/cloud/Leaf credential namespace "${prefix}*"; use a dedicated uppercase *_API_KEY or *_KEY variable name)`,
      };
    }
  }
  for (const substr of FORBIDDEN_API_KEY_ENV_SUBSTRINGS) {
    if (upper.includes(substr)) {
      return {
        ok: false,
        error: `apiKeyEnv "${trimmed}" is not allowed (contains restricted sensitive token "${substr}"; use a dedicated uppercase *_API_KEY or *_KEY variable name)`,
      };
    }
  }
  if (!PROVIDER_API_KEY_UPPER_ENV_VAR_NAME_RE.test(trimmed)) {
    return {
      ok: false,
      error: `apiKeyEnv "${trimmed}" must be an uppercase model provider API key variable name (expected *_API_KEY or *_KEY, e.g. OPENAI_API_KEY or CUSTOM_KEY)`,
    };
  }
  const variant = NAMED_PROVIDER_ENV_VARIANT_RE.exec(trimmed);
  const variantPrefix = variant?.[1];
  if (ALLOWED_USER_CUSTOM_KEY_ENV_RE.test(trimmed) || (variantPrefix !== undefined && NAMED_PROVIDER_ENV_PREFIXES.has(variantPrefix))) {
    return { ok: true, name: trimmed };
  }
  return {
    ok: false,
    error: `apiKeyEnv "${trimmed}" is not an allowed model provider API key variable (expected uppercase *_API_KEY or *_KEY, e.g. OPENAI_API_KEY, CUSTOM_API_KEY, or CUSTOM_KEY)`,
  };
}
