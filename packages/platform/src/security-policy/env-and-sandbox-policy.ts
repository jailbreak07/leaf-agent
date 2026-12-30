// Sandbox trust-boundary decisions, CLI provider credential inheritance policy,
// and local command subprocess environment scrubbing.

function isTruthyBoundaryFlag(raw: string | undefined): boolean {
  const norm = raw?.trim().toLowerCase();
  return norm === '1' || norm === 'true';
}

/**
 * Returns `true` ONLY when an outer hardened container boundary (e.g. Route C rootless
 * Docker/Podman with non-root UID, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`)
 * is explicitly declared via `LEAF_CONTAINER_ISOLATED=1|true`.
 *
 * Bare-host deployments leave this unset/false and MUST remain fail-closed when `LEAF_EXECD_SOCK`
 * is missing.
 */
export function isContainerIsolatedBoundary(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyBoundaryFlag(env.LEAF_CONTAINER_ISOLATED);
}

/**
 * Returns `true` when the environment explicitly requests strict OS-level sandboxing
 * (`LEAF_SANDBOX_MODE=strict`, `LEAF_STRICT_SANDBOX=1|true`, or `LEAF_SERVER_STRICT_ISOLATION=1|true`),
 * which MUST fail closed without `LEAF_EXECD_SOCK` even inside a container boundary.
 */
export function isExplicitStrictSandboxRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.LEAF_SANDBOX_MODE?.trim().toLowerCase() === 'strict' ||
    isTruthyBoundaryFlag(env.LEAF_STRICT_SANDBOX) ||
    isTruthyBoundaryFlag(env.LEAF_SERVER_STRICT_ISOLATION)
  );
}

/**
 * Single authoritative decision for whether `delegate:*` turns (and kernel `CommandRunner`)
 * MUST fail closed when no `ExecdClient` / `LEAF_EXECD_SOCK` is configured.
 *
 * Security invariants:
 * - Explicit `strict` mode or `LEAF_STRICT_SANDBOX` / `LEAF_SERVER_STRICT_ISOLATION`:
 *   ALWAYS fail closed (`true`), even inside a container or when `sandboxMode` is `'local'`.
 * - `local` mode (without explicit strict flags): direct local execution allowed (`false`).
 * - `lightweight` mode inside an explicit hardened container boundary (`LEAF_CONTAINER_ISOLATED=1|true`):
 *   outer container boundary replaces nested `bwrap`/`leaf-execd` (`false`), while direct delegate
 *   turns still enforce `RunnerCtxProxy` scoped kernel access, secret-stripped env hygiene, and
 *   isolated worker homes/TMPDIR.
 * - Bare-host `lightweight` (or unknown) mode without `LEAF_EXECD_SOCK`: ALWAYS fail closed (`true`).
 */
export function shouldRequireSandboxedDelegate(opts: {
  sandboxMode: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = opts.env ?? process.env;
  const mode = opts.sandboxMode.trim().toLowerCase();
  if (mode === 'strict' || isExplicitStrictSandboxRequested(env)) return true;
  if (mode === 'local') return false;
  if (mode === 'lightweight' && isContainerIsolatedBoundary(env)) return false;
  return true;
}

// Host variables are diagnostic hints only. CLI children may use local sessions
// or explicit per-runtime grants, never credentials inherited from the daemon
// in server, managed, strict-sandbox, or seeded-pool modes.
export const CLAUDE_PARENT_SESSION_MARKER_KEYS: ReadonlySet<string> = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_PARENT_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_CHROME_MCP_ORG_DENIED',
  'CLAUDE_CODE_EVAL_INTERVIEW_SESSION',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_HOST_WORKTREE',
  'CLAUDE_CODE_HOST_WORKTREE_FENCE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
]);

