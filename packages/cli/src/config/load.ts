import fs from 'node:fs';
import path from 'node:path';
import {
  assertRuntimeResource,
  buildExcludedSharedDirs,
  isContainerIsolatedBoundary,
  isExplicitStrictSandboxRequested,
  readDesktopLanEnabled,
  readDesktopLanPassphrase,
  readEnvVar,
  resolveDefaultLocalDataDir,
  resolveIpcEndpoint,
} from '../../../platform/src/index.ts';
import {
  parseLeafMode,
  parseLeafProcessModel,
  type LeafMode,
  type LeafProcessModel,
} from '../cli-meta.ts';
import { hasForeignLeafInstanceEnv, stripExplicitDataDirEnv } from './isolation-env.ts';

export type LeafSandboxMode = 'lightweight' | 'strict' | 'local';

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
