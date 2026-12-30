// Cross-platform OS user data paths, Windows UTF-16 long-path trimming, and stable executable resolution.

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// path.relative emits native separators. On POSIX a backslash is a legal filename character.
export function isContainedRelativePath(rel: string): boolean {
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export interface LocalDataDirOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

function readLocalEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (Object.hasOwn(env, key) && typeof env[key] === 'string') {
    return env[key];
  }
  if (platform !== 'win32') return undefined;
  const lower = key.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower && typeof env[k] === 'string') {
      return env[k];
    }
  }
  return undefined;
}

function joinLocalDataDir(base: string, platform: NodeJS.Platform, ...segments: string[]): string {
  if (platform === 'win32') {
    if (process.platform === 'win32' || isWindowsPathLike(base) || base.includes('\\')) {
      return path.win32.join(base, ...segments);
    }
    return path.posix.join(base, ...segments);
  }
  return path.posix.join(base, ...segments);
}

function normalizeHomeCompare(p: string, platform: NodeJS.Platform): string {
  const trimmed = p.trim();
  if (!trimmed) return '';
  if (platform === 'win32' || isWindowsPathLike(trimmed)) {
    const norm = path.win32.normalize(trimmed);
    const stripped = /^[A-Za-z]:\\$/.test(norm) ? norm : norm.replace(/\\+$/, '');
    return stripped.toLowerCase();
  }
  const norm = path.posix.normalize(trimmed);
  return norm.length > 1 ? norm.replace(/\/+$/, '') : norm;
}

function isAmbientHomeOverride(
  explicitHome: string | undefined,
  env: NodeJS.ProcessEnv,
  plat: NodeJS.Platform,
): boolean {
  if (!explicitHome || env !== process.env) return false;
  const ambientHome =
    plat === 'win32'
      ? readLocalEnv(env, 'USERPROFILE', plat)?.trim() || os.homedir()
      : readLocalEnv(env, 'HOME', plat)?.trim() || os.homedir();
  return normalizeHomeCompare(explicitHome, plat) !== normalizeHomeCompare(ambientHome, plat);
}

/**
 * Resolves the OS-standard local data directory for `--mode local` so `npx leaf-agent`
 * never pollutes the user's current Git working tree.
 * - Explicit override: `LEAF_DATA_DIR` (highest precedence; never falls back outside it)
 * - Windows: `%LOCALAPPDATA%\leaf` (fallback `%USERPROFILE%\AppData\Local\leaf`)
 * - Linux / other non-macOS POSIX: `$XDG_DATA_HOME/leaf` when `XDG_DATA_HOME` is a non-empty
 *   absolute path, otherwise `~/.leaf`
 * - macOS: `$XDG_DATA_HOME/leaf` when `XDG_DATA_HOME` is a non-empty absolute path and either
 *   `$XDG_DATA_HOME/leaf` already exists or `~/.leaf` does not yet exist; otherwise `~/.leaf`
 */
export function resolveDefaultLocalDataDir(opts: LocalDataDirOptions = {}): string {
  const plat = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;

  const explicitDataDir = readLocalEnv(env, 'LEAF_DATA_DIR', plat)?.trim();
  if (explicitDataDir) {
    if (
      plat === 'win32' &&
      process.platform !== 'win32' &&
      !isWindowsPathLike(explicitDataDir) &&
      !explicitDataDir.includes('\\') &&
      path.posix.isAbsolute(explicitDataDir)
    ) {
      return path.posix.resolve(explicitDataDir);
    }
    return resolveConfiguredPath(explicitDataDir, plat);
  }

  const explicitHome = opts.homeDir?.trim();
  const ignoreAmbientUserDirs = isAmbientHomeOverride(explicitHome, env, plat);
  let home = explicitHome;
  if (!home) {
    if (plat === 'win32') {
      const userProfile = readLocalEnv(env, 'USERPROFILE', plat)?.trim();
      if (userProfile) {
        home = userProfile;
      } else {
        const homeDrive = readLocalEnv(env, 'HOMEDRIVE', plat)?.trim();
        const homePath = readLocalEnv(env, 'HOMEPATH', plat)?.trim();
        home = homeDrive && homePath ? path.win32.join(homeDrive, homePath) : os.homedir();
      }
    } else {
      home = readLocalEnv(env, 'HOME', plat)?.trim() || os.homedir();
    }
  }

  if (plat === 'win32') {
    const localAppData = ignoreAmbientUserDirs ? undefined : readLocalEnv(env, 'LOCALAPPDATA', plat)?.trim();
    if (localAppData) {
      return joinLocalDataDir(localAppData, plat, 'leaf');
    }
    return joinLocalDataDir(home, plat, 'AppData', 'Local', 'leaf');
  }

  if (plat === 'darwin') {
    const legacyLeaf = path.posix.join(home, '.leaf');
    const xdg = ignoreAmbientUserDirs ? undefined : readLocalEnv(env, 'XDG_DATA_HOME', plat)?.trim();
    if (xdg && path.posix.isAbsolute(xdg)) {
      const xdgLeaf = path.posix.join(xdg, 'leaf');
      if (fs.existsSync(xdgLeaf) || !fs.existsSync(legacyLeaf)) {
        return xdgLeaf;
      }
    }
    return legacyLeaf;
  }

  const xdg = ignoreAmbientUserDirs ? undefined : readLocalEnv(env, 'XDG_DATA_HOME', plat)?.trim();
  if (xdg && path.posix.isAbsolute(xdg)) {
    return path.posix.join(xdg, 'leaf');
  }
  return path.posix.join(home, '.leaf');
}

