// Shared Worktree GC container fencing, discovery, and Git branch/archive ref scanning primitives.
// Kept in `@leaf/platform` (zero `@leaf/execd` dependency, zero top-level side effects) so both
// `@leaf/cli` (`local-worktree-gc.ts`) and `@leaf/execd` (`gc-scan.ts`, `branch-cleanup.ts`)
// enforce identical host-directory safety fences and `refs/heads/leaf/` ref discovery.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isTestRuntime } from './test-guard.ts';

export const WORKTREE_ARCHIVE_REF_PREFIX = 'refs/leaf/archive/';
const DEFAULT_WORKTREE_ARCHIVE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MANAGED_WORKTREE_BRANCH_PREFIX = 'leaf/';
export const TERMINAL_WORKTREE_ACTOR_STATUSES: ReadonlySet<string> = new Set([
  'exited',
  'closed',
  'killed',
]);

const KNOWN_WORKTREE_CONTAINERS = new Set(['.leaf-worktrees', '.worktrees', 'leaf-worktrees']);
const MANAGED_WORKTREE_REF_PREFIX = `refs/heads/${MANAGED_WORKTREE_BRANCH_PREFIX}`;

export interface ManagedBranchInfo {
  readonly repo: string;
  readonly branch: string;
  readonly ref: string;
  readonly sha: string;
  readonly checkedOut: boolean;
  readonly merged: boolean;
}

export interface ArchiveRefInfo {
  readonly repo: string;
  readonly ref: string;
  readonly sha: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly expired: boolean;
}

export interface RawManagedLeafBranchRef {
  readonly ref: string;
  readonly branch: string;
  readonly sha: string;
}

export type WorktreeGitRunner = (
  cwd: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr?: string }>;

