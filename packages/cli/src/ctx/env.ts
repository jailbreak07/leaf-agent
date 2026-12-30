import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { KernelClient, KernelRequest } from './kernel-client.ts';
import {
  isWindowsNamedPipe,
  PROXY_SOCKET_BASENAME_RE,
  resolveIpcEndpoint,
} from '../../../platform/src/ipc-endpoint.ts';
import {
  resolveDefaultLocalDataDir,
  resolveDesktopRuntimeRoot,
} from '../../../platform/src/paths.ts';
import {
  assertRuntimeResource,
  isProductionResourcePath,
  restoreCtxInstanceEnv,
} from '../../../platform/src/test-guard.ts';
import { parseDurationMs } from '../../../platform/src/time-parser.ts';
import { openReadOnlyDb } from '../../../store/src/index.ts';
import { errorMessage } from '../cli-meta.ts';
import {
  CliUsageError,
  assertAllowedFlags,
  clearPendingTopLevelDataDir,
  extractGlobalCtxFlags,
  formatCliFlag,
  getActiveCtxGlobalFlags,
  getBoolFlag,
  getCtxGlobalJson,
  getIntFlag,
  getStringFlag,
  hasJsonFlagInArgs,
  isInLeafCliContext,
  parseCatTarget,
  parseCliArgs,
  parsePositiveLimitFlag,
  parseStrictBoolFlagValue,
  readStdinText,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  resolveCliErrorExitCode,
  runWithCtxGlobalFlags,
  runWithLeafCliContext,
  splitCsv,
  stripLongFlags,
  writeOutput,
  type CtxGlobalFlags,
  type ExtractedGlobalCtxFlags,
  type ParseCliArgsOptions,
  type ParsePositiveLimitOptions,
  type ParsedCatTarget,
  type ParsedCliArgs,
} from './args.ts';

export {
  CliUsageError,
  assertAllowedFlags,
  extractGlobalCtxFlags,
  formatCliFlag,
  getBoolFlag,
  getCtxGlobalJson,
  getIntFlag,
  getStringFlag,
  hasJsonFlagInArgs,
  parseCatTarget,
  parseCliArgs,
  parsePositiveLimitFlag,
  parseStrictBoolFlagValue,
  readStdinText,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  resolveCliErrorExitCode,
  runWithCtxGlobalFlags,
  runWithLeafCliContext,
  splitCsv,
  stripLongFlags,
  writeOutput,
  type CtxGlobalFlags,
  type ExtractedGlobalCtxFlags,
  type ParseCliArgsOptions,
  type ParsePositiveLimitOptions,
  type ParsedCatTarget,
  type ParsedCliArgs,
};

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

const RUNNER_OR_SYSTEM_PROXY_DIR_BASENAME_RE =
  /^(?:leaf-ctx-proxy|leaf-cp|leaf-fwd|leaf-rcp|rcp)-(?:\d+|user|[A-Za-z0-9._-]+)$/;
const REAL_LOCAL_KERNEL_SHORT_DIR_RE = /^leaf-(?:\d+|user)$/;
const FIXED_POSIX_TEMP_ROOTS = [
  '/tmp',
  '/private/tmp',
  '/private/var/folders',
  '/private/var/tmp',
  '/var/tmp',
] as const;
const FIXED_POSIX_SYSTEM_ANCESTORS = new Set<string>([
  '/',
  '/tmp',
  '/var',
  '/var/tmp',
  '/var/folders',
  '/private',
  '/private/tmp',
  '/private/var',
  '/private/var/tmp',
  '/private/var/folders',
]);

function isHostOrRunnerProxyPath(rawProxySock: string, cwd: string): boolean {
  if (isWindowsNamedPipe(rawProxySock)) return false;
  const resolved = path.resolve(cwd, rawProxySock);
  const norm = path.posix.normalize(resolved.replaceAll('\\', '/'));
  const dirBase = path.posix.basename(path.posix.dirname(norm));
  return RUNNER_OR_SYSTEM_PROXY_DIR_BASENAME_RE.test(dirBase) || isProductionResourcePath(resolved, 'socket');
}

