import crypto from 'node:crypto';
import path from 'node:path';
import {
  isContainerIsolatedBoundary,
  isWindowsNamedPipe,
  readEnvVar,
} from '../../../platform/src/index.ts';
import {
  hasForeignLeafInstanceEnv,
  resolveExplicitDataDirWorktreeBaseDir,
  stripExplicitDataDirEnv,
} from './isolation-env.ts';
import type { LeafUpConfig } from './load.ts';

/**
 * Shared environment builder for both inline (`local-inline.ts`) and multi-process (`supervisor.ts`)
 * `leaf up` stacks. When `config.explicitDataDir` is true, enforces a fail-closed `LEAF_*` allowlist
 * (stripping all host secrets, work roots, node tokens, `agy-homes`/`delegate-homes`, sockets, proxies,
 * IM credentials, and unknown `LEAF_*` vars) and pins settings, provider-keys, and policy under `config.dataDir`.
 */
const CLEAN_EXPLICIT_DATA_DIR_FORWARDED_ENV_KEYS = new Set<string>([
  'LEAF_AUTH_PASSPHRASE',
  'LEAF_EDITOR_TOKEN',
  'LEAF_SESSION_SECRET',
  'LEAF_TRUST_PROXY',
  'LEAF_DEFAULT_MODEL',
  'LEAF_MODELS',
  'LEAF_MODEL_MAP_JSON',
  'LEAF_ACTIVE_PROVIDER',
  'LEAF_DEFAULT_PROVIDER',
  'LEAF_PROVIDER',
  'LEAF_OPENAI_API_MODE',
  'LEAF_OPENAI_KEYS',
  'LEAF_ANTHROPIC_KEYS',
  'LEAF_GEMINI_KEYS',
  'LEAF_CUSTOM_KEYS',
  'LEAF_CUSTOM_GATEWAY_API_KEY',
  'LEAF_CUSTOM_GATEWAY_BASE_URL',
  'LEAF_CUSTOM_GATEWAY_API_MODE',
  'LEAF_REJECT_MOCK_FALLBACK',
  'LEAF_CONSOLE_BASE_URL',
  'LEAF_CONSOLE_URL',
  'LEAF_DELIVERABLE_HOST',
  'LEAF_WORKSPACE_DIR',
  'LEAF_LAUNCH_CWD',
  'LEAF_LOGIN_MAX_FAILURES',
  'LEAF_LOGIN_RATE_LIMIT_WINDOW_MS',
  'LEAF_MAX_BODY_BYTES',
  'LEAF_MAX_UPLOAD_BYTES',
  'LEAF_SSE_HEARTBEAT_MS',
  'LEAF_SSE_POLL_MS',
  'LEAF_SQLITE_BUSY_TIMEOUT_MS',
  'LEAF_SQLITE_CACHE_KB',
  'LEAF_GATEWAY_SHUTDOWN_DRAIN_MS',
  'LEAF_MANAGED_RUNTIME',
  'LEAF_MANAGED_DAILY_TOKENS',
  'LEAF_MANAGED_HOURLY_TOKENS',
  'LEAF_BUILD_ID',
  'LEAF_SHUTDOWN_TIMEOUT_MS',
]);

const CLEAN_EXPLICIT_DATA_DIR_FORWARDED_PREFIX_RE = /^LEAF_(?:FEISHU|OUTBOUND)_[A-Z0-9_]+$/;

function restoreCleanExplicitDataDirOperationalEnv(
  target: NodeJS.ProcessEnv,
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): void {
  const isWin = platform === 'win32';
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const lookupKey = isWin ? key.toUpperCase() : key;
    if (
      CLEAN_EXPLICIT_DATA_DIR_FORWARDED_ENV_KEYS.has(lookupKey) ||
      CLEAN_EXPLICIT_DATA_DIR_FORWARDED_PREFIX_RE.test(lookupKey)
    ) {
      target[isWin ? lookupKey : key] = value;
    }
  }
}

