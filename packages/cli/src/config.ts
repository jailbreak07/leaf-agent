import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertRuntimeResource,
  buildExcludedSharedDirs,
  isContainerIsolatedBoundary,
  isExplicitStrictSandboxRequested,
  isWindowsNamedPipe,
  readDesktopLanEnabled,
  readDesktopLanPassphrase,
  readEnvVar,
  resolveDefaultLocalDataDir,
  resolveIpcEndpoint,
  safeRealpathOrResolve,
} from '../../platform/src/index.ts';

import {
  UP_VALUE_FLAGS,
  parseLeafMode,
  parseLeafProcessModel,
  type LeafMode,
  type LeafProcessModel,
} from './cli-meta.ts';

export { UP_VALUE_FLAGS, parseLeafMode, parseLeafProcessModel, type LeafMode, type LeafProcessModel };

export type LeafSandboxMode = 'lightweight' | 'strict' | 'local';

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

function resolveExplicitDataDirWorktreeBaseDir(
  config: Pick<LeafUpConfig, 'dataDir' | 'explicitDataDir'>,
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

export interface LeafUpConfig {
  mode: LeafMode;
  processModel: LeafProcessModel;
  dataDir: string;
  explicitDataDir: boolean;
  stateDbPath: string;
  tracesDir: string;
  socketPath: string;
  gatewayHost: string;
  gatewayPort: number;
  explicitGatewayPort: boolean;
  runnerCount: number;
  runnerMaxConcurrency: number;
  explicitRunnerMaxConcurrency?: number;
  // Kept as an optional never field while local-inline.ts still emits the legacy ready payload key.
  // No runtime config or child environment is allowed to carry the retired driver setting.
  worktreeDriver?: never;
  sandboxMode: LeafSandboxMode;
  admissionMode: string;
  toolRetentionDays: number;
  shutdownTimeoutMs: number;
  startupTimeoutMs: number;
  runnerPollMs: number;
  buildId: string;
}

export interface LeafUpOverrides {
  mode?: LeafMode;
  processModel?: LeafProcessModel;
  dataDir?: string;
  stateDbPath?: string;
  tracesDir?: string;
  socketPath?: string;
  gatewayHost?: string;
  gatewayPort?: number;
  runnerCount?: number;
  runnerMaxConcurrency?: number;
  shutdownTimeoutMs?: number;
  startupTimeoutMs?: number;
  runnerPollMs?: number;
  buildId?: string;
  json?: boolean;
}

function parseIntEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`Invalid env ${key}=${JSON.stringify(raw)} (expected integer >= ${min})`);
  }
  return parsed;
}

export function parseLeafSandboxMode(
  raw: string | undefined,
  fallback: LeafSandboxMode,
): LeafSandboxMode {
  if (!raw || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'lightweight' || normalized === 'strict' || normalized === 'local') {
    return normalized;
  }
  throw new Error(
    `Invalid LEAF_SANDBOX_MODE=${JSON.stringify(raw)} (expected lightweight|strict|local)`,
  );
}

/**
 * Twelve-Factor III config loader for `leaf up`.
 * Zero hardcoded host paths: `--mode local` defaults to OS user dir (`~/.leaf` / `%LOCALAPPDATA%\leaf`).
 */
