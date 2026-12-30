import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathWithinOrEqual, splitConfiguredPathList } from './paths.ts';
import { isForbiddenUploadRootPath, isSensitiveFilePath } from './security-policy.ts';
import { isTestRuntime } from './test-guard.ts';

const MAX_RELATIVE_DELIVERABLE_PATH_LEN = 4096;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VIRTUAL_FS_PREFIX_RE = /^\/(?:proc|sys|dev)(?:\/|$)/;

/**
 * Pure syntactic predicate for workspace-relative deliverable paths (`deliverables/<issueId>/<slug>`
 * or `deliverables/<slug>`).
 *
 * Guarantees:
 * - Requires a `deliverables/` (or `deliverables\`) prefix and a non-empty file leaf.
 * - Rejects `..` / `.` traversal segments, empty segments (`//`), control/NUL chars, URI schemes,
 *   trailing slashes, and sensitive dotfiles/credential paths.
 * - Allows literal `..` inside a filename (e.g. `deliverables/I123/diff-a..b.md`).
 */
export function isRelativeDeliverablePath(rawPath: string): boolean {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > MAX_RELATIVE_DELIVERABLE_PATH_LEN) return false;
  if (CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('://')) return false;

  const slash = trimmed.replaceAll('\\', '/');
  if (!slash.startsWith('deliverables/') || slash.endsWith('/')) return false;

  const segments = slash.split('/');
  if (segments.length < 2) return false;
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (!seg || seg === '.' || seg === '..') return false;
  }

  return !isSensitiveFilePath(trimmed).blocked;
}

// Portable names must also survive restoration on Windows, including reserved
// devices, trailing spaces, alternate data streams and separator handling.
export function isBackupReportPath(file: unknown): file is string {
  return typeof file === 'string' && isRelativeDeliverablePath(file) && !/[\\:*?"<>|\x00-\x1f\x7f]/.test(file)
    && file.split('/').every(s => !s.startsWith('.') && !/[. ]$/.test(s) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s))
    // Reset shares this predicate outside issue folders. Only issue directories
    // belong entirely to Leaf, so don't claim unrelated notes or archives.
    && (/\.(html?|md|markdown|png|jpe?g|gif|webp|svg|css|js|json|csv)$/i.test(file)
      || (/^deliverables\/I\d+\//.test(file)
        && /\.(txt|log|jsonl|ndjson|tsv|ya?ml|xml|pdf|docx?|xlsx?|pptx?|odt|ods|odp|zip)$/i.test(file)));
}

export interface CollectEnvDeliverableRootsOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly extraRoots?: readonly string[];
  /**
   * When true (default), includes the standard `~/LeafAgent` workspace
   * ONLY outside test runtimes and ONLY when `LEAF_WORK_FILE_ROOTS` is not explicitly set.
   */
  readonly includeHostDefaults?: boolean;
}

function expandTildeRoot(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '~' || trimmed === '~/' || trimmed === '~\\') return '';
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const segments = trimmed.slice(2).split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) return '';
    return path.join(homeDir, ...segments);
  }
  return trimmed;
}

/**
 * Collects safe, absolute, deduplicated workspace root directories from explicit roots and
 * standard Leaf workspace environment variables (`LEAF_WORK_FILE_ROOTS`, `LEAF_WORKSPACE_DIR`,
 * `LEAF_HOME`). Never falls back to `process.cwd()`.
 */
