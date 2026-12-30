// Host control-directory lifecycle, launcher path/shim resolution, and atomic metadata I/O
// for `@botiverse/oar` ProcessEnvelope launches. Zero top-level await.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OAR_LAUNCHER_CTRL_DIR_PREFIX,
  readProcessIdentity,
  sweepStaleLauncherControlDirs,
  writeAtomicPrivateFileSync,
} from '../../../../platform/src/index.ts';
import {
  buildStandaloneReadOnlySeatbeltProfile,
  safeRealpath,
  type EnvelopeLaunchSpec,
  type SeatbeltReadOnlySpec,
  type StandaloneReadOnlySeatbeltOptions,
} from '../sandbox-policy.ts';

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

export interface LauncherControlDirHandle {
  readonly dirPath: string;
  readonly shimPath: string;
  readonly launcherPath: string;
  readonly specPath: string;
  readonly metaPath: string;
  readonly seatbeltProfilePath?: string;
  cleanup(): Promise<void>;
}

export interface CreateLauncherControlDirParams {
  readonly spec: EnvelopeLaunchSpec;
  readonly seatbeltWritablePaths?: readonly string[];
  readonly seatbeltSandboxExecBin?: string;
  readonly seatbeltOptions?: StandaloneReadOnlySeatbeltOptions;
}

const LIGHTWEIGHT_LAUNCHER_RUNTIME_NAME = 'leaf-oar-launcher-runtime.mjs';

/**
 * Resolves the lightweight pure-ESM OAR runtime launcher (`packages/harness/bin/leaf-oar-launcher-runtime.mjs`)
 * across src, dist, and bundled layouts, falling back to `envelope-launcher.{js,ts}` if absent.
 */
export function resolveEnvelopeLauncherPathFrom(entryModuleUrl: string): string {
  const selfFile = fileURLToPath(entryModuleUrl);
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
export function resolveStaticLauncherShimPathFrom(
  entryModuleUrl: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const shimName = platform === 'win32' ? 'leaf-oar-launcher.cmd' : 'leaf-oar-launcher';
  const selfDir = path.dirname(fileURLToPath(entryModuleUrl));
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
export async function createLauncherControlDirFrom(
  entryModuleUrl: string,
  params: CreateLauncherControlDirParams,
): Promise<LauncherControlDirHandle> {
  let shimPath = resolveStaticLauncherShimPathFrom(entryModuleUrl);
  const launcherPath = resolveEnvelopeLauncherPathFrom(entryModuleUrl);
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

export function writeMetaAtomic(metaPath: string, meta: EnvelopeLaunchMeta): void {
  try {
    const tmp = `${metaPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(meta), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, metaPath);
  } catch {
    // Best-effort diagnostics write
  }
}