export function buildLeafStackEnv(
  config: LeafUpConfig,
  baseEnv: NodeJS.ProcessEnv,
  opts: { platform?: NodeJS.Platform } = {},
): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  let inherited: NodeJS.ProcessEnv;
  if (config.explicitDataDir) {
    inherited = stripExplicitDataDirEnv(baseEnv, platform);
    const foreignInstanceEnv = hasForeignLeafInstanceEnv(
      baseEnv,
      {
        dataDir: config.dataDir,
        stateDbPath: config.stateDbPath,
        tracesDir: config.tracesDir,
        socketPath: config.socketPath,
      },
      platform,
    );
    if (foreignInstanceEnv) {
      // An ambient auth toggle belongs to the foreign process too. Remove it before handing the
      // isolated environment to the new stack, then force server mode to stay fail-closed when
      // the foreign credentials were stripped. Local loopback mode intentionally falls back to
      // its zero-passphrase behavior after the foreign toggle is removed.
      for (const key of Object.keys(inherited)) {
        if (key.toUpperCase() === 'LEAF_REQUIRE_AUTH') {
          delete inherited[key];
        }
      }
      if (config.mode === 'server') {
        inherited.LEAF_REQUIRE_AUTH = '1';
      }
    } else {
      // The explicit data-dir boundary deliberately strips all ambient LEAF_* credentials first.
      // With no foreign instance markers remaining, explicit server and instance configuration
      // variables in this invocation are intentional operator inputs and are forwarded unchanged.
      restoreCleanExplicitDataDirOperationalEnv(inherited, baseEnv, platform);
    }
  } else {
    inherited = baseEnv;
  }

  const explicitWorktreeBaseDir = resolveExplicitDataDirWorktreeBaseDir(config, baseEnv, platform);

  const settingsPath = config.explicitDataDir
    ? path.join(config.dataDir, 'settings.json')
    : readEnvVar(baseEnv, 'LEAF_SETTINGS_PATH', platform)?.trim() ||
      path.join(config.dataDir, 'settings.json');
  const providerKeysFile = config.explicitDataDir
    ? path.join(config.dataDir, 'provider-keys.json')
    : readEnvVar(baseEnv, 'LEAF_PROVIDER_KEYS_FILE', platform)?.trim() ||
      path.join(config.dataDir, 'provider-keys.json');

  const pinned: Record<string, string> = {
    LEAF_MODE: config.mode,
    LEAF_DATA_DIR: config.dataDir,
    LEAF_STATE_DB: config.stateDbPath,
    LEAF_TRACES_DIR: config.tracesDir,
    LEAF_KERNEL_SOCK: config.socketPath,
    LEAF_GATEWAY_HOST: config.gatewayHost,
    LEAF_GATEWAY_PORT: String(config.gatewayPort),
    LEAF_RUNNER_POOL_SIZE: String(config.runnerCount),
    LEAF_RUNNER_MAX_CONCURRENCY: String(config.runnerMaxConcurrency),
    LEAF_WORKTREE_BASE_DIR: config.explicitDataDir
      ? (explicitWorktreeBaseDir ?? path.join(config.dataDir, 'worktrees'))
      : (readEnvVar(baseEnv, 'LEAF_WORKTREE_BASE_DIR', platform)?.trim() ||
          path.join(config.dataDir, 'worktrees')),
    LEAF_SANDBOX_MODE: config.sandboxMode,
    LEAF_ADMISSION_MODE: config.admissionMode,
    LEAF_TOOL_RETENTION_DAYS: String(config.toolRetentionDays),
    LEAF_RUNNER_POLL_MS: String(config.runnerPollMs),
    LEAF_BUILD_ID: config.buildId,
    LEAF_SETTINGS_PATH: settingsPath,
    LEAF_PROVIDER_KEYS_FILE: providerKeysFile,
    ...(config.explicitDataDir
      ? { LEAF_POLICY_FILE: path.join(config.dataDir, 'policy.json') }
      : {}),
  };

  const base: NodeJS.ProcessEnv = isWin
    ? Object.fromEntries(
        Object.entries(inherited).filter(([k]) => !Object.hasOwn(pinned, k.toUpperCase())),
      )
    : inherited;

  return {
    ...base,
    ...pinned,
  };
}

/**
 * Returns true when the runtime environment lacks OS-level per-UID UDS isolation between
 * workers and the main Kernel IPC endpoint (Windows named pipes, lightweight sandbox mode,
 * or container-isolated Docker deployments) and therefore requires an in-memory IPC token
 * on the main `KernelServer` socket even if the operator did not supply one explicitly.
 */
export function shouldAutoProvisionKernelAuthToken(
  config: Pick<LeafUpConfig, 'sandboxMode' | 'socketPath'>,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32' || isWindowsNamedPipe(config.socketPath)) return true;
  if (config.sandboxMode === 'lightweight') return true;
  if (isContainerIsolatedBoundary(env)) return true;
  return false;
}

// Embedders can authenticate IPC clients without exposing the token in
// leaf.ready JSON, logs, or copies made by spreading the public fields.
export function buildKernelReadyInfo(config: LeafUpConfig, pid: number, authToken: string | null) {
  const info = { pid, socketPath: config.socketPath, stateDbPath: config.stateDbPath, tracesDir: config.tracesDir };
  if (authToken) Object.defineProperty(info, 'authToken', { value: authToken });
  return info;
}

/**
 * Resolves the shared `LEAF_KERNEL_AUTH_TOKEN` for a running Leaf stack.
 * Explicit caller env tokens stay in memory; auto-provisioned ephemeral tokens
 * are persisted strictly (`0600`) under `<dataDir>/run/kernel-ipc.token` by the
 * supervisor/inline launcher (and removed on shutdown) so same-UID sibling CLI
 * processes (`leaf policy`, `leaf ctx`) targeting the same data dir can connect.
 */
export function resolveStackKernelAuthToken(
  config: Pick<LeafUpConfig, 'sandboxMode' | 'socketPath'>,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const explicit = readEnvVar(env, 'LEAF_KERNEL_AUTH_TOKEN', platform)?.trim();
  if (explicit) return explicit;
  if (!shouldAutoProvisionKernelAuthToken(config, env, platform)) return null;
  return crypto.randomBytes(32).toString('hex');
}
