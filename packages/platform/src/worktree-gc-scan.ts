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
const POSIX_SYSTEM_ROOTS = [
  '/etc', '/private/etc', '/private', '/var', '/private/var', '/tmp', '/private/tmp',
  '/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/dev', '/proc', '/sys', '/run',
  '/System', '/Library', '/Applications', '/Users', '/Volumes', '/cores',
] as const;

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

export type WorktreeGitStdinRunner = (
  cwd: string,
  args: readonly string[],
  stdin: string | Buffer,
) => Promise<{ stdout: string; stderr?: string }>;

export interface RepoMergeTargetRef {
  readonly ref: string;
  readonly sha: string;
}

export type CommitMergeStatus =
  | {
      readonly status: 'merged';
      readonly method: 'ancestor' | 'rebase' | 'squash';
      readonly targetRef: string;
      readonly targetSha: string;
    }
  | { readonly status: 'not_merged' }
  | { readonly status: 'error' };

export interface ResolveRepoMergeTargetsOptions {
  readonly excludeRef?: string;
  readonly explicitTargetBranch?: string;
}

export interface CheckCommitMergedOptions {
  readonly runGitWithStdin?: WorktreeGitStdinRunner;
}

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
  // Keep lexical and canonical spellings. macOS aliases `/etc` and `/var`
  // through `/private`, and callers may pass either side of those links.
  if (process.platform !== 'win32') {
    for (const systemRoot of POSIX_SYSTEM_ROOTS) {
      forbidden.add(path.resolve(systemRoot));
      forbidden.add(safeRealpathOrResolve(systemRoot));
    }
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

const FULL_GIT_OID_RE = /^[0-9a-f]{40,64}$/i;
const MAX_PATCH_ID_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_SQUASH_REV_LIST_CANDIDATES = 32;
const MAX_SQUASH_PATCH_ID_PROBES = 16;

function normalizeHeadRefName(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  if (trimmed.startsWith('refs/')) return trimmed;
  return `refs/heads/${trimmed}`;
}

async function tryRevParseObject(
  repoDir: string,
  spec: string,
  runGit: WorktreeGitRunner,
): Promise<string | null> {
  try {
    const { stdout } = await runGit(repoDir, ['rev-parse', '--verify', '-q', spec]);
    const oid = stdout.trim();
    return FULL_GIT_OID_RE.test(oid) ? oid : null;
  } catch {
    return null;
  }
}

/**
 * Resolves named branch targets in `repoDir` that legitimately retain merged commits:
 * the repository's current checked-out named branch (never a detached HEAD), its default
 * branch (`origin/HEAD` local branch when present), and `main` / `master`.
 * When `explicitTargetBranch` is provided, only that explicit branch is considered.
 */
export async function resolveRepoMergeTargetRefs(
  repoDir: string,
  runGit: WorktreeGitRunner,
  opts: ResolveRepoMergeTargetsOptions = {},
): Promise<RepoMergeTargetRef[]> {
  const excluded = normalizeHeadRefName(opts.excludeRef);
  const candidateRefs: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (ref: string | null) => {
    if (!ref || ref === excluded || seen.has(ref)) return;
    seen.add(ref);
    candidateRefs.push(ref);
  };

  if (opts.explicitTargetBranch?.trim()) {
    addCandidate(normalizeHeadRefName(opts.explicitTargetBranch));
  } else {
    try {
      const { stdout } = await runGit(repoDir, ['symbolic-ref', '--quiet', 'HEAD']);
      const currentHead = stdout.trim();
      if (currentHead.startsWith('refs/heads/')) {
        addCandidate(currentHead);
      }
    } catch {
      // Detached HEAD is never treated as a merge target.
    }

    try {
      const { stdout } = await runGit(repoDir, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
      const remoteHead = stdout.trim();
      if (remoteHead.startsWith('refs/remotes/origin/')) {
        const defaultName = remoteHead.slice('refs/remotes/origin/'.length).trim();
        const localDefault = normalizeHeadRefName(defaultName);
        if (localDefault && !localDefault.startsWith(MANAGED_WORKTREE_REF_PREFIX)) {
          addCandidate(localDefault);
        }
      }
    } catch {
      // No origin/HEAD configured.
    }

    addCandidate('refs/heads/main');
    addCandidate('refs/heads/master');
  }

  const resolved: RepoMergeTargetRef[] = [];
  for (const ref of candidateRefs) {
    const sha = await tryRevParseObject(repoDir, `${ref}^{commit}`, runGit);
    if (sha) {
      resolved.push({ ref, sha });
    }
  }
  return resolved;
}

interface RawDiffTreeEntry {
  readonly mode: string;
  readonly sha: string;
}

function parseRawDiffTreeZ(stdout: string): Map<string, RawDiffTreeEntry> | null {
  const entries = new Map<string, RawDiffTreeEntry>();
  if (!stdout) return entries;
  const tokens = stdout.split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i]!;
    const filePath = tokens[i + 1]!;
    if (!meta) break;
    if (!meta.startsWith(':')) return null;
    const parts = meta.slice(1).split(' ');
    if (parts.length < 5) return null;
    const status = parts[4]!;
    if (status.startsWith('R') || status.startsWith('C')) return null;
    entries.set(filePath, { mode: parts[1]!, sha: parts[3]! });
  }
  return entries;
}

