import fs from 'node:fs';
import path from 'node:path';
import {
  readEnvVar,
  resolveIpcEndpoint,
} from '../../../platform/src/index.ts';

/**
 * Fail-closed `LEAF_*` allowlist when `--data-dir <dir>` explicitly isolates a Leaf instance.
 *
 * Aligned with Desktop's fail-closed isolation boundary (`apps/desktop/src-tauri/src/instance.rs:63-96`
 * and `local_runtime.rs:1667-1709`): EVERY `LEAF_*` environment variable not listed here is stripped
 * by `stripExplicitDataDirEnv()` so host HMAC/vault/session/auth secrets, host work-file roots,
 * host remote-node tokens, host `agy-homes`/`delegate-homes`/`ephemeral-home` directories, host
 * sockets/proxies, IM credentials (`LEAF_FEISHU_*`, etc.), and any future `LEAF_*` variables
 * fail closed automatically instead of leaking across `--data-dir` boundaries.
 *
 * Non-`LEAF_*` OS/user variables (`PATH`, `HOME`, `OPENAI_API_KEY`, `HTTPS_PROXY`, etc.) are preserved.
 */
export const EXPLICIT_DATA_DIR_ALLOWED_LEAF_ENV_KEYS = [
  // Isolation & runtime binary/bundle discovery (aligned with apps/desktop/src-tauri/src/instance.rs)
  'LEAF_ISOLATED_INSTANCE',
  'LEAF_NODE_BIN',
  'LEAF_NODE_SOURCE',
  'LEAF_RUNTIME_ROOT',
  'LEAF_CONSOLE_DIST_DIR',
  'LEAF_SKILLS_DIR',
  'LEAF_PI_AI_PATH',
  'LEAF_APP_VERSION',
  'LEAF_CTX_USE_SRC',
  // Desktop supervisor / UI flags (aligned with apps/desktop/src-tauri/src/instance.rs & local_runtime.rs)
  'LEAF_DESKTOP_NODE_BIN',
  'LEAF_DESKTOP_RUNTIME_ROOT',
  'LEAF_DESKTOP_SIDECAR_ENTRY',
  'LEAF_DESKTOP_PICK_DIR',
  'LEAF_DESKTOP_IPC_SELFTEST',
  'LEAF_DESKTOP_DISABLE_GPU',
  'LEAF_DESKTOP_SUPPRESS_FATAL_DIALOG',
  'LEAF_DESKTOP_DISABLE_WSS',
  'LEAF_DESKTOP_BUILD_SHA',
  'LEAF_DESKTOP_BUILD_SEQ',
  'LEAF_DESKTOP_BUILT_AT',
  'LEAF_DESKTOP_EXIT_ON_STDIN_EOF',
  // Non-secret execution, provider-mode, sandbox, and auth-requirement toggles
  'LEAF_MODEL_PROVIDER',
  // Managed-host policy and quota limits are instance-scoped and must survive
  // an explicit --data-dir boundary so the isolated gateway keeps its guards.
  'LEAF_MANAGED_RUNTIME',
  'LEAF_MANAGED_DAILY_TOKENS',
  'LEAF_MANAGED_HOURLY_TOKENS',
  'LEAF_TEST_FORCE_DRIVER',
  'LEAF_RUNNER_AUTO_DISPATCH',
  'LEAF_REQUIRE_AUTH',
  'LEAF_SANDBOX_MODE',
  'LEAF_SANDBOX_DENY_READ',
  'LEAF_SANDBOX_ALLOW_NETWORK',
  'LEAF_STRICT_SANDBOX',
  'LEAF_SERVER_STRICT_ISOLATION',
  'LEAF_RUNTIME_STRICT_ISOLATION',
  'LEAF_CONTAINER_ISOLATED',
  'LEAF_CODEX_DISABLE_WORKSPACE_NETWORK',
  'LEAF_GATEWAY_PORT_AUTO',
  'LEAF_SHUTDOWN_ON_STDIN_EOF',
  'LEAF_NO_UPDATE_CHECK',
  'LEAF_DISABLE_UPDATE_CHECK',
  'LEAF_TEST_FAST_SQLITE',
  // CLI probe / login-shell hydration / scan toggles
  'LEAF_SKIP_CLI_AUTH_PROBE',
  'LEAF_SKIP_SHELL_ENV_HYDRATION',
  'LEAF_SKIP_SHELL_ENV_HYDRATE',
  'LEAF_SKIP_LOGIN_SHELL_ENV',
  'LEAF_SKIP_ENV_HYDRATION',
  'LEAF_ENV_HYDRATED',
  'LEAF_SCAN_SKIP_SYSTEM_DIRS',
  // Coding CLI & sandbox binary executable overrides (executable paths only, never state/home dirs)
  'LEAF_CODEX_BIN',
  'LEAF_CLAUDE_BIN',
  'LEAF_AGY_BIN',
  'LEAF_OPENCODE_BIN',
  'LEAF_DEVIN_BIN',
  'LEAF_KIMI_BIN',
  'LEAF_PI_BIN',
  'LEAF_BWRAP_BIN',
  'LEAF_SRT_BIN',
  // Pure boolean/numeric GC & runner loop timing knobs (never directory paths or secrets)
  'LEAF_WORKTREE_GC_ENABLED',
  'LEAF_WORKTREE_GC_LEADER',
  'LEAF_WORKTREE_GC_INTERVAL_MS',
  'LEAF_WORKTREE_GC_INITIAL_DELAY_MS',
  'LEAF_WORKTREE_GC_GRACE_MS',
  'LEAF_WORKTREE_GC_MAX_PRUNE',
  'LEAF_AGY_HOMES_GC_ENABLED',
  'LEAF_AGY_HOMES_GC_LEADER',
  'LEAF_AGY_HOMES_GC_DRY_RUN',
  'LEAF_AGY_HOMES_GC_INTERVAL_MS',
  'LEAF_AGY_HOMES_GC_INITIAL_DELAY_MS',
  'LEAF_SOON_WAKEUP_MS',
  'LEAF_RUNNER_DRAIN_MS',
  'LEAF_RUNNER_ABORT_GRACE_MS',
  'LEAF_RUNNER_FALLBACK_DELAY_MS',
  'LEAF_RUNNER_RESTART_BASE_MS',
  'LEAF_RUNNER_RESTART_MAX_MS',
  'LEAF_RUNNER_RESTART_MAX_ATTEMPTS',
  'LEAF_RUNNER_RESTART_WINDOW_MS',
  'LEAF_RUNNER_CIRCUIT_COOLDOWN_MS',
  'LEAF_RUNNER_CIRCUIT_MAX_COOLDOWN_MS',
  'LEAF_MID_TURN_INJECT_MODE',
  'LEAF_BUILD_ID',
  'LEAF_SHUTDOWN_TIMEOUT_MS',
] as const;