// Provider endpoint, model-mapping, Windows Git Bash, and cloud-IAM settings
// explicitly permitted when a local/desktop user runs a host CLI directly.
// Never includes Leaf control-plane tokens, VCS tokens (GITHUB_TOKEN/GH_TOKEN),
// or arbitrary host secrets.
export const LOCAL_CLI_PROVIDER_CONFIG_ENV_KEYS: ReadonlySet<string> = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_VERTEX_REGION',
  'ANTHROPIC_VERTEX_LOCATION',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_ORG_ID',
  'GEMINI_BASE_URL',
  'KIMI_CODE_BASE_URL',
  'KIMI_CODE_OAUTH_HOST',
  'KIMI_OAUTH_HOST',
  'OPENCODE_BASE_URL',
  'OPENROUTER_BASE_URL',
  'AZURE_OPENAI_ENDPOINT',
  'AZURE_OPENAI_API_KEY',
  'AZURE_FOUNDRY_RESOURCE',
  'AZURE_CLIENT_ID',
  'AZURE_CLIENT_SECRET',
  'AZURE_TENANT_ID',
  'AZURE_SUBSCRIPTION_ID',
  'AZURE_RESOURCE_GROUP',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_PROFILE',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_SDK_LOAD_CONFIG',
  'AWS_ROLE_ARN',
  'AWS_ROLE_SESSION_NAME',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_REGION',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'CLOUD_ML_REGION',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_GIT_BASH_PATH',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_MAX_THINKING_TOKENS',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDE_CODE_DISABLE_TELEMETRY',
]);

export const CLOUD_HOST_CREDENTIAL_ENV_KEYS: ReadonlySet<string> = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_CLIENT_SECRET',
  'AZURE_OPENAI_API_KEY',
  'ANTHROPIC_FOUNDRY_API_KEY',
]);

export const CLI_AUTH_ENV_VARS = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  agy: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  opencode: ['OPENCODE_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'],
  devin: ['WINDSURF_API_KEY', 'DEVIN_API_KEY'],
  kimi: ['KIMI_MODEL_API_KEY', 'KIMI_API_KEY'],
  pi: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_OAUTH_TOKEN',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'OPENROUTER_API_KEY',
    'DEEPSEEK_API_KEY',
    'KIMI_API_KEY',
    'COPILOT_GITHUB_TOKEN',
  ],
} as const;

const EXTRA_AMBIENT_PROVIDER_API_KEYS: readonly string[] = [
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'MOONSHOT_API_KEY',
  'ZHIPU_API_KEY',
  'ZHIPUAI_API_KEY',
  'DASHSCOPE_API_KEY',
  'MINIMAX_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'GROQ_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'COHERE_API_KEY',
  'PERPLEXITY_API_KEY',
  'SILICONFLOW_API_KEY',
  'VOLCENGINE_API_KEY',
  'ARK_API_KEY',
  'BAIDU_API_KEY',
  'QIANFAN_API_KEY',
  'HUNYUAN_API_KEY',
  'CEREBRAS_API_KEY',
  'SAMBANOVA_API_KEY',
  'NOVITA_API_KEY',
  'HUGGINGFACE_API_KEY',
  'HF_TOKEN',
  'HF_INFERENCE_API_KEY',
  'OLLAMA_API_KEY',
  'LMSTUDIO_API_KEY',
  'VLLM_API_KEY',
  'CUSTOM_LLM_API_KEY',
  'CUSTOM_PROVIDER_API_KEY',
  'LLM_API_KEY',
  'PROVIDER_API_KEY',
];

export const AMBIENT_PROVIDER_API_KEYS: ReadonlySet<string> = new Set([
  ...Object.values(CLI_AUTH_ENV_VARS).flat(),
  ...EXTRA_AMBIENT_PROVIDER_API_KEYS,
]);

export function isLocalCliProviderEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return false;
  return AMBIENT_PROVIDER_API_KEYS.has(upper) || LOCAL_CLI_PROVIDER_CONFIG_ENV_KEYS.has(upper);
}

function readCaseInsensitiveEnv(env: NodeJS.ProcessEnv, targetUpper: string): string | undefined {
  if (typeof env[targetUpper] === 'string') return env[targetUpper];
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && k.toUpperCase() === targetUpper) return v;
  }
  return undefined;
}

/**
 * Returns `true` only when the current process runs in an unsandboxed,
 * non-managed, non-isolated local/desktop mode where third-party CLIs may
 * inherit the user's own shell provider API keys and cloud routing variables.
 */
export function allowsLocalAmbientCliEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: {
    readonly sandboxed?: boolean;
    readonly isolated?: boolean;
  } = {},
): boolean {
  if (opts.sandboxed === true || opts.isolated === true) return false;
  const managedRaw = readCaseInsensitiveEnv(env, 'LEAF_MANAGED_RUNTIME')?.trim().toLowerCase();
  if (managedRaw === '1' || managedRaw === 'true') return false;
  if (isExplicitStrictSandboxRequested(env)) return false;
  const mode = readCaseInsensitiveEnv(env, 'LEAF_MODE')?.trim().toLowerCase() || 'local';
  return mode === 'local' || mode === 'desktop';
}

