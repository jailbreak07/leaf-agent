import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMacosTccProtectedPath } from '../../../../platform/src/index.ts';
import { stripUtf8Bom } from '../platform-paths.ts';
import { mapScanBatch } from '../scan-batch.ts';
import { resolveSafeFileWithinRoot } from './fs-scan.ts';
import { normalizeTextSnippet, pushWarning } from './redaction.ts';
import { MAX_RULE_READ_BYTES, RULE_DOC_NAMES, type TakeoverRuleDoc } from './types.ts';

export async function hasGitMarker(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(path.join(dirPath, '.git'));
    // Worktrees use a gitfile. Empty .git directories can be sandbox placeholders.
    return st.isFile() || (st.isDirectory() && (await fs.promises.lstat(path.join(dirPath, '.git', 'HEAD'))).isFile());
  } catch {
    return false;
  }
}

/**
 * Return the repository that owns a deleted `.worktrees/<branch>` path. This
 * deliberately returns only the exact parent of `.worktrees`, never an
 * ancestor, so an unselected nested repository cannot fall back to its parent.
 */
export function inferWorktreeParent(rawCwd: string, platform: NodeJS.Platform): string | null {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  if (!pathImpl.isAbsolute(rawCwd)) return null;
  const normalized = pathImpl.normalize(rawCwd);
  const parts = normalized.split(pathImpl.sep);
  const marker = '.worktrees';
  const markerIndex = parts.findIndex((part) =>
    platform === 'win32' ? part.toLowerCase() === marker : part === marker,
  );
  if (markerIndex < 1 || markerIndex >= parts.length - 1) return null;
  const parent = parts.slice(0, markerIndex).join(pathImpl.sep) || pathImpl.parse(normalized).root;
  return parent && parent !== pathImpl.parse(normalized).root ? parent : null;
}

export function projectSearchBoundaries(homeDir: string, env: NodeJS.ProcessEnv): Set<string> {
  const boundaries = new Set<string>();
  const temp = process.platform === 'win32' ? env.TEMP || env.TMP : env.TMPDIR || env.TMP || env.TEMP;
  for (const dir of [homeDir, os.tmpdir(), temp, process.platform === 'win32' ? undefined : '/tmp']) {
    if (!dir) continue;
    try {
      boundaries.add(fs.realpathSync(dir));
    } catch {
      // Missing directories cannot be ancestors of a resolved working directory.
    }
  }
  return boundaries;
}

export function createMacosTccGuard(homeDir: string, platform: NodeJS.Platform): (candidate: string) => boolean {
  if (platform !== 'darwin') return () => false;
  let realHomeDir = homeDir;
  try {
    realHomeDir = fs.realpathSync(homeDir);
  } catch {
    realHomeDir = homeDir;
  }
  return (candidate: string) =>
    isMacosTccProtectedPath(candidate, { homeDir, platform }) ||
    (realHomeDir !== homeDir && isMacosTccProtectedPath(candidate, { homeDir: realHomeDir, platform }));
}

const LEAF_WORKTREE_CONTAINER_RE = /^\.?leaf-worktrees(?:-\d+)?$/;

/**
 * Identifies internal scratch / managed temporary directories that should never
 * be surfaced as user-authored code projects in history takeover or onboarding
 * import (e.g., Claude Desktop `scratch-workspaces`, Leaf `.leaf/remote-workspaces`,
 * and Leaf managed `leaf-worktrees` / `.leaf/worktrees` directories).
 */
export function isInternalScratchWorkspacePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  const segs = trimmed.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]!;
    const next = segs[i + 1];
    if (seg === 'claude' && next === 'scratch-workspaces') return true;
    if (
      (seg === '.leaf' || seg === 'leaf' || seg === 'leaf-agent' || seg === 'leafagent') &&
      next === 'remote-workspaces'
    ) {
      return true;
    }
    if (LEAF_WORKTREE_CONTAINER_RE.test(seg)) return true;
    if (seg === '.leaf' && next === 'worktrees') return true;
    if (
      (seg === 'application support' || seg === 'appdata') &&
      (next === 'leaf' || next === 'leaf-agent' || next === 'leafagent') &&
      segs[i + 2] === 'worktrees'
    ) {
      return true;
    }
  }
  return false;
}