const EXPLICIT_DATA_DIR_ALLOWED_LEAF_ENV_SET = new Set<string>(
  EXPLICIT_DATA_DIR_ALLOWED_LEAF_ENV_KEYS,
);

const FOREIGN_INSTANCE_MARKER_ENV_KEYS = [
  'LEAF_KERNEL_SOCKET',
  'LEAF_CTX_KERNEL_SOCK',
  'LEAF_CTX_STATE_DB',
  'LEAF_CTX_DATA_DIR',
  'LEAF_CTX_TRACES_DIR',
  'LEAF_CTX_PROXY_SOCK',
  'LEAF_CTX_PROXY_DIR',
  'LEAF_CTX_PROXY_TOKEN',
  'LEAF_BG_PROXY_SOCK',
  'LEAF_EXECD_SOCK',
  'LEAF_EXECD_AUTH_TOKEN',
  'LEAF_EXECD_AUTH_TOKEN_FILE',
  'LEAF_KERNEL_AUTH_TOKEN',
  'LEAF_ROOT_TOKEN',
  'LEAF_ROOT_TOKEN_SECRET',
  'LEAF_VAULT_HMAC_SECRET',
  'LEAF_VAULT_HMAC_SECRET_FILE',
  'LEAF_VAULT_ENCRYPTION_KEY',
  'LEAF_NODE_TOKENS_JSON',
  'LEAF_NODE_TOKENS_FILE',
  'LEAF_WORK_FILE_ROOTS',
  'LEAF_WORK_PATH_ALIASES',
  'LEAF_AGY_HOMES_DIR',
  'LEAF_DELEGATE_HOMES_DIR',
  'LEAF_EPHEMERAL_HOME_ROOT',
  'LEAF_DELEGATE_EPHEMERAL_HOME_ROOT',
  'LEAF_ACTOR_ID',
  'LEAF_TURN_ID',
  'LEAF_SESSION_ID',
  'LEAF_GATEWAY_URL',
  'LEAF_GATEWAY_BASE_URL',
] as const;