const CLI_POOL_ENV_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  agy: ['AGY', 'ANTIGRAVITY'],
  antigravity: ['AGY', 'ANTIGRAVITY'],
  claude: ['CLAUDE', 'CLAUDE_CODE'],
  'claude-code': ['CLAUDE', 'CLAUDE_CODE'],
  codex: ['CODEX'],
  devin: ['DEVIN'],
  opencode: ['OPENCODE'],
  kimi: ['KIMI'],
  pi: ['PI'],
};

/**
 * Best-effort check for whether a CLI family is configured with isolated
 * pool/seed home env vars (which must never inherit host ambient API keys).
 */
export function hasConfiguredCliPoolEnv(
  cli: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (readCaseInsensitiveEnv(env, 'LEAF_SLOT_POOLS_FILE')?.trim()) return true;
  const raw = typeof cli === 'string' ? cli.trim().toLowerCase() : '';
  if (!raw) return false;
  const base = raw
    .replace(/^(?:delegate:|pool:|oar-|cli-)/, '')
    .split('/')[0]
    ?.replace(/-(?:cli|exec|exec-oneshot|stream-json|acp|oar|rpc|app-server|persistent)$/, '') ?? '';
  if (base === 'devin' && readCaseInsensitiveEnv(env, 'LEAF_DEVIN_HOME')?.trim()) return true;
  const prefixes = CLI_POOL_ENV_PREFIXES[base];
  if (!prefixes) return false;
  for (const prefix of prefixes) {
    if (
      readCaseInsensitiveEnv(env, `LEAF_DELEGATE_${prefix}_ACCOUNTS_JSON`)?.trim() ||
      readCaseInsensitiveEnv(env, `LEAF_DELEGATE_${prefix}_SEED_HOME`)?.trim()
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the effective environment for classifying a CLI turn's billing mode:
 * preserves host ambient provider API keys only when the turn runs in local/desktop
 * mode without managed runtime, strict sandbox, or isolated/pooled credentials.
 */
export function resolveCliBillingEnv(
  env: NodeJS.ProcessEnv,
  opts: {
    readonly cli?: string | null;
    readonly preserveAmbientProviderKeys?: boolean;
    readonly sandboxed?: boolean;
    readonly isolated?: boolean;
  } = {},
): NodeJS.ProcessEnv {
  const isolated = opts.isolated === true || Boolean(opts.cli && hasConfiguredCliPoolEnv(opts.cli, env));
  const preserve =
    opts.preserveAmbientProviderKeys !== undefined
      ? opts.preserveAmbientProviderKeys && allowsLocalAmbientCliEnv(env, { sandboxed: opts.sandboxed, isolated })
      : allowsLocalAmbientCliEnv(env, { sandboxed: opts.sandboxed, isolated });
  return preserve ? env : stripAmbientProviderApiKeys(env);
}

const AMBIENT_CUSTOM_PROVIDER_API_KEY_RE = /^[A-Z][A-Z0-9_]*_(?:LLM|PROVIDER)_API_KEY$/i;

// Mirror CLI child credential inheritance when classifying a turn before launch
// and when accounting for it afterwards. Keep the host environment intact for HTTP APIs.
export function stripAmbientProviderApiKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const stripped: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const upper = k.toUpperCase();
    if (v !== undefined && !AMBIENT_PROVIDER_API_KEYS.has(upper) && !AMBIENT_CUSTOM_PROVIDER_API_KEY_RE.test(upper)) {
      stripped[k] = v;
    }
  }
  return stripped;
}

const LOCAL_COMMAND_SENSITIVE_ENV_EXACT: ReadonlySet<string> = new Set([
  'LEAF_KERNEL_SOCK',
  'LEAF_KERNEL_AUTH_TOKEN',
  'LEAF_CTX_KERNEL_SOCK',
  'LEAF_CONTAINER_ISOLATED',
  'LEAF_ADMIN_TOKEN',
  'LEAF_GATEWAY_TOKEN',
  'LEAF_EXECD_AUTH_TOKEN',
  'LEAF_EXECD_AUTH_TOKEN_FILE',
  'LEAF_AUTH_PASSPHRASE',
  'LEAF_AUTH_TOKEN',
  'LEAF_EDITOR_TOKEN',
  'LEAF_SESSION_SECRET',
  'LEAF_ROOT_TOKEN',
  'LEAF_ROOT_TOKEN_SECRET',
  'LEAF_ROOT_ALLOWED_ACTORS',
  'LEAF_VAULT_HMAC_SECRET',
  'LEAF_VAULT_HMAC_SECRET_FILE',
  'LEAF_FEISHU_APP_SECRET',
  'LEAF_FEISHU_APP_ID',
  'LEAF_FEISHU_ENCRYPT_KEY',
  'LEAF_FEISHU_VERIFICATION_TOKEN',
  'LEAF_FEISHU_ALERT_WEBHOOK_URL',
  'FEISHU_APP_SECRET',
  'LARKSUITE_CLI_APP_SECRET',
  'LARKSUITE_CLI_APP_ID',
  'LEAF_OPENAI_KEYS',
  'LEAF_ANTHROPIC_KEYS',
  'LEAF_GEMINI_KEYS',
  'LEAF_CUSTOM_KEYS',
  'LEAF_PROVIDER_KEYS_FILE',
  'LEAF_SLOT_POOLS_FILE',
  'LEAF_RUNTIME_SHIFT_SCHEDULE_FILE',
  'LEAF_RUNTIME_SHIFT_SCHEDULE_JSON',
  'LEAF_RUNTIME_POLICY_MODULE',
  'LEAF_CUSTOM_GATEWAY_API_KEY',
  'LEAF_DAEMON_TOKEN',
  'LEAF_INTERNAL_TOKEN',
  ...AMBIENT_PROVIDER_API_KEYS,
  'DEEPSEEK_API_KEY',
  'KIMI_API_KEY',
  'MOONSHOT_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_CLIENT_SECRET',
  'CLOUDFLARE_API_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'FORGEJO_TOKEN',
  'NPM_TOKEN',
  'DATABASE_URL',
  'REDIS_URL',
  'POSTGRES_URL',
  'POSTGRESQL_URL',
  'MYSQL_URL',
  'MONGODB_URI',
  'MONGODB_URL',
  ...CLAUDE_PARENT_SESSION_MARKER_KEYS,
]);

const LOCAL_COMMAND_SENSITIVE_ENV_PREFIXES: readonly string[] = [
  'LEAF_FEISHU_',
  'LARKSUITE_',
  'LEAF_AUTH_',
  'LEAF_EDITOR_',
  'LEAF_EXECD_AUTH_',
  'LEAF_DAEMON_',
  'LEAF_INTERNAL_',
];

const LOCAL_COMMAND_SENSITIVE_ENV_RE =
  /(?:^|_)(?:API_KEY|KEYS?|SECRETS?|TOKENS?|PASSWORDS?|PASSPHRASES?|CREDENTIALS?|PRIVATE_KEY|WEBHOOK_URL)(?:_|$)/i;
const LOCAL_COMMAND_DELEGATE_SENSITIVE_ENV_RE =
  /^LEAF_DELEGATE_[A-Z0-9_]+_(?:ACCOUNTS_JSON|UPSTREAM_PROXY_URL|SEED_HOME)$/i;

/**
 * Returns `true` when an environment variable carries control-plane credentials,
 * provider API keys, direct kernel socket access, trust-boundary flags, or nested
 * agent markers that MUST NEVER leak into local command subprocesses (`ctx spawn --cmd`).
 */
export function isSensitiveLocalCommandEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return false;
  if (LOCAL_COMMAND_SENSITIVE_ENV_EXACT.has(upper)) return true;
  if (LOCAL_COMMAND_SENSITIVE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (LOCAL_COMMAND_SENSITIVE_ENV_RE.test(upper)) return true;
  if (LOCAL_COMMAND_DELEGATE_SENSITIVE_ENV_RE.test(upper)) return true;
  return false;
}

/**
 * Scrubs control-plane secrets, ambient provider API keys, raw `LEAF_KERNEL_SOCK`,
 * `LEAF_CONTAINER_ISOLATED`, and nested agent markers before spawning a local
 * command subprocess from `CommandRunner` (`createLocalCommandExecutor`).
 */
export function sanitizeLocalCommandEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (isSensitiveLocalCommandEnvKey(k)) continue;
    out[k] = v;
  }
  return out;
}