export function safeRealpathOrResolve(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function resolveWorktreeEnvTmpDir(env: NodeJS.ProcessEnv): string {
  return env.TMPDIR?.trim() || env.TEMP?.trim() || env.TMP?.trim() || os.tmpdir();
}

export function isDiscoveredWorktreeContainer(dirPath: string): boolean {
  const base = path.basename(dirPath);
  if (!base || base === '.' || base === '..') return false;
  if (KNOWN_WORKTREE_CONTAINERS.has(base)) return true;
  const parent = path.dirname(dirPath);
  return parent !== dirPath && path.basename(parent) === 'xwt';
}

export function siblingLeafWorktreesDir(anchor: string | null | undefined): string | null {
  if (typeof anchor !== 'string' || anchor.trim() === '') return null;
  const realAnchor = safeRealpathOrResolve(anchor.trim());
  const parent = path.dirname(realAnchor);
  if (parent === realAnchor || parent === '/' || parent === path.parse(realAnchor).root) {
    return null;
  }
  return path.join(parent, '.leaf-worktrees');
}

export function buildForbiddenWorktreeContainerDirs(
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  const forbidden = new Set<string>(['/']);
  const homeCandidates = [env.HOME, env.USERPROFILE, os.homedir()];
  for (const rawHome of homeCandidates) {
    const trimmed = rawHome?.trim();
    if (!trimmed) continue;
    const real = safeRealpathOrResolve(trimmed);
    forbidden.add(real);
    forbidden.add(safeRealpathOrResolve(path.join(real, 'xwt')));
  }
  for (const rawDir of [
    resolveWorktreeEnvTmpDir(env),
    os.tmpdir(),
    '/var/tmp',
    env.LEAF_WORKSPACE_DIR,
    env.LEAF_REPO_DIR,
  ]) {
    const trimmed = rawDir?.trim();
    if (trimmed) forbidden.add(safeRealpathOrResolve(trimmed));
  }
  return forbidden;
}

function hasSymlinkComponentWithin(rawPath: string, boundaryPath: string): boolean {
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

export function isSafeWorktreeContainerDir(
  dirPath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const abs = path.resolve(dirPath);
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch {
    return false;
  }
  const dataDir = env.LEAF_DATA_DIR?.trim();
  const rawBase = env.LEAF_WORKTREE_BASE_DIR?.trim();
  if (dataDir && rawBase && hasSymlinkComponentWithin(abs, dataDir)) {
    return false;
  }
  const real = safeRealpathOrResolve(abs);
  if (buildForbiddenWorktreeContainerDirs(env).has(real)) return false;
  if (fs.existsSync(path.join(real, '.git'))) return false;
  return true;
}

export function discoverHomeXwtWorktreeContainers(
  env: NodeJS.ProcessEnv,
  explicitEnvProvided: boolean,
): string[] {
  const dataDir = env.LEAF_DATA_DIR?.trim();
  const worktreeBaseDir = env.LEAF_WORKTREE_BASE_DIR?.trim();
  if (dataDir && worktreeBaseDir) {
    const relative = path.relative(path.resolve(dataDir), path.resolve(worktreeBaseDir));
    // buildLeafStackEnv pins explicit --data-dir stacks below their own data directory. Once
    // that marker is present, HOME/xwt belongs to another instance and must never be discovered.
    if (
      relative !== '' &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      return [];
    }
  }
  const rawHome =
    !explicitEnvProvided || env === process.env
      ? env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir()
      : env.HOME?.trim() || env.USERPROFILE?.trim() || '';
  if (!rawHome) return [];
  const realHome = safeRealpathOrResolve(rawHome);
  if (isTestRuntime(process.env) || isTestRuntime(env)) {
    try {
      if (realHome === safeRealpathOrResolve(os.userInfo().homedir)) return [];
    } catch {
      return [];
    }
  }
  const xwtDir = path.join(realHome, 'xwt');
  const out: string[] = [];
  try {
    const st = fs.lstatSync(xwtDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return out;
    for (const ent of fs.readdirSync(xwtDir, { withFileTypes: true })) {
      if (!ent.name || ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
      const cand = path.join(xwtDir, ent.name);
      if (isSafeWorktreeContainerDir(cand, env)) out.push(safeRealpathOrResolve(cand));
    }
  } catch {
    // Missing or unreadable xwt directory.
  }
  return out;
}

export async function listWorktreeCheckedOutBranches(
  repoDir: string,
  runGit: WorktreeGitRunner,
): Promise<Set<string>> {
  const checkedOut = new Set<string>();
  const { stdout } = await runGit(repoDir, ['worktree', 'list', '--porcelain']);
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('branch refs/heads/')) {
      const branch = line.slice('branch refs/heads/'.length).trim();
      if (branch) checkedOut.add(branch);
    }
  }
  return checkedOut;
}

export async function listManagedLeafBranchRefs(
  repoDir: string,
  runGit: WorktreeGitRunner,
): Promise<RawManagedLeafBranchRef[]> {
  let stdout = '';
  try {
    const res = await runGit(repoDir, [
      'for-each-ref',
      '--format=%(refname)%01%(refname:short)%01%(objectname)',
      MANAGED_WORKTREE_REF_PREFIX,
    ]);
    stdout = res.stdout;
  } catch {
    return [];
  }
  const out: RawManagedLeafBranchRef[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\x01');
    if (parts.length < 3) continue;
    const ref = parts[0]!.trim();
    const branch = parts[1]!.trim();
    const sha = parts[2]!.trim();
    if (
      branch.startsWith(MANAGED_WORKTREE_BRANCH_PREFIX) &&
      branch.length > MANAGED_WORKTREE_BRANCH_PREFIX.length &&
      sha
    ) {
      out.push({ ref, branch, sha });
    }
  }
  return out;
}

export async function isCommitAncestorOfRef(
  repoDir: string,
  commitOrRef: string,
  targetRef: string,
  runGit: WorktreeGitRunner,
): Promise<'ancestor' | 'not_ancestor' | 'error'> {
  try {
    await runGit(repoDir, ['merge-base', '--is-ancestor', commitOrRef, targetRef]);
    return 'ancestor';
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === 1) return 'not_ancestor';
    return 'error';
  }
}

export function parseWorktreeArchiveRefsOutput(
  realRepo: string,
  stdout: string,
  now: number = Date.now(),
): ArchiveRefInfo[] {
  const entries: ArchiveRefInfo[] = [];
  for (const rawRecord of stdout.split('\0')) {
    const record = rawRecord.replace(/^\n+/, '');
    if (!record) continue;
    const parts = record.split('\x01');
    if (parts.length < 4) continue;
    const ref = parts[0]!.trim();
    const sha = parts[1]!.trim();
    if (!ref.startsWith(WORKTREE_ARCHIVE_REF_PREFIX) || !sha) continue;
    const unixSec = Number.parseInt(parts[2]!.trim(), 10);
    const body = parts.slice(3).join('\x01');

    let createdAtHeader = '';
    let expiresAtHeader = '';
    for (const line of body.split(/\r?\n/)) {
      if (line.startsWith('Leaf-Archive-Created-At:')) {
        createdAtHeader = line.slice('Leaf-Archive-Created-At:'.length).trim();
      } else if (line.startsWith('Leaf-Archive-Expires-At:')) {
        expiresAtHeader = line.slice('Leaf-Archive-Expires-At:'.length).trim();
      }
    }
    const parsedCreated = createdAtHeader ? Date.parse(createdAtHeader) : Number.NaN;
    const createdAtMs = Number.isFinite(parsedCreated)
      ? parsedCreated
      : Number.isFinite(unixSec)
        ? unixSec * 1000
        : 0;
    const parsedExpires = expiresAtHeader ? Date.parse(expiresAtHeader) : Number.NaN;
    const expiresAtMs = Number.isFinite(parsedExpires)
      ? parsedExpires
      : createdAtMs + DEFAULT_WORKTREE_ARCHIVE_RETENTION_MS;

    entries.push({
      repo: realRepo,
      ref,
      sha,
      createdAtMs,
      expiresAtMs,
      expired: now >= expiresAtMs,
    });
  }
  entries.sort((a, b) => a.ref.localeCompare(b.ref));
  return entries;
}