export async function resolveProjectRootDir(
  rawCwd: string,
  boundaries: ReadonlySet<string>,
  isTccProtected: (candidate: string) => boolean,
  platform: NodeJS.Platform,
): Promise<string | null> {
  if (isTccProtected(rawCwd) || isInternalScratchWorkspacePath(rawCwd)) return null;
  try {
    const st = await fs.promises.stat(rawCwd);
    if (!st.isDirectory()) return null;
    const real = await fs.promises.realpath(rawCwd);
    if (isTccProtected(real) || isInternalScratchWorkspacePath(real)) return null;
    // Walk up to nearest enclosing git repo root so subdirectories aggregate into one project.
    let cur = real;
    for (let i = 0; i < 12; i += 1) {
      if (isTccProtected(cur) || isInternalScratchWorkspacePath(cur)) return null;
      const parent = path.dirname(cur);
      if (parent === cur || boundaries.has(cur)) break;
      if (await hasGitMarker(cur)) return cur;
      cur = parent;
    }
    return real;
  } catch {
    // Leaf worktrees are disposable. If the historical cwd was removed, map
    // it back only when its exact `.worktrees` parent still has a Git marker.
    // This avoids walking through a missing nested repo into an outer repo.
    const worktreeParent = inferWorktreeParent(rawCwd, platform);
    if (
      !worktreeParent ||
      boundaries.has(worktreeParent) ||
      isTccProtected(worktreeParent) ||
      isInternalScratchWorkspacePath(worktreeParent)
    ) {
      return null;
    }
    if (!(await hasGitMarker(worktreeParent))) return null;
    try {
      const real = await fs.promises.realpath(worktreeParent);
      if (isTccProtected(real) || boundaries.has(real) || isInternalScratchWorkspacePath(real)) return null;
      return real;
    } catch {
      return null;
    }
  }
}

export function readProjectRules(
  projectPath: string,
  homeDir: string,
  platform: NodeJS.Platform,
  maxRuleChars: number,
  warnings: string[],
): TakeoverRuleDoc[] {
  let realProjectRoot: string;
  try {
    realProjectRoot = fs.realpathSync(projectPath);
  } catch {
    return [];
  }

  const docs: TakeoverRuleDoc[] = [];
  for (const fileName of RULE_DOC_NAMES) {
    const candidate = path.join(projectPath, fileName);
    const safe = resolveSafeFileWithinRoot(candidate, realProjectRoot, homeDir, platform, warnings);
    if (!safe) continue;
    let fd: number | null = null;
    try {
      fd = fs.openSync(safe.realPath, 'r');
      const len = Math.min(safe.stat.size, MAX_RULE_READ_BYTES);
      if (len <= 0) continue;
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, 0);
      if (bytesRead <= 0 || buf.subarray(0, Math.min(bytesRead, 4096)).includes(0)) continue;
      const excerpt = normalizeTextSnippet(stripUtf8Bom(buf.subarray(0, bytesRead).toString('utf8')), maxRuleChars);
      if (excerpt) {
        docs.push({ file: fileName, excerpt });
      }
    } catch {
      pushWarning(warnings, `Could not read ${fileName} in ${path.basename(projectPath)}`);
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }
  return docs;
}

// CLI --roots accepts either a project or its immediate container.
// Desktop roots have already been enumerated and never use ancestor lookup.
export async function expandCliRoots(
  roots: readonly string[],
  isTccProtected: (candidate: string) => boolean,
): Promise<string[]> {
  const projects = await mapScanBatch(roots, 4, async (rawRoot) => {
    const root = rawRoot.trim();
    if (!root || isTccProtected(root)) return [];
    try {
      if (!(await fs.promises.stat(root)).isDirectory()) return [];
      if (await hasGitMarker(root)) return [root];
      const entries = await fs.promises.readdir(root, { withFileTypes: true });
      const children = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
        .map((e) => path.join(root, e.name))
        .filter((dir) => !isTccProtected(dir) && !isInternalScratchWorkspacePath(dir));
      const markers = await mapScanBatch(children, 4, hasGitMarker);
      const repos = children.filter((_, i) => markers[i]);
      return repos.length ? repos : [root];
    } catch {
      return [root];
    }
  });
  return projects.flat();
}
