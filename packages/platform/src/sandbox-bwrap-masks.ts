// Shared Linux bubblewrap (`bwrap`) worktree scanning, glob mask compilation,
// host runtime secret/DB/homes denyRead mask collection, and empty RO mask file helpers.
// Single source of truth consumed by both @leaf/execd and @leaf/harness (OAR standalone bwrap).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { globPatternToRegex } from './security-policy.ts';

const DEFAULT_MAX_WORKTREE_SCAN_ENTRIES = 25_000;
const DEFAULT_MAX_WORKTREE_SCAN_DEPTH = 16;
const SUBTREE_TURN_QUANTUM = 256;
const CURSOR_SLICE_LIMIT = 64;
const DEFAULT_MAX_TRUNCATED_DIR_MOUNTS = 32;
const MAX_COMPILED_GLOB_CACHE_ENTRIES = 2_048;
const SHALLOW_SKIP_PROBE_LIMIT = 512;
const SHALLOW_SKIP_PROBE_MAX_EMIT = 64;

/**
 * Generic build/output/vendor/cache directory names in `SKIP_SCAN_DIRS` that may occasionally
 * hold directly placed sensitive files (e.g. `deploy/build/.env`, `apps/web/dist/.env.production`,
 * `.cache/credentials.json`, `vendor/service.pem`). We skip recursing into their huge artifact
 * trees but run a bounded direct-child sensitive-name probe without consuming scan budget.
 */
const AMBIGUOUS_SKIP_SCAN_DIRS: ReadonlySet<string> = new Set([
  'build',
  'dist',
  'target',
  'vendor',
  '.cache',
  'coverage',
]);

const SENSITIVE_DIRECT_DIR_NAMES: ReadonlySet<string> = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  'secrets',
  'secret',
  'vault',
  'browser-runs',
]);

const SENSITIVE_DIRECT_FILE_RE =
  /^(?:\.env(?:\..+)?|.*\.env(?:\..+)?|.*\.(?:pem|key|p12|pfx|kdbx|token)|.*\.keychain.*|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|auth\.json|cookies\.(?:sqlite|json)|handover-.*\.json|\.(?:netrc|npmrc|pypirc|git-credentials|pgpass|my\.cnf|htpasswd)|(?:im-)?state\.db.*|policy\.json|[^.]*(?:secret|credential|token)[^.]*|.*(?:secret|credential|token).*\.(?:json|yaml|yml|toml|ini|cfg|conf|env|txt|xml|properties|plist|db|sqlite|sqlite3|csv|tsv|pem|key|crt|cer|der|p12|pfx|jks|keystore))$/i;

/**
 * Top-level source roots directly under `scanRootReal` that `collapseTruncatedDirs` must NEVER
 * widen onto when collapsing deeper truncated subtrees (a direct input already equal to one of
 * these paths is still preserved fail-closed, never dropped).
 */
const PROTECTED_TOP_LEVEL_SOURCE_DIRS: ReadonlySet<string> = new Set([
  'src',
  'packages',
  'apps',
  'lib',
  'libs',
  'pkg',
  'cmd',
  'internal',
  'crates',
  'services',
  'modules',
  'test',
  'tests',
]);

/**
 * Known high-cardinality build artifact, dependency, virtualenv, and tool cache directories
 * skipped during recursive worktree glob scanning.
 * SECURITY: NEVER add directories that legitimately store user credentials/secrets
 * (e.g. `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.config`, `secrets`, `vault`, `.env*`).
 */
export const SKIP_SCAN_DIRS: ReadonlySet<string> = new Set([
  // VCS & JS/TS package stores
  '.git',
  'node_modules',
  '.pnpm-store',
  '.yarn',
  // Rust / JVM / Go / PHP / Apple build & vendor outputs
  'target',
  '.gradle',
  'vendor',
  'Pods',
  'DerivedData',
  // Python virtualenvs & bytecode/tool caches
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  // Frontend / bundler / monorepo build outputs & caches
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.vite',
  '.nx',
  '.cache',
  'dist',
  'build',
  'coverage',
]);

const ENV_TEMPLATE_SUFFIX_RE = /\.(?:example|sample|template)$/i;
const ENV_GLOB_PATTERN_RE = /^(?:\*\*\/)?(?:\*\.env(?:\.\*|\*)|\.env(?:\.\*|\*))$/i;

export const SYSTEM_PROTECTED_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/bin',
  '/sbin',
  '/usr',
  '/lib',
  '/lib64',
  '/etc',
  // macOS exposes these protected roots through `/private/*` symlink targets.
  // Keep both spellings blocked so realpath() canonicalization cannot turn a
  // protected path into an allow-listed Seatbelt subpath.
  '/private',
  '/private/etc',
  '/private/tmp',
  '/private/var',
  '/dev',
  '/proc',
  '/sys',
  '/tmp',
]);

export const HOST_HOME_CLI_CREDENTIAL_PATHS: readonly string[] = Object.freeze([
  '~/.gemini',
  '~/.codex',
  '~/.claude',
  '~/.claude.json',
  '~/.pi',
  '~/.local',
  '~/.gitconfig',
]);

export const HOST_DEFAULT_STATE_DB_PATHS: readonly string[] = Object.freeze([
  '/var/lib/leaf/state.db',
  '/var/lib/leaf/v4/state.db',
  '/var/lib/leaf/cutover/current/state.db',
  '/var/lib/leaf-dev/state.db',
  '/var/lib/leaf-dev/v4/state.db',
]);

