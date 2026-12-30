// Local lifecycle CLI verbs (`leaf status`, `leaf stop`, `leaf uninstall`) and runtime metadata helpers.
// - Tracks local runtime state at `<dataDir>/run/local-inline.json` (and reads desktop PID/port fallback).
// - Fail-closed PID verification before signaling in `leaf stop`.
// - Safe default `--dry-run` preview in `leaf uninstall` covering dataDir, cross-repo `.leaf-worktrees`,
//   `leaf/*` branches, `refs/leaf/archive/*` soft archives, and current-user temp directories.

import {
  cliErrorWriter,
  DATA_DIR_HELP,
  errorMessage,
  parseStrictCliArgs,
  parseStrictUint,
  stripUtf8Bom,
} from './cli-output.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  formatGatewayConnectUrl,
  isProcessAlive,
  isStaleLauncherControlDir,
  normalizeGatewayConnectUrl,
  OAR_LAUNCHER_CTRL_DIR_PREFIX,
  readProcessIdentity,
  verifyProcessIdentity,
  isTestRuntime,
  isWindowsNamedPipe,
  probeUnixSocket,
  rmWithRetry,
  resolveDefaultLocalDataDir,
  resolveIpcEndpoint,
  tempWorktreeRoots,
  withFileLock,
  withOrderedFileLocks,
  type LocalRuntimeRunnersState,
} from '../../platform/src/index.ts';
import { parseLeafMode } from './config.ts';
import { requestLocalShutdown } from './local-shutdown.ts';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  inspectProcessCmdline,
  isLeafDesktopCommandLine,
  isLeafRuntimeCommandLine,
  ownerAlive,
  probeGatewayHealthzDetails,
  probeKernelSocket,
  readLocalInlineRuntimeState,
  reapOrphans,
  removeLocalInlineRuntimeState,
  resolveLocalInlineRuntimeStatePath,
  sharedTempInUse,
  tempLock,
  verifyLeafDesktopProcess,
  verifyLeafRuntimeProcess,
  waitForPidExit,
  withLocalRuntimeStartup,
  writeLocalInlineRuntimeState,
  type InspectProcessCmdlineExecFile,
  type LocalInlineRuntimeState,
} from './local-runtime-state.ts';
import {
  buildForbiddenContainerDirs,
  inspectWorktreeChanges,
  isManagedWorktreeBranch,
  isSafeWorktreeContainerDir,
  listRepoManagedBranches,
  runCleanGit,
  safeRealpathOrResolve,
  scanLocalWorktreeLandscape,
  WORKTREE_ARCHIVE_REF_PREFIX,
  type ArchiveRefInfo,
  type LocalWorktreeLandscape,
  type ManagedBranchInfo,
  type ScannedWorktreeEntry,
} from './local-worktree-gc.ts';

export {
  inspectProcessCmdline,
  isLeafDesktopCommandLine,
  isLeafRuntimeCommandLine,
  readLocalInlineRuntimeState,
  removeLocalInlineRuntimeState,
  resolveLocalInlineRuntimeStatePath,
  verifyLeafDesktopProcess,
  verifyLeafRuntimeProcess,
  withLocalRuntimeStartup,
  writeLocalInlineRuntimeState,
  type InspectProcessCmdlineExecFile,
  type LocalInlineRuntimeState,
};

const DESKTOP_RUNTIME_PID_FILENAME = 'desktop-local-runtime.pid';
const DESKTOP_PORT_FILENAME = 'desktop-port';
const DEFAULT_STOP_TIMEOUT_MS = 6_000;
const FORCE_KILL_WAIT_MS = 2_000;

export interface LocalLifecycleCliIo {
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
}

export interface LeafStatusReport {
  readonly running: boolean;
  readonly state: 'running' | 'degraded' | 'stopped';
  readonly degraded: boolean;
  readonly pid: number | null;
  readonly mode: 'local' | 'server' | 'unknown';
  readonly processModel: 'inline' | 'multi' | 'unknown';
  readonly startedAt: number | null;
  readonly gatewayUrl: string | null;
  readonly port: number | null;
  readonly gatewayHealthy: boolean;
  readonly kernelReachable: boolean;
  readonly activeRunners: number | null;
  readonly configuredRunners: number | null;
  readonly runnerCircuitOpen: boolean;
  readonly runners: LocalRuntimeRunnersState | null;
  readonly worktreeGcMounted: boolean | null;
  readonly staleRuntimeFile: boolean;
  readonly dataDir: string;
  readonly dataDirExists: boolean;
  readonly stateDbPath: string;
  readonly stateDbExists: boolean;
  readonly stateDbBytes: number;
  readonly socketPath: string;
  readonly worktrees: {
    readonly knownRepos: string[];
    readonly containerDirs: string[];
    readonly activeCount: number;
    readonly residualCount: number;
    readonly residualCleanCount: number;
    readonly residualUnmergedCount: number;
    readonly residualDanglingCount: number;
    readonly managedBranchCount: number;
    readonly mergedBranchCount: number;
    readonly unmergedBranchCount: number;
    readonly archiveRefCount: number;
    readonly expiredArchiveRefCount: number;
    readonly items: ScannedWorktreeEntry[];
  };
}

export interface LeafStopResult {
  readonly ok: boolean;
  readonly stopped: boolean;
  readonly alreadyStopped: boolean;
  readonly forced: boolean;
  readonly pid: number | null;
  readonly desktopPid?: number | null;
  readonly dataDir: string;
  readonly cleanedStaleState: boolean;
  readonly elapsedMs: number;
  readonly error?: string;
}

export interface UninstallWorktreeItem {
  readonly path: string;
  readonly containerDir: string;
  readonly sourceRepo: string | null;
  readonly branch: string | null;
  readonly status: ScannedWorktreeEntry['status'];
  readonly archiveEligible?: boolean;
  readonly archiveRef?: string;
  readonly action: 'remove' | 'skip_unmerged' | 'skip_dirty' | 'skip_unverified';
}

export interface UninstallBranchItem {
  readonly repo: string;
  readonly branch: string;
  readonly merged: boolean;
  readonly checkedOut: boolean;
  readonly action: 'delete' | 'skip_unmerged' | 'skip_checked_out';
}

export interface UninstallArchiveItem {
  readonly repo: string;
  readonly ref: string;
  readonly sha: string;
  readonly action: 'delete';
}

export interface LeafUninstallReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly keepData: boolean;
  readonly runningInstance: {
    readonly running: boolean;
    readonly pid: number | null;
    readonly gatewayUrl: string | null;
    readonly stopped: boolean;
  };
  readonly dataDir: {
    readonly path: string;
    readonly exists: boolean;
    readonly bytes: number;
    readonly action: 'remove' | 'keep' | 'missing' | 'refused_unsafe';
    readonly removed: boolean;
  };
  readonly reportWorkspace: {
    readonly path: string;
    readonly action: 'remove' | 'keep';
    readonly removed: boolean;
  } | null;
  readonly knownRepos: string[];
  readonly worktrees: UninstallWorktreeItem[];
  readonly emptyContainers: string[];
  readonly branches: UninstallBranchItem[];
  readonly archiveRefs: UninstallArchiveItem[];
  readonly tempDirs: Array<{ readonly path: string; readonly action: 'remove'; readonly removed: boolean }>;
  readonly removed: {
    readonly worktrees: string[];
    readonly containers: string[];
    readonly branches: string[];
    readonly archiveRefs: string[];
    readonly tempDirs: string[];
    readonly reportWorkspace: boolean;
    readonly dataDir: boolean;
  };
  readonly skipped: Array<{ readonly target: string; readonly reason: string }>;
  readonly errors: Array<{ readonly target: string; readonly error: string }>;
}

export interface DesktopFallbackRuntime {
  readonly pid: number | null;
  readonly desktopPid: number | null;
  readonly port: number | null;
  readonly dataDir: string | null;
  readonly entryScript: string | null;
}

function isValidPidValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 1 && value <= 0x7fffffff;
}

function normalizeComparePath(targetPath: string, platform: NodeJS.Platform): string {
  const looksWinPath =
    platform === 'win32' &&
    (/^[A-Za-z]:(?:[\\/]|$)/.test(targetPath) || targetPath.startsWith('\\\\'));
  if (looksWinPath && process.platform !== 'win32') {
    const resolvedWin = path.win32.resolve(targetPath.replaceAll('/', '\\'));
    const rootWin = path.win32.parse(resolvedWin).root;
    const trimmedWin =
      resolvedWin.length > rootWin.length ? resolvedWin.replace(/\\+$/, '') : resolvedWin;
    return trimmedWin.toLowerCase();
  }
  const real = safeRealpathOrResolve(targetPath);
  const parsed = path.parse(real);
  const trimmed = real.length > parsed.root.length ? real.replace(/[\\/]+$/, '') : real;
  return platform === 'win32' ? trimmed.replaceAll('/', '\\').toLowerCase() : trimmed;
}

function sameDataDirPath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return normalizeComparePath(a, platform) === normalizeComparePath(b, platform);
}