function normalizeInstancePathForCompare(rawPath: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(rawPath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isStrictDescendantPath(parentPath: string, childPath: string): boolean {
  const rel = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function hasSymlinkComponentWithin(rawPath: string, boundaryPath: string): boolean {
  const boundary = path.resolve(boundaryPath);
  const abs = path.resolve(rawPath);
  const rel = path.relative(boundary, abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  let current = boundary;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      return true;
    }
  }
  return false;
}

function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return missingSegments.length === 0 ? real : path.join(real, ...missingSegments.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return abs;
      }
      try {
        fs.lstatSync(current);
        return abs;
      } catch (lstatErr) {
        const lstatCode = (lstatErr as NodeJS.ErrnoException)?.code;
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          return abs;
        }
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return abs;
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

export function resolveExplicitDataDirWorktreeBaseDir(
  config: { dataDir: string; explicitDataDir: boolean },
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (!config.explicitDataDir) return undefined;
  const raw = readEnvVar(env, 'LEAF_WORKTREE_BASE_DIR', platform)?.trim();
  if (!raw) return undefined;
  const lexicalDataDir = path.resolve(config.dataDir);
  const lexicalBaseDir = path.resolve(raw);
  // A custom base is safe to carry across the explicit instance boundary only when it is
  // rooted below that instance's data directory. Host-global worktree roots are intentionally
  // replaced by the per-instance default below.
  if (!isStrictDescendantPath(lexicalDataDir, lexicalBaseDir)) return undefined;
  // Do not carry a redirect, even when it happens to resolve back inside the data directory.
  // The raw path must be checked before realpath dereferences it.
  if (hasSymlinkComponentWithin(lexicalBaseDir, lexicalDataDir)) return undefined;
  const dataRoot = resolveCanonicalPath(lexicalDataDir);
  const baseRoot = resolveCanonicalPath(lexicalBaseDir);
  return isStrictDescendantPath(dataRoot, baseRoot) ? lexicalBaseDir : undefined;
}

function areEquivalentKernelSocketPaths(
  rawSocket: string,
  target: {
    dataDir: string;
    stateDbPath?: string;
    socketPath?: string;
  },
  platform: NodeJS.Platform,
): boolean {
  const targetSocket =
    target.socketPath?.trim() ||
    resolveIpcEndpoint({
      dataDir: path.dirname(target.stateDbPath ?? path.join(target.dataDir, 'state.db')),
      role: 'kernel',
      platform,
    }).address;
  const explicit = rawSocket.trim();
  if (!explicit) return false;
  if (
    explicit === targetSocket ||
    normalizeInstancePathForCompare(explicit, platform) ===
      normalizeInstancePathForCompare(targetSocket, platform)
  ) {
    return true;
  }
  const resolved = resolveIpcEndpoint({
    explicit,
    dataDir: path.dirname(target.stateDbPath ?? path.join(target.dataDir, 'state.db')),
    role: 'kernel',
    platform,
  }).address;
  return (
    resolved === targetSocket ||
    normalizeInstancePathForCompare(resolved, platform) ===
      normalizeInstancePathForCompare(targetSocket, platform)
  );
}

/**
 * Detects whether `env` carries ambient routing, secret, socket, work-root, or home-dir variables
 * belonging to a foreign/host Leaf instance distinct from `target.dataDir`.
 */
export function hasForeignLeafInstanceEnv(
  env: NodeJS.ProcessEnv,
  target: {
    dataDir: string;
    stateDbPath?: string;
    tracesDir?: string;
    socketPath?: string;
  },
  platform: NodeJS.Platform = process.platform,
): boolean {
  const rawDataDir = readEnvVar(env, 'LEAF_DATA_DIR', platform)?.trim();
  if (
    rawDataDir &&
    normalizeInstancePathForCompare(rawDataDir, platform) !==
      normalizeInstancePathForCompare(target.dataDir, platform)
  ) {
    return true;
  }
  const rawStateDb = readEnvVar(env, 'LEAF_STATE_DB', platform)?.trim();
  if (
    rawStateDb &&
    target.stateDbPath &&
    normalizeInstancePathForCompare(rawStateDb, platform) !==
      normalizeInstancePathForCompare(target.stateDbPath, platform)
  ) {
    return true;
  }
  const rawTracesDir = readEnvVar(env, 'LEAF_TRACES_DIR', platform)?.trim();
  if (
    rawTracesDir &&
    target.tracesDir &&
    normalizeInstancePathForCompare(rawTracesDir, platform) !==
      normalizeInstancePathForCompare(target.tracesDir, platform)
  ) {
    return true;
  }
  const rawSocket = readEnvVar(env, 'LEAF_KERNEL_SOCK', platform)?.trim();
  if (rawSocket && !areEquivalentKernelSocketPaths(rawSocket, target, platform)) return true;
  for (const key of FOREIGN_INSTANCE_MARKER_ENV_KEYS) {
    const value = readEnvVar(env, key, platform)?.trim();
    if (!value) continue;
    // LEAF_KERNEL_SOCKET and LEAF_CTX_KERNEL_SOCK are aliases used by older launchers. Treat
    // either as same-instance routing when it resolves to the target endpoint, just like
    // LEAF_KERNEL_SOCK above. A same-target alias must never trigger foreign-instance stripping.
    if (
      (key === 'LEAF_KERNEL_SOCKET' || key === 'LEAF_CTX_KERNEL_SOCK') &&
      areEquivalentKernelSocketPaths(value, target, platform)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export function stripExplicitDataDirEnv(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const isWin = platform === 'win32';
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (/^leaf_/i.test(key)) {
      const lookupKey = isWin ? key.toUpperCase() : key;
      if (!EXPLICIT_DATA_DIR_ALLOWED_LEAF_ENV_SET.has(lookupKey)) {
        continue;
      }
    }
    next[key] = value;
  }
  return next;
}