export const HOST_DEFAULT_IM_STATE_DB_PATHS: readonly string[] = Object.freeze([
  '/var/lib/leaf/im-state.db',
  '/var/lib/leaf/v4/im-state.db',
  '/var/lib/leaf/cutover/current/im-state.db',
  '/var/lib/leaf-dev/im-state.db',
  '/var/lib/leaf-dev/v4/im-state.db',
]);

export const HOST_DEFAULT_TRACES_DIR_PATHS: readonly string[] = Object.freeze([
  '/var/lib/leaf/traces',
  '/var/lib/leaf/v4/traces',
  '/var/lib/leaf/cutover/current/traces',
  '/var/lib/leaf-dev/traces',
  '/var/lib/leaf-dev/v4/traces',
]);

const emptyRoMaskDirs = new Set<string>();
let cachedEmptyRoMaskFile: string | null = null;
let emptyRoMaskCleanupRegistered = false;

export const containsGlobChars = (pattern: string): boolean => /[*?]/.test(pattern);

export function parseSandboxDenyReadEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.LEAF_SANDBOX_DENY_READ?.trim();
  return raw ? [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))] : [];
}

function isFastCanonicalPosixPath(p: string): boolean {
  if (path.sep !== '/' || p.length === 0 || p.charCodeAt(0) !== 47) return false;
  if (p.length === 1) return true;
  if (p.charCodeAt(p.length - 1) === 47) return false;
  if (p.includes('//') || p.includes('\\')) return false;
  if (p.includes('/./') || p.includes('/../') || p.endsWith('/.') || p.endsWith('/..')) {
    return false;
  }
  return true;
}

function normalizeAbsPosix(rawPath: string): string {
  return isFastCanonicalPosixPath(rawPath) ? rawPath : path.resolve(rawPath);
}

function isNormalizedPosixSubpath(normParent: string, normChild: string): boolean {
  if (normParent === normChild) return true;
  if (normParent === '/') return normChild.startsWith('/');
  return (
    normChild.length > normParent.length &&
    normChild.charCodeAt(normParent.length) === 47 &&
    normChild.startsWith(normParent)
  );
}

export function isPosixSubpath(parentDir: string, childPath: string): boolean {
  if (path.sep === '/') {
    return isNormalizedPosixSubpath(normalizeAbsPosix(parentDir), normalizeAbsPosix(childPath));
  }
  const normParent = path.resolve(parentDir);
  const normChild = path.resolve(childPath);
  const rel = path.relative(normParent, normChild);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel))
  );
}