export function loadLeafUpConfig(
  overrides: LeafUpOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
  opts: { platform?: NodeJS.Platform } = {},
): LeafUpConfig {
  const platform = opts.platform ?? process.platform;
  const rawExplicitDataDir = overrides.dataDir?.trim();
  const explicitDataDir = Boolean(rawExplicitDataDir);
  const rawExplicitStateDb = overrides.stateDbPath?.trim();
  const rawExplicitTracesDir = overrides.tracesDir?.trim();
  const rawExplicitSocketPath = overrides.socketPath?.trim();

  let foreignInstanceEnv = false;
  let configEnv: NodeJS.ProcessEnv = env;
  if (rawExplicitDataDir) {
    const explicitResolvedDataDir = path.resolve(rawExplicitDataDir);
    const explicitStateDbPath = rawExplicitStateDb
      ? path.resolve(rawExplicitStateDb)
      : path.join(explicitResolvedDataDir, 'state.db');
    const explicitDbDir = path.dirname(explicitStateDbPath);
    const explicitTracesDir = rawExplicitTracesDir
      ? path.resolve(rawExplicitTracesDir)
      : path.join(explicitDbDir, 'traces');
    const explicitSocketPath = resolveIpcEndpoint({
      explicit: rawExplicitSocketPath || undefined,
      dataDir: explicitDbDir,
      role: 'kernel',
    }).address;
    foreignInstanceEnv = hasForeignLeafInstanceEnv(
      env,
      {
        dataDir: explicitResolvedDataDir,
        stateDbPath: explicitStateDbPath,
        tracesDir: explicitTracesDir,
        socketPath: explicitSocketPath,
      },
      platform,
    );
    if (foreignInstanceEnv) {
      const stripped = stripExplicitDataDirEnv(env, platform);
      for (const key of Object.keys(stripped)) {
        if (key.toUpperCase() === 'LEAF_REQUIRE_AUTH') {
          delete stripped[key];
        }
      }
      configEnv = stripped;
    }
  }

  const mode = overrides.mode ?? parseLeafMode(configEnv.LEAF_MODE, 'local');

  const dataDir = rawExplicitDataDir
    ? path.resolve(rawExplicitDataDir)
    : env.LEAF_DATA_DIR?.trim()
      ? path.resolve(env.LEAF_DATA_DIR.trim())
      : mode === 'local'
        ? resolveDefaultLocalDataDir({ env })
        : path.resolve(process.cwd(), 'data');

  const stateDbPath = rawExplicitStateDb
    ? path.resolve(rawExplicitStateDb)
    : !explicitDataDir && env.LEAF_STATE_DB?.trim()
      ? path.resolve(env.LEAF_STATE_DB.trim())
      : path.join(dataDir, 'state.db');

  const dbDir = path.dirname(stateDbPath);

  const tracesDir = rawExplicitTracesDir
    ? path.resolve(rawExplicitTracesDir)
    : !explicitDataDir && env.LEAF_TRACES_DIR?.trim()
      ? path.resolve(env.LEAF_TRACES_DIR.trim())
      : path.join(dbDir, 'traces');

  const socketPath = resolveIpcEndpoint({
    explicit:
      rawExplicitSocketPath ||
      (explicitDataDir ? undefined : env.LEAF_KERNEL_SOCK?.trim() || undefined),
    dataDir: dbDir,
    role: 'kernel',
  }).address;

  let gatewayHost = overrides.gatewayHost?.trim() || configEnv.LEAF_GATEWAY_HOST?.trim();
  if (!gatewayHost && mode === 'local') {
    const pairing = configEnv.LEAF_DESKTOP_LAN_PAIRING?.trim();
    const enabled = pairing ? /^(1|true|yes)$/i.test(pairing) : readDesktopLanEnabled(dataDir);
    // An explicit auth opt-out must never turn a saved preference into public access.
    const allowAuth = !/^(0|false|no)$/i.test(
      readEnvVar(configEnv, 'LEAF_REQUIRE_AUTH', platform)?.trim() ?? '',
    );
    gatewayHost =
      enabled &&
      allowAuth &&
      (configEnv.LEAF_AUTH_PASSPHRASE?.trim() || readDesktopLanPassphrase(dataDir))
        ? '0.0.0.0'
        : '127.0.0.1';
  }
  const defaultRunners = mode === 'local' ? 1 : 3;
  // `leaf up --mode server` does not spawn `leaf-execd`. Only default to `lightweight` when an
  // effective `LEAF_EXECD_SOCK` or explicit container boundary (`LEAF_CONTAINER_ISOLATED=1`) is
  // present; otherwise degrade bare-host server mode to `local` so `ctx delegate` works out of the
  // box (while preserving explicit `LEAF_SANDBOX_MODE` / strict isolation env overrides).
  const effectiveExecdSock = explicitDataDir
    ? undefined
    : readEnvVar(env, 'LEAF_EXECD_SOCK', platform)?.trim() || undefined;
  const hasSandboxBoundary = Boolean(effectiveExecdSock) || isContainerIsolatedBoundary(configEnv);
  const defaultSandboxMode: LeafSandboxMode =
    mode === 'local'
      ? 'local'
      : isExplicitStrictSandboxRequested(configEnv)
        ? 'strict'
        : hasSandboxBoundary
          ? 'lightweight'
          : 'local';
  const defaultAdmissionMode =
    mode === 'server' && platform === 'linux' && Boolean(effectiveExecdSock)
      ? 'linux-psi-cgroup'
      : 'local-concurrency';

  const runnerCount =
    overrides.runnerCount ??
    parseIntEnv(configEnv, 'LEAF_RUNNER_POOL_SIZE', defaultRunners, 0);
  const explicitRunnerMaxConcurrency =
    overrides.runnerMaxConcurrency !== undefined
      ? Math.max(1, Math.min(64, Math.floor(overrides.runnerMaxConcurrency)))
      : undefined;
  const runnerMaxConcurrency =
    explicitRunnerMaxConcurrency ??
    Math.min(64, parseIntEnv(configEnv, 'LEAF_RUNNER_MAX_CONCURRENCY', 8, 1));

  const defaultProcessModel: LeafProcessModel =
    mode === 'local' && runnerCount <= 1 ? 'inline' : 'multi';
  const processModel =
    overrides.processModel ??
    parseLeafProcessModel(configEnv.LEAF_PROCESS_MODEL, defaultProcessModel);

  const explicitGatewayPort =
    overrides.gatewayPort !== undefined ||
    (configEnv.LEAF_GATEWAY_PORT !== undefined && configEnv.LEAF_GATEWAY_PORT.trim() !== '');

  return {
    mode,
    processModel,
    dataDir,
    explicitDataDir,
    stateDbPath,
    tracesDir,
    socketPath,
    gatewayHost: gatewayHost || '0.0.0.0',
    gatewayPort:
      overrides.gatewayPort ?? parseIntEnv(configEnv, 'LEAF_GATEWAY_PORT', 3140, 0),
    explicitGatewayPort,
    runnerCount,
    runnerMaxConcurrency,
    ...(explicitRunnerMaxConcurrency !== undefined ? { explicitRunnerMaxConcurrency } : {}),
    sandboxMode: parseLeafSandboxMode(configEnv.LEAF_SANDBOX_MODE, defaultSandboxMode),
    admissionMode: configEnv.LEAF_ADMISSION_MODE?.trim() || defaultAdmissionMode,
    toolRetentionDays: parseIntEnv(configEnv, 'LEAF_TOOL_RETENTION_DAYS', 14, 0),
    shutdownTimeoutMs:
      overrides.shutdownTimeoutMs ??
      parseIntEnv(configEnv, 'LEAF_SHUTDOWN_TIMEOUT_MS', 5000, 100),
    startupTimeoutMs:
      overrides.startupTimeoutMs ??
      parseIntEnv(configEnv, 'LEAF_STARTUP_TIMEOUT_MS', 15000, 500),
    runnerPollMs:
      overrides.runnerPollMs ?? parseIntEnv(configEnv, 'LEAF_RUNNER_POLL_MS', 50, 5),
    buildId: overrides.buildId ?? configEnv.LEAF_BUILD_ID?.trim() ?? 'leaf-agent',
  };
}