export function collectEnvDeliverableRoots(
  opts: CollectEnvDeliverableRootsOptions = {},
): string[] {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? os.homedir();
  const roots: string[] = [];
  const seen = new Set<string>();

  const add = (raw?: string | null) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return;
    const expanded = expandTildeRoot(trimmed, homeDir);
    if (!expanded || !path.isAbsolute(expanded)) return;
    const resolved = path.resolve(expanded);
    if (isForbiddenUploadRootPath(resolved)) return;
    if (seen.has(resolved)) return;
    seen.add(resolved);
    roots.push(resolved);
  };

  const explicit = env.LEAF_WORK_FILE_ROOTS?.trim();
  if (explicit) {
    for (const part of splitConfiguredPathList(explicit)) add(part);
    return roots;
  }
  for (const root of opts.extraRoots ?? []) add(root);
  add(env.LEAF_WORKSPACE_DIR);
  if (env.LEAF_DATA_DIR?.trim()) add(path.join(env.LEAF_DATA_DIR.trim(), 'deliverables'));

  const leafHome = env.LEAF_HOME?.trim();
  if (leafHome) {
    const expandedLeafHome = expandTildeRoot(leafHome, homeDir);
    if (expandedLeafHome && path.isAbsolute(expandedLeafHome)) {
      add(path.join(expandedLeafHome, 'work'));
      add(path.join(expandedLeafHome, 'deliver'));
    }
  }

  const includeHostDefaults = opts.includeHostDefaults !== false;
  if (includeHostDefaults && !isTestRuntime(env) && homeDir && path.isAbsolute(homeDir)) {
    add(path.join(homeDir, 'LeafAgent'));
  }

  return roots;
}

/** Preserve the workspace directory name when converting cross-host paths to home-relative keys. */
export function leafWorkspacePath(slashPath: string): string | undefined {
  const match = /(?:^|\/)LeafAgent\/([^/]+\/.+)$/.exec(slashPath);
  return match ? `~/LeafAgent/${match[1]}` : undefined;
}

/** Extract the actor and issue-relative path without assuming the name of the parent directory. */
export function actorDeliverablePath(slashPath: string): { actor: string; relative: string } | undefined {
  const match = /\/([^/]+)\/(deliverables\/I\d+\/.+)$/.exec(slashPath);
  if (!match || match[1] === '.' || match[1] === '..' || !isRelativeDeliverablePath(match[2]!)) return;
  return { actor: match[1]!, relative: match[2]! };
}

/** A configured root may itself be the dedicated reports directory. */
export function directDeliverableCandidate(root: string, relative: string): string {
  return path.join(root, path.basename(root) === 'deliverables' ? relative.slice('deliverables/'.length) : relative);
}

function listSiblingWorkspaceDirNames(rootDir: string): string[] {
  try {
    return fs
      .readdirSync(rootDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          Boolean(entry.name) &&
          !entry.name.startsWith('.') &&
          entry.name !== 'node_modules' &&
          entry.name !== 'Master',
      )
      .map((entry) => entry.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }
}

/**
 * Builds candidate on-disk paths for a validated `deliverables/...` relative path across
 * configured workspace roots:
 * 1. `<root>/deliverables/...` (when `root` is a workspace dir such as `.../Master`)
 * 2. `<root>/Master/deliverables/...` (when `root` is a container for actor directories)
 * 3. `<root>/<projectDir>/deliverables/...` for immediate non-hidden child directories where
 *    the file exists on disk.
 */
export function buildRelativeDeliverableCandidates(
  relativePath: string,
  roots: readonly string[],
): string[] {
  if (!isRelativeDeliverablePath(relativePath) || roots.length === 0) return [];
  const relSlash = relativePath.trim().replaceAll('\\', '/');
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const resolved = path.resolve(p);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  };

  for (const rawRoot of roots) {
    if (typeof rawRoot !== 'string') continue;
    const trimmedRoot = rawRoot.trim();
    if (!trimmedRoot || CONTROL_CHAR_RE.test(trimmedRoot)) continue;
    const absRoot = path.resolve(trimmedRoot);
    add(directDeliverableCandidate(absRoot, relSlash));
    add(path.join(absRoot, 'Master', relSlash));
    for (const dirName of listSiblingWorkspaceDirNames(absRoot)) {
      const cand = path.join(absRoot, dirName, relSlash);
      if (fs.existsSync(cand)) add(cand);
    }
  }

  return out;
}