/**
 * Strips the Windows `\\?\` extended-length path prefix when the stripped path fits
 * within Win32 `MAX_PATH` (260 UTF-16 code units, including the trailing NUL).
 * Uses UTF-16 `.length` (not UTF-8 byte length) so CJK usernames are never misclassified.
 */
export function stripWindowsLongPathPrefix(rawPath: string): string {
  if (!rawPath) return rawPath;
  if (rawPath.startsWith('\\\\?\\UNC\\')) {
    const unc = `\\\\${rawPath.slice(8)}`;
    return unc.length + 1 <= 260 ? unc : rawPath;
  }
  if (rawPath.startsWith('\\\\?\\')) {
    const stripped = rawPath.slice(4);
    return stripped.length + 1 <= 260 ? stripped : rawPath;
  }
  return rawPath;
}

/**
 * Returns true when `dir` contains a runnable sibling `node` binary (`node` on POSIX,
 * `node.exe`/`node.cmd`/`node.bat` on Windows). Follows symlinks via `statSync` so
 * Homebrew / nvm / fnm / npm-global bin directories with symlinked `node` match cleanly.
 */
export function hasRunnableSiblingNode(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const names = platform === 'win32' ? ['node.exe', 'node.cmd', 'node.bat'] : ['node'];
  const joinFn = platform === 'win32' && !dir.startsWith('/') ? path.win32.join : path.join;
  for (const name of names) {
    const candidate = joinFn(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      if (platform !== 'win32') {
        fs.accessSync(candidate, fs.constants.X_OK);
      }
      return true;
    } catch {
      // Try next candidate
    }
  }
  return false;
}

// On macOS, the first execution of a newly installed binary can incur a Gatekeeper scan.
const NODE_VERSION_PROBE_TIMEOUT_MS = process.platform === 'darwin' ? 5_000 : 1_500;
const nodeVersionCache = new Map<string, number | null>();

