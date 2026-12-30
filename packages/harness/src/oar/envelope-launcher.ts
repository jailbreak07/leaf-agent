// Zero-fork ProcessEnvelope runtime launcher and host control-dir manager for `@botiverse/oar`.
// Invoked via static 0755 `packages/harness/bin/leaf-oar-launcher(.cmd)` (`noexec` /tmp safe)
// with a private 0700 host control dir OUTSIDE the child's writable TMPDIR.
// Zero top-level await; imports only node:*, @leaf/platform barrel, and ./sandbox-policy.ts.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyHeadlessPagerEnvInPlace,
  hasOarRpcPipe,
  hasProcessEnvelopeId,
  isMainModuleUrl,
  isProcessAlive,
  OAR_LAUNCHER_CTRL_DIR_PREFIX,
  ProcessEnvelope,
  readLinuxProcessChildren, readProcessIdentity,
  redactSecrets,
  reapProcessTree,
  signalPidVerified,
  sweepProcessEnvelopeFallback,
  sweepStaleLauncherControlDirs,
  verifyProcessIdentity,
  writeAtomicPrivateFileSync,
  type ProcessEnvelopeOptions,
  type ProcessIdentity,
} from '../../../platform/src/index.ts';
import {
  buildStandaloneBwrapCommand,
  buildStandaloneReadOnlySeatbeltProfile,
  extractOarTempFilePaths,
  extractOarRpcDirectoryPaths,
  filterAcpInboundLine,
  filterAcpOutboundLine,
  injectRoBindsIntoExistingBwrap,
  injectRwBindsIntoExistingBwrap,
  safeRealpath,
  wireLineSplitter,
  type EnvelopeLaunchSpec,
  type SeatbeltReadOnlySpec,
  type StandaloneReadOnlySeatbeltOptions,
} from './sandbox-policy.ts';

export * from './sandbox-policy.ts';

export const LEAF_OAR_ENVELOPE_SPEC_ENV = 'LEAF_OAR_ENVELOPE_SPEC';
export const LEAF_OAR_NODE_BIN_ENV = 'LEAF_OAR_NODE_BIN';
export const LEAF_OAR_LAUNCHER_PATH_ENV = 'LEAF_OAR_LAUNCHER_PATH';

export interface EnvelopeLaunchMeta {
  readonly pid: number | null;
  readonly startTime?: string | null;
  readonly launcherPid: number;
  readonly launcherStartTime?: string | null;
  readonly envelopeId?: string;
  readonly args: readonly string[];
  readonly spawnedBin: string;
  readonly spawnedArgs: readonly string[];
}

export interface TerminateLauncherIdentityOptions {
  readonly launcherStartTime?: string | null;
  readonly childStartTime?: string | null;
  /** When true (e.g. disk `meta.json` recovery), refuses unverified child SIGKILL if both `envelopeId` and `childStartTime` are absent. */
  readonly requireVerifiedChild?: boolean;
}

export interface LauncherControlDirHandle {
  readonly dirPath: string;
  readonly shimPath: string;
  readonly launcherPath: string;
  readonly specPath: string;
  readonly metaPath: string;
  readonly seatbeltProfilePath?: string;
  cleanup(): Promise<void>;
}

export { sweepStaleLauncherControlDirs };

const PARENT_POLL_INTERVAL_MS = 500;
const STDOUT_DRAIN_TIMEOUT_MS = 500;

const LIGHTWEIGHT_LAUNCHER_RUNTIME_NAME = 'leaf-oar-launcher-runtime.mjs';

/**
 * Resolves the lightweight pure-ESM OAR runtime launcher (`packages/harness/bin/leaf-oar-launcher-runtime.mjs`)
 * across src, dist, and bundled layouts, falling back to `envelope-launcher.{js,ts}` if absent.
 */