export function isSameOrChildPath(
  candidatePath: string,
  parentDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normCandidate = normalizeComparePath(candidatePath, platform);
  const normParent = normalizeComparePath(parentDir, platform);
  if (normCandidate === normParent) return true;
  const sep = platform === 'win32' ? '\\' : path.posix.sep;
  const prefix = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`;
  return normCandidate.startsWith(prefix);
}

function canArchiveDirtyWorktree(
  wt: ScannedWorktreeEntry,
  dataDir: string,
  platform: NodeJS.Platform,
): boolean {
  if (wt.status !== 'residual_unmerged' || !wt.hasDirtyChanges || wt.inspectionError) return false;
  if (!wt.sourceRepo || !isManagedWorktreeBranch(wt.branch)) return false;
  // The recovery ref must survive deletion of the data directory. Reject a
  // redirected worktrees root even when both paths resolve to the same alias.
  const root = path.join(dataDir, 'worktrees');
  try {
    return fs.lstatSync(root).isDirectory() &&
      sameDataDirPath(path.dirname(wt.path), root, platform) &&
      !isSameOrChildPath(wt.sourceRepo, dataDir, platform);
  } catch {
    return false;
  }
}

function resolveDesktopRuntimePidPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'run', DESKTOP_RUNTIME_PID_FILENAME);
}

export function readDesktopFallbackRuntime(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): DesktopFallbackRuntime {
  let pid: number | null = null;
  let desktopPid: number | null = null;
  let port: number | null = null;
  let recordDataDir: string | null = null;
  let entryScript: string | null = null;

  const pidPath = resolveDesktopRuntimePidPath(dataDir);
  try {
    const st = fs.lstatSync(pidPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      const parsed = JSON.parse(stripUtf8Bom(fs.readFileSync(pidPath, 'utf8'))) as {
        runtimePid?: unknown;
        desktopPid?: unknown;
        dataDir?: unknown;
        entryScript?: unknown;
      };
      const recordedDir = typeof parsed.dataDir === 'string' && parsed.dataDir.trim() ? parsed.dataDir.trim() : null;
      // Ignore PID files copied from a different data directory so cleaning a backup
      // never signals the live Desktop instance owning the original directory.
      if (!recordedDir || sameDataDirPath(recordedDir, dataDir, platform)) {
        if (isValidPidValue(parsed.runtimePid)) pid = parsed.runtimePid;
        if (isValidPidValue(parsed.desktopPid)) desktopPid = parsed.desktopPid;
        recordDataDir = recordedDir;
        if (typeof parsed.entryScript === 'string' && parsed.entryScript.trim()) {
          entryScript = parsed.entryScript.trim();
        }
      }
    }
  } catch {
    // ignore
  }

  const portPath = path.join(path.resolve(dataDir), DESKTOP_PORT_FILENAME);
  try {
    const st = fs.lstatSync(portPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      const parsedPort = Number.parseInt(fs.readFileSync(portPath, 'utf8').trim(), 10);
      if (Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535) {
        port = parsedPort;
      }
    }
  } catch {
    // ignore
  }

  return { pid, desktopPid, port, dataDir: recordDataDir, entryScript };
}

function removeDesktopRuntimePidFile(
  dataDir: string,
  expected?: { desktopPid?: number | null; runtimePid?: number | null },
): boolean {
  const pidPath = resolveDesktopRuntimePidPath(dataDir);
  try {
    const st = fs.lstatSync(pidPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (expected) {
      const current = JSON.parse(stripUtf8Bom(fs.readFileSync(pidPath, 'utf8'))) as {
        desktopPid?: unknown;
        runtimePid?: unknown;
      };
      if (expected.desktopPid != null && current.desktopPid !== expected.desktopPid) return false;
      if (expected.runtimePid != null && current.runtimePid !== expected.runtimePid) return false;
    }
    fs.unlinkSync(pidPath);
    return true;
  } catch {
    return false;
  }
}

type DesktopSupervisorState =
  | { readonly kind: 'none' }
  | { readonly kind: 'stale'; readonly desktopPid: number; readonly reason: string }
  | { readonly kind: 'verified'; readonly desktopPid: number; readonly cmdline: string }
  | { readonly kind: 'unverified'; readonly desktopPid: number; readonly cmdline: string | null; readonly reason: string };

async function inspectDesktopSupervisor(opts: {
  readonly desktopFallback: DesktopFallbackRuntime;
  readonly runtimeState: LocalInlineRuntimeState | null;
  readonly candidatePid: number | null;
  readonly platform: NodeJS.Platform;
  readonly inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
}): Promise<DesktopSupervisorState> {
  const { desktopFallback, runtimeState, candidatePid, platform, inspectCmdline } = opts;
  const desktopPid = desktopFallback.desktopPid;
  if (desktopPid === null) return { kind: 'none' };
  if (desktopPid !== process.pid && !isProcessAlive(desktopPid)) {
    return { kind: 'stale', desktopPid, reason: 'desktop process exited' };
  }

  const runtimeIdentity =
    candidatePid !== null && isProcessAlive(candidatePid) ? readProcessIdentity(candidatePid) : null;
  const isParentOfCandidate = runtimeIdentity?.ppid === desktopPid;
  const runtimeOwnedElsewhere = Boolean(
    runtimeState &&
      ownerAlive(runtimeState) &&
      desktopFallback.pid !== null &&
      runtimeState.pid !== desktopFallback.pid &&
      !isParentOfCandidate,
  );

  const verification = await verifyLeafDesktopProcess(desktopPid, { platform, inspectCmdline });
  if (verification.verified) {
    return { kind: 'verified', desktopPid, cmdline: verification.cmdline ?? '' };
  }
  if (isParentOfCandidate) {
    return {
      kind: 'unverified',
      desktopPid,
      cmdline: verification.cmdline,
      reason: verification.reason ?? 'unverified supervising desktop process',
    };
  }
  if (runtimeOwnedElsewhere || verification.cmdline !== null) {
    return {
      kind: 'stale',
      desktopPid,
      reason: verification.reason ?? 'recycled desktop PID',
    };
  }
  return {
    kind: 'unverified',
    desktopPid,
    cmdline: null,
    reason: verification.reason ?? 'Unable to verify desktop PID command line safely',
  };
}

export function resolveLifecycleDataDir(explicitDataDir: string | undefined, env: NodeJS.ProcessEnv): string {
  if (explicitDataDir !== undefined) {
    const trimmed = explicitDataDir.trim();
    if (!trimmed) {
      throw new Error('--data-dir requires a non-empty directory path');
    }
    return path.resolve(trimmed);
  }
  if (env.LEAF_DATA_DIR && env.LEAF_DATA_DIR.trim()) return path.resolve(env.LEAF_DATA_DIR.trim());
  if (parseLeafMode(env.LEAF_MODE, 'local') === 'server') {
    return path.resolve(process.cwd(), 'data');
  }
  return resolveDefaultLocalDataDir({ env });
}

function resolveLifecycleTargets(
  explicitDataDir: string | undefined,
  env: NodeJS.ProcessEnv,
): {
  hasExplicitDataDir: boolean;
  dataDir: string;
  stateDbPath: string;
  settingsPath: string;
} {
  const dataDir = resolveLifecycleDataDir(explicitDataDir, env);
  const hasExplicitDataDir = explicitDataDir !== undefined;
  const stateDbPath =
    !hasExplicitDataDir && env.LEAF_STATE_DB?.trim()
      ? path.resolve(env.LEAF_STATE_DB.trim())
      : path.join(dataDir, 'state.db');
  const settingsPath = hasExplicitDataDir
    ? path.join(dataDir, 'settings.json')
    : env.LEAF_SETTINGS_PATH?.trim()
      ? path.resolve(env.LEAF_SETTINGS_PATH.trim())
      : path.join(dataDir, 'settings.json');
  return { hasExplicitDataDir, dataDir, stateDbPath, settingsPath };
}

function parsePortFromUrl(urlStr: string | null): number | null {
  if (!urlStr) return null;
  try {
    const u = new URL(urlStr);
    if (u.port) {
      const n = Number.parseInt(u.port, 10);
      return Number.isInteger(n) && n > 0 ? n : null;
    }
    return u.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}

function computeDirBytesBounded(dirPath: string, maxEntries = 5_000): number {
  let total = 0;
  let visited = 0;
  const queue: string[] = [dirPath];
  while (queue.length > 0 && visited < maxEntries) {
    const cur = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (visited >= maxEntries) break;
      visited += 1;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isFile()) total += st.size;
        else if (st.isDirectory()) queue.push(full);
      } catch {
        // ignore
      }
    }
  }
  return total;
}

function formatBytesHuman(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function resolveRuntimeSocketPath(
  runtimeState: LocalInlineRuntimeState | null,
  hasExplicitDataDir: boolean,
  stateDbPath: string,
  env: NodeJS.ProcessEnv,
): string {
  return (
    runtimeState?.socketPath ??
    resolveIpcEndpoint({
      explicit: hasExplicitDataDir ? undefined : env.LEAF_KERNEL_SOCK,
      dataDir: path.dirname(stateDbPath),
      role: 'kernel',
    }).address
  );
}

export async function inspectLocalRuntime(opts: {
  readonly stateDbPath?: string;
  dataDir: string;
  hasExplicitDataDir: boolean;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  gatewayUrl?: string;
  readonly platform?: NodeJS.Platform;
  readonly inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
}) {
  const { dataDir, hasExplicitDataDir, env, timeoutMs } = opts;
  const platform = opts.platform ?? process.platform;
  if (opts.stateDbPath !== undefined && !opts.stateDbPath.trim()) {
    throw new Error('--state-db requires a non-empty file path');
  }
  if (opts.gatewayUrl !== undefined && !opts.gatewayUrl.trim()) {
    throw new Error('--gateway-url requires a non-empty URL');
  }
  const runtimeState = readLocalInlineRuntimeState(dataDir);
  const stateDbPath = opts.stateDbPath?.trim()
    ? path.resolve(opts.stateDbPath.trim())
    : runtimeState?.stateDbPath || (!hasExplicitDataDir && env.LEAF_STATE_DB?.trim()
      ? path.resolve(env.LEAF_STATE_DB.trim())
      : path.join(dataDir, 'state.db'));
  const desktopFallback = readDesktopFallbackRuntime(dataDir, platform);

  const socketPath = resolveRuntimeSocketPath(runtimeState, hasExplicitDataDir, stateDbPath, env);

  const candidatePid = runtimeState?.pid ?? desktopFallback.pid;
  let pidAlive = runtimeState ? ownerAlive(runtimeState) : candidatePid !== null && isProcessAlive(candidatePid);
  const desktopSupervisor = await inspectDesktopSupervisor({
    desktopFallback,
    runtimeState,
    candidatePid,
    platform,
    inspectCmdline: opts.inspectCmdline,
  });
  const desktopAlive = desktopSupervisor.kind === 'verified';
  const desktopUnverified = desktopSupervisor.kind === 'unverified';
  const desktopPid = desktopAlive || desktopUnverified ? desktopSupervisor.desktopPid : null;

  const kernelReachable = await probeKernelSocket(socketPath, timeoutMs, {
    retryOnTimeout: pidAlive || desktopAlive,
  });
  if (
    pidAlive &&
    !kernelReachable &&
    candidatePid !== null &&
    candidatePid !== process.pid &&
    !runtimeState?.ownerStartTime
  ) {
    const verification = await verifyLeafRuntimeProcess(candidatePid, {
      platform,
      inspectCmdline: opts.inspectCmdline,
    });
    if (!verification.verified && verification.cmdline !== null) {
      pidAlive = false;
    }
  }
  const staleRuntimeFile =
    !desktopAlive &&
    !desktopUnverified &&
    (runtimeState !== null || desktopFallback.pid !== null) &&
    !pidAlive;

  const explicitUrl = opts.gatewayUrl?.trim();
  let gatewayUrl = explicitUrl ? normalizeGatewayConnectUrl(explicitUrl) : null;
  if (!gatewayUrl) {
    if (runtimeState && (pidAlive || kernelReachable)) {
      gatewayUrl = runtimeState.gatewayUrl;
    } else if (desktopFallback.port && (pidAlive || desktopAlive || kernelReachable)) {
      gatewayUrl = `http://127.0.0.1:${desktopFallback.port}`;
    } else if (kernelReachable) {
      const host = env.LEAF_GATEWAY_HOST?.trim() || '127.0.0.1';
      const port = env.LEAF_GATEWAY_PORT?.trim() || '3140';
      gatewayUrl = formatGatewayConnectUrl(host, port);
    }
  }

  return {
    stateDbPath,
    runtimeState,
    socketPath,
    candidatePid,
    pidAlive,
    desktopPid,
    desktopAlive,
    desktopUnverified,
    staleRuntimeFile,
    kernelReachable,
    gatewayUrl,
  };
}