function isCtxTestRuntime(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    (typeof env.NODE_TEST_CONTEXT === 'string' && env.NODE_TEST_CONTEXT.trim().length > 0) ||
      (typeof env.VITEST === 'string' && env.VITEST.trim().length > 0 && env.VITEST !== 'false') ||
      (typeof env.VITEST_WORKER_ID === 'string' && env.VITEST_WORKER_ID.trim().length > 0) ||
      env.LEAF_TEST_MODE === '1',
  );
}

function hasForbiddenTempKernelDirSegment(relFromTempRoot: string): boolean {
  const segments = relFromTempRoot.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  const dirSegments = segments.slice(0, -1);
  for (const seg of dirSegments) {
    if (REAL_LOCAL_KERNEL_SHORT_DIR_RE.test(seg) || RUNNER_OR_SYSTEM_PROXY_DIR_BASENAME_RE.test(seg)) {
      return true;
    }
  }
  return false;
}

function isEphemeralTempPath(target: string | null): boolean {
  if (target === null || isWindowsNamedPipe(target)) return false;
  if (isProductionResourcePath(target, 'socket')) return false;

  if (process.platform === 'win32') {
    let canonicalTmp: string;
    try {
      canonicalTmp = fs.realpathSync(os.tmpdir());
    } catch {
      canonicalTmp = path.resolve(os.tmpdir());
    }
    const resolved = path.resolve(target);
    const tail: string[] = [];
    let cur = resolved;
    let canonical = resolved;
    while (true) {
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) return false;
        const real = fs.realpathSync(cur);
        canonical = tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
        break;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) return false;
        tail.push(path.basename(cur));
        cur = parent;
      }
    }
    const tmpPrefixWin = `${canonicalTmp.replace(/[\\/]+$/, '')}${path.sep}`.toLowerCase();
    if (!canonical.toLowerCase().startsWith(tmpPrefixWin)) return false;
    const rel = canonical.slice(tmpPrefixWin.length).replaceAll('\\', '/');
    return !hasForbiddenTempKernelDirSegment(rel);
  }

  // POSIX: ignore untrusted env.TMPDIR and validate strictly against fixed system temp roots.
  // Reject any existing symlink at the socket path or any ancestor below fixed system dirs.
  const resolved = path.posix.resolve(target.replaceAll('\\', '/'));
  const tail: string[] = [];
  let cur = resolved;
  let canonical: string | null = null;
  while (true) {
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink() && !FIXED_POSIX_SYSTEM_ANCESTORS.has(cur)) {
        return false;
      }
      if (canonical === null) {
        const real = fs.realpathSync(cur).replaceAll('\\', '/');
        canonical = tail.length > 0 ? path.posix.resolve(path.posix.join(real, ...tail.reverse())) : path.posix.resolve(real);
      }
      if (FIXED_POSIX_SYSTEM_ANCESTORS.has(cur)) break;
      const parent = path.posix.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    } catch {
      const parent = path.posix.dirname(cur);
      if (parent === cur) return false;
      tail.push(path.posix.basename(cur));
      cur = parent;
    }
  }

  if (!canonical || isProductionResourcePath(canonical, 'socket')) return false;
  const matchedRoot = FIXED_POSIX_TEMP_ROOTS.find((root) => canonical!.startsWith(`${root}/`));
  if (!matchedRoot) return false;
  const relFromRoot = canonical.slice(matchedRoot.length + 1);
  return !hasForbiddenTempKernelDirSegment(relFromRoot);
}

// Runner can create its own leaf-ctx-proxy-<uid> or leaf-cp-<uid> under the
// test instance. A shared /tmp proxy or an inherited TMPDIR cannot establish that binding.
function isTestInstanceProxy(proxySock: string, stateDb: string | undefined, cwd: string): boolean {
  if (!stateDb || !PROXY_SOCKET_BASENAME_RE.test(path.basename(proxySock))) return false;
  const dir = path.dirname(proxySock);
  const dirName = path.basename(dir);
  const instanceDir = path.dirname(dir);
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    (dirName !== `leaf-ctx-proxy-${uid}` && dirName !== `leaf-cp-${uid}`) ||
    FIXED_POSIX_SYSTEM_ANCESTORS.has(instanceDir) ||
    path.dirname(path.resolve(cwd, stateDb)) !== instanceDir ||
    !isEphemeralTempPath(dir)
  ) return false;
  try {
    const socket = fs.lstatSync(proxySock);
    return socket.isSocket() && socket.uid === uid;
  } catch {
    return false;
  }
}

