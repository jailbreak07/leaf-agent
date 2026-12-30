// Shared by local runtime maintenance, standalone OAR launches and uninstall.
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isProcessAlive } from './file-lock.ts';
import { PrivateFileError, readRegularFileStrictSync } from './fs-atomic-private.ts';
import { rmWithRetry } from './fs-retry.ts';
import { readProcessIdentity, resolveWindowsPowerShellPath } from './process-table-probe.ts';
import { OAR_LAUNCHER_CTRL_DIR_PREFIX } from './sandbox-seatbelt-rules.ts';

const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;
const pendingSweeps = new Map<string, Promise<number>>();

function readRecord(file: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readRegularFileStrictSync(file));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid launcher record');
    return value;
  } catch (error) {
    if (error instanceof PrivateFileError && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function mayBeAlive(pid: unknown, startTime: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return true;
  if (!isProcessAlive(pid)) return false;
  // Only Linux provides a cheap synchronous identity probe. Elsewhere a
  // recycled PID can delay collection until the next sweep after its exit.
  if (process.platform !== 'linux' || typeof startTime !== 'string' || !/^\d+$/.test(startTime)) return true;
  const current = readProcessIdentity(pid);
  return !current || current.startTime === startTime;
}

async function ownedByCurrentWindowsUser(dir: string): Promise<boolean> {
  // Node reports uid 0 for all files on Windows, including in shared TEMP roots.
  const { stdout } = await promisify(execFile)(resolveWindowsPowerShellPath(), [
    '-NoProfile', '-NonInteractive', '-Command',
    '$acl = Get-Acl -LiteralPath $env:LEAF_OAR_CHECK_DIR -ErrorAction Stop; ' +
    '$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -eq ' +
    '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  ], { env: { ...process.env, LEAF_OAR_CHECK_DIR: dir }, windowsHide: true, timeout: 4_000 });
  return stdout.trim() === 'True';
}

/** Keep recent launches and any control directory whose ownership or liveness is uncertain. */
export async function isStaleLauncherControlDir(dir: string, maxAgeMs = DEFAULT_MAX_AGE_MS): Promise<boolean> {
  if (!path.basename(dir).startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX)) return false;
  try {
    const st = await fsp.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || Date.now() - st.mtimeMs < Math.max(60_000, maxAgeMs)) return false;
    if (process.getuid && st.uid !== process.getuid()) return false;
    if (process.platform === 'win32' && !await ownedByCurrentWindowsUser(dir)) return false;
    const owner = readRecord(path.join(dir, 'owner.json'));
    if (owner && mayBeAlive(owner.pid, owner.startTime)) return false;
    const meta = readRecord(path.join(dir, 'meta.json'));
    if (meta && (mayBeAlive(meta.launcherPid, meta.launcherStartTime) ||
        (meta.pid != null && mayBeAlive(meta.pid, meta.startTime)))) return false;
    // Legacy launches have no owner stamp. Don't sweep unrelated directories
    // merely because their names happen to share our prefix.
    if (!owner && !meta && readRecord(path.join(dir, 'spec.json'))?.metaPath !== path.join(dir, 'meta.json')) {
      return false;
    }
    const current = await fsp.lstat(dir);
    return current.isDirectory() && current.dev === st.dev && current.ino === st.ino && current.mtimeMs === st.mtimeMs;
  } catch {
    return false;
  }
}

// Startup, a maintenance tick and concurrent launches can share one scan.
export function sweepStaleLauncherControlDirs(
  hostTmp: string = os.tmpdir(),
  opts: { maxAgeMs?: number } = {},
): Promise<number> {
  const root = path.resolve(hostTmp);
  const pending = pendingSweeps.get(root);
  if (pending) return pending;
  const sweep = sweepRoot(root, opts.maxAgeMs).finally(() => pendingSweeps.delete(root));
  pendingSweeps.set(root, sweep);
  return sweep;
}

async function sweepRoot(hostTmp: string, maxAgeMs?: number): Promise<number> {
  let names: string[];
  try { names = await fsp.readdir(hostTmp); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX)) continue;
    const dir = path.join(hostTmp, name);
    if (!await isStaleLauncherControlDir(dir, maxAgeMs)) continue;
    try {
      await rmWithRetry(dir, { recursive: true, force: true });
      removed += 1;
    } catch { /* retry during the next sweep */ }
  }
  return removed;
}