export async function inspectLeafStatus(opts: {
  readonly stateDbPath?: string;
  readonly dataDir?: string;
  readonly gatewayUrl?: string;
  readonly extraRepos?: readonly string[];
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: number;
  readonly platform?: NodeJS.Platform;
  readonly currentUid?: number | null;
  readonly inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
} = {}): Promise<LeafStatusReport> {
  const env = opts.env ?? process.env;
  if (opts.extraRepos?.some((r) => !r.trim())) {
    throw new Error('--repo requires a non-empty directory path');
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const { hasExplicitDataDir, dataDir, settingsPath } = resolveLifecycleTargets(opts.dataDir, env);
  const dataDirExists = fs.existsSync(dataDir);
  const {
    stateDbPath, runtimeState, socketPath, candidatePid, pidAlive, desktopPid, desktopAlive, staleRuntimeFile, kernelReachable, gatewayUrl,
  } = await inspectLocalRuntime({
    stateDbPath: opts.stateDbPath,
    dataDir,
    hasExplicitDataDir,
    env,
    timeoutMs,
    gatewayUrl: opts.gatewayUrl,
    platform: opts.platform,
    inspectCmdline: opts.inspectCmdline,
  });
  let stateDbExists = false;
  let stateDbBytes = 0;
  try {
    const st = fs.statSync(stateDbPath);
    if (st.isFile()) {
      stateDbExists = true;
      stateDbBytes = st.size;
    }
  } catch {
    // missing
  }

  const gatewayProbe = gatewayUrl
    ? await probeGatewayHealthzDetails(gatewayUrl, timeoutMs, {
        retryOnTimeout: pidAlive || desktopAlive || kernelReachable,
      })
    : { ok: false };
  const gatewayHealthy = gatewayProbe.ok;
  const runners = (pidAlive && runtimeState?.runners) || gatewayProbe.runners || null;
  const runnersDegraded = Boolean(runners?.degraded);
  const gatewayDegraded =
    gatewayProbe.ok &&
    (gatewayProbe.degraded === true ||
      (gatewayProbe.status !== undefined && gatewayProbe.status.toLowerCase() !== 'ok'));
  const running = gatewayHealthy || kernelReachable || pidAlive || desktopAlive;
  const baseState: LeafStatusReport['state'] =
    gatewayHealthy && kernelReachable
      ? 'running'
      : running
        ? 'degraded'
        : 'stopped';
  const state: LeafStatusReport['state'] =
    baseState === 'running' && (runnersDegraded || gatewayDegraded)
      ? 'degraded'
      : baseState;
  const degraded = state === 'degraded';

  const landscape: LocalWorktreeLandscape = await scanLocalWorktreeLandscape({
    dataDir,
    stateDbPath,
    settingsPath,
    extraRepos: opts.extraRepos,
    env,
    now: opts.now,
    ...(opts.currentUid !== undefined ? { currentUid: opts.currentUid } : {}),
  });

  return {
    running,
    state,
    degraded,
    pid: pidAlive ? candidatePid : desktopAlive ? desktopPid : null,
    mode: runtimeState ? runtimeState.mode : running ? 'local' : 'unknown',
    processModel: runtimeState ? runtimeState.processModel : running ? 'inline' : 'unknown',
    startedAt: pidAlive && runtimeState ? runtimeState.startedAt : null,
    gatewayUrl,
    port: parsePortFromUrl(gatewayUrl),
    gatewayHealthy,
    kernelReachable,
    activeRunners: runners ? runners.active : null,
    configuredRunners: runners ? runners.configured : null,
    runnerCircuitOpen: Boolean(runners?.circuitOpen),
    runners,
    worktreeGcMounted: pidAlive && runtimeState ? runtimeState.worktreeGcMounted : null,
    staleRuntimeFile,
    dataDir,
    dataDirExists,
    stateDbPath,
    stateDbExists,
    stateDbBytes,
    socketPath,
    worktrees: {
      knownRepos: landscape.knownRepos,
      containerDirs: landscape.containerDirs,
      activeCount: landscape.counts.active,
      residualCount: landscape.counts.residual,
      residualCleanCount: landscape.counts.residualClean,
      residualUnmergedCount: landscape.counts.residualUnmerged,
      residualDanglingCount: landscape.counts.residualDangling,
      managedBranchCount: landscape.counts.managedBranches,
      mergedBranchCount: landscape.counts.mergedBranches,
      unmergedBranchCount: landscape.counts.unmergedBranches,
      archiveRefCount: landscape.counts.archiveRefs,
      expiredArchiveRefCount: landscape.counts.expiredArchiveRefs,
      items: landscape.worktrees,
    },
  };
}

export function formatLeafStatusHuman(report: LeafStatusReport): string {
  const stateLabel =
    report.pid !== null
      ? `${report.state} (${report.mode}, ${report.processModel}, pid ${report.pid})`
      : report.state;
  const gwLabel = report.gatewayUrl
    ? `${report.gatewayUrl}${report.port ? ` (port ${report.port})` : ''} [${report.gatewayHealthy ? 'healthy' : 'unreachable'}]`
    : 'not running';
  const dbSize = report.stateDbExists ? formatBytesHuman(report.stateDbBytes) : 'missing';

  const lines = [
    `Leaf Agent Status: ${stateLabel}`,
    `  Gateway:    ${gwLabel}`,
    `  Kernel IPC: ${report.socketPath} [${report.kernelReachable ? 'reachable' : 'offline'}]`,
  ];
  if (report.runners !== null) {
    const r = report.runners;
    const statusParts: string[] = [];
    if (r.degraded) statusParts.push('degraded');
    if (r.circuitOpen) {
      statusParts.push(
        r.circuitOpenRunners.length > 0
          ? `circuit open: ${r.circuitOpenRunners.join(', ')}`
          : 'circuit open',
      );
    }
    if (r.recovering) {
      statusParts.push('recovering');
    } else if (r.nextRecoveryAt !== null) {
      const waitSec = Math.max(0, Math.ceil((r.nextRecoveryAt - Date.now()) / 1000));
      statusParts.push(`auto-recovery in ${waitSec}s`);
    }
    const runnerTag = statusParts.length > 0 ? statusParts.join('; ') : 'healthy';
    lines.push(`  Runners:    ${r.active}/${r.configured} active [${runnerTag}]`);
  }
  lines.push(
    `  Data dir:   ${report.dataDir}${report.dataDirExists ? '' : ' (not created yet)'}`,
    `  State DB:   ${report.stateDbPath} (${dbSize})`,
  );
  if (report.worktreeGcMounted !== null) {
    lines.push(`  WorktreeGC: ${report.worktreeGcMounted ? 'mounted' : 'disabled'}`);
  }
  lines.push(
    `  Worktrees:  ${report.worktrees.activeCount} active, ${report.worktrees.residualCount} residual` +
      ` (${report.worktrees.residualCleanCount} clean, ${report.worktrees.residualUnmergedCount} unmerged` +
      `${report.worktrees.residualDanglingCount > 0 ? `, ${report.worktrees.residualDanglingCount} dangling` : ''})`,
  );
  lines.push(
    `  Git refs:   ${report.worktrees.managedBranchCount} leaf/* branches` +
      ` (${report.worktrees.mergedBranchCount} merged, ${report.worktrees.unmergedBranchCount} unmerged), ` +
      `${report.worktrees.archiveRefCount} archive refs` +
      `${report.worktrees.expiredArchiveRefCount > 0 ? ` (${report.worktrees.expiredArchiveRefCount} expired)` : ''}`,
  );
  if (report.staleRuntimeFile) {
    lines.push(`  [NOTE] Stale runtime state file found (process exited); run \`leaf stop\` or \`leaf up\` to clear.`);
  }
  return `${lines.join('\n')}\n`;
}

export async function stopLeafLocalRuntime(opts: {
  readonly dataDir?: string;
  readonly timeoutMs?: number;
  readonly force?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
} = {}): Promise<LeafStopResult> {
  const t0 = Date.now();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const { hasExplicitDataDir, dataDir, stateDbPath } = resolveLifecycleTargets(opts.dataDir, env);
  const runtimeState = readLocalInlineRuntimeState(dataDir);
  const desktopFallback = readDesktopFallbackRuntime(dataDir, platform);
  const socketPath = resolveRuntimeSocketPath(runtimeState, hasExplicitDataDir, stateDbPath, env);
  const stopResult = (
    overrides: Partial<Omit<LeafStopResult, 'dataDir' | 'elapsedMs'>>,
  ): LeafStopResult => ({
    ok: false,
    stopped: false,
    alreadyStopped: false,
    forced: false,
    pid: null,
    cleanedStaleState: false,
    ...overrides,
    dataDir,
    elapsedMs: Date.now() - t0,
  });

  const reapForegroundGroupsIfPresent = async (): Promise<boolean> => {
    if (platform === 'win32') return false;
    const foregroundDir = path.join(dataDir, 'run', 'foreground');
    let entries: string[];
    try {
      entries = fs.readdirSync(foregroundDir);
    } catch {
      return false;
    }
    if (entries.length === 0) return false;
    const { reapForegroundGroups } = await import('../../execd/src/index.ts');
    await reapForegroundGroups(foregroundDir);
    return true;
  };
  // A stop during startup may race further child registrations before the owner exits.
  const drainChildren = async () => {
    const reapedMulti = runtimeState?.instance
      ? await (() => {
          const latest = readLocalInlineRuntimeState(dataDir);
          return reapOrphans(latest?.instance === runtimeState.instance ? latest : runtimeState);
        })()
      : false;
    const reapedForeground = await reapForegroundGroupsIfPresent().catch(() => false);
    return reapedMulti || reapedForeground;
  };

  let effectiveRuntimeState = runtimeState;
  let candidatePid = runtimeState?.pid ?? desktopFallback.pid;
  let stoppedDesktopPid: number | null = null;
  let desktopForced = false;
  let cleanedDesktopState = false;

  const desktopSupervisor = await inspectDesktopSupervisor({
    desktopFallback,
    runtimeState,
    candidatePid,
    platform,
    inspectCmdline: opts.inspectCmdline,
  });
  const cleanStaleDesktopPid = (): boolean =>
    desktopSupervisor.kind === 'stale' || (desktopSupervisor.kind === 'none' && desktopFallback.pid !== null)
      ? removeDesktopRuntimePidFile(dataDir, {
          desktopPid: desktopFallback.desktopPid,
          runtimePid: desktopFallback.pid,
        })
      : false;

  if (desktopSupervisor.kind === 'unverified') {
    return stopResult({
      pid: desktopSupervisor.desktopPid,
      desktopPid: desktopSupervisor.desktopPid,
      error: `Refusing to signal supervising desktop PID ${desktopSupervisor.desktopPid}: ${desktopSupervisor.reason}`,
    });
  }

  if (desktopSupervisor.kind === 'verified') {
    const desktopPid = desktopSupervisor.desktopPid;
    const desktopIdentity = readProcessIdentity(desktopPid);
    const desktopDeadline = Date.now() + timeoutMs;

    if (platform === 'win32') {
      if (!opts.force) {
        return stopResult({
          pid: candidatePid ?? desktopPid,
          desktopPid,
          error: `Leaf Desktop (pid ${desktopPid}) is supervising this runtime; quit Leaf Agent from the system tray or retry with --force`,
        });
      }
      desktopForced = true;
      try {
        if (!desktopIdentity || verifyProcessIdentity(desktopIdentity, readProcessIdentity(desktopPid))) {
          process.kill(desktopPid, 'SIGKILL');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
          return stopResult({
            forced: true,
            pid: candidatePid ?? desktopPid,
            desktopPid,
            error: `Failed to terminate Leaf Desktop (pid ${desktopPid}): ${errorMessage(err)}`,
          });
        }
      }
      const exitedAfterKill = await waitForPidExit(desktopPid, FORCE_KILL_WAIT_MS, desktopIdentity?.startTime);
      if (!exitedAfterKill) {
        return stopResult({
          forced: true,
          pid: candidatePid ?? desktopPid,
          desktopPid,
          error: `Leaf Desktop (pid ${desktopPid}) did not exit after SIGKILL`,
        });
      }
    } else {
      let desktopAlreadyGone = false;
      try {
        process.kill(desktopPid, 'SIGTERM');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ESRCH') {
          desktopAlreadyGone = true;
        } else {
          return stopResult({
            pid: candidatePid ?? desktopPid,
            desktopPid,
            error: `Failed to send SIGTERM to Leaf Desktop (pid ${desktopPid}): ${errorMessage(err)}`,
          });
        }
      }

      const desktopExitedGracefully =
        desktopAlreadyGone ||
        (await waitForPidExit(desktopPid, desktopDeadline - Date.now(), desktopIdentity?.startTime));

      if (!desktopExitedGracefully) {
        if (!opts.force) {
          return stopResult({
            pid: candidatePid ?? desktopPid,
            desktopPid,
            error: `Leaf Desktop (pid ${desktopPid}) supervising this runtime did not exit within ${timeoutMs}ms after SIGTERM; quit Leaf Agent from the system tray or retry with --force`,
          });
        }
        desktopForced = true;
        try {
          if (!desktopIdentity || verifyProcessIdentity(desktopIdentity, readProcessIdentity(desktopPid))) {
            process.kill(desktopPid, 'SIGKILL');
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
            return stopResult({
              forced: true,
              pid: candidatePid ?? desktopPid,
              desktopPid,
              error: `Failed to send SIGKILL to Leaf Desktop (pid ${desktopPid}): ${errorMessage(err)}`,
            });
          }
        }
        const desktopExitedAfterKill = await waitForPidExit(desktopPid, FORCE_KILL_WAIT_MS, desktopIdentity?.startTime);
        if (!desktopExitedAfterKill) {
          return stopResult({
            forced: true,
            pid: candidatePid ?? desktopPid,
            desktopPid,
            error: `Leaf Desktop (pid ${desktopPid}) did not exit after SIGKILL`,
          });
        }
      }
    }

    stoppedDesktopPid = desktopPid;
    cleanedDesktopState = removeDesktopRuntimePidFile(dataDir, { desktopPid });

    // Re-check whether the child runtime exited along with Desktop. When Desktop was
    // SIGKILL'd under --force on Unix, the runtime in its own process group may remain
    // alive and must also be stopped before reporting success.
    const latestRuntimeState = readLocalInlineRuntimeState(dataDir);
    effectiveRuntimeState = latestRuntimeState ?? runtimeState;
    const remainingCandidatePid = effectiveRuntimeState?.pid ?? desktopFallback.pid;
    const remainingRuntimeAlive =
      remainingCandidatePid !== null &&
      remainingCandidatePid !== desktopPid &&
      (effectiveRuntimeState && effectiveRuntimeState.pid === remainingCandidatePid
        ? ownerAlive(effectiveRuntimeState)
        : isProcessAlive(remainingCandidatePid));

    if (!remainingRuntimeAlive) {
      await drainChildren();
      const cleanedInline =
        effectiveRuntimeState !== null ? removeLocalInlineRuntimeState(dataDir, effectiveRuntimeState.pid) : false;
      const kernelReachable = await probeKernelSocket(socketPath, 500);
      if (kernelReachable) {
        return stopResult({
          forced: desktopForced,
          pid: remainingCandidatePid ?? desktopPid,
          desktopPid,
          cleanedStaleState: cleanedDesktopState || cleanedInline,
          error: `Leaf Desktop (pid ${desktopPid}) exited, but Kernel IPC at ${socketPath} is still reachable`,
        });
      }
      return stopResult({
        ok: true,
        stopped: true,
        forced: desktopForced || effectiveRuntimeState?.forced === true,
        pid: remainingCandidatePid ?? desktopPid,
        desktopPid,
        cleanedStaleState: cleanedDesktopState || cleanedInline,
      });
    }
    candidatePid = remainingCandidatePid;
  }

  const desktopFields = stoppedDesktopPid !== null ? { desktopPid: stoppedDesktopPid } : {};
  const finishStop = async (pid: number): Promise<LeafStopResult> => {
    const latest = readLocalInlineRuntimeState(dataDir);
    const forced =
      desktopForced ||
      Boolean(effectiveRuntimeState?.instance && latest?.instance === effectiveRuntimeState.instance && latest.forced);
    await drainChildren();
    const cleanedInline = removeLocalInlineRuntimeState(dataDir, pid);
    const cleanedDesktopPid = cleanStaleDesktopPid();
    const cleanedStaleState = cleanedDesktopState || cleanedInline || cleanedDesktopPid;
    return stopResult({ ok: true, stopped: true, pid, ...desktopFields, forced, cleanedStaleState });
  };
  if (candidatePid === null || !(effectiveRuntimeState ? ownerAlive(effectiveRuntimeState) : isProcessAlive(candidatePid))) {
    const stopped = await drainChildren();
    const cleanedInline =
      effectiveRuntimeState !== null ? removeLocalInlineRuntimeState(dataDir, effectiveRuntimeState.pid) : false;
    const cleanedDesktopPid = cleanStaleDesktopPid();
    const cleanedStaleState = cleanedDesktopState || cleanedInline || cleanedDesktopPid;
    const kernelReachable = await probeKernelSocket(socketPath, 500);
    if (kernelReachable) {
      return stopResult({
        ...desktopFields,
        cleanedStaleState,
        error: `Kernel IPC at ${socketPath} is still reachable, but no live managed runtime PID was found in ${resolveLocalInlineRuntimeStatePath(dataDir)}`,
      });
    }
    return stopResult({
      ok: true,
      stopped,
      alreadyStopped: !stopped,
      forced: desktopForced || effectiveRuntimeState?.forced === true,
      ...desktopFields,
      cleanedStaleState,
    });
  }

  const verification = await verifyLeafRuntimeProcess(candidatePid, {
    platform,
    inspectCmdline: opts.inspectCmdline,
  });
  if (!verification.verified) {
    if (
      !effectiveRuntimeState?.ownerStartTime &&
      verification.cmdline !== null &&
      !(await probeKernelSocket(socketPath, 500))
    ) {
      const stopped = await drainChildren();
      const cleanedInline =
        effectiveRuntimeState !== null ? removeLocalInlineRuntimeState(dataDir, effectiveRuntimeState.pid) : false;
      const cleanedStaleState = cleanedDesktopState || cleanedInline || cleanStaleDesktopPid();
      return stopResult({
        ok: true,
        stopped,
        alreadyStopped: !stopped,
        forced: desktopForced || effectiveRuntimeState?.forced === true,
        ...desktopFields,
        cleanedStaleState,
      });
    }
    return stopResult({
      pid: candidatePid,
      ...desktopFields,
      forced: desktopForced,
      error: `Refusing to signal PID ${candidatePid}: ${verification.reason ?? 'unverified process'}`,
    });
  }

  const deadline = Date.now() + timeoutMs;
  if (platform === 'win32') {
    if (effectiveRuntimeState?.shutdownToken) {
      await requestLocalShutdown(dataDir, effectiveRuntimeState.shutdownToken, timeoutMs);
    }
  } else {
    try {
      process.kill(candidatePid, 'SIGTERM');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ESRCH') return finishStop(candidatePid);
      return stopResult({
        pid: candidatePid,
        ...desktopFields,
        forced: desktopForced,
        error: `Failed to send SIGTERM to PID ${candidatePid}: ${errorMessage(err)}`,
      });
    }
  }

  const exitedGracefully = await waitForPidExit(candidatePid, deadline - Date.now(), effectiveRuntimeState?.ownerStartTime);
  if (exitedGracefully) return finishStop(candidatePid);

  if (!opts.force) {
    const reason = platform !== 'win32' ? 'SIGTERM'
      : effectiveRuntimeState?.shutdownToken ? 'shutdown request' : 'no shutdown pipe was found';
    return stopResult({
      pid: candidatePid,
      ...desktopFields,
      forced: desktopForced,
      error: `Leaf runtime (pid ${candidatePid}) did not exit within ${timeoutMs}ms after ${reason}; retry with --force`,
    });
  }

  // Remember the socket before killing the owner. A successor may rebind
  // the same pathname while we wait for process exit.
  let socket: fs.Stats | undefined;
  if (!isWindowsNamedPipe(socketPath)) {
    try { socket = fs.lstatSync(socketPath); } catch { /* no socket to clean */ }
  }
  try {
    if (!effectiveRuntimeState?.ownerStartTime ||
        verifyProcessIdentity({ pid: candidatePid, startTime: effectiveRuntimeState.ownerStartTime }, readProcessIdentity(candidatePid))) {
      process.kill(candidatePid, 'SIGKILL');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
      return stopResult({
        forced: true,
        pid: candidatePid,
        ...desktopFields,
        error: `Failed to send SIGKILL to PID ${candidatePid}: ${errorMessage(err)}`,
      });
    }
  }

  const exitedAfterKill = await waitForPidExit(candidatePid, FORCE_KILL_WAIT_MS, effectiveRuntimeState?.ownerStartTime);
  if (exitedAfterKill) await drainChildren();
  const cleanedInlineAfterKill = exitedAfterKill ? removeLocalInlineRuntimeState(dataDir, candidatePid) : false;
  const cleanedDesktopPidAfterKill = exitedAfterKill ? cleanStaleDesktopPid() : false;
  const cleanedStaleState = exitedAfterKill
    ? cleanedDesktopState || cleanedInlineAfterKill || cleanedDesktopPidAfterKill
    : cleanedDesktopState;
  if (exitedAfterKill && socket?.isSocket()) {
    try {
      // The PID may appear dead before the last thread drops the listening
      // descriptor. Give the original socket a bounded chance to close.
      const until = performance.now() + 500;
      for (;;) {
        const outcome = await probeUnixSocket(socketPath);
        const current = fs.lstatSync(socketPath);
        if (current.dev !== socket.dev || current.ino !== socket.ino || !current.isSocket()) break;
        if (outcome === 'refused') {
          fs.unlinkSync(socketPath);
          break;
        }
        if (outcome !== 'connected' || performance.now() >= until) break;
        await delay(50);
      }
    } catch {
      // Best effort. The next IPC bind also checks for stale sockets.
    }
  }
  return stopResult({
    ok: exitedAfterKill,
    stopped: exitedAfterKill,
    forced: true,
    pid: candidatePid,
    ...desktopFields,
    cleanedStaleState,
    ...(!exitedAfterKill
      ? { error: `Leaf runtime (pid ${candidatePid}) did not exit after SIGKILL` }
      : {}),
  });
}