function isLeafEntrypointArgv1(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const base = path.basename(entry).toLowerCase();
  return (
    base === 'leaf' ||
    base === 'leaf.mjs' ||
    base === 'leaf.ts' ||
    base === 'leaf.js' ||
    base === 'leaf-agent' ||
    base === 'leaf-agent.mjs'
  );
}

function hasManagedLeafWorkerEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.LEAF_ISOLATED_INSTANCE === '1' ||
      env.LEAF_CTX_PROXY_SOCK?.trim() ||
      env.LEAF_CTX_PROXY_DIR?.trim() ||
      env.LEAF_CTX_PROXY_TOKEN?.trim() ||
      env.LEAF_BG_PROXY_SOCK?.trim() ||
      env.LEAF_ACTOR_ID?.trim() ||
      env.LEAF_PARENT_ID?.trim() ||
      env.LEAF_PROJECT_ID?.trim() ||
      env.LEAF_TURN_ID?.trim() ||
      env.LEAF_LEASE_EPOCH?.trim() ||
      env.LEAF_SESSION_ID?.trim() ||
      env.LEAF_WORKTREE_ROOT?.trim() ||
      env.LEAF_DELIVERABLES_DIR?.trim() ||
      env.LEAF_CTX_DATA_DIR?.trim() ||
      env.LEAF_CTX_STATE_DB?.trim() ||
      env.LEAF_CTX_KERNEL_SOCK?.trim() ||
      env.LEAF_CTX_TRACES_DIR?.trim(),
  );
}

function hasActiveManagedWorkerTurnBinding(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.LEAF_TURN_ID?.trim() ||
      env.LEAF_LEASE_EPOCH?.trim() ||
      env.LEAF_PARENT_ID?.trim() ||
      env.LEAF_WORKTREE_ROOT?.trim() ||
      env.LEAF_DELIVERABLES_DIR?.trim() ||
      env.LEAF_CTX_DATA_DIR?.trim() ||
      env.LEAF_CTX_STATE_DB?.trim() ||
      env.LEAF_CTX_KERNEL_SOCK?.trim() ||
      env.LEAF_CTX_TRACES_DIR?.trim(),
  );
}

const REMOTE_CAS_CTX_UNAVAILABLE_ERROR =
  'ctx is unavailable on this remote-cas node because no local Leaf control-plane channel is available. ' +
  'Stop retrying ctx and return the result directly in your final response.';

/**
 * A remote-cas CLI child must never reinterpret a stripped routing environment
 * as permission to open the node operator's default local database. The marker
 * is injected for every remote CLI invocation. The managed-turn fallback also
 * covers older callers that still pass turn bindings without a proxy socket.
 */
function isRemoteCasWorkerEnv(env: NodeJS.ProcessEnv): boolean {
  if (env.LEAF_REMOTE_CAS_WORKER?.trim() === '1') return true;
  if (isCtxTestRuntime(env)) return false;
  if (env.LEAF_CTX_PROXY_SOCK?.trim()) return false;
  // Deliverables are the only managed binding that can identify a legacy
  // remote-cas child without the explicit marker. Other turn markers also
  // occur in local `leaf ctx` recovery flows and retain their existing routing
  // diagnostics when no remote marker survived.
  return Boolean(env.LEAF_DELIVERABLES_DIR?.trim());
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

/**
 * Verifies that `stateDbPath` exists and is readable without masking `EACCES`/`EPERM`
 * behind `fs.existsSync(...)` -> "State database not found".
 */
export function assertReadableStateDb(stateDbPath: string): void {
  if (!stateDbPath?.trim()) {
    throw new Error(
      'No local state database is configured for this proxied session (LEAF_DATA_DIR / LEAF_STATE_DB is unset).',
    );
  }
  assertRuntimeResource(stateDbPath, 'db', 'client');
  try {
    fs.accessSync(stateDbPath, fs.constants.R_OK);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(
        `State database not found: ${stateDbPath}. Start Leaf with \`leaf up\` or check LEAF_DATA_DIR / LEAF_STATE_DB.`,
      );
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error(
        `Permission denied (${code}) accessing state database: ${stateDbPath}. Check directory and file read permissions.`,
      );
    }
    const detail = errorMessage(err);
    throw new Error(
      `Failed to access state database at "${stateDbPath}" (${code ? `${code}: ` : ''}${detail}).`,
    );
  }
}