function parsePatchIdOutput(stdout: string): string | null {
  const firstLine = stdout.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!firstLine) return null;
  const patchId = firstLine.split(/\s+/, 1)[0] ?? '';
  return FULL_GIT_OID_RE.test(patchId) ? patchId : null;
}

function pickSafeLiteralPath(paths: Iterable<string>): string | null {
  for (const p of paths) {
    if (!p || p.startsWith('-') || /[\x00-\x1f\x7f:*?[\]\\]/.test(p)) continue;
    return p;
  }
  return null;
}

/**
 * Determines whether `commitSha` is already landed in any named target branch in `targets`,
 * recognizing fast-forward/merge commits (`merge-base --is-ancestor`), rebased/cherry-picked
 * linear commits (`git cherry`), and squash merges (tree equality, changed-file tree entry
 * equivalence, and zero-write `git patch-id --stable` matching). Never writes Git objects.
 */
export async function checkCommitMergedIntoTargets(
  repoDir: string,
  commitSha: string,
  targets: readonly RepoMergeTargetRef[],
  runGit: WorktreeGitRunner,
  opts: CheckCommitMergedOptions = {},
): Promise<CommitMergeStatus> {
  const safeCommit = commitSha.trim();
  if (!FULL_GIT_OID_RE.test(safeCommit) || targets.length === 0) {
    return { status: 'not_merged' };
  }

  let hadError = false;
  for (const { ref: targetRef, sha: targetSha } of targets) {
    if (safeCommit === targetSha) {
      return { status: 'merged', method: 'ancestor', targetRef, targetSha };
    }
    const ancestor = await isCommitAncestorOfRef(repoDir, safeCommit, targetSha, runGit);
    if (ancestor === 'ancestor') {
      return { status: 'merged', method: 'ancestor', targetRef, targetSha };
    }
    if (ancestor === 'error') {
      hadError = true;
      continue;
    }

    let mergeBase: string;
    try {
      const mbRes = await runGit(repoDir, ['merge-base', targetSha, safeCommit]);
      mergeBase = mbRes.stdout.trim();
      if (!FULL_GIT_OID_RE.test(mergeBase)) {
        hadError = true;
        continue;
      }
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      if (code === 1) continue; // unrelated histories
      hadError = true;
      continue;
    }

    // Empty / net-zero branches (e.g. `git commit --allow-empty`) must only count as merged
    // through true commit ancestry above, never via tree/patch equivalence.
    const [baseTree, headTree] = await Promise.all([
      tryRevParseObject(repoDir, `${mergeBase}^{tree}`, runGit),
      tryRevParseObject(repoDir, `${safeCommit}^{tree}`, runGit),
    ]);
    if (!baseTree || !headTree) {
      hadError = true;
      continue;
    }
    if (headTree === baseTree) {
      continue;
    }

    // Fast path: squash merge landed cleanly at target tip with identical repository tree.
    const targetTree = await tryRevParseObject(repoDir, `${targetSha}^{tree}`, runGit);
    if (targetTree && headTree === targetTree) {
      return { status: 'merged', method: 'squash', targetRef, targetSha };
    }

    // Rebase & Merge / Cherry-pick Merge: all commits in linear branch history are patch-equivalent in target.
    try {
      const mergeCountOut = (
        await runGit(repoDir, ['rev-list', '--merges', '--count', `${mergeBase}..${safeCommit}`])
      ).stdout.trim();
      if (mergeCountOut === '0') {
        const cherryOut = (await runGit(repoDir, ['cherry', targetSha, safeCommit])).stdout;
        const cherryLines = cherryOut
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        if (cherryLines.length > 0 && cherryLines.every((line) => line.startsWith('- '))) {
          return { status: 'merged', method: 'rebase', targetRef, targetSha };
        }
      }
    } catch {
      // Optional equivalence probe failed; continue fail-closed.
    }

    // Squash & Merge with concurrent unrelated commits on target: every path touched by the branch
    // has the exact same mode and blob/gitlink OID in `targetSha`.
    let branchFiles: Map<string, RawDiffTreeEntry> | null = null;
    try {
      const branchRaw = (
        await runGit(repoDir, ['diff-tree', '-r', '--raw', '--no-renames', '-z', mergeBase, safeCommit])
      ).stdout;
      branchFiles = parseRawDiffTreeZ(branchRaw);
      if (branchFiles && branchFiles.size > 0) {
        const targetRaw = (
          await runGit(repoDir, ['diff-tree', '-r', '--raw', '--no-renames', '-z', mergeBase, targetSha])
        ).stdout;
        const targetFiles = parseRawDiffTreeZ(targetRaw);
        if (targetFiles) {
          let allMatch = true;
          for (const [filePath, bEntry] of branchFiles) {
            const tEntry = targetFiles.get(filePath);
            if (!tEntry || tEntry.mode !== bEntry.mode || tEntry.sha !== bEntry.sha) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            return { status: 'merged', method: 'squash', targetRef, targetSha };
          }
        }
      }
    } catch {
      branchFiles = null;
    }

    // Squash & Merge where target also edited the same file(s) before or after the squash commit:
    // match `git patch-id --stable` of the squashed diff against bounded candidate commits in `mergeBase..targetSha`.
    if (opts.runGitWithStdin && branchFiles && branchFiles.size > 0) {
      try {
        const branchDiff = (
          await runGit(repoDir, [
            'diff-tree', '-p', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', mergeBase, safeCommit,
          ])
        ).stdout;
        if (branchDiff.length > 0 && Buffer.byteLength(branchDiff, 'utf8') <= MAX_PATCH_ID_DIFF_BYTES) {
          const branchPatchId = parsePatchIdOutput(
            (await opts.runGitWithStdin(repoDir, ['patch-id', '--stable'], branchDiff)).stdout,
          );
          if (branchPatchId) {
            const samplePath = pickSafeLiteralPath(branchFiles.keys());
            const revListArgs = [
              'rev-list', '--no-merges', '--first-parent', '-n', String(MAX_SQUASH_REV_LIST_CANDIDATES),
              `${mergeBase}..${targetSha}`,
              ...(samplePath ? ['--', samplePath] : []),
            ];
            const candidates = (await runGit(repoDir, revListArgs)).stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter((s) => FULL_GIT_OID_RE.test(s))
              .slice(0, MAX_SQUASH_PATCH_ID_PROBES);
            for (const cand of candidates) {
              const candDiff = (
                await runGit(repoDir, [
                  'diff-tree', '-p', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', `${cand}^`, cand,
                ])
              ).stdout;
              if (!candDiff || Buffer.byteLength(candDiff, 'utf8') > MAX_PATCH_ID_DIFF_BYTES) continue;
              const candPatchId = parsePatchIdOutput(
                (await opts.runGitWithStdin(repoDir, ['patch-id', '--stable'], candDiff)).stdout,
              );
              if (candPatchId === branchPatchId) {
                return { status: 'merged', method: 'squash', targetRef, targetSha };
              }
            }
          }
        }
      } catch {
        // Optional patch-id probe failed; keep fail-closed.
      }
    }
  }

  return hadError ? { status: 'error' } : { status: 'not_merged' };
}

export async function checkCommitMergedIntoRepoTargets(
  repoDir: string,
  commitSha: string,
  runGit: WorktreeGitRunner,
  opts: ResolveRepoMergeTargetsOptions & CheckCommitMergedOptions = {},
): Promise<CommitMergeStatus> {
  const targets = await resolveRepoMergeTargetRefs(repoDir, runGit, opts);
  return checkCommitMergedIntoTargets(repoDir, commitSha, targets, runGit, opts);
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