export function formatLeafStopHuman(res: LeafStopResult): string {
  if (!res.ok) {
    return `leaf stop failed: ${res.error ?? 'unknown error'}\n`;
  }
  if (res.alreadyStopped) {
    const suffix = res.cleanedStaleState ? ' (cleaned stale runtime file)' : '';
    return `Leaf Agent is not running for ${res.dataDir}${suffix}.\n`;
  }
  if (res.pid === null) return `Stopped orphaned Leaf processes in ${res.elapsedMs}ms (${res.dataDir}).\n`;
  const mode = res.forced ? 'force-stopped (SIGKILL)' : 'stopped cleanly';
  if (res.desktopPid) {
    if (res.desktopPid === res.pid) {
      return `Leaf Agent Desktop (pid ${res.desktopPid}) ${mode} in ${res.elapsedMs}ms (${res.dataDir}).\n`;
    }
    return `Leaf Agent (pid ${res.pid}, desktop pid ${res.desktopPid}) ${mode} in ${res.elapsedMs}ms (${res.dataDir}).\n`;
  }
  return `Leaf Agent (pid ${res.pid}) ${mode} in ${res.elapsedMs}ms (${res.dataDir}).\n`;
}

function hasMinimumPathDepth(
  targetPath: string,
  minDepth: number,
  pathApi: typeof path.posix | typeof path.win32 = path,
): boolean {
  const parsed = pathApi.parse(targetPath);
  if (!parsed.root || targetPath === parsed.root) return false;
  const rel = targetPath.slice(parsed.root.length);
  const segments = rel.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== '.');
  return segments.length >= minDepth;
}

const FORBIDDEN_UNINSTALL_POSIX_DIRS = new Set<string>([
  '/',
  '/Applications',
  '/Library',
  '/System',
  '/Users',
  '/Volumes',
  '/bin',
  '/boot',
  '/cores',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib64',
  '/opt',
  '/private',
  '/private/etc',
  '/private/tmp',
  '/private/var',
  '/private/var/tmp',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/srv',
  '/sys',
  '/tmp',
  '/usr',
  '/var',
  '/var/tmp',
]);

const FORBIDDEN_UNINSTALL_POSIX_DIRS_LOWER = new Set<string>(
  [...FORBIDDEN_UNINSTALL_POSIX_DIRS].map((entry) => entry.toLowerCase()),
);

export function isSafeUninstallDataDir(
  dirPath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolved = platform === process.platform ? path.resolve(dirPath) : pathApi.resolve(dirPath);
  const real = platform === process.platform ? safeRealpathOrResolve(dirPath) : resolved;
  const forbidden = buildForbiddenContainerDirs(env);
  if (platform === 'win32') {
    const lowerResolved = resolved.toLowerCase();
    const lowerReal = real.toLowerCase();
    for (const f of forbidden) {
      const lowerF = f.toLowerCase();
      if (lowerF === lowerResolved || lowerF === lowerReal) return false;
    }
  } else {
    if (
      forbidden.has(resolved) ||
      forbidden.has(real) ||
      FORBIDDEN_UNINSTALL_POSIX_DIRS.has(resolved) ||
      FORBIDDEN_UNINSTALL_POSIX_DIRS.has(real) ||
      (platform === 'darwin' &&
        (FORBIDDEN_UNINSTALL_POSIX_DIRS_LOWER.has(resolved.toLowerCase()) ||
          FORBIDDEN_UNINSTALL_POSIX_DIRS_LOWER.has(real.toLowerCase())))
    ) {
      return false;
    }
  }
  if (platform === process.platform && fs.existsSync(path.join(real, '.git'))) return false;
  // Require at least depth >= 2 relative to root on both POSIX and Windows
  // (e.g. /Users/alice/.leaf, /tmp/test-leaf-data, C:\Users\alice\.leaf).
  if (!hasMinimumPathDepth(resolved, 2, pathApi)) return false;
  if (!hasMinimumPathDepth(real, 2, pathApi)) return false;
  return true;
}