export interface ResolveRelativeDeliverableOptions {
  readonly roots: readonly string[];
  readonly homeDir?: string;
  /**
   * When false, rejects symlinks at the leaf path (`lstatSync().isSymbolicLink()`).
   * Even when true (default), `realpathSync` MUST remain strictly inside an allowed real root.
   */
  readonly allowSymlinks?: boolean;
}

export interface ResolvedRelativeDeliverable {
  readonly candidatePath: string;
  readonly realPath: string;
  readonly root: string;
}

function isStrictlyInsideRoot(target: string, root: string): boolean {
  return target !== root && isPathWithinOrEqual(target, root);
}

/**
 * Resolves a workspace-relative `deliverables/...` path to an existing regular file strictly
 * contained within one of `opts.roots`, enforcing traversal guards, `realpath` containment,
 * forbidden-root checks, virtual-fs exclusion, and sensitive-path policy.
 */
export function resolveRelativeDeliverablePath(
  relativePath: string,
  opts: ResolveRelativeDeliverableOptions,
): ResolvedRelativeDeliverable | null {
  if (!isRelativeDeliverablePath(relativePath)) return null;
  if (!opts.roots || opts.roots.length === 0) return null;

  const homeDir = opts.homeDir ?? os.homedir();
  const rootEntries: Array<{ raw: string; real: string }> = [];
  const seenReal = new Set<string>();

  for (const rawRoot of opts.roots) {
    if (typeof rawRoot !== 'string') continue;
    const trimmed = rawRoot.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) continue;
    const expanded = expandTildeRoot(trimmed, homeDir);
    if (!expanded || !path.isAbsolute(expanded)) continue;
    const absRoot = path.resolve(expanded);
    if (isForbiddenUploadRootPath(absRoot)) continue;
    try {
      const realRoot = fs.realpathSync(absRoot);
      if (isForbiddenUploadRootPath(realRoot) || seenReal.has(realRoot)) continue;
      if (!fs.statSync(realRoot).isDirectory()) continue;
      seenReal.add(realRoot);
      rootEntries.push({ raw: absRoot, real: realRoot });
    } catch {
      // Non-existent or unreadable root cannot contain a real file
    }
  }

  if (rootEntries.length === 0) return null;

  const rawRoots = rootEntries.map((e) => e.raw);
  const realRoots = rootEntries.map((e) => e.real);
  const workFileRoots = [...new Set([...rawRoots, ...realRoots])];
  const relSlash = relativePath.trim().replaceAll('\\', '/');
  const seenCandidates = new Set<string>();

  const validateCandidate = (rawCandidate: string): ResolvedRelativeDeliverable | null => {
    const candidate = path.resolve(rawCandidate);
    if (seenCandidates.has(candidate)) return null;
    seenCandidates.add(candidate);

    if (!rawRoots.some((root) => isStrictlyInsideRoot(candidate, root))) return null;
    if (
      VIRTUAL_FS_PREFIX_RE.test(candidate) ||
      isSensitiveFilePath(candidate, { homeDir, workFileRoots }).blocked
    ) {
      return null;
    }

    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(candidate);
    } catch {
      return null;
    }
    if (opts.allowSymlinks === false) {
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
    } else if (!lst.isSymbolicLink() && !lst.isFile()) {
      return null;
    }

    let realPath: string;
    try {
      realPath = fs.realpathSync(candidate);
    } catch {
      return null;
    }

    const matchedRealRoot = realRoots.find((root) => isStrictlyInsideRoot(realPath, root));
    if (!matchedRealRoot) return null;
    if (
      isForbiddenUploadRootPath(realPath) ||
      VIRTUAL_FS_PREFIX_RE.test(realPath) ||
      isSensitiveFilePath(realPath, { homeDir, workFileRoots }).blocked
    ) {
      return null;
    }

    let realStat: fs.Stats;
    try {
      realStat = fs.lstatSync(realPath);
    } catch {
      return null;
    }
    if (!realStat.isFile()) return null;

    return {
      candidatePath: candidate,
      realPath,
      root: matchedRealRoot,
    };
  };

  // Fast path: check direct `<root>/deliverables/...` and `<root>/Master/deliverables/...` first
  // without paying `readdirSync` cost on sibling project directories.
  for (const rawRoot of rawRoots) {
    const direct = validateCandidate(directDeliverableCandidate(rawRoot, relSlash));
    if (direct) return direct;
    const underMaster = validateCandidate(path.join(rawRoot, 'Master', relSlash));
    if (underMaster) return underMaster;
  }

  // Fallback: probe immediate non-hidden child workspace directories under container roots.
  for (const rawRoot of rawRoots) {
    for (const dirName of listSiblingWorkspaceDirNames(rawRoot)) {
      const hit = validateCandidate(path.join(rawRoot, dirName, relSlash));
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Resolves an absolute deliverable `filePath` strictly inside one of the authorized workspace `roots`,
 * checking both symlink parent containment and real target containment while blocking forbidden roots,
 * virtual filesystems, and sensitive credential files.
 */
export function resolveAuthorizedAbsoluteDeliverablePath(
  filePath: string,
  roots: readonly string[],
): string | null {
  if (!roots || roots.length === 0) return null;
  const rawRoots: string[] = [];
  const realRoots: string[] = [];
  const seenReal = new Set<string>();
  for (const rawRoot of roots) {
    if (typeof rawRoot !== 'string') continue;
    const trimmed = rawRoot.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || !path.isAbsolute(trimmed)) continue;
    const absRoot = path.resolve(trimmed);
    if (isForbiddenUploadRootPath(absRoot)) continue;
    try {
      const realRoot = fs.realpathSync(absRoot);
      if (isForbiddenUploadRootPath(realRoot) || seenReal.has(realRoot)) continue;
      if (!fs.statSync(realRoot).isDirectory()) continue;
      seenReal.add(realRoot);
      rawRoots.push(absRoot);
      realRoots.push(realRoot);
    } catch {
      // Non-existent or unreadable root cannot contain a real file
    }
  }
  if (realRoots.length === 0) return null;

  const lst = fs.lstatSync(filePath);
  if (!lst.isSymbolicLink() && !lst.isFile()) return null;

  const realParent = fs.realpathSync(path.dirname(path.resolve(filePath)));
  if (!realRoots.some((root) => isPathWithinOrEqual(realParent, root))) return null;

  const realPath = fs.realpathSync(filePath);
  if (!realRoots.some((root) => realPath !== root && isPathWithinOrEqual(realPath, root))) return null;

  const workFileRoots = [...new Set([...rawRoots, ...realRoots])];
  if (
    isForbiddenUploadRootPath(realPath) ||
    VIRTUAL_FS_PREFIX_RE.test(realPath) ||
    isSensitiveFilePath(filePath, { workFileRoots }).blocked ||
    isSensitiveFilePath(realPath, { workFileRoots }).blocked
  ) {
    return null;
  }
  return realPath;
}

/**
 * Resolves an existing coordinator working directory on disk while skipping forbidden/read-only
 * release paths. Returns the canonical realpath or `null` if missing/invalid/forbidden.
 */
export function resolveExistingCoordinatorWorkDir(
  rawWorkDir: string | null | undefined,
  isForbiddenDir: (candidatePath: string) => boolean,
): string | null {
  if (typeof rawWorkDir !== 'string') return null;
  const trimmed = rawWorkDir.trim();
  if (!trimmed || trimmed.includes('\0') || isForbiddenDir(trimmed)) return null;
  try {
    const real = fs.realpathSync(path.resolve(trimmed));
    if (isForbiddenDir(real)) return null;
    if (!fs.statSync(real).isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}
