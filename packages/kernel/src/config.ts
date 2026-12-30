import path from 'node:path';
import { assertRuntimeResource, resolveIpcEndpoint } from '../../platform/src/index.ts';
import {
  DEFAULT_WAL_IDLE_TICKS_FOR_TRUNCATE,
  DEFAULT_WAL_TRUNCATE_THRESHOLD_BYTES,
  DEFAULT_WAL_TRUNCATE_THRESHOLD_FRAMES,
} from './store/wal-checkpointer.ts';

export const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 900_000;

export interface KernelConfig {
  stateDbPath: string;
  tracesDir: string;
  socketPath: string;
  socketMode: number;
  authToken: string | null;
  toolRetentionDays: number;
  groupCommitMs: number;
  groupCommitMaxBatch: number;
  busyTimeoutMs: number;
  walAutoCheckpoint: number;
  walCheckpointIntervalMs: number;
  walTruncateThresholdBytes?: number;
  walTruncateThresholdFrames?: number;
  walIdleTicksForTruncate?: number;
  sqliteCacheSizeKb: number;
  idleSweepIntervalMs: number;
  casGcIntervalMs: number;
  commandWorktreeRoot: string | null;
  execdSockPath?: string | null;
  rootTokenSecret: string | null;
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

export function parseKernelSocketMode(raw: string | number | undefined): number {
  const fallback = 0o660;
  if (raw === undefined) return fallback;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > 0o777) {
      throw new Error(`Invalid LEAF_KERNEL_SOCK_MODE=${raw} (expected octal 0000..0777)`);
    }
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (!/^0?[0-7]{3}$/.test(trimmed)) {
    throw new Error(`Invalid LEAF_KERNEL_SOCK_MODE=${JSON.stringify(raw)} (expected octal e.g. 0660)`);
  }
  return Number.parseInt(trimmed, 8);
}

export function loadKernelConfig(
  overrides: Partial<KernelConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): KernelConfig {
  const dataDir = env.LEAF_DATA_DIR
    ? path.resolve(env.LEAF_DATA_DIR)
    : path.resolve(process.cwd(), 'data');

  const stateDbPath = overrides.stateDbPath
    ?? (env.LEAF_STATE_DB ? path.resolve(env.LEAF_STATE_DB) : path.join(dataDir, 'state.db'));

  const dbDir = path.dirname(stateDbPath);

  const tracesDir = overrides.tracesDir
    ?? (env.LEAF_TRACES_DIR ? path.resolve(env.LEAF_TRACES_DIR) : path.join(dbDir, 'traces'));

  // Endpoint resolution itself may lstat an explicit Unix socket.
  const explicit = overrides.socketPath ?? env.LEAF_KERNEL_SOCK;
  if (explicit) assertRuntimeResource(explicit, 'socket', 'server');
  const socketPath = resolveIpcEndpoint({
    explicit,
    dataDir: dbDir,
    role: 'kernel',
    tmpDir: env.TMPDIR,
  }).address;

  return {
    stateDbPath,
    tracesDir,
    socketPath,
    socketMode: parseKernelSocketMode(
      overrides.socketMode ?? env.LEAF_KERNEL_SOCK_MODE ?? env.LEAF_KERNEL_SOCKET_MODE,
    ),
    authToken: overrides.authToken !== undefined
      ? (overrides.authToken?.trim() || null)
      : (env.LEAF_KERNEL_AUTH_TOKEN?.trim() || null),
    toolRetentionDays: overrides.toolRetentionDays
      ?? parseIntEnv(env, 'LEAF_TOOL_RETENTION_DAYS', 14, 0),
    groupCommitMs: overrides.groupCommitMs
      ?? parseIntEnv(env, 'LEAF_GROUP_COMMIT_MS', 2, 0),
    groupCommitMaxBatch: overrides.groupCommitMaxBatch
      ?? parseIntEnv(env, 'LEAF_GROUP_COMMIT_MAX_BATCH', 32, 1),
    busyTimeoutMs: overrides.busyTimeoutMs
      ?? parseIntEnv(env, 'LEAF_SQLITE_BUSY_TIMEOUT_MS', 5000, 0),
    walAutoCheckpoint: overrides.walAutoCheckpoint
      ?? parseIntEnv(env, 'LEAF_WAL_AUTOCHECKPOINT', 0, 0),
    walCheckpointIntervalMs: overrides.walCheckpointIntervalMs
      ?? parseIntEnv(env, 'LEAF_WAL_CHECKPOINT_INTERVAL_MS', 1000, 0),
    walTruncateThresholdBytes: overrides.walTruncateThresholdBytes
      ?? parseIntEnv(env, 'LEAF_WAL_TRUNCATE_BYTES', DEFAULT_WAL_TRUNCATE_THRESHOLD_BYTES, 0),
    walTruncateThresholdFrames: overrides.walTruncateThresholdFrames
      ?? parseIntEnv(env, 'LEAF_WAL_TRUNCATE_FRAMES', DEFAULT_WAL_TRUNCATE_THRESHOLD_FRAMES, 0),
    walIdleTicksForTruncate: overrides.walIdleTicksForTruncate
      ?? parseIntEnv(env, 'LEAF_WAL_IDLE_TICKS', DEFAULT_WAL_IDLE_TICKS_FOR_TRUNCATE, 0),
    sqliteCacheSizeKb: overrides.sqliteCacheSizeKb
      ?? parseIntEnv(env, 'LEAF_SQLITE_CACHE_KB', 65536, 1024),
    idleSweepIntervalMs: overrides.idleSweepIntervalMs
      ?? parseIntEnv(env, 'LEAF_IDLE_SWEEP_INTERVAL_MS', DEFAULT_IDLE_SWEEP_INTERVAL_MS, 0),
    casGcIntervalMs: overrides.casGcIntervalMs
      ?? parseIntEnv(env, 'LEAF_CAS_GC_INTERVAL_MS', 21_600_000, 0),
    commandWorktreeRoot: overrides.commandWorktreeRoot !== undefined
      ? overrides.commandWorktreeRoot
      : (env.LEAF_COMMAND_WORKTREE_ROOT ? path.resolve(env.LEAF_COMMAND_WORKTREE_ROOT) : null),
    execdSockPath: overrides.execdSockPath !== undefined
      ? overrides.execdSockPath
      : (env.LEAF_EXECD_SOCK?.trim() || null),
    rootTokenSecret: overrides.rootTokenSecret !== undefined
      ? overrides.rootTokenSecret
      : (env.LEAF_ROOT_TOKEN_SECRET?.trim() || null),
  };
}