async function discoverLeafTempDirs(env: NodeJS.ProcessEnv, explicitTmpDirs?: readonly string[]): Promise<string[]> {
  const tmpRoots = new Set<string>();
  if (explicitTmpDirs && explicitTmpDirs.length > 0) {
    for (const d of explicitTmpDirs) {
      if (d.trim()) tmpRoots.add(safeRealpathOrResolve(d.trim()));
    }
  } else {
    const envTmp = env.TMPDIR?.trim() || env.TEMP?.trim() || env.TMP?.trim();
    if (envTmp) {
      tmpRoots.add(safeRealpathOrResolve(envTmp));
    } else {
      tmpRoots.add(safeRealpathOrResolve(os.tmpdir()));
      if (process.platform !== 'win32' && !isTestRuntime(process.env)) {
        tmpRoots.add(safeRealpathOrResolve('/tmp'));
      }
    }
  }

  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const candidateNames = new Set<string>(['leaf-workers']);
  if (currentUid !== null) {
    candidateNames.add(`leaf-workers-${currentUid}`);
  }

  const found = new Set<string>();
  for (const root of tmpRoots) {
    for (const name of candidateNames) {
      const full = path.join(root, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (currentUid !== null && st.uid !== currentUid) continue;
        found.add(safeRealpathOrResolve(full));
      } catch {
        // missing
      }
    }
    try {
      for (const name of await fsp.readdir(root)) {
        if (!name.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX)) continue;
        const full = path.join(root, name);
        if (await isStaleLauncherControlDir(full, 60_000)) found.add(full);
      }
    } catch {
      // missing or inaccessible temp root
    }
  }
  return [...found].sort();
}

function buildSharedTempWorktreeContainers(env: NodeJS.ProcessEnv): Set<string> {
  const roots = new Set<string>();
  for (const dir of tempWorktreeRoots(os.tmpdir(), true)) {
    roots.add(safeRealpathOrResolve(dir));
  }
  const envTmp = env.TMPDIR?.trim() || env.TEMP?.trim() || env.TMP?.trim();
  if (envTmp) {
    for (const dir of tempWorktreeRoots(envTmp, true)) {
      roots.add(safeRealpathOrResolve(dir));
    }
  }
  return roots;
}

function pathEntryExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

interface LeafUninstallOptions {
  readonly stateDbPath?: string;
  readonly dataDir?: string;
  readonly extraRepos?: readonly string[];
  readonly tmpDirs?: readonly string[];
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly keepData?: boolean;
  readonly stopTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly now?: number;
  readonly inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
}

export async function runLeafUninstall(opts: LeafUninstallOptions = {}): Promise<LeafUninstallReport> {
  if (opts.dryRun !== false) return performUninstall(opts);
  // Hold the lock across discovery and cleanup, outside the tree being deleted.
  const dataDir = resolveLifecycleDataDir(opts.dataDir, opts.env ?? process.env);
  const key = createHash('sha256').update(safeRealpathOrResolve(dataDir)).digest('hex');
  return withFileLock(
    path.join(os.tmpdir(), `leaf-uninstall-${key}.lock`),
    () => performUninstall(opts),
    { timeoutMs: 60_000, staleMs: 5_000 },
  );
}