export function resolveEnvelopeLauncherPath(): string {
  const selfFile = fileURLToPath(import.meta.url);
  const selfDir = path.dirname(selfFile);
  const relativeRuntime = path.resolve(selfDir, '..', '..', 'bin', LIGHTWEIGHT_LAUNCHER_RUNTIME_NAME);
  if (fs.existsSync(relativeRuntime)) return relativeRuntime;

  let cur = selfDir;
  for (let i = 0; i < 8; i += 1) {
    const binRuntime = path.join(cur, 'packages', 'harness', 'bin', LIGHTWEIGHT_LAUNCHER_RUNTIME_NAME);
    if (fs.existsSync(binRuntime)) return binRuntime;
    const distPath = path.join(cur, 'packages', 'harness', 'dist', 'oar', 'envelope-launcher.js');
    if (fs.existsSync(distPath)) return distPath;
    const srcPath = path.join(cur, 'packages', 'harness', 'src', 'oar', 'envelope-launcher.ts');
    if (fs.existsSync(srcPath)) return srcPath;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const ext = path.extname(selfFile);
  const preferred = path.join(selfDir, `envelope-launcher${ext === '.js' ? '.js' : '.ts'}`);
  if (fs.existsSync(preferred)) return preferred;
  const alt = path.join(selfDir, `envelope-launcher${ext === '.js' ? '.ts' : '.js'}`);
  if (fs.existsSync(alt)) return alt;
  return preferred;
}

/** Resolves the static 0755 launcher shim on the installed package filesystem (`noexec` /tmp safe). */
export function resolveStaticLauncherShimPath(platform: NodeJS.Platform = process.platform): string {
  const shimName = platform === 'win32' ? 'leaf-oar-launcher.cmd' : 'leaf-oar-launcher';
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const relativeCandidate = path.resolve(selfDir, '..', '..', 'bin', shimName);
  if (fs.existsSync(relativeCandidate)) return relativeCandidate;

  let cur = selfDir;
  for (let i = 0; i < 8; i += 1) {
    const candidate = path.join(cur, 'packages', 'harness', 'bin', shimName);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  throw new Error(`Missing static OAR envelope launcher shim: packages/harness/bin/${shimName}`);
}

// OAR ignores the .cmd body and resolves a JS shim with its sibling node.exe
// or bare "node". Keep the paired CLI PATH intact and pin only the launcher.
export async function resolveWindowsLauncherShim(
  packageShim: string,
  controlDir: string,
  nodeBin = process.execPath,
): Promise<string> {
  if (!path.isAbsolute(nodeBin)) throw new Error('Expected an absolute Node executable');
  const nodeDir = path.resolve(path.dirname(packageShim), '../../../node');
  const bundled = path.join(nodeDir, 'node.exe');
  const name = path.basename(packageShim);
  const entry = name.replace(/\.cmd$/i, '.mjs');
  if (path.relative(bundled, nodeBin) === '') {
    for (const file of [bundled, path.join(nodeDir, name), path.join(nodeDir, entry)]) {
      if (!fs.statSync(file).isFile()) throw new Error(`Missing bundled OAR launcher file: ${file}`);
    }
    return path.join(nodeDir, name);
  }

  // Standalone CLI or explicit Node override. Never write into the user's
  // Node installation. A different volume may require copying instead of linking.
  const sibling = path.join(controlDir, 'node.exe');
  await fsp.link(nodeBin, sibling).catch(() => fsp.copyFile(nodeBin, sibling, fs.constants.COPYFILE_EXCL));
  for (const file of [name, entry]) {
    await fsp.copyFile(path.join(path.dirname(packageShim), file), path.join(controlDir, file));
  }
  return path.join(controlDir, name);
}

/**
 * Allocates a private 0700 host control directory OUTSIDE the child's writable TMPDIR
 * for the launch spec and metadata. On POSIX the executable stays in the package
 * so the launcher also works with a noexec /tmp.
 */
export async function createLauncherControlDir(params: {
  readonly spec: EnvelopeLaunchSpec;
  readonly seatbeltWritablePaths?: readonly string[];
  readonly seatbeltSandboxExecBin?: string;
  readonly seatbeltOptions?: StandaloneReadOnlySeatbeltOptions;
}): Promise<LauncherControlDirHandle> {
  let shimPath = resolveStaticLauncherShimPath();
  const launcherPath = resolveEnvelopeLauncherPath();
  const hostTmp = os.tmpdir();
  await fsp.mkdir(hostTmp, { recursive: true });
  // A Windows ownership check may need PowerShell. Do not hold up a new
  // session while unrelated stale directories are being inspected.
  void sweepStaleLauncherControlDirs(hostTmp);
  const dirPath = await fsp.mkdtemp(path.join(hostTmp, OAR_LAUNCHER_CTRL_DIR_PREFIX));
  try {
    // Stamp before copying the Windows shim and before the launcher can
    // publish meta.json. The runtime may be killed between those steps.
    writeAtomicPrivateFileSync(path.join(dirPath, 'owner.json'), JSON.stringify({
      pid: process.pid,
      createdAt: Date.now(),
      startTime: process.platform === 'linux' ? readProcessIdentity(process.pid)?.startTime : undefined,
    }), { ensureDir: false, verifyParentStrict: true });
    if (process.platform === 'win32') shimPath = await resolveWindowsLauncherShim(shimPath, dirPath);
  } catch (error) {
    await fsp.rm(dirPath, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  if (process.platform !== 'win32') await fsp.chmod(dirPath, 0o700).catch(() => {});

  let seatbeltReadOnly: SeatbeltReadOnlySpec | undefined = params.spec.seatbeltReadOnly;
  let seatbeltProfilePath: string | undefined;
  if (!seatbeltReadOnly && params.seatbeltSandboxExecBin) {
    seatbeltProfilePath = path.join(dirPath, 'readonly.sb');
    const writablePaths = params.seatbeltWritablePaths ?? [];
    const effectiveOptions: StandaloneReadOnlySeatbeltOptions = {
      ...(params.seatbeltOptions ?? {}),
      cwd: params.seatbeltOptions?.cwd ?? params.spec.cwd,
      controlDir: dirPath,
    };
    const profileText = buildStandaloneReadOnlySeatbeltProfile(writablePaths, effectiveOptions);
    await fsp.writeFile(seatbeltProfilePath, profileText, { encoding: 'utf8', mode: 0o600 });
    // Persist serializable options (without full hostEnv) so runLauncher() can regenerate
    // the profile if `@botiverse/oar` passes runtime `--system-prompt-file` / `--mcp-config` files.
    const { hostEnv: _omittedHostEnv, ...serializableOpts } = effectiveOptions;
    seatbeltReadOnly = {
      sandboxExecBin: params.seatbeltSandboxExecBin,
      profilePath: seatbeltProfilePath,
      writablePaths,
      options: serializableOpts,
    };
  }

  const metaPath = path.join(dirPath, 'meta.json');
  const specPath = path.join(dirPath, 'spec.json');
  const hostTmpDir = safeRealpath(hostTmp) ?? path.resolve(hostTmp);
  const finalSpec: EnvelopeLaunchSpec = {
    ...params.spec,
    metaPath,
    hostTmpDir: params.spec.hostTmpDir ?? hostTmpDir,
    ...(seatbeltReadOnly ? { seatbeltReadOnly } : {}),
  };
  await fsp.writeFile(specPath, JSON.stringify(finalSpec), { encoding: 'utf8', mode: 0o600 });

  let cleaned = false;
  return {
    dirPath,
    shimPath,
    launcherPath,
    specPath,
    metaPath,
    ...(seatbeltProfilePath ? { seatbeltProfilePath } : {}),
    async cleanup(): Promise<void> {
      if (cleaned) return;
      cleaned = true;
      await fsp.rm(dirPath, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export function readLauncherMetaSync(metaPath: string): EnvelopeLaunchMeta | null {
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as EnvelopeLaunchMeta;
  } catch {
    return null;
  }
}

/**
 * OAR sees the launcher as its root. The envelope's detached Codex process
 * looks like a pre-existing external process group, so OAR spares its entire
 * subtree. Repeat the ownership check at the verified inner CLI boundary.
 */
export function trackCodexEnvelopeTurn(meta: EnvelopeLaunchMeta | null) {
  if (process.platform !== 'linux' || !meta?.pid || !meta.envelopeId) return;
  let root = readProcessIdentity(meta.pid);
  if (!root || root.ppid !== meta.launcherPid || !hasProcessEnvelopeId(root.pid, meta.envelopeId)) return;
  try {
    if (fs.readlinkSync(`/proc/${root.pid}/exe`).endsWith('/leaf-proc')) {
      const children = readLinuxProcessChildren(root);
      if (children?.length !== 1) return;
      root = children[0]!;
    }
  } catch { return; }
  const cli = root;
  if (cli.pgid !== cli.pid) return;
  // Follow in-group CLI wrappers, but never descend into an earlier detached
  // job (including an MCP server). An incomplete baseline proves nothing.
  const before = new Set<number>();
  const parents = [cli];
  // Only processes already carrying the CLI protocol may be launch wrappers.
  // Never follow a helper's new children or a new group created by an old PID.
  try {
    const output = (pid: number) => fs.readlinkSync(`/proc/${pid}/fd/1`);
    const stream = output(cli.pid);
    for (const parent of parents) {
      const children = readLinuxProcessChildren(parent);
      if (!children) return;
      for (const child of children) {
        before.add(child.pid);
        if (child.pgid === cli.pgid && output(child.pid) === stream) parents.push(child);
      }
    }
  } catch { return; }
  let targets: ProcessIdentity[] | undefined;
  return {
    abort() {
      targets ??= parents.flatMap(parent => readLinuxProcessChildren(parent) ?? [])
        .filter(child => child.pid === child.pgid && !before.has(child.pid));
    },
    cancelled() {
      for (const child of targets ?? []) {
        reapProcessTree(child.pid, { expectedStartTime: child.startTime, detached: true, graceMs: 250 });
      }
    },
  };
}

async function reapDetachedChildGroupSigkill(
  childPid: number | null | undefined,
  envelopeId?: string,
  opts: {
    childIdentity?: ProcessIdentity | null;
    requireVerifiedChild?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): Promise<void> {
  const platform = opts.platform ?? process.platform;
  const hasValidChild = typeof childPid === 'number' && Number.isInteger(childPid) && childPid > 1;
  const normalizedEnvId = typeof envelopeId === 'string' && envelopeId.trim() ? envelopeId.trim() : undefined;

  if (normalizedEnvId) {
    if (platform === 'win32') {
      await sweepProcessEnvelopeFallback({
        envelopeId: normalizedEnvId,
        ...(hasValidChild ? { rootPid: childPid } : {}),
        ...(opts.childIdentity ? { rootIdentity: opts.childIdentity } : {}),
        reason: 'explicit-stop',
        graceMs: 250,
        drainTimeoutMs: 2_000,
        platform: 'win32',
      }).catch(() => {});
      return;
    }

    if (opts.childIdentity) {
      await sweepProcessEnvelopeFallback({
        envelopeId: normalizedEnvId,
        ...(hasValidChild ? { rootPid: childPid, rootPgid: childPid } : {}),
        rootIdentity: opts.childIdentity,
        reason: 'explicit-stop',
        graceMs: 100,
        drainTimeoutMs: 2_000,
        platform,
      }).catch(() => {});
      return;
    }

    if (hasValidChild) {
      const liveChild = readProcessIdentity(childPid, { platform });
      if (!liveChild) {
        // Child leader already exited; sweep surviving same-pgid & LEAF_ENVELOPE_ID orphans
        // with `reason: 'child-exit'` so any recycled untagged `childPid` is blocked.
        await sweepProcessEnvelopeFallback({
          envelopeId: normalizedEnvId,
          rootPgid: childPid,
          reason: 'child-exit',
          graceMs: 100,
          drainTimeoutMs: 2_000,
          platform,
        }).catch(() => {});
        return;
      }
      if (hasProcessEnvelopeId(childPid, normalizedEnvId)) {
        await sweepProcessEnvelopeFallback({
          envelopeId: normalizedEnvId,
          rootPid: childPid,
          rootPgid: childPid,
          rootIdentity: liveChild,
          reason: 'explicit-stop',
          graceMs: 100,
          drainTimeoutMs: 2_000,
          platform,
        }).catch(() => {});
        return;
      }
      // `childPid` is alive without matching `LEAF_ENVELOPE_ID` -> PID was recycled!
      // Block `childPid` & `-childPid` expansion and sweep ONLY verified `LEAF_ENVELOPE_ID` members.
      await sweepProcessEnvelopeFallback({
        envelopeId: normalizedEnvId,
        rootIdentity: { pid: childPid, startTime: `${liveChild.startTime}-recycled` },
        reason: 'explicit-stop',
        graceMs: 100,
        drainTimeoutMs: 2_000,
        platform,
      }).catch(() => {});
      return;
    }

    await sweepProcessEnvelopeFallback({
      envelopeId: normalizedEnvId,
      reason: 'explicit-stop',
      graceMs: 100,
      drainTimeoutMs: 2_000,
      platform,
    }).catch(() => {});
    return;
  }

  if (!hasValidChild) return;

  const expectedChild = opts.childIdentity ?? null;
  if (!expectedChild) {
    // Without `envelopeId` or a verified `(pid, startTime)` identity, refuse blind `SIGKILL`.
    if (opts.requireVerifiedChild) return;
    return;
  }

  const currentChild = readProcessIdentity(childPid, { platform });
  if (!currentChild || !verifyProcessIdentity(expectedChild, currentChild)) {
    return;
  }

  if (platform === 'win32') {
    reapProcessTree(childPid, {
      detached: true,
      graceMs: 250,
      expectedStartTime: expectedChild.startTime,
    });
    return;
  }

  try {
    process.kill(-childPid, 'SIGKILL');
  } catch {
    // Process group already exited or child is not group leader
  }
  signalPidVerified(expectedChild, 'SIGKILL');
}

export const DEFAULT_LAUNCHER_SPEC_GRACE_MS = 1_500;
export const LAUNCHER_KILL_GRACE_MARGIN_MS = 750;

/**
 * Terminates an in-flight envelope-launcher process (SIGTERM -> bounded SIGKILL) and waits briefly for exit.
 * Enforces `(pid, startTime)` and/or `envelopeId` verification before signaling either `launcherPid` or
 * `childPid`, preventing PID-wraparound cross-slot kills when a stale `meta.json` or exited leader is reaped.
 */
export async function terminateLauncherPid(
  pid: number,
  graceMs = DEFAULT_LAUNCHER_SPEC_GRACE_MS + LAUNCHER_KILL_GRACE_MARGIN_MS,
  childPid?: number | null,
  envelopeId?: string,
  identityOpts?: TerminateLauncherIdentityOptions,
): Promise<void> {
  const hasValidLauncher = Number.isInteger(pid) && pid > 1;
  const hasValidChild = typeof childPid === 'number' && Number.isInteger(childPid) && childPid > 1;
  const normalizedEnvId = typeof envelopeId === 'string' && envelopeId.trim() ? envelopeId.trim() : undefined;
  const launcherStartTime =
    typeof identityOpts?.launcherStartTime === 'string' && identityOpts.launcherStartTime.trim()
      ? identityOpts.launcherStartTime.trim()
      : null;
  const childStartTime =
    typeof identityOpts?.childStartTime === 'string' && identityOpts.childStartTime.trim()
      ? identityOpts.childStartTime.trim()
      : null;
  const requireVerifiedChild = Boolean(identityOpts?.requireVerifiedChild);

  const expectedChildIdentity: ProcessIdentity | null = hasValidChild
    ? childStartTime
      ? { pid: childPid, startTime: childStartTime }
      : requireVerifiedChild
        ? null
        : readProcessIdentity(childPid)
    : null;

  const hasChildTarget = hasValidChild || Boolean(normalizedEnvId);
  const reapChild = () =>
    reapDetachedChildGroupSigkill(childPid, normalizedEnvId, {
      childIdentity: expectedChildIdentity,
      requireVerifiedChild: true,
    });

  const supportsIdentityProbe =
    process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'win32';
  const expectedLauncherIdentity: ProcessIdentity | null = hasValidLauncher
    ? launcherStartTime
      ? { pid, startTime: launcherStartTime }
      : readProcessIdentity(pid)
    : null;

  const isLauncherVerifiedAlive = (): boolean => {
    if (!hasValidLauncher) return false;
    if (expectedLauncherIdentity) {
      return verifyProcessIdentity(expectedLauncherIdentity, readProcessIdentity(pid));
    }
    if (launcherStartTime || supportsIdentityProbe) return false;
    return isProcessAlive(pid);
  };

  if (!isLauncherVerifiedAlive()) {
    if (hasChildTarget) await reapChild();
    return;
  }

  if (expectedLauncherIdentity) {
    const termRes = signalPidVerified(expectedLauncherIdentity, 'SIGTERM');
    if (termRes !== 'signaled') {
      if (hasChildTarget) await reapChild();
      return;
    }
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      if (hasChildTarget) await reapChild();
      return;
    }
  }

  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline) {
    if (!isLauncherVerifiedAlive()) {
      // On Windows, process.kill(pid, 'SIGTERM') calls TerminateProcess abruptly without
      // invoking the launcher's SIGTERM listener, so always sweep any surviving child tree.
      if (process.platform === 'win32' && hasChildTarget) {
        await reapChild();
      }
      return;
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 25);
      t.unref?.();
    });
  }

  if (expectedLauncherIdentity) {
    signalPidVerified(expectedLauncherIdentity, 'SIGKILL');
  }
  if (hasChildTarget) {
    await reapChild();
  }
}

export async function terminateInFlightLauncherFromMeta(
  metaPath: string | null,
  waitForMetaMs = 400,
  graceMs = DEFAULT_LAUNCHER_SPEC_GRACE_MS + LAUNCHER_KILL_GRACE_MARGIN_MS,
): Promise<void> {
  if (!metaPath) return;
  const deadline = Date.now() + waitForMetaMs;
  let meta = readLauncherMetaSync(metaPath);
  while (!meta && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 20);
      t.unref?.();
    });
    meta = readLauncherMetaSync(metaPath);
  }
  if (!meta) return;
  const launcherPid = typeof meta.launcherPid === 'number' && meta.launcherPid > 1 ? meta.launcherPid : 0;
  const childPid = typeof meta.pid === 'number' && meta.pid > 1 ? meta.pid : null;
  const envelopeId = typeof meta.envelopeId === 'string' && meta.envelopeId.trim() ? meta.envelopeId.trim() : undefined;
  const launcherStartTime =
    typeof meta.launcherStartTime === 'string' && meta.launcherStartTime.trim() ? meta.launcherStartTime.trim() : null;
  const childStartTime =
    typeof meta.startTime === 'string' && meta.startTime.trim() ? meta.startTime.trim() : null;
  if (launcherPid > 1 || childPid !== null || Boolean(envelopeId)) {
    await terminateLauncherPid(launcherPid, graceMs, childPid, envelopeId, {
      launcherStartTime,
      childStartTime,
      requireVerifiedChild: true,
    });
  }
}

export async function watchAndTerminateInFlightLauncher(
  metaPath: string | null,
  isSettled: () => boolean,
  graceMs = DEFAULT_LAUNCHER_SPEC_GRACE_MS + LAUNCHER_KILL_GRACE_MARGIN_MS,
): Promise<void> {
  if (!metaPath) return;
  const terminatedLaunchers = new Set<string>();
  const sweepOnce = async (): Promise<void> => {
    const meta = readLauncherMetaSync(metaPath);
    if (!meta) return;
    const lPid = typeof meta.launcherPid === 'number' && meta.launcherPid > 1 ? meta.launcherPid : 0;
    const cPid = typeof meta.pid === 'number' && meta.pid > 1 ? meta.pid : null;
    const envId = typeof meta.envelopeId === 'string' && meta.envelopeId.trim() ? meta.envelopeId.trim() : undefined;
    const lStart =
      typeof meta.launcherStartTime === 'string' && meta.launcherStartTime.trim()
        ? meta.launcherStartTime.trim()
        : null;
    const cStart =
      typeof meta.startTime === 'string' && meta.startTime.trim() ? meta.startTime.trim() : null;
    const launcherKey = `${lPid}:${lStart ?? ''}`;
    if (lPid > 1 && !terminatedLaunchers.has(launcherKey)) {
      terminatedLaunchers.add(launcherKey);
      await terminateLauncherPid(lPid, graceMs, cPid, envId, {
        launcherStartTime: lStart,
        childStartTime: cStart,
        requireVerifiedChild: true,
      });
    } else if (lPid <= 1 && (cPid !== null || Boolean(envId))) {
      await terminateLauncherPid(0, graceMs, cPid, envId, {
        childStartTime: cStart,
        requireVerifiedChild: true,
      });
    }
  };

  while (!isSettled()) {
    await sweepOnce();
    if (isSettled()) break;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 20);
      t.unref?.();
    });
  }
  await sweepOnce();
}