function ensurePrivateSqliteFile(file: string, create: boolean): void {
  // Closing another descriptor for an already open database can drop this
  // process's SQLite locks if a second startup is attempted.
  const current = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!current && !create) return;
  if (current?.isFile() && current.nlink === 1 && current.uid === process.geteuid!() &&
      (current.mode & 0o777) === 0o600) return;
  const { O_RDONLY, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd: number;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (create ? O_CREAT : 0), 0o600);
  } catch (err) {
    if (!create && (err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid!()) {
      throw new Error(`Expected a private SQLite file owned by the current user: ${file}`);
    }
    if ((stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
}

/** Run under the startup lock after creating the directories, before opening SQLite. */
export function ensureLeafDataPermissions(
  { dataDir, stateDbPath }: Pick<LeafUpConfig, 'dataDir' | 'stateDbPath'>,
): void {
  if (process.platform === 'win32') return;
  assertRuntimeResource(dataDir, 'data_dir', 'server');
  assertRuntimeResource(stateDbPath, 'db', 'server');
  const realDir = fs.realpathSync(dataDir);
  // Socket binding protects the ambient LEAF_DATA_DIR too. Here it is the very
  // directory we must secure, so retain only the system, home and temp exclusions.
  const shared = buildExcludedSharedDirs({}, realDir);
  if (!shared.has(path.resolve(dataDir)) && !shared.has(realDir)) {
    const fd = fs.openSync(realDir, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (stat.uid !== process.geteuid!()) {
        throw new Error(`Leaf data directory is owned by another user: ${dataDir}`);
      }
      if ((stat.mode & 0o777) !== 0o700) fs.fchmodSync(fd, 0o700);
    } finally {
      fs.closeSync(fd);
    }
  }

  const imStateDbPath = path.join(path.dirname(stateDbPath), 'gateway-im-state.db');
  assertRuntimeResource(imStateDbPath, 'db', 'server');
  // SQLite derives new WAL/SHM modes from the main file. Create it privately
  // without truncating existing data, and repair sidecars left by earlier runs.
  for (const db of [stateDbPath, imStateDbPath]) {
    ensurePrivateSqliteFile(db, true);
    ensurePrivateSqliteFile(`${db}-wal`, false);
    ensurePrivateSqliteFile(`${db}-shm`, false);
  }
}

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
 * Resolves the shared in-memory `LEAF_KERNEL_AUTH_TOKEN` for a running Leaf stack.
 * Never persists the token to disk (same-UID sandboxed/container workers could otherwise read it).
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