async function performUninstall(opts: LeafUninstallOptions): Promise<LeafUninstallReport> {
  const env = opts.env ?? process.env;
  const dryRun = opts.dryRun !== false;
  const force = opts.force === true;
  const keepData = opts.keepData === true;
  const { dataDir, settingsPath } = resolveLifecycleTargets(opts.dataDir, env);
  const dataDirExists = fs.existsSync(dataDir);
  const dataDirBytes = dataDirExists ? computeDirBytesBounded(dataDir) : 0;
  const safeDataDir = dataDirExists ? isSafeUninstallDataDir(dataDir, env, opts.platform) : true;

  const status = await inspectLeafStatus({
    stateDbPath: opts.stateDbPath,
    dataDir: opts.dataDir,
    extraRepos: opts.extraRepos,
    env,
    now: opts.now,
    platform: opts.platform,
    inspectCmdline: opts.inspectCmdline,
  });

  const landscape = await scanLocalWorktreeLandscape({
    dataDir,
    stateDbPath: status.stateDbPath,
    settingsPath,
    extraRepos: opts.extraRepos,
    env,
    now: opts.now,
  });

  const platform = opts.platform ?? process.platform;
  const worktrees: UninstallWorktreeItem[] = landscape.worktrees.map((wt) => {
    const archiveEligible = safeDataDir && canArchiveDirtyWorktree(wt, dataDir, platform);
    let action: UninstallWorktreeItem['action'] = 'remove';
    if (wt.hasDirtyChanges) {
      action = force && archiveEligible ? 'remove' : 'skip_dirty';
    } else if (!wt.sourceRepo) {
      if (!(wt.status === 'residual_dangling' && force)) {
        // Missing Git metadata cannot prove a non-empty directory is safe to discard without --force.
        try {
          if (fs.readdirSync(wt.path).length) action = 'skip_unverified';
        } catch {
          action = 'skip_unverified';
        }
      }
    } else if (wt.hasUnmergedCommits && !force) {
      action = 'skip_unmerged';
    }
    return {
      path: wt.path,
      containerDir: wt.containerDir,
      sourceRepo: wt.sourceRepo,
      branch: wt.branch,
      status: wt.status,
      ...(archiveEligible ? { archiveEligible } : {}),
      action,
    };
  });

  // Predict which container directories will become empty if eligible worktrees are removed.
  const skipped: Array<{ target: string; reason: string }> = [];
  const defaultDir = resolveDefaultLocalDataDir({ env: { ...env, LEAF_DATA_DIR: undefined } });
  const isDefault = sameDataDirPath(dataDir, defaultDir, platform);
  const envTmpRoot = safeRealpathOrResolve(env.TMPDIR?.trim() || env.TEMP?.trim() || env.TMP?.trim() || os.tmpdir());
  const sharedTempWorktreeContainers = new Set(
    [...buildSharedTempWorktreeContainers(env)].map((p) => normalizeComparePath(p, platform)),
  );
  const removedWtSet = new Set(
    worktrees.filter((w) => w.action === 'remove').map((w) => normalizeComparePath(w.path, platform)),
  );
  const emptyContainers: string[] = [];
  for (const containerDir of landscape.containerDirs) {
    if (!isSafeWorktreeContainerDir(containerDir, env)) continue;
    const isSharedContainer = sharedTempWorktreeContainers.has(normalizeComparePath(containerDir, platform));
    if (isSharedContainer) {
      if (!isDefault) {
        skipped.push({ target: containerDir, reason: 'shared_worktree_container_non_default_data_dir' });
        continue;
      }
      if (status.running || sharedTempInUse(path.dirname(containerDir)) || sharedTempInUse(envTmpRoot)) {
        skipped.push({ target: containerDir, reason: 'shared_worktree_container_in_use' });
        continue;
      }
    }
    try {
      const entries = fs.readdirSync(containerDir);
      const remaining = entries.filter((name) => {
        if (!isSharedContainer && (name === '.leaf-port-leases.json' || name === '.leaf-port-leases.lock')) {
          return false;
        }
        const full = normalizeComparePath(path.join(containerDir, name), platform);
        return !removedWtSet.has(full);
      });
      if (remaining.length === 0) {
        emptyContainers.push(containerDir);
      } else if (
        isSharedContainer &&
        remaining.every((name) => name === '.leaf-port-leases.json' || name === '.leaf-port-leases.lock')
      ) {
        skipped.push({ target: containerDir, reason: 'shared_worktree_container_has_leases' });
      }
    } catch {
      // ignore
    }
  }

  // Branches checked out ONLY in worktrees scheduled for removal will become free to delete.
  const freedBranchesByRepo = new Map<string, Set<string>>();
  for (const wt of worktrees) {
    if (wt.action === 'remove' && wt.sourceRepo && wt.branch) {
      const set = freedBranchesByRepo.get(wt.sourceRepo) ?? new Set<string>();
      set.add(wt.branch);
      freedBranchesByRepo.set(wt.sourceRepo, set);
    }
  }

  const branches: UninstallBranchItem[] = landscape.managedBranches.map((b: ManagedBranchInfo) => {
    const freedByWorktreeRemoval = freedBranchesByRepo.get(b.repo)?.has(b.branch) === true;
    const stillCheckedOut = b.checkedOut && !freedByWorktreeRemoval;
    let action: UninstallBranchItem['action'];
    if (stillCheckedOut) {
      action = 'skip_checked_out';
    } else if (!b.merged && !force) {
      action = 'skip_unmerged';
    } else {
      action = 'delete';
    }
    return {
      repo: b.repo,
      branch: b.branch,
      merged: b.merged,
      checkedOut: stillCheckedOut,
      action,
    };
  });

  const archiveRefs: UninstallArchiveItem[] = landscape.archiveRefs.map((a: ArchiveRefInfo) => ({
    repo: a.repo,
    ref: a.ref,
    sha: a.sha,
    action: 'delete',
  }));

  // A recursive temp cleanup must not bypass Git's worktree checks or --keep-data.
  const protectedPaths = [dataDir, ...landscape.knownRepos, ...worktrees.map((w) => w.path)].map((p) =>
    safeRealpathOrResolve(p),
  );
  const tempDirPaths = (await discoverLeafTempDirs(env, opts.tmpDirs)).filter((dir) => {
    if (!isDefault || status.running || sharedTempInUse(path.dirname(dir))) {
      skipped.push({ target: dir, reason: !isDefault ? 'shared_temp_non_default_data_dir' : 'shared_temp_in_use' });
      return false;
    }
    const realDir = safeRealpathOrResolve(dir);
    if (!protectedPaths.some((p) => isSameOrChildPath(p, realDir, platform))) return true;
    skipped.push({ target: dir, reason: 'contains_data_repo_or_worktree' });
    return false;
  });
  const tempDirs = tempDirPaths.map((p) => ({ path: p, action: 'remove' as const, removed: false }));

  // Retain settings.json and state.db so a later --force can rediscover skipped repos.
  const preserveIndex = worktrees.some(w => w.action !== 'remove') ||
    branches.some(b => b.action !== 'delete');
  const dataDirAction: LeafUninstallReport['dataDir']['action'] = !dataDirExists
    ? 'missing'
    : keepData || (safeDataDir && preserveIndex)
      ? 'keep'
      : safeDataDir
        ? 'remove'
        : 'refused_unsafe';
  // Never infer ownership from a reusable path. Reopen the selected DB and
  // verify the directory marker again immediately before recursive removal.
  const resolveReports = async () => {
    if (dataDirAction !== 'remove' || !status.stateDbExists) return null;
    const { withReadOnlyDb, databaseReportWorkspace } = await import('../../store/src/index.ts');
    try {
      return withReadOnlyDb(status.stateDbPath, db => databaseReportWorkspace(db, env));
    } catch {
      return null;
    }
  };
  const reportWorkspace = await resolveReports();

  const removed: {
    worktrees: string[];
    containers: string[];
    branches: string[];
    archiveRefs: string[];
    tempDirs: string[];
    reportWorkspace: boolean;
    dataDir: boolean;
  } = {
    worktrees: [],
    containers: [],
    branches: [],
    archiveRefs: [],
    tempDirs: [],
    reportWorkspace: false,
    dataDir: false,
  };
  const errors: Array<{ target: string; error: string }> = [];
  const snapshots = new Map<string, { archiveRef: string; commitSha: string; headSha: string }>();

  for (const wt of worktrees) {
    if (wt.action === 'skip_dirty') {
      const scanned = landscape.worktrees.find((item) => item.path === wt.path);
      skipped.push({
        target: wt.path,
        reason: scanned?.inspectionError
          ? 'dirty_or_unreadable'
          : wt.archiveEligible
            ? 'dirty_worktree (pass --force to archive and remove)'
            : 'dirty_worktree (uncommitted or untracked changes preserved even with --force)',
      });
    } else if (wt.action === 'skip_unverified') {
      skipped.push({
        target: wt.path,
        reason:
          wt.status === 'residual_dangling'
            ? 'dangling_worktree (pass --force to remove)'
            : 'unverified_worktree',
      });
    } else if (wt.action === 'skip_unmerged') {
      skipped.push({ target: wt.path, reason: 'unmerged_changes (pass --force to remove)' });
    }
  }
  for (const b of branches) {
    if (b.action === 'skip_unmerged') {
      skipped.push({ target: `${b.repo}:${b.branch}`, reason: 'unmerged_branch (pass --force to delete)' });
    } else if (b.action === 'skip_checked_out') {
      skipped.push({ target: `${b.repo}:${b.branch}`, reason: 'checked_out_in_worktree' });
    }
  }
  if (dataDirAction === 'refused_unsafe') {
    skipped.push({ target: dataDir, reason: 'unsafe_data_dir_refused' });
  }

  const buildUninstallResult = (resultOpts: {
    ok: boolean;
    dryRun: boolean;
    running: boolean;
    stopped: boolean;
    dataDirAction: typeof dataDirAction;
    dataDirRemoved: boolean;
    tempDirsResult?: typeof tempDirs;
  }): LeafUninstallReport => ({
    ok: resultOpts.ok,
    dryRun: resultOpts.dryRun,
    force,
    keepData,
    runningInstance: {
      running: resultOpts.running,
      pid: status.pid,
      gatewayUrl: status.gatewayUrl,
      stopped: resultOpts.stopped,
    },
    dataDir: {
      path: dataDir,
      exists: dataDirExists,
      bytes: dataDirBytes,
      action: resultOpts.dataDirAction,
      removed: resultOpts.dataDirRemoved,
    },
    reportWorkspace: reportWorkspace ? {
      path: reportWorkspace,
      action: resultOpts.dataDirAction === 'remove' ? 'remove' : 'keep',
      removed: removed.reportWorkspace,
    } : null,
    knownRepos: landscape.knownRepos,
    worktrees: worktrees.map(wt => {
      const snapshot = snapshots.get(`${wt.sourceRepo}:${wt.branch}`);
      return snapshot ? { ...wt, archiveRef: snapshot.archiveRef } : wt;
    }),
    emptyContainers,
    branches,
    archiveRefs,
    tempDirs: resultOpts.tempDirsResult ?? tempDirs,
    removed,
    skipped,
    errors,
  });

  let runtimeStopped = false;
  if (dryRun) {
    return buildUninstallResult({
      ok: true,
      dryRun: true,
      running: status.running,
      stopped: false,
      dataDirAction,
      dataDirRemoved: false,
    });
  }

  // Apply mode: stop running local runtime (and any live supervising Desktop host) first, fail-closed.
  const desktopFallback = readDesktopFallbackRuntime(dataDir, opts.platform ?? process.platform);
  const desktopPidLive =
    desktopFallback.desktopPid !== null &&
    (desktopFallback.desktopPid === process.pid || isProcessAlive(desktopFallback.desktopPid));
  if (status.running || desktopPidLive) {
    const stopRes = await stopLeafLocalRuntime({
      dataDir: opts.dataDir,
      force,
      ...(opts.stopTimeoutMs !== undefined ? { timeoutMs: opts.stopTimeoutMs } : {}),
      env,
      platform: opts.platform,
      inspectCmdline: opts.inspectCmdline,
    });
    if (!stopRes.ok) {
      errors.push({
        target: `runtime:${status.pid ?? stopRes.desktopPid ?? dataDir}`,
        error: stopRes.error ?? 'Failed to stop running Leaf runtime before uninstall',
      });
      return buildUninstallResult({
        ok: false,
        dryRun: false,
        running: true,
        stopped: false,
        dataDirAction,
        dataDirRemoved: false,
      });
    }
    runtimeStopped = stopRes.stopped || stopRes.alreadyStopped;
  }

  // 1. Remove eligible managed worktrees.
  const {
    createWorktreeDriver, deleteManagedBranchAfterWorktreeRemoval,
    pruneMissingWorktreeMetadata, withGitWorktreeLock, withTransientGitLockRetry,
  } = await import('../../execd/src/index.ts');
  const reposToPrune = new Set<string>(landscape.knownRepos);
  for (const wt of worktrees) {
    if (wt.action !== 'remove') continue;
    try {
      if (wt.sourceRepo) {
        const sourceRepo = wt.sourceRepo;
        if (wt.archiveEligible) {
          const current = await inspectWorktreeChanges(wt.path, env);
          if (current.inspectionError || current.path !== wt.path ||
              current.sourceRepo !== sourceRepo || current.branch !== wt.branch) {
            throw new Error(`Worktree changed before archival: ${wt.path}`);
          }
          // The driver filters sensitive paths before staging, refuses oversize
          // files and verifies the snapshot again before draining the checkout.
          await createWorktreeDriver('git').cleanup(wt.path, {
            skipExecdSessionEvict: true,
            awaitTrashDrain: true,
            now: opts.now,
            onArchive({ archived, archiveRef, commitSha, inspection, repoDir }) {
              if (inspection.skippedOversizeFiles.length) {
                throw new Error(`Archive size limit exceeded. Back up large files before removing ${wt.path}`);
              }
              if (!archived || !archiveRef || !commitSha || !inspection.headSha ||
                  repoDir !== sourceRepo || inspection.branch !== wt.branch) {
                throw new Error(`Cannot verify recovery archive for ${wt.path}`);
              }
              snapshots.set(`${sourceRepo}:${wt.branch}`, { archiveRef, commitSha, headSha: inspection.headSha });
            },
          });
        } else {
          await withGitWorktreeLock(sourceRepo, 'local-uninstall.remove', async () => {
            await withTransientGitLockRetry(() =>
              runCleanGit(sourceRepo, ['worktree', 'unlock', '--', wt.path], env),
            ).catch(() => {});
            // Git rechecks dirtiness after shutdown. Never force-remove a checkout
            // that appeared clean during discovery.
            await withTransientGitLockRetry(() =>
              runCleanGit(sourceRepo, ['worktree', 'remove', '--', wt.path], env),
            );
          });
        }
        reposToPrune.add(sourceRepo);
      } else if (wt.status === 'residual_dangling' && force) {
        const recheck = await inspectWorktreeChanges(wt.path, env);
        if (!recheck.isGitWorktree || !recheck.isDangling || recheck.isUnsafe || recheck.sourceRepo) {
          throw new Error(`Worktree is no longer a verified dangling worktree: ${wt.path}`);
        }
        await rmWithRetry(wt.path, { recursive: true, force: true }, { platform });
      } else {
        await fsp.rmdir(wt.path);
      }
      if (!pathEntryExists(wt.path)) {
        removed.worktrees.push(wt.path);
      } else {
        errors.push({
          target: wt.path,
          error: `Worktree directory still exists after removal attempt: ${wt.path}`,
        });
      }
    } catch (err) {
      errors.push({ target: wt.path, error: errorMessage(err) });
    }
  }

  for (const repo of reposToPrune) {
    if (!fs.existsSync(repo)) continue;
    await withGitWorktreeLock(repo, 'local-uninstall.prune', async () => {
      await pruneMissingWorktreeMetadata(repo, env).catch(() => {});
    }).catch(() => {});
  }

  // 2. Remove now-empty `.leaf-worktrees` / managed container directories.
  for (const containerDir of landscape.containerDirs) {
    if (!isSafeWorktreeContainerDir(containerDir, env)) continue;
    const isSharedContainer = sharedTempWorktreeContainers.has(normalizeComparePath(containerDir, platform));
    if (isSharedContainer) {
      if (!isDefault || sharedTempInUse(path.dirname(containerDir)) || sharedTempInUse(envTmpRoot)) {
        continue;
      }
    }
    try {
      const entries = await fsp.readdir(containerDir);
      if (isSharedContainer) {
        // Shared cross-instance temp worktree containers must only be removed when completely empty.
        if (entries.length === 0) {
          await fsp.rmdir(containerDir);
          removed.containers.push(containerDir);
        }
        continue;
      }
      const onlyLeaseFiles = entries.every(
        (name) => name === '.leaf-port-leases.json' || name === '.leaf-port-leases.lock',
      );
      if (entries.length === 0 || onlyLeaseFiles) {
        for (const name of entries) {
          await rmWithRetry(path.join(containerDir, name), { force: true }, { platform }).catch(() => {});
        }
        await fsp.rmdir(containerDir);
        removed.containers.push(containerDir);
      }
    } catch {
      // Non-empty or already removed.
    }
  }

  // 3. Delete eligible `leaf/*` and legacy branches and `refs/leaf/archive/*` soft-archive refs.
  const plannedDeleteBranches = new Set(
    branches.filter((b) => b.action === 'delete').map((b) => `${b.repo}:${b.branch}`),
  );
  // A failed archive must not fall through to an unconditional branch deletion
  // if the checkout was moved or its registration disappeared in the meantime.
  for (const wt of worktrees) {
    if (wt.archiveEligible && !removed.worktrees.includes(wt.path)) {
      plannedDeleteBranches.delete(`${wt.sourceRepo}:${wt.branch}`);
    }
  }
  let hasRemainingRepoArtifacts = false;
  for (const repo of landscape.knownRepos) {
    const liveBranches = await listRepoManagedBranches(repo, env);
    for (const b of liveBranches) {
      const key = `${repo}:${b.branch}`;
      if (b.checkedOut) {
        hasRemainingRepoArtifacts = true;
        if (plannedDeleteBranches.has(key)) {
          errors.push({
            target: key,
            error: `Managed branch ${b.branch} is still checked out after worktree cleanup`,
          });
        }
        continue;
      }
      if (!plannedDeleteBranches.has(key) || (!b.merged && !force)) {
        hasRemainingRepoArtifacts = true;
        continue;
      }
      try {
        const snapshot = snapshots.get(key);
        if (snapshot) {
          // Atomically verify the archive and original tip before deleting the branch.
          const deleted = await deleteManagedBranchAfterWorktreeRemoval(repo, b.branch, {
            snapshot: { ...snapshot, branch: b.branch, archived: true }, env,
          });
          if (!deleted) throw new Error(`Managed branch or recovery archive changed: ${b.branch}`);
        } else {
          const flag = b.merged ? '-d' : '-D';
          await withTransientGitLockRetry(() =>
            runCleanGit(repo, ['branch', flag, '--', b.branch], env),
          );
        }
        removed.branches.push(key);
      } catch (err) {
        hasRemainingRepoArtifacts = true;
        errors.push({
          target: key,
          error: errorMessage(err),
        });
      }
    }

    // Only delete refs from discovery at their original SHAs. Never delete
    // a recovery snapshot created by this uninstall or a concurrent cleanup.
    for (const arch of archiveRefs) {
      if (arch.repo !== repo || !arch.ref.startsWith(WORKTREE_ARCHIVE_REF_PREFIX)) continue;
      try {
        await withTransientGitLockRetry(() =>
          runCleanGit(repo, ['update-ref', '--no-deref', '-d', '--', arch.ref, arch.sha], env),
        );
        removed.archiveRefs.push(`${repo}:${arch.ref}`);
      } catch (err) {
        hasRemainingRepoArtifacts = true;
        errors.push({
          target: `${repo}:${arch.ref}`,
          error: errorMessage(err),
        });
      }
    }
  }

  // 4. Remove current-user Leaf temp directories.
  const updatedTempDirs: Array<{ readonly path: string; readonly action: 'remove'; readonly removed: boolean }> = [];
  for (const t of tempDirs) {
    try {
      const st = await fsp.lstat(t.path);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        updatedTempDirs.push({ ...t, removed: false });
        continue;
      }
      const root = path.dirname(t.path);
      const cleaned = await withFileLock(tempLock(root), async () => {
        if (sharedTempInUse(root)) return false;
        if (path.basename(t.path).startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX) &&
            !await isStaleLauncherControlDir(t.path, 60_000)) return false;
        await rmWithRetry(t.path, { recursive: true, force: true }, { platform });
        return true;
      });
      if (!cleaned) {
        skipped.push({ target: t.path, reason: 'shared_temp_in_use' });
        continue;
      }
      removed.tempDirs.push(t.path);
      updatedTempDirs.push({ ...t, removed: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        updatedTempDirs.push({ ...t, removed: false });
      } else {
        errors.push({ target: t.path, error: errorMessage(err) });
        updatedTempDirs.push({ ...t, removed: false });
      }
    }
  }

  // 5. Keep reports with retained data. Remove them first so a failure leaves the DB for a retry.
  let finalDataDirAction = dataDirAction;
  const hasRepoResiduals =
    hasRemainingRepoArtifacts ||
    worktrees.some((wt) => wt.action === 'remove' && pathEntryExists(wt.path));
  if (reportWorkspace && !hasRepoResiduals && errors.length === 0) {
    try {
      // A read-only parent would let recursive removal destroy the marker
      // and contents before failing to remove the bucket itself.
      await fsp.access(path.dirname(reportWorkspace), fs.constants.W_OK);
      if (await resolveReports() !== reportWorkspace) {
        throw new Error('Managed report workspace changed during uninstall');
      }
      await rmWithRetry(reportWorkspace, { recursive: true, force: true }, { platform });
      removed.reportWorkspace = true;
      // Other databases share this parent. Only an empty directory may be removed.
      await fsp.rmdir(path.dirname(reportWorkspace)).catch(() => {});
    } catch (err) {
      errors.push({ target: reportWorkspace, error: errorMessage(err) });
    }
  }
  if (finalDataDirAction === 'remove' && (hasRepoResiduals || errors.length > 0)) {
    finalDataDirAction = 'keep';
    skipped.push({
      target: dataDir,
      reason: 'retained_after_cleanup_error (re-run uninstall after resolving errors)',
    });
  }
  if (finalDataDirAction === 'remove') {
    try {
      await rmWithRetry(dataDir, { recursive: true, force: true }, { platform });
      removed.dataDir = true;
    } catch (err) {
      errors.push({ target: dataDir, error: errorMessage(err) });
    }
  }

  return buildUninstallResult({
    ok: errors.length === 0,
    dryRun: false,
    running: status.running,
    stopped: runtimeStopped,
    dataDirAction: finalDataDirAction,
    dataDirRemoved: removed.dataDir,
    tempDirsResult: updatedTempDirs,
  });
}