function writeMetaAtomic(metaPath: string, meta: EnvelopeLaunchMeta): void {
  try {
    const tmp = `${metaPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(meta), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, metaPath);
  } catch {
    // Best-effort diagnostics write
  }
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const sigNum = os.constants.signals[signal];
  return typeof sigNum === 'number' ? 128 + sigNum : 143;
}

function isParentDead(initialPpid: number): boolean {
  if (process.ppid !== initialPpid) return true;
  if (process.platform !== 'win32' && process.ppid <= 1) return true;
  if (initialPpid > 1) {
    try {
      process.kill(initialPpid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return true;
    }
  }
  return false;
}

// A sandbox tmpfs may hide the host TMPDIR alias. Use the same physical paths
// for mounts, argv and the child environment in both launcher entry points.
export function prepareOarSandboxPaths(
  forwardedArgs: readonly string[],
  childEnv: NodeJS.ProcessEnv,
  hostTmpDir?: string,
) {
  const extraOarRoFiles = extractOarTempFilePaths(forwardedArgs, childEnv, hostTmpDir, Boolean(hostTmpDir));
  const extraOarRpcDirectories = extractOarRpcDirectoryPaths(childEnv, hostTmpDir, Boolean(hostTmpDir));
  const managedFiles = new Set(extraOarRoFiles);
  const rawRpcDir = childEnv.OAR_PI_RPC_DIRECTORY?.trim();
  const rpcDir = extraOarRpcDirectories[0];
  if (rpcDir) childEnv.OAR_PI_RPC_DIRECTORY = rpcDir;
  const sandboxForwardedArgs = forwardedArgs.map((arg) => {
    // Pi writes effective-append.txt only after the extension loads.
    if (rawRpcDir && rpcDir && path.dirname(arg) === rawRpcDir) {
      const file = path.basename(arg);
      if (file === 'extension.mjs' || file === 'system.txt' || file === 'effective-append.txt') {
        return path.join(rpcDir, file);
      }
    }
    if (managedFiles.size === 0) return arg;
    const equal = arg.indexOf('=');
    const prefix = equal > 0 ? arg.slice(0, equal + 1) : '';
    const rawPath = equal > 0 ? arg.slice(equal + 1) : arg;
    if (!path.isAbsolute(rawPath)) return arg;
    try {
      const realPath = fs.realpathSync.native(rawPath);
      return managedFiles.has(realPath) ? `${prefix}${realPath}` : arg;
    } catch {
      return arg;
    }
  });
  return { sandboxForwardedArgs, extraOarRoFiles, extraOarRpcDirectories };
}

async function runLauncher(): Promise<void> {
  const initialPpid = process.ppid;
  const specPath = process.env[LEAF_OAR_ENVELOPE_SPEC_ENV]?.trim();
  if (!specPath) {
    process.stderr.write(`[leaf-oar-envelope-launcher] Missing ${LEAF_OAR_ENVELOPE_SPEC_ENV}\n`);
    process.exit(126);
  }

  let spec: EnvelopeLaunchSpec;
  try {
    spec = JSON.parse(fs.readFileSync(specPath, 'utf8')) as EnvelopeLaunchSpec;
  } catch (err) {
    process.stderr.write(
      `[leaf-oar-envelope-launcher] Failed to read launch spec: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(126);
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv[LEAF_OAR_ENVELOPE_SPEC_ENV];
  delete childEnv[LEAF_OAR_NODE_BIN_ENV];
  delete childEnv[LEAF_OAR_LAUNCHER_PATH_ENV];
  applyHeadlessPagerEnvInPlace(childEnv);

  // OAR inserts this flag after the host supplies its session options. Without
  // an OS sandbox, agy must ask ACP for approval so the filter can cancel it.
  const forwardedArgs = spec.acpFilter?.stripAgyPermissionBypass
    ? process.argv.slice(2).filter((arg) => arg.split('=', 1)[0] !== '--dangerously-skip-permissions')
    : process.argv.slice(2);
  const { sandboxForwardedArgs, extraOarRoFiles, extraOarRpcDirectories } =
    prepareOarSandboxPaths(forwardedArgs, childEnv, spec.hostTmpDir);

  let spawnBin: string;
  let spawnArgs: readonly string[];
  if (spec.bwrapReadOnly) {
    const built = buildStandaloneBwrapCommand(spec, sandboxForwardedArgs, extraOarRoFiles, childEnv, extraOarRpcDirectories);
    spawnBin = built.bin;
    spawnArgs = built.args;
  } else if (spec.seatbeltReadOnly) {
    spawnBin = spec.seatbeltReadOnly.sandboxExecBin;
    let effectiveProfilePath = spec.seatbeltReadOnly.profilePath;
    if ((extraOarRoFiles.length > 0 || extraOarRpcDirectories.length > 0) && spec.seatbeltReadOnly.options) {
      const mergedOptions: StandaloneReadOnlySeatbeltOptions = {
        ...spec.seatbeltReadOnly.options,
        readOnlyPaths: [
          ...(spec.seatbeltReadOnly.options.readOnlyPaths ?? []),
          ...extraOarRoFiles,
        ],
        env: childEnv,
      };
      const updatedProfile = buildStandaloneReadOnlySeatbeltProfile(
        [...(spec.seatbeltReadOnly.writablePaths ?? []), ...extraOarRpcDirectories],
        mergedOptions,
      );
      effectiveProfilePath = path.join(path.dirname(spec.seatbeltReadOnly.profilePath), 'readonly-exec.sb');
      writeAtomicPrivateFileSync(effectiveProfilePath, updatedProfile, {
        mode: 0o600,
        dirMode: 0o700,
        ensureDir: true,
        fsyncParentDir: true,
      });
    }
    spawnArgs = ['-f', effectiveProfilePath, '--', spec.targetBin, ...spec.prefixArgs, ...sandboxForwardedArgs];
  } else {
    spawnBin = spec.targetBin;
    const rwArgs = injectRwBindsIntoExistingBwrap(
      spawnBin,
      [...spec.prefixArgs, ...sandboxForwardedArgs],
      extraOarRpcDirectories,
    );
    spawnArgs = injectRoBindsIntoExistingBwrap(
      spawnBin,
      rwArgs,
      extraOarRoFiles,
    );
  }

  const extraFd3 = hasOarRpcPipe(process.env);
  const useAcpFilter = Boolean(
    spec.acpFilter && (spec.acpFilter.disableHostTerminal || spec.acpFilter.cancelPermissions),
  );
  const stdio: ProcessEnvelopeOptions['stdio'] = useAcpFilter
    ? (extraFd3 ? ['pipe', 'pipe', 'inherit', 3] : ['pipe', 'pipe', 'inherit'])
    : (extraFd3 ? ['inherit', 'inherit', 'inherit', 3] : 'inherit');

  const envelope = new ProcessEnvelope({
    bin: spawnBin,
    args: spawnArgs,
    cwd: spec.cwd ?? process.cwd(),
    env: childEnv,
    stdio,
    graceMs: spec.graceMs ?? 1_500,
    sweepOnNaturalExit: true,
    registerHostShutdown: false,
  });

  // Asynchronous spawn failures (ENOENT/EACCES) have no child stderr.
  // ProcessEnvelope still settles and tears down the process tree.
  envelope.child.once('error', (err) => {
    if (!envelope.pid) writeLauncherError(err);
  });

  if (spec.metaPath) {
    const launcherIdentity = readProcessIdentity(process.pid);
    writeMetaAtomic(spec.metaPath, {
      pid: envelope.pid ?? null,
      startTime: envelope.rootIdentity?.startTime ?? null,
      launcherPid: process.pid,
      launcherStartTime: launcherIdentity?.startTime ?? null,
      envelopeId: envelope.id,
      args: forwardedArgs,
      spawnedBin: spawnBin,
      spawnedArgs: spawnArgs,
    });
  }

  let stopping = false;
  const triggerStop = (reason: 'explicit-stop' | 'host-shutdown'): void => {
    if (stopping) return;
    stopping = true;
    void envelope.stop({ reason });
  };

  let stdoutDone: Promise<void> = Promise.resolve();
  const childStdout = useAcpFilter ? envelope.child.stdout : null;
  if (useAcpFilter && spec.acpFilter && envelope.child.stdin && childStdout) {
    const filter = spec.acpFilter;
    const childStdin = envelope.child.stdin;
    childStdin.on('error', () => {});
    // ACP children use freshly-created pipes, so touching the launcher's host
    // streams cannot alter the child's descriptors. The non-ACP branch below
    // deliberately does not touch process.stdout because its child inherits
    // the same open file description for fd 1.
    process.stdout.on('error', (err: NodeJS.ErrnoException) => {
      if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
        triggerStop('host-shutdown');
      }
    });

    wireLineSplitter(
      process.stdin,
      (line) => {
        if (!childStdin.destroyed && !childStdin.writableEnded) {
          childStdin.write(`${filterAcpOutboundLine(line, filter)}\n`);
        }
      },
      () => {
        if (!childStdin.destroyed && !childStdin.writableEnded) {
          childStdin.end();
        }
      },
    );

    stdoutDone = new Promise<void>((resolve) => {
      wireLineSplitter(
        childStdout,
        (line) => {
          const outcome = filterAcpInboundLine(line, filter);
          if ('interceptedReply' in outcome) {
            if (!childStdin.destroyed && !childStdin.writableEnded) {
              childStdin.write(`${outcome.interceptedReply}\n`);
            }
          } else if (!process.stdout.destroyed && !process.stdout.writableEnded) {
            process.stdout.write(`${outcome.forwardLine}\n`);
          }
        },
        () => resolve(),
      );
    });
  }

  const onStopSignal = (): void => triggerStop('explicit-stop');
  process.on('SIGTERM', onStopSignal);
  process.on('SIGINT', onStopSignal);
  process.on('SIGHUP', onStopSignal);

  const parentWatchTimer = setInterval(() => {
    if (isParentDead(initialPpid)) {
      triggerStop('host-shutdown');
    }
  }, PARENT_POLL_INTERVAL_MS);
  parentWatchTimer.unref();

  if (isParentDead(initialPpid)) {
    triggerStop('host-shutdown');
  }

  const { code, signal } = await envelope.waitForExit();
  // Run ProcessEnvelope teardown BEFORE awaiting stdout drain so lingering grandchildren
  // holding the stdout pipe open are reaped first and never deadlock launcher exit.
  await envelope.waitForTeardown();

  if (childStdout) {
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        stdoutDone,
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(() => {
            try {
              childStdout.destroy();
            } catch {
              // Ignore destroy errors
            }
            resolve();
          }, STDOUT_DRAIN_TIMEOUT_MS);
          drainTimer.unref?.();
        }),
      ]);
    } finally {
      if (drainTimer) clearTimeout(drainTimer);
    }
  } else {
    await stdoutDone;
  }

  clearInterval(parentWatchTimer);
  process.off('SIGTERM', onStopSignal);
  process.off('SIGINT', onStopSignal);
  process.off('SIGHUP', onStopSignal);

  const exitCode = code !== null ? code : signalExitCode(signal);
  process.exit(exitCode);
}

function writeLauncherError(error: unknown): void {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  fs.writeSync(2, `[leaf-oar-envelope-launcher] ${message.replace(/\s+/g, ' ').slice(0, 320)}\n`);
}

if (isMainModuleUrl(import.meta.url)) {
  void runLauncher().catch((error) => {
    writeLauncherError(error);
    process.exit(1);
  });
}
