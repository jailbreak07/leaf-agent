import fs from 'node:fs';
import path from 'node:path';
import {
  isWindowsNamedPipe,
  resolveIpcEndpoint,
} from '../../../../platform/src/ipc-endpoint.ts';
import {
  resolveDefaultLocalDataDir,
  resolveDesktopRuntimeRoot,
} from '../../../../platform/src/paths.ts';
import {
  assertRuntimeResource,
  isProductionResourcePath,
  restoreCtxInstanceEnv,
} from '../../../../platform/src/test-guard.ts';
import { parseDurationMs } from '../../../../platform/src/time-parser.ts';
import {
  CliUsageError,
  clearPendingTopLevelDataDir,
  getActiveCtxGlobalFlags,
  isInLeafCliContext,
} from '../args.ts';
import {
  REMOTE_CAS_CTX_UNAVAILABLE_ERROR,
  hasActiveManagedWorkerTurnBinding,
  hasManagedLeafWorkerEnv,
  isCtxTestRuntime,
  isEphemeralTempPath,
  isHostOrRunnerProxyPath,
  isLeafEntrypointArgv1,
  isRemoteCasWorkerEnv,
  isTestInstanceProxy,
} from './routing-guards.ts';

/** Keep relative prefixes specific to durations, never strip a date's sign. */
export function normalizeRelativeTimeArg(raw: string): string {
  const trimmed = raw.trim();
  const match = /^(?:in\s+|\+\s*)(.+)$/i.exec(trimmed);
  if (!match) return trimmed;
  const stripped = match[1]!.replace(/^\+\s*/, '').trim();
  return parseDurationMs(stripped) !== null ? stripped : trimmed;
}