export function formatLeafUninstallHuman(report: LeafUninstallReport): string {
  const modeHeader = report.dryRun
    ? 'Leaf Agent Uninstall (dry-run preview — no changes made)'
    : `Leaf Agent Uninstall (${!report.ok ? 'completed with errors' : report.skipped.length ? 'completed with skips' : 'completed'})`;
  const lines = [modeHeader];

  if (report.runningInstance.running) {
    lines.push(
      report.dryRun
        ? `  Runtime:    running (pid ${report.runningInstance.pid ?? 'unknown'}) — will stop before cleanup`
        : `  Runtime:    ${report.runningInstance.stopped ? 'stopped' : 'still running'} (pid ${report.runningInstance.pid ?? 'unknown'})`,
    );
  }

  const dataVerb =
    report.dataDir.action === 'remove'
      ? report.dryRun
        ? 'would remove'
        : report.dataDir.removed
          ? 'removed'
          : 'failed'
      : report.dataDir.action;
  lines.push(
    `  Data dir:   ${report.dataDir.path} (${dataVerb}${report.dataDir.exists ? `, ${formatBytesHuman(report.dataDir.bytes)}` : ''})`,
  );
  if (report.reportWorkspace) {
    const { path, action, removed } = report.reportWorkspace;
    const verb = action === 'keep' ? 'keep' : report.dryRun ? 'would remove' : removed ? 'removed' : 'failed';
    lines.push(`  Reports:    ${path} (${verb})`);
  }

  const removableWts = report.worktrees.filter((w) => w.action === 'remove');
  const skippedWts = report.worktrees.filter((w) => w.action !== 'remove');
  lines.push(
    `  Worktrees:  ${removableWts.length} ${report.dryRun ? 'to remove' : 'targeted'}` +
      `${!report.dryRun ? ` (${report.removed.worktrees.length} removed)` : ''}` +
      `${skippedWts.length > 0 ? `, ${skippedWts.length} skipped` : ''}`,
  );
  const removedWtSet = new Set(report.removed.worktrees);
  for (const wt of report.worktrees) {
    const tag =
      wt.action === 'remove'
        ? report.dryRun
          ? (wt.archiveEligible ? '[archive then remove]' : '[remove]')
          : removedWtSet.has(wt.path)
            ? '[removed]'
            : '[failed]'
        : wt.action === 'skip_dirty'
          ? '[skip: dirty or unreadable]'
          : wt.action === 'skip_unverified'
            ? '[skip: unverified]'
            : '[skip: unmerged]';
    lines.push(`    ${tag} ${wt.path}${wt.branch ? ` (${wt.branch})` : ''}`);
    if (wt.archiveRef) lines.push(`      Recovery ref: ${wt.archiveRef} (${wt.sourceRepo})`);
  }
  if (report.emptyContainers.length > 0) {
    lines.push(
      `  Containers: ${report.emptyContainers.length} empty worktree dir(s) ${report.dryRun ? 'to remove' : `(${report.removed.containers.length} removed)`}`,
    );
    for (const c of report.emptyContainers) {
      lines.push(`    - ${c}`);
    }
  }

  const deletableBranches = report.branches.filter((b) => b.action === 'delete');
  const skippedBranches = report.branches.filter((b) => b.action !== 'delete');
  lines.push(
    `  Branches:   ${deletableBranches.length} leaf/* ${report.dryRun ? 'to delete' : `(${report.removed.branches.length} deleted)`}` +
      `${skippedBranches.length > 0 ? `, ${skippedBranches.length} skipped` : ''}`,
  );
  for (const b of report.branches) {
    const tag =
      b.action === 'delete'
        ? '[delete]'
        : b.action === 'skip_checked_out'
          ? '[skip: checked-out]'
          : '[skip: unmerged]';
    lines.push(`    ${tag} ${b.branch} (${b.repo})`);
  }

  lines.push(
    `  Archives:   ${report.archiveRefs.length} refs/leaf/archive/* ${report.dryRun ? 'to delete' : `(${report.removed.archiveRefs.length} deleted)`}`,
  );
  for (const a of report.archiveRefs) {
    lines.push(`    - ${a.ref} (${a.repo})`);
  }

  lines.push(
    `  Temp dirs:  ${report.tempDirs.length} ${report.dryRun ? 'to remove' : `(${report.removed.tempDirs.length} removed)`}`,
  );
  for (const t of report.tempDirs) {
    lines.push(`    - ${t.path}`);
  }

  for (const item of report.skipped) {
    if (item.reason === 'contains_data_repo_or_worktree') {
      lines.push(`    [skip: contains data, repository or worktree] ${item.target}`);
    }
  }

  if (report.errors.length > 0) {
    lines.push(`  Errors (${report.errors.length}):`);
    for (const e of report.errors) {
      lines.push(`    ! ${e.target}: ${e.error}`);
    }
  }

  if (report.dataDir.action === 'keep' && !report.keepData) {
    lines.push(
      report.errors.length > 0
        ? 'Data retained so cleanup can be retried after resolving errors.'
        : 'Data retained to rediscover skipped worktrees and branches on retry.',
    );
  }
  if (report.dryRun) {
    lines.push('Re-run with `leaf uninstall --apply` (or `--yes`) to execute cleanup.');
  }
  if (
    skippedWts.some(
      (w) =>
        (w.action === 'skip_dirty' && w.archiveEligible) ||
        w.action === 'skip_unmerged' ||
        (w.action === 'skip_unverified' && w.status === 'residual_dangling'),
    ) ||
    skippedBranches.some((b) => b.action === 'skip_unmerged')
  ) {
    lines.push(
      'Pass `--force` as well to archive and remove eligible dirty managed worktrees, and to discard clean unmerged or dangling managed worktrees/branches.',
    );
  }
  return `${lines.join('\n')}\n`;
}

const LEAF_STATUS_HELP = `leaf status — Inspect local Leaf Agent runtime, port, data directory, and worktrees

Usage:
  leaf status [options]

Options:
  --data-dir <dir>       Data directory (default: ${DATA_DIR_HELP})
  --state-db <path>      Override the recorded state database for inspection
  --gateway-url <url>    Explicit Gateway URL to probe /healthz
  --repo <dir>           Additional git repository to scan for worktrees/refs (repeatable)
  --timeout-ms <ms>      Probe timeout in milliseconds (default: ${DEFAULT_PROBE_TIMEOUT_MS})
  --json                 Emit machine-readable JSON output
  -h, --help             Show this help
`;

const LEAF_STOP_HELP = `leaf stop — Safely stop the Leaf Agent runtime on this host

Usage:
  leaf stop [options]

Options:
  --data-dir <dir>       Data directory (default: ${DATA_DIR_HELP})
  --timeout-ms <ms>      Graceful shutdown wait timeout in milliseconds (default: ${DEFAULT_STOP_TIMEOUT_MS})
  --force                Escalate to SIGKILL if graceful shutdown times out
  --json                 Emit machine-readable JSON output
  -h, --help             Show this help
`;

const LEAF_UNINSTALL_HELP = `leaf uninstall — Cleanly remove Leaf Agent local data, cross-repo worktrees, git refs, and temp dirs

Usage:
  leaf uninstall [--dry-run | --apply | --yes] [options]

Options:
  --dry-run              Preview items to be cleaned without deleting anything (default)
  --apply, --yes         Execute cleanup safely (stops running local service first)
  --data-dir <dir>       Data directory (default: ${DATA_DIR_HELP})
  --state-db <path>      Select the database for worktree discovery and managed report cleanup
  --repo <dir>           Additional git repository to scan for managed worktrees and leaf/* refs (repeatable)
  --keep-data            Keep the local data directory and managed reports while cleaning worktrees/refs/tmp
  --force                Archive eligible dirty worktrees under <data-dir>/worktrees before removal
                         Back up ignored files and local secrets separately. New recovery refs are listed.
                         Also discard clean unmerged or dangling managed worktrees and leaf/* branches
                         Unverifiable directories and dirty worktrees outside that scope remain protected
  --json                 Emit machine-readable JSON output
  -h, --help             Show this help
`;

function parseIntStrict(raw: string, flag: string, min: number, max: number): number {
  const n = parseStrictUint(raw, min, max);
  if (n === null) {
    throw new Error(`Invalid integer flag ${flag}=${raw} (expected ${min}..${max})`);
  }
  return n;
}

function validateNonEmptyLifecycleFlags(
  values: Record<string, unknown>,
  cmdLabel: string,
  stderr: (chunk: string) => void,
): boolean {
  for (const [flag, desc] of [
    ['data-dir', 'directory path'],
    ['state-db', 'file path'],
    ['gateway-url', 'URL'],
  ] as const) {
    if (typeof values[flag] === 'string' && !values[flag].trim()) {
      stderr(`${cmdLabel}: --${flag} requires a non-empty ${desc}\n`);
      return false;
    }
  }
  if (Array.isArray(values.repo) && (values.repo as string[]).some((r) => !r.trim())) {
    stderr(`${cmdLabel}: --repo requires a non-empty directory path\n`);
    return false;
  }
  return true;
}

export async function runLeafStatusCli(
  argv: string[],
  io: LocalLifecycleCliIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = cliErrorWriter(argv, io.stderr);
  const parsed = parseStrictCliArgs(argv, 'leaf status', stderr, {
    help: { type: 'boolean', short: 'h', default: false },
    json: { type: 'boolean', default: false },
    'data-dir': { type: 'string' },
    'state-db': { type: 'string' },
    'gateway-url': { type: 'string' },
    repo: { type: 'string', multiple: true },
    'timeout-ms': { type: 'string' },
  });
  if (!parsed) return 2;

  if (parsed.values.help) {
    stdout(LEAF_STATUS_HELP);
    return 0;
  }
  if (!validateNonEmptyLifecycleFlags(parsed.values, 'leaf status', stderr)) {
    return 2;
  }

  let timeoutMs: number | undefined;
  try {
    if (typeof parsed.values['timeout-ms'] === 'string') {
      timeoutMs = parseIntStrict(parsed.values['timeout-ms'], '--timeout-ms', 100, 60_000);
    }
  } catch (err) {
    stderr(`leaf status: ${errorMessage(err)}\n`);
    return 2;
  }

  const report = await inspectLeafStatus({
    dataDir: typeof parsed.values['data-dir'] === 'string' ? parsed.values['data-dir'] : undefined,
    stateDbPath: typeof parsed.values['state-db'] === 'string' ? parsed.values['state-db'] : undefined,
    gatewayUrl: typeof parsed.values['gateway-url'] === 'string' ? parsed.values['gateway-url'] : undefined,
    extraRepos: Array.isArray(parsed.values.repo) ? (parsed.values.repo as string[]) : undefined,
    timeoutMs,
    env: io.env ?? process.env,
    now: io.now?.(),
  });

  if (parsed.values.json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout(formatLeafStatusHuman(report));
  }
  return 0;
}

