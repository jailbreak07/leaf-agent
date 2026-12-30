// Safety guards, forbidden-path checks, and temp-directory discovery for `leaf uninstall`.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isStaleLauncherControlDir,
  isTestRuntime,
  OAR_LAUNCHER_CTRL_DIR_PREFIX,
  tempWorktreeRoots,
} from '../../../platform/src/index.ts';
import {
  buildForbiddenContainerDirs,
  isManagedWorktreeBranch,
  safeRealpathOrResolve,
  type ScannedWorktreeEntry,
} from '../local-worktree-gc.ts';
import { isSameOrChildPath, sameDataDirPath } from './runtime-probe.ts';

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

export function canArchiveDirtyWorktree(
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

export async function discoverLeafTempDirs(
  env: NodeJS.ProcessEnv,
  explicitTmpDirs?: readonly string[],
): Promise<string[]> {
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

export function buildSharedTempWorktreeContainers(env: NodeJS.ProcessEnv): Set<string> {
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

export function pathEntryExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}
