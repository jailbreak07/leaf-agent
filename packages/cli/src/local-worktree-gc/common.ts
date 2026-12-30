import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDefaultLocalDataDir, safeRealpathOrResolve, siblingLeafWorktreesDir, tempWorktreeRoots, resolveWorktreeEnvTmpDir, isSafeWorktreeContainerDir, buildForbiddenWorktreeContainerDirs, WORKTREE_ARCHIVE_REF_PREFIX } from '../../../platform/src/index.ts';

export { isSafeWorktreeContainerDir, buildForbiddenWorktreeContainerDirs, safeRealpathOrResolve, WORKTREE_ARCHIVE_REF_PREFIX };

const GIT_TIMEOUT_MS = 10_000;

export function isStrictDescendantPath(parentPath: string, childPath: string): boolean {
  const rel = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function hasSymlinkComponentWithin(rawPath: string, boundaryPath: string): boolean {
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

export function isForeignOwnedDir(dirPath: string, currentUid: number | null): boolean {
  if (currentUid === null) return false;
  try {
    const st = fs.lstatSync(dirPath);
    return st.uid !== currentUid;
  } catch {
    return false;
  }
}

export function hasRawSymlink(rawPath: string): boolean {
  try {
    return fs.lstatSync(path.resolve(rawPath)).isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveCanonicalPath(targetPath: string): string {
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
      // Do not climb past a broken symlink; keep the unresolved path so symlink guards catch it.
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

export function normalizeDataDirForCompare(targetPath: string): string {
  const real = resolveCanonicalPath(targetPath);
  const parsed = path.parse(real);
  const trimmed = real.length > parsed.root.length ? real.replace(/[\\/]+$/, '') : real;
  return process.platform === 'win32' ? trimmed.replaceAll('/', '\\').toLowerCase() : trimmed;
}

export function isCustomNonDefaultDataDir(dataDir: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if (!dataDir) return false;
  const defaultDir = resolveDefaultLocalDataDir({ env: { ...env, LEAF_DATA_DIR: undefined } });
  return normalizeDataDirForCompare(dataDir) !== normalizeDataDirForCompare(defaultDir);
}

export function isSameOrDescendantPath(parentPath: string, candidatePath: string): boolean {
  const normParent = normalizeDataDirForCompare(parentPath);
  const normCandidate = normalizeDataDirForCompare(candidatePath);
  if (normCandidate === normParent) return true;
  return isStrictDescendantPath(normParent, normCandidate);
}

export function isHostWideAmbientContainer(
  dirPath: string,
  env: NodeJS.ProcessEnv,
  dataDir: string | undefined,
): boolean {
  const realDir = safeRealpathOrResolve(dirPath);
  if (dataDir && isSameOrDescendantPath(dataDir, realDir)) return false;
  const homeDir = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  if (homeDir && isSameOrDescendantPath(path.join(homeDir, 'xwt'), realDir)) {
    return true;
  }
  const sharedTempRoots = new Set<string>([
    ...tempWorktreeRoots(resolveWorktreeEnvTmpDir(env), true),
    ...tempWorktreeRoots(os.tmpdir(), true),
  ]);
  for (const root of sharedTempRoots) {
    if (isSameOrDescendantPath(root, realDir)) return true;
  }
  return false;
}

export function hasExplicitDataDirMarker(dataDir: string | undefined, env: NodeJS.ProcessEnv): boolean {
  const rawDataDir = env.LEAF_DATA_DIR?.trim();
  return Boolean(
    dataDir &&
      rawDataDir &&
      env.LEAF_WORKTREE_BASE_DIR?.trim() &&
      path.resolve(rawDataDir) === path.resolve(dataDir),
  );
}


/**
 * An explicit `--data-dir` stack receives a private worktree base from buildLeafStackEnv. Use
 * that marker to keep fallback discovery from entering the host's HOME/xwt or shared temp roots.
 * The realpath check also rejects a symlink under the data directory that points outside it.
 */
export function resolveScopedDataDirWorktreeBase(
  dataDir: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const rawBase = env.LEAF_WORKTREE_BASE_DIR?.trim();
  if (!dataDir || !rawBase) return undefined;
  const lexicalDataDir = path.resolve(dataDir);
  const lexicalBaseDir = path.resolve(rawBase);
  if (!isStrictDescendantPath(lexicalDataDir, lexicalBaseDir)) return undefined;
  // Inspect the raw path before realpath follows a redirect. This rejects both a symlinked
  // `<dataDir>/worktrees` and a symlinked intermediate component below the instance boundary.
  if (hasRawSymlink(lexicalBaseDir) || hasSymlinkComponentWithin(lexicalBaseDir, lexicalDataDir)) {
    return undefined;
  }
  const dataRoot = resolveCanonicalPath(lexicalDataDir);
  const baseRoot = resolveCanonicalPath(lexicalBaseDir);
  return isStrictDescendantPath(dataRoot, baseRoot) ? baseRoot : undefined;
}