export async function runLeafStopCli(
  argv: string[],
  io: LocalLifecycleCliIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = cliErrorWriter(argv, io.stderr);
  const parsed = parseStrictCliArgs(argv, 'leaf stop', stderr, {
    help: { type: 'boolean', short: 'h', default: false },
    json: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    'data-dir': { type: 'string' },
    'timeout-ms': { type: 'string' },
  });
  if (!parsed) return 2;

  if (parsed.values.help) {
    stdout(LEAF_STOP_HELP);
    return 0;
  }
  if (!validateNonEmptyLifecycleFlags(parsed.values, 'leaf stop', stderr)) {
    return 2;
  }

  let timeoutMs: number | undefined;
  try {
    if (typeof parsed.values['timeout-ms'] === 'string') {
      timeoutMs = parseIntStrict(parsed.values['timeout-ms'], '--timeout-ms', 100, 120_000);
    }
  } catch (err) {
    stderr(`leaf stop: ${errorMessage(err)}\n`);
    return 2;
  }

  const res = await stopLeafLocalRuntime({
    dataDir: typeof parsed.values['data-dir'] === 'string' ? parsed.values['data-dir'] : undefined,
    timeoutMs,
    force: parsed.values.force === true,
    env: io.env ?? process.env,
    platform: io.platform ?? process.platform,
  });

  if (parsed.values.json) {
    stdout(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.ok) {
    stdout(formatLeafStopHuman(res));
  } else {
    stderr(formatLeafStopHuman(res));
  }
  return res.ok ? 0 : 1;
}

export async function runLeafUninstallCli(
  argv: string[],
  io: LocalLifecycleCliIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = cliErrorWriter(argv, io.stderr);
  const parsed = parseStrictCliArgs(argv, 'leaf uninstall', stderr, {
    help: { type: 'boolean', short: 'h', default: false },
    json: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    apply: { type: 'boolean', default: false },
    yes: { type: 'boolean', short: 'y', default: false },
    force: { type: 'boolean', default: false },
    'keep-data': { type: 'boolean', default: false },
    'data-dir': { type: 'string' },
    'state-db': { type: 'string' },
    repo: { type: 'string', multiple: true },
  });
  if (!parsed) return 2;

  if (parsed.values.help) {
    stdout(LEAF_UNINSTALL_HELP);
    return 0;
  }
  if (!validateNonEmptyLifecycleFlags(parsed.values, 'leaf uninstall', stderr)) {
    return 2;
  }

  const explicitDryRun = parsed.values['dry-run'] === true;
  const applyRequested = parsed.values.apply === true || parsed.values.yes === true;
  if (explicitDryRun && applyRequested) {
    stderr('leaf uninstall: Cannot combine --dry-run with --apply/--yes.\n');
    return 2;
  }

  const report = await runLeafUninstall({
    dataDir: typeof parsed.values['data-dir'] === 'string' ? parsed.values['data-dir'] : undefined,
    stateDbPath: typeof parsed.values['state-db'] === 'string' ? parsed.values['state-db'] : undefined,
    extraRepos: Array.isArray(parsed.values.repo) ? (parsed.values.repo as string[]) : undefined,
    dryRun: !applyRequested,
    force: parsed.values.force === true,
    keepData: parsed.values['keep-data'] === true,
    env: io.env ?? process.env,
    platform: io.platform ?? process.platform,
    now: io.now?.(),
  });

  if (parsed.values.json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout(formatLeafUninstallHuman(report));
  }
  return report.ok ? 0 : 1;
}

function parseBackupArgs(command: 'export' | 'import', args: string[]) {
  const stderr = cliErrorWriter(args);
  const label = `leaf ${command}`;
  const parsed = parseStrictCliArgs(args, label, stderr, {
    ...(command === 'export' && { 'include-attachments': { type: 'boolean' as const }, markdown: { type: 'boolean' as const }, issue: { type: 'string' as const } }),
    'data-dir': { type: 'string' },
    'state-db': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  }, command === 'import' ? 'allow' : command === 'export' ? 'allow' : false);
  if (!parsed) return null;
  const { values, positionals } = parsed;
  const data = typeof values['data-dir'] === 'string' ? values['data-dir'] : undefined;
  const file = typeof values['state-db'] === 'string' ? values['state-db'] : undefined;
  if (data?.trim() === '' || file?.trim() === '') {
    stderr(`${label}: Expected a non-empty workspace path.\n`);
    return null;
  }
  if (data && file) {
    stderr(`${label}: Choose either --data-dir or --state-db.\n`);
    return null;
  }
  return { data, file, positionals, values, stderr };
}

function isReadableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export async function runLeafExportCli(args: string[]): Promise<number> {
  const parsed = parseBackupArgs('export', args);
  if (!parsed) return 2;
  const { values, data, stderr } = parsed;
  if (values.help) {
    process.stdout.write('leaf export [--markdown [--issue <I...>]] [--include-attachments] [--data-dir <dir> | --state-db <path>] > workspace.json\n');
    process.stdout.write('By default only records are exported. --include-attachments embeds unredacted uploads and reports as Base64 (25 MiB each).\n');
    return 0;
  }
  const markdown = values.markdown === true;
  const issueId = typeof values.issue === 'string' ? values.issue.trim() : undefined;
  if (markdown) {
    if (values['include-attachments'] === true) { stderr('leaf export: --markdown cannot be combined with --include-attachments.\n'); return 2; }
    if (parsed.positionals.length > 0) { stderr('leaf export: use --issue <I...> to select a work item for Markdown export.\n'); return 2; }
  } else if (parsed.positionals.length > 0 || issueId) {
    stderr('leaf export: positional arguments and --issue require --markdown.\n'); return 2;
  }
  const file = parsed.file ?? resolveLifecycleTargets(data, process.env).stateDbPath;
  if (!isReadableFile(file)) {
    stderr(`leaf export: No readable workspace database at ${file}. Run \`leaf up\` to initialize a workspace or specify an existing one with --data-dir or --state-db.\n`);
    return 1;
  }
  if (markdown) {
    const { withReadOnlyDb, exportWorkspaceMarkdown } = await import('../../store/src/index.ts');
    const markdownText = withReadOnlyDb(file, db => exportWorkspaceMarkdown(db, { issueId }));
    process.stdout.write(markdownText);
    if (!markdownText.endsWith('\n')) process.stdout.write('\n');
    return 0;
  }
  const { exportWorkspace } = await import('../../store/src/index.ts');
  const includeAttachments = values['include-attachments'] === true;
  if (!includeAttachments) process.stderr.write('Records only. Use --include-attachments to embed original, unredacted uploads and reports.\n');
  let historicalWorkFileRoots: string[] | undefined;
  let tracesDir: string | undefined;
  if (includeAttachments) {
    // Reuse the preview policy, scoped to the requested workspace even when
    // the invoking shell points at another running instance.
    const { loadGatewayConfig } = await import('../../gateway/src/index.ts');
    const env = data || parsed.file
      ? { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
          LEAF_DATA_DIR: path.dirname(path.resolve(file)), LEAF_WORK_FILE_ROOTS: process.env.LEAF_WORK_FILE_ROOTS }
      : process.env;
    ({ historicalWorkFileRoots, tracesDir } = loadGatewayConfig({ stateDbPath: file }, env));
  }
  for await (const chunk of exportWorkspace(file, {
    includeAttachments, historicalWorkFileRoots, tracesDir,
    onIncomplete: () => process.stderr.write('Some files were omitted. Check attachments and reportFiles before removing originals.\n'),
  })) {
    await new Promise<void>((resolve, reject) =>
      process.stdout.write(chunk, error => error ? reject(error) : resolve()));
  }
  return 0;
}

export async function runLeafImportCli(args: string[]): Promise<number> {
  const parsed = parseBackupArgs('import', args);
  if (!parsed) return 2;
  const { data, file, values, positionals, stderr } = parsed;
  const usage = 'leaf import <workspace.json> [--data-dir <dir> | --state-db <path>]';
  if (values.help) {
    process.stdout.write(usage + '\nRestore trusted history and files into an empty, stopped workspace. Existing data is never replaced.\n');
    return 0;
  }
  const backup = positionals[0];
  if (positionals.length !== 1 || !backup?.trim()) {
    stderr(`leaf import: Expected one backup file. Usage: ${usage}\n`);
    return 2;
  }
  if (!isReadableFile(backup)) {
    stderr(`leaf import: Expected a readable regular backup file at ${backup}.\n`);
    return 1;
  }
  const targets = resolveLifecycleTargets(data, process.env);
  const workspace = path.resolve(file ?? targets.stateDbPath);
  const dataDir = file ? path.dirname(workspace) : targets.dataDir;
  fs.mkdirSync(path.join(dataDir, 'run'), { recursive: true, mode: 0o700 });
  const startupLocks = [path.join(dataDir, 'run', 'startup.lock')];
  if (!data && targets.dataDir !== dataDir && fs.existsSync(path.join(targets.dataDir, 'run'))) {
    startupLocks.push(path.join(targets.dataDir, 'run', 'startup.lock'));
  }

  return withOrderedFileLocks(startupLocks, async () => {
    const runtime = await inspectLocalRuntime({
      dataDir,
      stateDbPath: workspace,
      hasExplicitDataDir: Boolean(data),
      env: process.env,
      timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    });
    if (runtime.pidAlive || runtime.desktopAlive || runtime.kernelReachable) {
      throw new Error('Workspace is running. Restore in Settings or stop Leaf first.');
    }
    if (!data && targets.dataDir !== dataDir) {
      const otherRuntime = readLocalInlineRuntimeState(targets.dataDir);
      if (
        otherRuntime &&
        sameDataDirPath(otherRuntime.stateDbPath, workspace, process.platform) &&
        (ownerAlive(otherRuntime) || (await probeKernelSocket(otherRuntime.socketPath, DEFAULT_PROBE_TIMEOUT_MS)))
      ) {
        throw new Error('Workspace is running. Restore in Settings or stop Leaf first.');
      }
    }

    const canonicalWorkspace = fs.lstatSync(workspace, { throwIfNoEntry: false })
      ? fs.realpathSync(workspace)
      : path.join(fs.realpathSync(path.dirname(workspace)), path.basename(workspace));
    const kernelLockPath = `${canonicalWorkspace}-kernel.lock`;
    const [{ DatabaseSync }, { stageWorkspaceBackup, resolveDefaultRootWorkDir, restoreWorkspaceOffline }] =
      await Promise.all([import('node:sqlite'), import('../../kernel/src/index.ts')]);

    const assertKernelWriterLockFree = (): void => {
      if (!fs.lstatSync(kernelLockPath, { throwIfNoEntry: false })) return;
      const probe = new DatabaseSync(kernelLockPath, { readOnly: true, timeout: 0 });
      try {
        probe.prepare('SELECT count(*) FROM sqlite_master').get();
      } catch (err) {
        const errcode = (err as { errcode?: unknown } | null)?.errcode;
        if (typeof errcode === 'number' && (errcode & 0xff) === 5) {
          throw new Error('Workspace is running. Restore in Settings or stop Leaf first.');
        }
        throw err;
      } finally {
        try { probe.close(); } catch { /* ignore */ }
      }
    };

    assertKernelWriterLockFree();

    const { result, files, incomplete } = await stageWorkspaceBackup(
      workspace,
      fs.createReadStream(backup),
      async (target) => {
        assertKernelWriterLockFree();
        const defaultRoot = resolveDefaultRootWorkDir({
          dataDir,
          settingsPath: file ? path.join(dataDir, 'settings.json') : targets.settingsPath,
          env: data || file ? { ...process.env, LEAF_WORKSPACE_DIR: path.join(dataDir, 'workspace') } : process.env,
        });
        return restoreWorkspaceOffline(target, defaultRoot);
      },
    );
    process.stdout.write(`Restored ${result.issues} issues, ${result.messages} messages and ${files} files.\n`);
    if (incomplete) process.stderr.write('Legacy or incomplete backup. Some original files may be missing.\n');
    return 0;
  });
}