export function canUseReadProxyFallback(ctxEnv: CtxEnv): boolean {
  if (ctxEnv.hasCtxProxy !== undefined) return ctxEnv.hasCtxProxy;
  return Boolean(ctxEnv.rawEnv?.LEAF_CTX_PROXY_SOCK?.trim());
}

export function hasExplicitLocalStateDb(ctxEnv: CtxEnv): boolean {
  if (ctxEnv.explicitDataDir) return true;
  if (ctxEnv.explicitStateDb !== undefined) return ctxEnv.explicitStateDb;
  const env = ctxEnv.rawEnv ?? {};
  return Boolean(
    env.LEAF_DATA_DIR?.trim() ||
      env.LEAF_STATE_DB?.trim() ||
      env.LEAF_CTX_DATA_DIR?.trim() ||
      env.LEAF_CTX_STATE_DB?.trim(),
  );
}

export function isLocalStateDbReadable(stateDbPath: string): boolean {
  if (!stateDbPath?.trim()) return false;
  try {
    // A checkout with a proxy must not probe or open the controller DB.
    assertRuntimeResource(stateDbPath, 'db', 'client');
    fs.accessSync(stateDbPath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function canUseLocalStateDb(ctxEnv: CtxEnv): boolean {
  if (!ctxEnv.stateDbPath?.trim()) return false;
  if (canUseReadProxyFallback(ctxEnv) && !hasExplicitLocalStateDb(ctxEnv)) return false;
  return isLocalStateDbReadable(ctxEnv.stateDbPath);
}

function throwOpenReadOnlyDbError(stateDbPath: string, rawMsg: string): never {
  if (!rawMsg.includes('_PROD_GUARD_BLOCKED')) {
    assertRuntimeResource(stateDbPath, 'db', 'client');
    let accessCode: string | undefined;
    try {
      fs.accessSync(stateDbPath, fs.constants.R_OK);
    } catch (accessErr: unknown) {
      accessCode = (accessErr as NodeJS.ErrnoException | null)?.code;
    }
    if (accessCode === 'EACCES' || accessCode === 'EPERM') {
      throw new Error(
        `Permission denied (${accessCode}) accessing state database: ${stateDbPath}. Check directory and file read permissions.`,
      );
    }
  }
  throw new Error(
    `Failed to open state database at "${stateDbPath}" (${rawMsg}). Start Leaf with \`leaf up\` first, or set LEAF_DATA_DIR / LEAF_STATE_DB.`,
  );
}

/**
 * Strict read-only SQLite handle helper for read commands.
 */
export function withReadOnlyDb<T>(ctxEnv: CtxEnv, fn: (db: DatabaseSync) => T): T {
  if (!ctxEnv.stateDbPath?.trim()) {
    throw new Error(
      'No local state database is configured for this proxied session (LEAF_DATA_DIR / LEAF_STATE_DB is unset).',
    );
  }
  let db: DatabaseSync;
  try {
    db = openReadOnlyDb(ctxEnv.stateDbPath);
  } catch (err: unknown) {
    throwOpenReadOnlyDbError(ctxEnv.stateDbPath, errorMessage(err));
  }
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

interface RpcDeadline {
  at: number;
  error: Error;
}

/**
 * Runs a read query against the local read-only SQLite DB when readable, or falls back
 * transparently to the capability proxy UDS (`LEAF_CTX_PROXY_SOCK`) when `state.db` is
 * unreadable (e.g. cross-UID `EACCES` or remote node `ENOENT`).
 * When no proxy is configured, preserves exact local `EACCES`/`ENOENT` diagnostics.
 */
export async function withReadOnlyDbOrProxy<T>(
  ctxEnv: CtxEnv,
  localFn: (db: DatabaseSync) => T | Promise<T>,
  proxyFn: (client: KernelClient) => Promise<T>,
  deadline?: RpcDeadline,
): Promise<T> {
  const proxyAvailable = canUseReadProxyFallback(ctxEnv);
  if (proxyAvailable && !canUseLocalStateDb(ctxEnv)) {
    return withKernelClient(ctxEnv, proxyFn, deadline);
  }
  let db: DatabaseSync;
  try {
    db = openReadOnlyDb(ctxEnv.stateDbPath);
  } catch (err: unknown) {
    const rawMsg = errorMessage(err);
    if (proxyAvailable && !rawMsg.includes('TEST_PROD_GUARD_BLOCKED')) {
      return withKernelClient(ctxEnv, proxyFn, deadline);
    }
    throwOpenReadOnlyDbError(ctxEnv.stateDbPath, rawMsg);
  }
  try {
    return await localFn(db);
  } finally {
    db.close();
  }
}

export function mapKernelConnectError(ctxEnv: CtxEnv, err: unknown): unknown {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const isProxy = canUseReadProxyFallback(ctxEnv);
  if (code === 'EACCES' || code === 'EPERM') {
    return new Error(
      isProxy
        ? `Permission denied (${code}) connecting to Leaf capability proxy socket "${ctxEnv.socketPath}". Check LEAF_CTX_PROXY_SOCK permissions and verify that you are running as the expected session user.`
        : `Permission denied (${code}) connecting to Leaf socket "${ctxEnv.socketPath}". Verify that you are running as the same OS user as the Leaf service and check socket permissions.`,
      { cause: err },
    );
  }
  if (code !== 'ENOENT' && code !== 'ECONNREFUSED' && code !== 'ENOTSOCK') return err;
  const reason =
    code === 'ENOENT'
      ? 'socket missing'
      : code === 'ENOTSOCK'
        ? 'not a socket'
        : 'connection refused';
  return new Error(
    isProxy
      ? `Cannot reach the Leaf capability proxy at "${ctxEnv.socketPath}" (${reason}). The worker turn lease or remote node session may have ended; check LEAF_CTX_PROXY_SOCK or reconnect the node.`
      : `Cannot reach the Leaf kernel at "${ctxEnv.socketPath}" (${reason}). Start Leaf with \`leaf up\` or check LEAF_DATA_DIR / LEAF_KERNEL_SOCK.`,
    { cause: err },
  );
}

/**
 * Use one socket budget for connection, RPCs and shutdown.
 */
export async function withKernelClient<T>(
  ctxEnv: CtxEnv,
  fn: (client: KernelClient) => Promise<T>,
  deadline?: RpcDeadline,
): Promise<T> {
  let remaining: number | undefined;
  if (deadline) {
    // Larger delays overflow Node timers and would fire almost immediately.
    remaining = Math.min(deadline.at - Date.now(), 2_147_483_647);
    if (remaining <= 0) throw deadline.error;
  }
  const { KernelClient } = await import('./kernel-client.ts');
  const authToken = ctxEnv.hasCtxProxy
    ? null
    : (ctxEnv.rawEnv.LEAF_KERNEL_AUTH_TOKEN?.trim() || null);
  const client = new KernelClient(ctxEnv.socketPath, { timeoutMs: remaining, authToken });
  const callerActorId = ctxEnv.actorId.trim();
  if (callerActorId) {
    const rawRequest: typeof client.request = client.request.bind(client);
    client.request = <R = unknown>(
      payload: Record<string, unknown> & { op: KernelRequest['op'] },
    ): Promise<R> => {
      const existingCaller =
        typeof payload.callerActorId === 'string' ? payload.callerActorId.trim() : '';
      return rawRequest<R>(existingCaller ? payload : { ...payload, callerActorId });
    };
  }
  const controller = deadline ? new AbortController() : undefined;
  const timer = controller && setTimeout(() => controller.abort(), remaining);
  try {
    await client.connect(controller?.signal).catch((err: unknown) => {
      throw mapKernelConnectError(ctxEnv, err);
    });
    if (deadline && Date.now() >= deadline.at) throw deadline.error;
    return await fn(client);
  } catch (err) {
    if (deadline && (controller?.signal.aborted || Date.now() >= deadline.at)) throw deadline.error;
    throw err;
  } finally {
    await client.close().finally(() => clearTimeout(timer));
  }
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

export function hasTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(tableName),
  );
}

export function hasTableSafe(db: DatabaseSync, tableName: string): boolean {
  try {
    return hasTable(db, tableName);
  } catch {
    return false;
  }
}