function resolveNodeMajor(nodePath: string): number | null {
  const cached = nodeVersionCache.get(nodePath);
  if (cached !== undefined || nodeVersionCache.has(nodePath)) return cached ?? null;
  let major: number | null = null;
  let timedOut = false;
  try {
    const result = spawnSync(nodePath, ['--version'], {
      encoding: 'utf8',
      timeout: NODE_VERSION_PROBE_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
    timedOut = Boolean(result.signal || errCode === 'ETIMEDOUT');
    const match = /^v(\d+)(?:\.|$)/.exec(typeof result.stdout === 'string' ? result.stdout.trim() : '');
    if (match) major = Number.parseInt(match[1]!, 10);
  } catch {
    major = null;
  }
  // Test doubles and a few managed shims do not answer `--version`, while version-manager
  // directories carry an unambiguous `v22.14.0` segment. Use that hint only as a fallback.
  if (major === null) {
    const hinted = /(?:^|[\\/])v(\d+)(?:[.\\/]|$)/i.exec(nodePath);
    if (hinted) major = Number.parseInt(hinted[1]!, 10);
  }
  // Never poison the process-wide cache on a transient cold-boot timeout/signal.
  if (major !== null || !timedOut) {
    nodeVersionCache.set(nodePath, major);
  }
  return major;
}

function resolveNodeInDirectory(dir: string, platform: NodeJS.Platform): string | null {
  const names = platform === 'win32' ? ['node.exe', 'node.cmd', 'node.bat'] : ['node'];
  const joinFn = platform === 'win32' && !dir.startsWith('/') ? path.win32.join : path.join;
  for (const name of names) {
    const candidate = joinFn(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next platform-specific name.
    }
  }
  return null;
}

export function isCompatibleNode(nodePath: string | null): boolean {
  const major = nodePath ? resolveNodeMajor(nodePath) : null;
  return major !== null && major >= 22;
}

export function resolveNodeRuntimeInDirectory(dir: string, platform: NodeJS.Platform = process.platform): string | null {
  return resolveNodeInDirectory(dir, platform);
}

/**
 * Resolves realpath on a binary while preserving `argv[0]` basename for multi-call shims
 * like `volta-shim`, `mise`, `vp`, `corepack`, or `asdf` that dispatch by invocation name,
 * and preserving the canonical symlink bin directory when that directory contains a runnable
 * sibling `node` (e.g. nvm/fnm/Homebrew/npm-global `.../bin/codex -> ../lib/node_modules/...`)
 * so downstream `withCliRuntimeOnPath` keeps the CLI paired with its matching Node ABI.
 */
const ARGV0_SHIM_BASENAMES = new Set([
  'volta-shim',
  'volta-shim.exe',
  'mise',
  'mise.exe',
  'vp',
  'vp.exe',
  'corepack',
  'corepack.exe',
  'asdf',
]);

function realpathSyncNative(targetPath: string): string {
  return (fs.realpathSync.native ?? fs.realpathSync)(targetPath);
}

export function resolveCanonicalBinPath(binPath: string): string {
  const cleaned = stripWindowsLongPathPrefix(binPath);
  const originalBase = path.basename(cleaned);
  try {
    const real = stripWindowsLongPathPrefix(realpathSyncNative(cleaned));
    const realBase = path.basename(real).toLowerCase();
    const realParent = stripWindowsLongPathPrefix(realpathSyncNative(path.dirname(cleaned)));
    if (ARGV0_SHIM_BASENAMES.has(realBase) && realBase !== originalBase.toLowerCase()) {
      return path.join(realParent, originalBase);
    }
    const realTargetParent = path.dirname(real);
    if (realParent !== realTargetParent && hasRunnableSiblingNode(realParent)) {
      return path.join(realParent, originalBase);
    }
    return real;
  } catch {
    return cleaned;
  }
}

const WIN_DRIVE_TOKEN_PREFIX_RE = /^(?:\\\\[?.]\\|\/\/[?.]\/)?[A-Za-z]$/;
const WIN_PATH_LIKE_RE =
  /^(?:(?:\\\\[?.]\\|\/\/[?.]\/).+|[A-Za-z]:[\\/]|\\\\[^\\/?]+\\[^\\/?]+|\/\/[^\\/?]+\/[^\\/?]+)/;
const WIN_EXTENDED_DRIVE_ROOT_RE = /^\\\\[?.]\\[A-Za-z]:\\$/;

/**
 * Returns true when `raw` looks like a Windows drive path (`C:\...`, `D:/...`),
 * extended-length/device path (`\\?\C:\...`, `//?/C:/...`, `\\?\UNC\...`, `\\.\...`),
 * or UNC root (`\\server\share\...`, `//server/share/...`).
 */
export function isWindowsPathLike(raw: string): boolean {
  return WIN_PATH_LIKE_RE.test(raw.trim());
}

/**
 * Splits a configured path list on `,`, `;`, and POSIX `:` without splitting on
 * Windows drive-letter colons in `C:\...`, `D:/...`, `\\?\C:\...`, `//?/C:/...`,
 * or `\\.\C:\...`, while preserving UNC and extended-length UNC roots intact.
 */
export function splitConfiguredPathList(raw: string): string[] {
  const out: string[] = [];
  let tokenStart = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === ',' || ch === ';') {
      const part = raw.slice(tokenStart, i).trim();
      if (part) out.push(part);
      tokenStart = i + 1;
      continue;
    }
    if (ch === ':') {
      const prefix = raw.slice(tokenStart, i).trimStart();
      const next = raw[i + 1];
      const isWinDriveColon =
        WIN_DRIVE_TOKEN_PREFIX_RE.test(prefix) &&
        (next === '\\' || next === '/' || next === undefined || next === ',' || next === ';');
      if (!isWinDriveColon) {
        const part = raw.slice(tokenStart, i).trim();
        if (part) out.push(part);
        tokenStart = i + 1;
      }
    }
  }
  const tail = raw.slice(tokenStart).trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * Resolves a configured root path cross-platform without prepending `process.cwd()`
 * to Windows drive, extended-length (`\\?\...`), device (`\\.\...`), or UNC paths on POSIX hosts.
 */
export function resolveConfiguredPath(
  raw: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (isWindowsPathLike(trimmed)) {
    const normalized = path.win32.normalize(trimmed);
    if (WIN_EXTENDED_DRIVE_ROOT_RE.test(normalized)) return normalized;
    return path.win32.resolve(normalized);
  }
  return platform === 'win32' ? path.win32.resolve(trimmed) : path.posix.resolve(trimmed);
}

/**
 * Returns true when `targetPath` equals `rootPath` or resides inside `rootPath`.
 * Safely handles sibling prefixes (e.g. `/ws-other` vs `/ws`) and dotfiles like `..foo.md`.
 */
export function isPathWithinOrEqual(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

const BARE_TEMP_ROOT_PATHS = new Set(['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']);
const WIN_DRIVE_ROOT_COMPARE_RE = /^[a-z]:$/i;
const WIN_UNC_ROOT_COMPARE_RE = /^\/\/[^/]+\/[^/]+$/;

function normalizeBoundaryComparePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const clean = trimmed
    .replace(/\\/g, '/')
    .replace(/^\/\/[?.]\/UNC\//i, '//')
    .replace(/^\/\/[?.]\//, '')
    .replace(/\/+$/, '') || '/';
  return process.platform === 'win32' || process.platform === 'darwin' || isWindowsPathLike(trimmed)
    ? clean.toLowerCase()
    : clean;
}

function safeRealpath(targetPath: string): string | null {
  if (process.platform !== 'win32' && isWindowsPathLike(targetPath)) {
    return null;
  }
  try {
    return realpathSyncNative(targetPath);
  } catch {
    return null;
  }
}

function isNormalizedFilesystemRoot(norm: string): boolean {
  return (
    norm === '/' ||
    WIN_DRIVE_ROOT_COMPARE_RE.test(norm) ||
    WIN_UNC_ROOT_COMPARE_RE.test(norm)
  );
}

function collectDynamicTempRoots(env: NodeJS.ProcessEnv): Set<string> {
  const roots = new Set<string>(BARE_TEMP_ROOT_PATHS);
  const candidates: string[] = [os.tmpdir()];
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) {
    const raw = readLocalEnv(env, key, process.platform)?.trim();
    if (raw) candidates.push(raw);
  }
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (!path.isAbsolute(trimmed) && !isWindowsPathLike(trimmed)) continue;
    const resolved = resolveConfiguredPath(trimmed);
    const normResolved = normalizeBoundaryComparePath(resolved);
    if (normResolved) roots.add(normResolved);
    const real = safeRealpath(resolved);
    if (real) {
      const normReal = normalizeBoundaryComparePath(real);
      if (normReal) roots.add(normReal);
    }
  }
  return roots;
}

function isBoundaryDir(dir: string, tempRoots: ReadonlySet<string>): boolean {
  const norm = normalizeBoundaryComparePath(dir);
  if (!norm || isNormalizedFilesystemRoot(norm) || path.dirname(dir) === dir) {
    return true;
  }
  if (tempRoots.has(norm)) return true;
  const realDir = safeRealpath(dir);
  if (realDir) {
    const normReal = normalizeBoundaryComparePath(realDir);
    if (!normReal || isNormalizedFilesystemRoot(normReal) || tempRoots.has(normReal)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when `dir` is a filesystem root (`/`, Windows drive/UNC root) or a
 * system temporary root directory (`/tmp`, `/private/tmp`, `/var/tmp`, `/private/var/tmp`,
 * `os.tmpdir()`, or its realpath). The walk may match a runtime unpacked directly
 * here but never searches the boundary's parent.
 */
export function isRuntimeRootWalkBoundary(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const resolved = path.isAbsolute(dir) || isWindowsPathLike(dir) ? dir : path.resolve(dir);
  return isBoundaryDir(resolved, collectDynamicTempRoots(env));
}

function hasRuntimeLayout(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'packages'));
}

// Shared temp roots can contain unrelated package.json and packages/ leftovers.
// Only accept a boundary layout for a module in one of its own runtime trees.
function isDirectRuntimeEntry(root: string, startDir: string): boolean {
  const [tree] = path.relative(root, startDir).split(path.sep, 1);
  return (tree === 'bin' || tree === 'packages' || tree === 'sidecar') &&
    fs.existsSync(path.join(root, tree));
}

/**
 * Resolves the Leaf runtime / repository root directory across unbundled (`src`/`dist`)
 * and esbuild-bundled (`packages/_chunks/*`) layouts:
 * 1. Explicit `LEAF_RUNTIME_ROOT` env override (set by `bin/leaf.mjs` or caller);
 * 2. Nearest ancestor containing both `package.json` and `packages/`, also checking
 *    the sibling `runtime/` when walking through a desktop `sidecar/` bundle, stopping
 *    at system temporary roots and filesystem roots after checking for a direct entry;
 * 3. `path.resolve(dirname(metaUrl), fallbackRelativeUp)` fallback for synthetic tests.
 */
export function resolveLeafRuntimeRoot(
  metaUrl: string,
  fallbackRelativeUp: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = readLocalEnv(env, 'LEAF_RUNTIME_ROOT', process.platform)?.trim();
  if (explicit) return path.resolve(explicit);
  const startDir = path.dirname(fileURLToPath(metaUrl));
  const tempRoots = collectDynamicTempRoots(env);
  let dir = startDir;
  for (let i = 0; i < 8; i += 1) {
    const hasLayout = hasRuntimeLayout(dir);
    const atBoundary = isBoundaryDir(dir, tempRoots);
    if (hasLayout && (!atBoundary || isDirectRuntimeEntry(dir, startDir))) return dir;
    if (atBoundary) break;
    const parent = path.dirname(dir);
    if (path.basename(dir) === 'sidecar' && !isBoundaryDir(parent, tempRoots)) {
      const runtime = path.join(parent, 'runtime');
      if (hasRuntimeLayout(runtime)) return runtime;
    }
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(startDir, fallbackRelativeUp);
}

// A tool shell can discard every parent variable. Identify the installed
// desktop bundle independently of cwd, PATH and LEAF_RUNTIME_ROOT.
export function resolveDesktopRuntimeRoot(
  metaUrl: string = import.meta.url,
): string | null {
  const root = resolveLeafRuntimeRoot(metaUrl, '../../..', {});
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return pkg?.name === 'leaf-agent-desktop-runtime' ? root : null;
  } catch {
    return null;
  }
}

function safeRealpathLocal(targetPath: string): string | null {
  try {
    return stripWindowsLongPathPrefix(realpathSyncNative(targetPath));
  } catch {
    return null;
  }
}

/**
 * Returns true when `candidateDir` (or its canonical realpath) lies inside Leaf's own runtime
 * install root or `LEAF_DESKTOP_RUNTIME_ROOT`.
 */
export function isWithinLeafOwnRuntimeInstall(
  candidateDir: string,
  metaUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const desktopRoot = readLocalEnv(env, 'LEAF_DESKTOP_RUNTIME_ROOT', platform)?.trim();
  const roots = [
    resolveLeafRuntimeRoot(metaUrl, '../../..', {}),
    resolveLeafRuntimeRoot(metaUrl, '../../..', env),
    desktopRoot || undefined,
  ].filter((v): v is string => Boolean(v));
  const candVariants = [path.resolve(candidateDir)];
  const realCand = safeRealpathLocal(candidateDir);
  if (realCand && !candVariants.includes(realCand)) candVariants.push(realCand);
  for (const rawRoot of roots) {
    const absRoot = path.resolve(rawRoot);
    const rootVariants = [absRoot];
    const realRoot = safeRealpathLocal(absRoot);
    if (realRoot && !rootVariants.includes(realRoot)) rootVariants.push(realRoot);
    for (const c of candVariants) {
      for (const r of rootVariants) {
        if (isPathWithinOrEqual(c, r)) return true;
      }
    }
  }
  return false;
}

/**
 * Resolves `@botiverse/oar/dist/index.js` starting from `metaUrl`, falling back across
 * linked git worktree `.git` pointers to the main repository's `node_modules`.
 */
export function resolveWorktreeFallbackOarEntry(metaUrl: string): string | null {
  let dir = path.dirname(fileURLToPath(metaUrl));
  for (let depth = 0; depth < 10; depth += 1) {
    const direct = path.join(dir, 'node_modules', '@botiverse', 'oar', 'dist', 'index.js');
    if (fs.existsSync(direct)) return direct;

    const dotGit = path.join(dir, '.git');
    try {
      if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
        const text = fs.readFileSync(dotGit, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(text);
        if (match) {
          const gitDir = path.resolve(dir, match[1]!.trim());
          const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
          const idx = gitDir.indexOf(marker);
          if (idx !== -1) {
            const mainRepoRoot = gitDir.slice(0, idx);
            const mainEntry = path.join(mainRepoRoot, 'node_modules', '@botiverse', 'oar', 'dist', 'index.js');
            if (fs.existsSync(mainEntry)) return mainEntry;
          }
        }
      }
    } catch {
      // Ignore unreadable .git files
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