export function expandTildeWithHome(rawPath: string, homeDir: string): string {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function safeStat(target: string): fs.Stats | null {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

export function safeLstat(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

export const LEAF_MOUNT_PIN_DIRNAME = '_leaf-mount-pin';
const CODEX_MOUNTPOINTS = new Set(['.git', '.agents', '.codex', '.aws']);

/** Both bwrap and Codex check the loose ref and reflog directories after verifying branch ownership. */
export function hasOnlyOwnGitRefEntries(dir: string, ownBranchBase: string, parentSegments: readonly string[]): boolean {
  const managed = parentSegments.length === 2 && parentSegments[0] === 'leaf' && ownBranchBase === 'head';
  try {
    for (const entry of fs.readdirSync(dir)) {
      const target = path.join(dir, entry);
      const st = fs.lstatSync(target, { throwIfNoEntry: false });
      if (entry === LEAF_MOUNT_PIN_DIRNAME) {
        if (!st?.isDirectory()) return false;
      } else if (entry === ownBranchBase || entry === `${ownBranchBase}.lock`) {
        if (st && !st.isFile()) return false;
      } else if (managed && CODEX_MOUNTPOINTS.has(entry)) {
        // Codex creates these empty mountpoints under each writable root. A new turn
        // can start while the previous sandbox is still running or cleaning them up.
        if (!st) continue;
        if (!st.isDirectory()) return false;
        try {
          if (fs.readdirSync(target).length !== 0) return false;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        }
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function safeRealpathStrict(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

export function isUnderDevShm(targetPath: string): boolean {
  const abs = path.resolve(targetPath);
  if (isPosixSubpath('/dev/shm', abs)) return true;
  const real = safeRealpathStrict(abs);
  return Boolean(real && isPosixSubpath('/dev/shm', real));
}

export interface ExplicitDenyReadMatcher {
  readonly explicitDenyReadSet: ReadonlySet<string>;
  readonly explicitDenyReadGlobs: readonly RegExp[];
  isExplicitlyDeniedRead(rawPath: string): boolean;
}

/** Compiles explicit `denyRead` literal paths and globs into a reusable matcher. */
export function createExplicitDenyReadMatcher(
  entries: readonly string[],
  realWorktreeRoot: string,
  hostHomeDir: string,
): ExplicitDenyReadMatcher {
  const explicitDenyReadSet = new Set<string>();
  const explicitDenyReadGlobs: RegExp[] = [];
  const compiledGlobs: Array<{ readonly regex: RegExp; readonly hasSlash: boolean; readonly isAbs: boolean }> = [];
  const normWorktreeRoot = path.resolve(realWorktreeRoot).replace(/\\/g, '/');
  for (const raw of entries) {
    const exp = expandTildeWithHome(raw.trim(), hostHomeDir);
    if (!exp || exp.includes('\0')) continue;
    if (!containsGlobChars(exp)) {
      const abs = path.isAbsolute(exp) ? path.resolve(exp) : path.resolve(realWorktreeRoot, exp);
      explicitDenyReadSet.add(abs);
      const real = safeRealpathStrict(abs);
      if (real) explicitDenyReadSet.add(real);
    } else {
      const normalized = exp.replace(/\\/g, '/').replace(/^\.\//, '');
      const regex = globPatternToRegex(normalized, { caseInsensitive: true });
      explicitDenyReadGlobs.push(regex);
      compiledGlobs.push({
        regex,
        hasSlash: normalized.includes('/'),
        isAbs: path.isAbsolute(exp) || normalized.startsWith('/'),
      });
    }
  }
  const matchesCompiledGlobs = (normPath: string): boolean => {
    let cur = normPath.replace(/\/+$/, '') || '/';
    while (cur && cur !== '/') {
      const base = path.posix.basename(cur);
      const rel = isNormalizedPosixSubpath(normWorktreeRoot, cur) && cur !== normWorktreeRoot
        ? cur.slice(normWorktreeRoot === '/' ? 1 : normWorktreeRoot.length + 1)
        : null;
      for (const glob of compiledGlobs) {
        if (glob.regex.test(cur)) return true;
        if (!glob.hasSlash && base && glob.regex.test(base)) return true;
        if (rel !== null && !glob.isAbs && glob.regex.test(rel)) return true;
      }
      const parent = path.posix.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return false;
  };
  const isExplicitlyDeniedRead = (rawPath: string): boolean => {
    const exp = expandTildeWithHome(rawPath.trim(), hostHomeDir);
    if (!exp || exp.includes('\0')) return false;
    const abs = path.isAbsolute(exp) ? path.resolve(exp) : path.resolve(realWorktreeRoot, exp);
    if (explicitDenyReadSet.has(abs)) return true;
    const real = safeRealpathStrict(abs);
    if (real && explicitDenyReadSet.has(real)) return true;
    for (const denied of explicitDenyReadSet) {
      if (isPosixSubpath(denied, abs) || (real && isPosixSubpath(denied, real))) return true;
    }
    if (compiledGlobs.length > 0) {
      const normAbs = abs.replace(/\\/g, '/');
      if (matchesCompiledGlobs(normAbs)) return true;
      if (real) {
        const normReal = real.replace(/\\/g, '/');
        if (normReal !== normAbs && matchesCompiledGlobs(normReal)) return true;
      }
    }
    return false;
  };
  return { explicitDenyReadSet, explicitDenyReadGlobs, isExplicitlyDeniedRead };
}

export interface CollectHostRuntimeDenyReadOptions {
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly hostHomeDir: string;
  readonly realWorktreeRoot: string;
  readonly protectAncestorsOf?: readonly string[];
  readonly grantedStateDbReal?: string | null;
  readonly grantedTracesDirReal?: string | null;
  /** When `true` (default for Linux bwrap with `--dev /dev`), skips `/dev/shm` home-dir enumeration. */
  readonly skipDevShmHomes?: boolean;
}

/**
 * Collects host runtime secret/DB/traces/sibling-home denyRead mask paths shared across
 * Linux `bwrap` (`@leaf/execd` & standalone OAR) and macOS Seatbelt.
 */
export function collectHostRuntimeDenyReadMasks(opts: CollectHostRuntimeDenyReadOptions): string[] {
  const {
    hostEnv,
    childEnv,
    hostHomeDir,
    realWorktreeRoot,
    protectAncestorsOf = [],
    grantedStateDbReal = null,
    grantedTracesDirReal = null,
    skipDevShmHomes = true,
  } = opts;
  const masks: string[] = [];

  const pushIfUngrantedDb = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const abs = path.resolve(trimmed);
    const real = safeRealpathStrict(abs) ?? abs;
    if (grantedStateDbReal && real === grantedStateDbReal) return;
    masks.push(abs, `${abs}-wal`, `${abs}-shm`);
  };
  const pushIfUngrantedTraces = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const abs = path.resolve(trimmed);
    const real = safeRealpathStrict(abs) ?? abs;
    if (grantedTracesDirReal && real === grantedTracesDirReal) return;
    masks.push(abs);
  };

  const hostEnvFile = hostEnv.LEAF_ENV_FILE?.trim();
  if (hostEnvFile) {
    const absEnvFile = path.resolve(hostEnvFile);
    masks.push(absEnvFile);
    const parentDir = path.dirname(absEnvFile);
    const realParent = safeRealpathStrict(parentDir) ?? parentDir;
    const protectsAncestor =
      realParent === realWorktreeRoot ||
      protectAncestorsOf.some((keep) => isPosixSubpath(realParent, keep));
    if (parentDir && !SYSTEM_PROTECTED_ROOTS.has(parentDir) && !SYSTEM_PROTECTED_ROOTS.has(realParent) && !protectsAncestor) {
      masks.push(parentDir);
    }
  }
  for (const secretPathKey of ['LEAF_CONFIG_DIR', 'LEAF_PROVIDER_KEYS_FILE'] as const) {
    const val = hostEnv[secretPathKey]?.trim();
    if (val) masks.push(path.resolve(val));
  }
  pushIfUngrantedDb(hostEnv.LEAF_STATE_DB);
  const hostDataDir = hostEnv.LEAF_DATA_DIR?.trim();
  if (hostDataDir) {
    pushIfUngrantedDb(path.join(hostDataDir, 'state.db'));
    const hostImDb = path.join(hostDataDir, 'im-state.db');
    masks.push(hostImDb, `${hostImDb}-wal`, `${hostImDb}-shm`);
    pushIfUngrantedTraces(path.join(hostDataDir, 'traces'));
  }
  pushIfUngrantedTraces(hostEnv.LEAF_TRACES_DIR);
  for (const p of HOST_DEFAULT_STATE_DB_PATHS) pushIfUngrantedDb(p);
  for (const p of HOST_DEFAULT_IM_STATE_DB_PATHS) masks.push(p, `${p}-wal`, `${p}-shm`);
  for (const p of HOST_DEFAULT_TRACES_DIR_PATHS) pushIfUngrantedTraces(p);

  const maskDirOrSiblingsAroundProtected = (candidateDir: string): void => {
    const realDir = safeRealpathStrict(candidateDir);
    if (!realDir || SYSTEM_PROTECTED_ROOTS.has(realDir)) return;
    if (skipDevShmHomes && isUnderDevShm(realDir)) return;
    const st = safeStat(realDir);
    if (!st) return;
    if (!st.isDirectory()) {
      masks.push(realDir);
      return;
    }
    const protectedChildren = protectAncestorsOf.filter(
      (keep) => isPosixSubpath(realDir, keep) && keep !== realDir,
    );
    if (protectedChildren.length === 0) {
      if (realDir !== realWorktreeRoot) masks.push(realDir);
      return;
    }
    const visited = new Set<string>();
    const queue: string[] = [realDir];
    while (queue.length > 0) {
      const dir = queue.shift()!;
      if (visited.has(dir)) continue;
      visited.add(dir);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        const childAbs = path.join(dir, ent.name);
        const childReal = safeRealpathStrict(childAbs) ?? childAbs;
        if (protectedChildren.some((keep) => keep === childReal)) {
          continue;
        }
        if (protectedChildren.some((keep) => isPosixSubpath(childReal, keep))) {
          queue.push(childReal);
        } else {
          masks.push(childReal);
        }
      }
    }
  };

  for (const envObj of hostEnv === childEnv ? [hostEnv] : [hostEnv, childEnv]) {
    for (const [key, rawVal] of Object.entries(envObj)) {
      const val = rawVal?.trim();
      if (!val || val.includes('\0')) continue;
      const upper = key.toUpperCase();
      if (
        upper === 'LEAF_DELEGATE_HOMES_DIR' ||
        upper === 'LEAF_EPHEMERAL_HOME_ROOT' ||
        upper === 'LEAF_AGY_HOMES_DIR' ||
        upper.endsWith('_SEED_HOME')
      ) {
        const expanded = expandTildeWithHome(val, hostHomeDir);
        const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktreeRoot, expanded);
        if (!skipDevShmHomes || !isUnderDevShm(abs)) {
          maskDirOrSiblingsAroundProtected(abs);
        }
      } else if (upper === 'GIT_ASKPASS') {
        const expanded = expandTildeWithHome(val, hostHomeDir);
        const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktreeRoot, expanded);
        masks.push(abs);
      }
    }
  }
  for (const candidateDataDir of [hostDataDir, childEnv.LEAF_DATA_DIR?.trim()]) {
    if (!candidateDataDir || candidateDataDir.includes('\0')) continue;
    const expanded = expandTildeWithHome(candidateDataDir, hostHomeDir);
    const absDataDir = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktreeRoot, expanded);
    for (const homeSubdir of ['ephemeral-homes', 'delegate-homes', 'harness-homes', 'agy-homes'] as const) {
      const homeRoot = path.join(absDataDir, homeSubdir);
      if (!skipDevShmHomes || !isUnderDevShm(homeRoot)) {
        maskDirOrSiblingsAroundProtected(homeRoot);
      }
    }
  }

  return masks;
}

/**
 * Returns a cached `0o444` 0-byte regular file owned by the current UID for read-only
 * git config/worktree masking inside unprivileged userns (unlike `/dev/null`, a regular
 * `0o444` file allows `git` `O_RDONLY` EOF reads without `EACCES` on unmapped char devices).
 */
export function getEmptyReadOnlyMaskFile(): string {
  const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (cachedEmptyRoMaskFile) {
    const st = safeLstat(cachedEmptyRoMaskFile);
    if (
      st &&
      st.isFile() &&
      !st.isSymbolicLink() &&
      st.size === 0 &&
      (st.mode & 0o777) === 0o444 &&
      (expectedUid === null || st.uid === expectedUid)
    ) {
      return cachedEmptyRoMaskFile;
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bwrap-ro-'));
  const filePath = path.join(dir, 'empty');
  const fd = fs.openSync(
    filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    0o444,
  );
  fs.closeSync(fd);
  fs.chmodSync(filePath, 0o444);
  emptyRoMaskDirs.add(dir);
  cachedEmptyRoMaskFile = filePath;
  if (!emptyRoMaskCleanupRegistered) {
    emptyRoMaskCleanupRegistered = true;
    process.once('exit', () => {
      for (const maskDir of emptyRoMaskDirs) {
        try { fs.rmSync(maskDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      emptyRoMaskDirs.clear();
    });
  }
  return filePath;
}

export interface WorktreeScanItem {
  readonly absPath: string;
  readonly relPosix: string;
  readonly baseName: string;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

export interface WorktreeScanOptions {
  readonly maxEntries?: number;
  readonly maxDepth?: number;
}

export interface WorktreeScanResult {
  readonly items: WorktreeScanItem[];
  readonly truncated: boolean;
  readonly truncatedDirs: readonly string[];
  readonly truncatedRoot: boolean;
  readonly totalEntries: number;
}

interface ScanDirCursor {
  readonly dir: string;
  readonly relPrefix: string;
  readonly depth: number;
  dirents: fs.Dirent[] | null;
  nextIndex: number;
}

interface ScanSubtreeState {
  readonly queue: ScanDirCursor[];
  head: number;
}

/**
 * Bounded, fair-share interleaved BFS walk of `realWorktreeRoot` to materialize glob-based
 * `denyRead` / `denyWrite` mount targets.
 */
export function scanWorktreeEntries(
  realWorktreeRoot: string,
  options?: WorktreeScanOptions,
): WorktreeScanResult {
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MAX_WORKTREE_SCAN_ENTRIES));
  const maxDepth = Math.max(0, Math.floor(options?.maxDepth ?? DEFAULT_MAX_WORKTREE_SCAN_DEPTH));

  const results: WorktreeScanItem[] = [];
  const probedSensitiveItems: WorktreeScanItem[] = [];
  const truncatedDirSet = new Set<string>();
  let truncated = false;
  let truncatedRoot = false;

  let rootDirents: fs.Dirent[];
  try {
    rootDirents = fs.readdirSync(realWorktreeRoot, { withFileTypes: true });
  } catch {
    return {
      items: results,
      truncated: true,
      truncatedDirs: [],
      truncatedRoot: true,
      totalEntries: 0,
    };
  }

  const probeSkippedAmbiguousDir = (
    dirPath: string,
    relPrefix: string,
    depth: number,
    enqueueSensitiveDir: (childAbs: string, childRel: string, childDepth: number) => void,
  ): void => {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    const limit = Math.min(dirents.length, SHALLOW_SKIP_PROBE_LIMIT);
    let emitted = 0;
    for (let i = 0; i < limit && emitted < SHALLOW_SKIP_PROBE_MAX_EMIT; i += 1) {
      const ent = dirents[i]!;
      const name = ent.name;
      const isDir = ent.isDirectory();
      const isSym = ent.isSymbolicLink();
      if (isDir && !isSym) {
        if (!SENSITIVE_DIRECT_DIR_NAMES.has(name.toLowerCase())) continue;
        const absPath = path.join(dirPath, name);
        const relPosix = `${relPrefix}/${name}`;
        probedSensitiveItems.push({ absPath, relPosix, baseName: name, isDirectory: true, isSymbolicLink: false });
        emitted += 1;
        if (depth < maxDepth) {
          enqueueSensitiveDir(absPath, relPosix, depth + 1);
        } else {
          truncated = true;
          truncatedDirSet.add(absPath);
        }
        continue;
      }
      if (!SENSITIVE_DIRECT_FILE_RE.test(name)) continue;
      if (!isSym && ENV_TEMPLATE_SUFFIX_RE.test(name)) continue;
      const absPath = path.join(dirPath, name);
      const relPosix = `${relPrefix}/${name}`;
      probedSensitiveItems.push({ absPath, relPosix, baseName: name, isDirectory: isDir, isSymbolicLink: isSym });
      emitted += 1;
    }
  };

  let activeSubtrees: ScanSubtreeState[] = [];
  for (let i = 0; i < rootDirents.length; i += 1) {
    if (results.length >= maxEntries) {
      truncated = true;
      truncatedRoot = true;
      break;
    }
    const ent = rootDirents[i]!;
    const absPath = path.join(realWorktreeRoot, ent.name);
    const relPosix = ent.name;
    const isDir = ent.isDirectory();
    const isSym = ent.isSymbolicLink();
    results.push({ absPath, relPosix, baseName: ent.name, isDirectory: isDir, isSymbolicLink: isSym });
    if (isDir && !isSym) {
      if (!SKIP_SCAN_DIRS.has(ent.name)) {
        if (maxDepth > 0) {
          activeSubtrees.push({
            queue: [{ dir: absPath, relPrefix: relPosix, depth: 1, dirents: null, nextIndex: 0 }],
            head: 0,
          });
        } else {
          truncated = true;
          truncatedDirSet.add(absPath);
        }
      } else if (AMBIGUOUS_SKIP_SCAN_DIRS.has(ent.name) && maxDepth > 0) {
        probeSkippedAmbiguousDir(absPath, relPosix, 1, (childAbs, childRel, childDepth) => {
          activeSubtrees.push({
            queue: [{ dir: childAbs, relPrefix: childRel, depth: childDepth, dirents: null, nextIndex: 0 }],
            head: 0,
          });
        });
      }
    }
  }

  while (!truncatedRoot && activeSubtrees.length > 0 && results.length < maxEntries) {
    const remainingGlobal = maxEntries - results.length;
    const turnQuantum = Math.max(
      1,
      Math.min(SUBTREE_TURN_QUANTUM, Math.floor(remainingGlobal / activeSubtrees.length)),
    );
    const nextActive: ScanSubtreeState[] = [];

    for (let sIdx = 0; sIdx < activeSubtrees.length; sIdx += 1) {
      const subtree = activeSubtrees[sIdx]!;
      if (results.length >= maxEntries) {
        if (subtree.head < subtree.queue.length) nextActive.push(subtree);
        continue;
      }
      let turnBudget = Math.min(turnQuantum, maxEntries - results.length);

      while (turnBudget > 0 && subtree.head < subtree.queue.length) {
        const cursor = subtree.queue[subtree.head]!;
        if (cursor.dirents === null) {
          try {
            cursor.dirents = fs.readdirSync(cursor.dir, { withFileTypes: true });
          } catch {
            truncated = true;
            truncatedDirSet.add(cursor.dir);
            subtree.head += 1;
            continue;
          }
        }

        const sliceBudget = Math.min(turnBudget, CURSOR_SLICE_LIMIT);
        let processed = 0;
        while (processed < sliceBudget && cursor.nextIndex < cursor.dirents.length) {
          const ent = cursor.dirents[cursor.nextIndex++]!;
          const absPath = path.join(cursor.dir, ent.name);
          const relPosix = cursor.relPrefix ? `${cursor.relPrefix}/${ent.name}` : ent.name;
          const isDir = ent.isDirectory();
          const isSym = ent.isSymbolicLink();
          results.push({ absPath, relPosix, baseName: ent.name, isDirectory: isDir, isSymbolicLink: isSym });
          processed += 1;
          if (isDir && !isSym) {
            if (!SKIP_SCAN_DIRS.has(ent.name)) {
              if (cursor.depth < maxDepth) {
                subtree.queue.push({ dir: absPath, relPrefix: relPosix, depth: cursor.depth + 1, dirents: null, nextIndex: 0 });
              } else {
                truncated = true;
                truncatedDirSet.add(absPath);
              }
            } else if (AMBIGUOUS_SKIP_SCAN_DIRS.has(ent.name) && cursor.depth < maxDepth) {
              probeSkippedAmbiguousDir(absPath, relPosix, cursor.depth + 1, (childAbs, childRel, childDepth) => {
                subtree.queue.push({ dir: childAbs, relPrefix: childRel, depth: childDepth, dirents: null, nextIndex: 0 });
              });
            }
          }
        }
        turnBudget -= processed;

        if (cursor.nextIndex >= cursor.dirents.length) {
          cursor.dirents = null;
          subtree.head += 1;
        } else {
          subtree.head += 1;
          subtree.queue.push(cursor);
        }
      }

      if (subtree.head < subtree.queue.length) {
        nextActive.push(subtree);
      }
    }

    activeSubtrees = nextActive;
  }

  for (const subtree of activeSubtrees) {
    while (subtree.head < subtree.queue.length) {
      const rem = subtree.queue[subtree.head++]!;
      rem.dirents = null;
      truncated = true;
      truncatedDirSet.add(rem.dir);
    }
  }

  const combinedItems = probedSensitiveItems.length > 0 ? [...results, ...probedSensitiveItems] : results;
  return {
    items: combinedItems,
    truncated,
    truncatedDirs: [...truncatedDirSet],
    truncatedRoot,
    totalEntries: results.length,
  };
}

interface CollapseTrieNode {
  readonly path: string;
  readonly segment: string;
  readonly depth: number;
  readonly parent: CollapseTrieNode | null;
  readonly children: Map<string, CollapseTrieNode>;
  isTerminal: boolean;
  leafCount: number;
  collapsible: boolean;
}

/**
 * Safely collapses an excessive number of truncated subdirectories bottom-up into common
 * non-protected ancestors using a prefix tree (Trie) in O(N * d log N) time.
 */
export function collapseTruncatedDirs(
  truncatedRealDirs: readonly string[],
  scanRootReal: string,
  protectAncestorsOf: readonly string[],
  maxMounts = DEFAULT_MAX_TRUNCATED_DIR_MOUNTS,
): string[] {
  if (truncatedRealDirs.length === 0) return [];

  const effectiveMaxMounts = Math.max(1, Math.floor(maxMounts));
  const normScanRoot = normalizeAbsPosix(scanRootReal);

  const forbiddenCollapseTargets = new Set<string>([normScanRoot]);
  for (const rawKeep of protectAncestorsOf) {
    if (!rawKeep) continue;
    let cur = normalizeAbsPosix(rawKeep);
    while (!forbiddenCollapseTargets.has(cur)) {
      forbiddenCollapseTargets.add(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  const canCollapseTo = (candidate: string, parentPath: string, segment: string): boolean => {
    if (forbiddenCollapseTargets.has(candidate)) return false;
    if (SYSTEM_PROTECTED_ROOTS.has(candidate)) return false;
    if (!isNormalizedPosixSubpath(normScanRoot, candidate)) return false;
    if (parentPath === normScanRoot && PROTECTED_TOP_LEVEL_SOURCE_DIRS.has(segment)) return false;
    return true;
  };

  const root: CollapseTrieNode = {
    path: '/',
    segment: '',
    depth: 0,
    parent: null,
    children: new Map(),
    isTerminal: false,
    leafCount: 0,
    collapsible: false,
  };

  for (const rawDir of truncatedRealDirs) {
    if (!rawDir) continue;
    const normDir = normalizeAbsPosix(rawDir);
    if (normDir === '/') {
      root.isTerminal = true;
      root.children.clear();
      continue;
    }
    const segments = normDir.slice(1).split('/');
    let node = root;
    let covered = node.isTerminal;
    for (let i = 0; i < segments.length && !covered; i += 1) {
      const seg = segments[i]!;
      let child = node.children.get(seg);
      if (!child) {
        const childPath = node.depth === 0 ? `/${seg}` : `${node.path}/${seg}`;
        child = {
          path: childPath,
          segment: seg,
          depth: node.depth + 1,
          parent: node,
          children: new Map(),
          isTerminal: false,
          leafCount: 0,
          collapsible: canCollapseTo(childPath, node.path, seg),
        };
        node.children.set(seg, child);
      }
      node = child;
      if (node.isTerminal) {
        covered = true;
      }
    }
    if (!covered) {
      node.isTerminal = true;
      node.children.clear();
    }
  }

  const nodesByDepth = new Map<number, CollapseTrieNode[]>();
  let maxInternalDepth = 0;
  const stack: Array<{ node: CollapseTrieNode; expanded: boolean }> = [{ node: root, expanded: false }];
  while (stack.length > 0) {
    const top = stack.pop()!;
    const { node } = top;
    if (node.isTerminal) {
      node.leafCount = 1;
      continue;
    }
    if (!top.expanded) {
      stack.push({ node, expanded: true });
      for (const child of node.children.values()) {
        stack.push({ node: child, expanded: false });
      }
      continue;
    }
    let sum = 0;
    for (const child of node.children.values()) {
      sum += child.leafCount;
    }
    node.leafCount = sum;
    if (node.collapsible && sum >= 2) {
      let bucket = nodesByDepth.get(node.depth);
      if (!bucket) {
        bucket = [];
        nodesByDepth.set(node.depth, bucket);
      }
      bucket.push(node);
      if (node.depth > maxInternalDepth) maxInternalDepth = node.depth;
    }
  }

  let activeCount = root.leafCount;
  for (let depth = maxInternalDepth; depth >= 1 && activeCount > effectiveMaxMounts; depth -= 1) {
    const bucket = nodesByDepth.get(depth);
    if (!bucket || bucket.length === 0) continue;
    const eligible = bucket.filter((n) => !n.isTerminal && n.leafCount >= 2);
    if (eligible.length === 0) continue;
    eligible.sort((a, b) => b.leafCount - a.leafCount || a.path.localeCompare(b.path));

    for (const node of eligible) {
      if (activeCount <= effectiveMaxMounts) break;
      if (node.leafCount < 2) continue;
      const delta = node.leafCount - 1;
      activeCount -= delta;
      node.isTerminal = true;
      node.children.clear();
      node.leafCount = 1;
      let anc = node.parent;
      while (anc) {
        anc.leafCount -= delta;
        anc = anc.parent;
      }
    }
  }

  const collapsed: string[] = [];
  const collectStack: CollapseTrieNode[] = [root];
  while (collectStack.length > 0) {
    const node = collectStack.pop()!;
    if (node.isTerminal) {
      collapsed.push(node.path);
      continue;
    }
    for (const child of node.children.values()) {
      collectStack.push(child);
    }
  }
  collapsed.sort((a, b) => a.length - b.length || a.localeCompare(b));
  return collapsed;
}

interface CompiledGlobPattern {
  readonly isAbs: boolean;
  readonly hasSlash: boolean;
  readonly matchBasenameOnly: boolean;
  readonly isEnvGlob: boolean;
  readonly exactLowerBasename?: string;
  readonly lowerSuffix?: string;
  readonly regex: RegExp;
}

const compiledGlobCache = new Map<string, CompiledGlobPattern>();

export function getCompiledGlobCacheSizeForTest(): number {
  return compiledGlobCache.size;
}

export function isExemptEnvTemplateFileName(baseName: string): boolean {
  return ENV_TEMPLATE_SUFFIX_RE.test(baseName);
}

function compileGlobPattern(rawPattern: string, homeDir: string): CompiledGlobPattern {
  const expanded = expandTildeWithHome(rawPattern.trim(), homeDir);
  const normalized = expanded.replace(/^\.\//, '').replace(/\\/g, '/');
  const isAbs = path.isAbsolute(expanded);
  const cacheKey = `${isAbs ? '1' : '0'}\0${normalized}`;
  const cached = compiledGlobCache.get(cacheKey);
  if (cached) return cached;

  const hasSlash = normalized.includes('/');
  const isEnvGlob = !isAbs && ENV_GLOB_PATTERN_RE.test(normalized);

  let matchBasenameOnly = !isAbs && !hasSlash;
  let exactLowerBasename: string | undefined;
  let lowerSuffix: string | undefined;
  let regexSource = normalized;

  if (!isAbs && normalized.startsWith('**/')) {
    const tail = normalized.slice(3);
    if (tail && !tail.includes('/')) {
      matchBasenameOnly = true;
      regexSource = tail;
      if (!containsGlobChars(tail)) {
        exactLowerBasename = tail.toLowerCase();
      } else if (tail.startsWith('*.') && !containsGlobChars(tail.slice(1))) {
        lowerSuffix = tail.slice(1).toLowerCase();
      }
    }
  } else if (matchBasenameOnly && normalized.startsWith('*.') && !containsGlobChars(normalized.slice(1))) {
    lowerSuffix = normalized.slice(1).toLowerCase();
  }

  const compiled: CompiledGlobPattern = {
    isAbs,
    hasSlash,
    matchBasenameOnly,
    isEnvGlob,
    ...(exactLowerBasename !== undefined ? { exactLowerBasename } : {}),
    ...(lowerSuffix !== undefined ? { lowerSuffix } : {}),
    regex: globPatternToRegex(regexSource, { caseInsensitive: true }),
  };

  if (compiledGlobCache.size >= MAX_COMPILED_GLOB_CACHE_ENTRIES) {
    const oldestKey = compiledGlobCache.keys().next().value;
    if (oldestKey !== undefined) compiledGlobCache.delete(oldestKey);
  }
  compiledGlobCache.set(cacheKey, compiled);
  return compiled;
}

function matchesCompiledGlob(item: WorktreeScanItem, lowerBase: string, compiled: CompiledGlobPattern): boolean {
  if (compiled.isEnvGlob && !item.isDirectory && !item.isSymbolicLink && ENV_TEMPLATE_SUFFIX_RE.test(item.baseName)) {
    return false;
  }
  if (compiled.exactLowerBasename !== undefined) {
    return lowerBase === compiled.exactLowerBasename;
  }
  if (compiled.lowerSuffix !== undefined) {
    return lowerBase.endsWith(compiled.lowerSuffix);
  }
  if (compiled.isAbs) return compiled.regex.test(item.absPath.replace(/\\/g, '/'));
  if (compiled.matchBasenameOnly) return compiled.regex.test(item.baseName);
  return compiled.regex.test(item.relPosix);
}

export interface MaskTarget {
  readonly realPath: string;
  readonly isDirectory: boolean;
}

export function collectResolvedMasks(
  entries: readonly string[],
  realWorktreeRoot: string,
  hostHomeDir: string,
  worktreeItems: readonly WorktreeScanItem[],
  protectAncestorsOf: readonly string[],
  extraRelativeRoots: readonly string[] = [],
): MaskTarget[] {
  const byPath = new Map<string, boolean>();
  const exactBasenames = new Set<string>();
  const suffixes: string[] = [];
  const remainingGlobs: CompiledGlobPattern[] = [];

  const addTarget = (candidatePath: string): void => {
    const st = safeStat(candidatePath);
    if (!st) return;
    const real = safeRealpathStrict(candidatePath);
    if (!real) return;
    if (SYSTEM_PROTECTED_ROOTS.has(real)) return;
    if (st.isDirectory()) {
      for (const keep of protectAncestorsOf) {
        if (isPosixSubpath(real, keep) && real !== keep) return;
        if (real === realWorktreeRoot) return;
      }
    }
    byPath.set(real, st.isDirectory());
  };

  for (const rawEntry of entries) {
    const trimmed = rawEntry.trim();
    if (!trimmed || trimmed.includes('\0')) continue;
    if (containsGlobChars(trimmed)) {
      const compiled = compileGlobPattern(trimmed, hostHomeDir);
      if (!compiled.isEnvGlob && compiled.exactLowerBasename !== undefined) {
        exactBasenames.add(compiled.exactLowerBasename);
      } else if (!compiled.isEnvGlob && compiled.lowerSuffix !== undefined) {
        if (!suffixes.includes(compiled.lowerSuffix)) suffixes.push(compiled.lowerSuffix);
      } else {
        remainingGlobs.push(compiled);
      }
      continue;
    }
    const expanded = expandTildeWithHome(trimmed, hostHomeDir);
    if (path.isAbsolute(expanded)) {
      addTarget(path.resolve(expanded));
    } else {
      addTarget(path.resolve(realWorktreeRoot, expanded));
      for (const extraRoot of extraRelativeRoots) {
        addTarget(path.resolve(extraRoot, expanded));
      }
    }
  }

  if (exactBasenames.size > 0 || suffixes.length > 0 || remainingGlobs.length > 0) {
    for (const item of worktreeItems) {
      const lowerBase = item.baseName.toLowerCase();
      let matched = exactBasenames.has(lowerBase);
      if (!matched && suffixes.length > 0) {
        for (let i = 0; i < suffixes.length; i += 1) {
          if (lowerBase.endsWith(suffixes[i]!)) {
            matched = true;
            break;
          }
        }
      }
      if (!matched && remainingGlobs.length > 0) {
        for (let i = 0; i < remainingGlobs.length; i += 1) {
          if (matchesCompiledGlob(item, lowerBase, remainingGlobs[i]!)) {
            matched = true;
            break;
          }
        }
      }
      if (matched) {
        addTarget(item.absPath);
      }
    }
  }

  const sorted = [...byPath.entries()]
    .map(([realPath, isDirectory]) => ({ realPath, isDirectory }))
    .sort((a, b) => a.realPath.length - b.realPath.length || a.realPath.localeCompare(b.realPath));

  const maskedDirSet = new Set<string>();
  const pruned: MaskTarget[] = [];
  for (const target of sorted) {
    let covered = false;
    let cur = path.dirname(target.realPath);
    while (cur !== target.realPath) {
      if (maskedDirSet.has(cur)) {
        covered = true;
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (covered) continue;
    if (target.isDirectory) maskedDirSet.add(target.realPath);
    pruned.push(target);
  }
  return pruned;
}