export function canonicalizePathBestEffort(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export interface CtxEnv {
  dataDir?: string;
  /** True when `--data-dir` was explicitly supplied on the CLI. */
  explicitDataDir?: boolean;
  /**
   * True when local `stateDbPath` was explicitly bound via `--data-dir`,
   * `LEAF_DATA_DIR`, or `LEAF_STATE_DB` (including restored `LEAF_CTX_*` vars).
   * False when running under `LEAF_CTX_PROXY_SOCK` without an explicit local DB/dataDir.
   */
  explicitStateDb?: boolean;
  stateDbPath: string;
  tracesDir: string;
  socketPath: string;
  /** True when `socketPath` targets an active `LEAF_CTX_PROXY_SOCK` capability proxy. */
  hasCtxProxy?: boolean;
  actorId: string;
  cwd: string;
  rawEnv: NodeJS.ProcessEnv;
  /** Global `--json` flag parsed prior to the subcommand verb (if set). */
  json?: boolean;
}

export interface LoadCtxEnvOptions {
  readonly dataDir?: string;
  readonly invokedViaLeaf?: boolean;
}

export function loadCtxEnv(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  opts?: LoadCtxEnvOptions,
): CtxEnv {
  if (opts?.dataDir !== undefined || opts?.invokedViaLeaf !== undefined) {
    clearPendingTopLevelDataDir();
  }
  const rawInputEnv = env;
  if (isRemoteCasWorkerEnv(rawInputEnv)) {
    throw new Error(REMOTE_CAS_CTX_UNAVAILABLE_ERROR);
  }
  const storeFlags = getActiveCtxGlobalFlags();
  const rawExplicitDataDir = opts?.dataDir ?? storeFlags?.dataDir;
  if (rawExplicitDataDir !== undefined && rawExplicitDataDir.trim() === '') {
    throw new CliUsageError('Missing value for --data-dir');
  }
  const hasExplicitDataDir = Boolean(rawExplicitDataDir?.trim());
  const resolvedExplicitDataDir = hasExplicitDataDir
    ? path.resolve(cwd, rawExplicitDataDir!.trim())
    : null;

  env = hasExplicitDataDir ? rawInputEnv : restoreCtxInstanceEnv(rawInputEnv);

  const rawProxySock = rawInputEnv.LEAF_CTX_PROXY_SOCK?.trim();
  const rawKernelSock = (env.LEAF_KERNEL_SOCK ?? env.LEAF_KERNEL_SOCKET)?.trim();
  const explicitKernelSock = rawKernelSock
    ? isWindowsNamedPipe(rawKernelSock)
      ? rawKernelSock
      : path.resolve(cwd, rawKernelSock)
    : null;
  const candidateTestKernelSock = resolvedExplicitDataDir
    ? resolveIpcEndpoint({ dataDir: resolvedExplicitDataDir, role: 'kernel', cwd }).address
    : explicitKernelSock;
  // Only a verified temporary test kernel may displace an inherited proxy.
  // In a real worker session the capability proxy always takes precedence.
  if (
    rawProxySock &&
    isCtxTestRuntime(rawInputEnv) &&
    isEphemeralTempPath(candidateTestKernelSock) &&
    isHostOrRunnerProxyPath(rawProxySock, cwd) &&
    !isTestInstanceProxy(rawProxySock, rawInputEnv.LEAF_STATE_DB?.trim(), cwd)
  ) {
    // Background commands also consult rawEnv when selecting their proxy.
    env = { ...env };
    delete env.LEAF_CTX_PROXY_SOCK;
    if (env.LEAF_BG_PROXY_SOCK?.trim() === rawProxySock) delete env.LEAF_BG_PROXY_SOCK;
  }
  const proxySock = env.LEAF_CTX_PROXY_SOCK?.trim();

  if (hasExplicitDataDir) {
    if (proxySock) {
      throw new Error(
        'Cannot use --data-dir inside an active capability-proxied Leaf session (LEAF_CTX_PROXY_SOCK is bound).',
      );
    }
    if (!isCtxTestRuntime(rawInputEnv) && hasActiveManagedWorkerTurnBinding(rawInputEnv)) {
      const boundDir = rawInputEnv.LEAF_DATA_DIR?.trim()
        ? path.resolve(cwd, rawInputEnv.LEAF_DATA_DIR.trim())
        : null;
      if (!boundDir || boundDir !== resolvedExplicitDataDir) {
        throw new Error('Cannot override --data-dir inside an active managed Leaf worker turn.');
      }
    }
    if (
      rawInputEnv.LEAF_ISOLATED_INSTANCE === '1' &&
      rawInputEnv.LEAF_DATA_DIR?.trim() &&
      path.resolve(cwd, rawInputEnv.LEAF_DATA_DIR.trim()) !== resolvedExplicitDataDir
    ) {
      throw new Error('Conflicting Leaf instance routing. Refusing to leave the isolated profile.');
    }
  }

  // An agent shell can filter its parent's environment. Do not let a lost
  // route silently turn an isolated command into a root call on ~/.leaf,
  // while still allowing an external human terminal (no Leaf worker/session markers)
  // running top-level `leaf ctx` / `leaf policy` to resolve the local default data dir.
  const hasDataDir = hasExplicitDataDir || Boolean(env.LEAF_DATA_DIR?.trim());
  const hasSocket = Boolean(proxySock || explicitKernelSock);
  const explicitStateDbRaw = !hasExplicitDataDir ? env.LEAF_STATE_DB?.trim() : undefined;
  const hasExplicitStateDb = Boolean(explicitStateDbRaw);
  const hasUnproxiedManagedWorkerBinding =
    !hasSocket &&
    !isCtxTestRuntime(rawInputEnv) &&
    hasActiveManagedWorkerTurnBinding(rawInputEnv);
  const isFileBackedExplicitStateDb = Boolean(
    explicitStateDbRaw && explicitStateDbRaw !== ':memory:' && !explicitStateDbRaw.startsWith('file:'),
  );
  const desktopRuntimeRoot = resolveDesktopRuntimeRoot();
  const hasAmbientCodexEnv = Boolean(
    env.CODEX_THREAD_ID?.trim() || env.CODEX_SESSION_ID?.trim(),
  );
  const invokedViaLeaf =
    opts?.invokedViaLeaf === true ||
    isInLeafCliContext() ||
    isLeafEntrypointArgv1();
  const allowExternalLeafDefaultDir =
    invokedViaLeaf &&
    !desktopRuntimeRoot &&
    !hasManagedLeafWorkerEnv(rawInputEnv);

  if (
    (rawInputEnv.LEAF_ISOLATED_INSTANCE === '1' && !hasDataDir) ||
    (!hasSocket &&
      !hasDataDir &&
      !hasExplicitStateDb &&
      (Boolean(desktopRuntimeRoot) ||
        (hasAmbientCodexEnv && !allowExternalLeafDefaultDir) ||
        hasUnproxiedManagedWorkerBinding))
  ) {
    throw new Error(
      'Missing Leaf instance routing. Pass --data-dir <dir>, set LEAF_DATA_DIR explicitly, or run ctx from a bound Leaf session.',
    );
  }

  // Under an active capability proxy (`LEAF_CTX_PROXY_SOCK`), NEVER silently fall back
  // to the host user's default `~/.leaf` / `$XDG_DATA_HOME/leaf` directory when neither
  // `LEAF_DATA_DIR` nor `LEAF_STATE_DB` was explicitly provided (e.g. stripped by `bwrap`/Seatbelt).
  const dataDir = resolvedExplicitDataDir
    ? resolvedExplicitDataDir
    : env.LEAF_DATA_DIR?.trim()
      ? path.resolve(cwd, env.LEAF_DATA_DIR.trim())
      : proxySock
        ? isFileBackedExplicitStateDb
          ? path.dirname(path.resolve(cwd, explicitStateDbRaw!))
          : undefined
        : resolveDefaultLocalDataDir({ env });

  if (
    !hasExplicitDataDir &&
    !env.LEAF_DATA_DIR?.trim() &&
    hasAmbientCodexEnv &&
    allowExternalLeafDefaultDir &&
    dataDir &&
    isProductionResourcePath(dataDir, 'data_dir')
  ) {
    throw new Error(
      'Missing Leaf instance routing. Pass --data-dir <dir>, set LEAF_DATA_DIR explicitly, or run ctx from a bound Leaf session.',
    );
  }

  const stateDbPath = hasExplicitDataDir
    ? path.join(dataDir!, 'state.db')
    : explicitStateDbRaw
      ? path.resolve(cwd, explicitStateDbRaw)
      : dataDir
        ? path.join(dataDir, 'state.db')
        : '';

  const dbDir = stateDbPath ? path.dirname(stateDbPath) : '';

  const tracesDir = hasExplicitDataDir
    ? path.join(dbDir, 'traces')
    : env.LEAF_TRACES_DIR
      ? path.resolve(cwd, env.LEAF_TRACES_DIR)
      : dbDir
        ? path.join(dbDir, 'traces')
        : '';

  // An explicit kernel endpoint can be lstat'ed during IPC resolution.
  // Check only the selected route, leaving an unused direct socket alone.
  if (!proxySock && explicitKernelSock) assertRuntimeResource(explicitKernelSock, 'socket', 'client');
  const socketPath = proxySock
    ? resolveIpcEndpoint({ explicit: proxySock, dataDir: dbDir || cwd, role: 'ctx-proxy', cwd }).address
    : resolveIpcEndpoint({ explicit: explicitKernelSock, dataDir: dbDir, role: 'kernel', cwd }).address;

  if (
    !hasExplicitDataDir &&
    env.LEAF_ISOLATED_INSTANCE === '1' &&
    dataDir &&
    (stateDbPath !== path.join(dataDir, 'state.db') ||
      (!proxySock && socketPath !== resolveIpcEndpoint({ dataDir, role: 'kernel', cwd }).address))
  ) {
    throw new Error('Conflicting Leaf instance routing. Refusing to leave the isolated profile.');
  }
  const actorId = env.LEAF_ACTOR_ID?.trim() || 'root';

  return {
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(hasExplicitDataDir ? { explicitDataDir: true } : {}),
    explicitStateDb: hasDataDir || hasExplicitStateDb,
    stateDbPath,
    tracesDir,
    socketPath,
    hasCtxProxy: Boolean(proxySock),
    actorId,
    cwd,
    rawEnv: env,
  };
}

/**
 * True when `ctx` runs inside a bound Leaf actor turn or capability-proxied session,
 * where `ctx issue create` must remain internal (`owner_exposed_at = null`) by default.
 * False for direct host/operator/installer invocations (e.g. `leaf ctx issue create`
 * during cold-start history takeover or manual terminal issue creation).
 */
export function hasBoundLeafActorSession(ctxEnv: CtxEnv): boolean {
  const env = ctxEnv.rawEnv ?? {};
  return Boolean(
    ctxEnv.hasCtxProxy ||
      env.LEAF_ACTOR_ID?.trim() ||
      env.LEAF_TURN_ID?.trim() ||
      env.LEAF_LEASE_EPOCH?.trim() ||
      env.LEAF_SESSION_ID?.trim() ||
      env.LEAF_ROOT_TOKEN?.trim(),
  );
}

export function resolveExecutionLeaseFields(
  ctxEnv: CtxEnv,
): { turnId?: string; leaseEpoch?: number } {
  const envTurnId = ctxEnv.rawEnv.LEAF_TURN_ID?.trim();
  const envLeaseEpochRaw = ctxEnv.rawEnv.LEAF_LEASE_EPOCH?.trim();
  const envLeaseEpoch =
    envLeaseEpochRaw && /^\d+$/.test(envLeaseEpochRaw)
      ? Number.parseInt(envLeaseEpochRaw, 10)
      : undefined;
  if (
    envTurnId &&
    envLeaseEpoch !== undefined &&
    Number.isInteger(envLeaseEpoch) &&
    envLeaseEpoch > 0
  ) {
    return { turnId: envTurnId, leaseEpoch: envLeaseEpoch };
  }
  return {};
}
