import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isWindowsPathLike, stripWindowsLongPathPrefix } from '../paths.ts';


export const HARDENED_GIT_DEFAULT_TIMEOUT_MS = 3_000;
export const HARDENED_GIT_DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
export const MAX_NEUTRALIZED_GIT_DRIVERS = 64;
export const HARDENED_GIT_MAX_CONCURRENCY = 16;

export const MAX_DRIVER_CONFIG_CACHE_ENTRIES = 256;
export const MAX_PACKED_REFS_CACHE_ENTRIES = 64;
export const MAX_GIT_POINTER_FILE_BYTES = 4 * 1024;
export const MAX_CACHEABLE_GIT_CONFIG_BYTES = 64 * 1024;
export const MAX_PACKED_REFS_BYTES = 1024 * 1024;
export const MAX_GIT_PARENT_WALK_DEPTH = 32;
export const GIT_CONFIG_INCLUDE_SECTION_RE = /^\s*\[include(?:if\b|\s*\])/im;
export const FULL_GIT_OID_RE = /^[0-9a-f]{40,64}$/i;

const TRUSTED_POSIX_GIT_CANDIDATES = [
  '/usr/bin/git',
  '/bin/git',
  '/usr/local/bin/git',
  '/opt/homebrew/bin/git',
] as const;

// Homebrew is intentionally checked before Apple's xcrun shim on Darwin. The shim is
// executable and therefore passes X_OK, but exits non-zero when Command Line Tools are
// absent. Keep the Linux order stable because /usr/bin is the canonical system location there.
const TRUSTED_DARWIN_GIT_CANDIDATES = [
  '/opt/homebrew/bin/git',
  '/usr/local/bin/git',
  '/usr/bin/git',
  '/bin/git',
] as const;

const TRUSTED_POSIX_TRUE_CANDIDATES = [
  '/usr/bin/true',
  '/bin/true',
] as const;

const TRUSTED_POSIX_LFS_DIRS = [
  '/usr/bin',
  '/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
] as const;

const TRUSTED_DARWIN_LFS_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
] as const;

const MAX_GITATTRIBUTES_SCAN_BYTES = 256 * 1024;
const GIT_LFS_ATTR_RE = /(?:^|\s)filter=lfs(?:\s|$)/m;

let cachedGitBinary: string | null = null;
let cachedNoopBinary: string | null = null;

export function resolveTrustedGitBinary(platform: NodeJS.Platform = process.platform): string {
  if (platform === process.platform && cachedGitBinary) return cachedGitBinary;
  let resolved = 'git';
  if (platform !== 'win32') {
    const candidates = platform === 'darwin' ? TRUSTED_DARWIN_GIT_CANDIDATES : TRUSTED_POSIX_GIT_CANDIDATES;
    let firstExisting: string | null = null;
    for (const candidate of candidates) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        firstExisting ??= candidate;
        // On a real Darwin host, reject `/usr/bin/git` when it is the xcrun shim. This
        // probe is deliberately skipped for simulated platform arguments in Linux tests.
        if (platform === 'darwin' && process.platform === 'darwin') {
          const probe = spawnSync(candidate, ['--version'], {
            env: buildSafeGitEnv(platform),
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 1_500,
            windowsHide: true,
          });
          const output = `${typeof probe.stdout === 'string' ? probe.stdout : ''}\n${typeof probe.stderr === 'string' ? probe.stderr : ''}`;
          if (probe.error || probe.status !== 0 || !/^git version\s+\S+/im.test(output)) continue;
        }
        resolved = candidate;
        break;
      } catch {
        // try next trusted system path
      }
    }
    // If every installed Darwin candidate is unavailable, preserve the old deterministic
    // fallback so callers still get a useful executable error instead of a PATH-dependent one.
    if (resolved === 'git' && firstExisting) resolved = firstExisting;
  }
  if (platform === process.platform) cachedGitBinary = resolved;
  return resolved;
}

export function resolveSafeNoopBinary(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return '';
  if (platform === process.platform && cachedNoopBinary !== null) return cachedNoopBinary;
  let resolved = '/usr/bin/true';
  for (const candidate of TRUSTED_POSIX_TRUE_CANDIDATES) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      resolved = candidate;
      break;
    } catch {
      // try next trusted noop binary
    }
  }
  if (platform === process.platform) cachedNoopBinary = resolved;
  return resolved;
}

function isExecutableRegularFileSync(candidate: string, platform: NodeJS.Platform): boolean {
  if (!candidate || /[\x00-\x1f\x7f]/.test(candidate)) return false;
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function readPlatformEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (Object.hasOwn(env, key) && typeof env[key] === 'string') return env[key];
  if (platform !== 'win32') return undefined;
  const lower = key.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower && typeof env[k] === 'string') return env[k];
  }
  return undefined;
}

function stripOuterDoubleQuotes(raw: string): string {
  return raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).trim() : raw;
}

function isAbsoluteDirForPlatform(dir: string, platform: NodeJS.Platform): boolean {
  if (!dir || /[\x00-\x1f\x7f]/.test(dir)) return false;
  if (platform === 'win32') {
    if (isWindowsPathLike(dir)) return true;
    // Allow POSIX temp directories when testing simulated `platform: 'win32'` on Linux/macOS.
    return process.platform !== 'win32' && dir.startsWith('/') && !dir.startsWith('//');
  }
  return path.posix.isAbsolute(dir);
}

function resolveDirForPlatform(dir: string, platform: NodeJS.Platform): string {
  const useWin32 = platform === 'win32' && (process.platform === 'win32' || isWindowsPathLike(dir));
  return useWin32 ? path.win32.resolve(dir) : path.resolve(dir);
}

export interface ResolveTrustedGitLfsOptions {
  /** Optional executable predicate for deterministic cross-platform unit tests. */
  isExecutable?: (candidate: string) => boolean;
}

/**
 * Resolves a real, trusted `git-lfs` executable from safe absolute `PATH` directories
 * and standard system locations. Never reads repository-local `.git/config`.
 */
export function resolveTrustedGitLfsBinary(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  opts: ResolveTrustedGitLfsOptions = {},
): string | null {
  const binName = platform === 'win32' ? 'git-lfs.exe' : 'git-lfs';
  const delimiter = platform === 'win32' ? ';' : ':';
  const rawPath = readPlatformEnvValue(env, 'PATH', platform) ?? '';
  const seenDirs = new Set<string>();
  const dirs: string[] = [];
  const addDir = (raw: string): void => {
    const trimmed = platform === 'win32' ? stripOuterDoubleQuotes(raw.trim()) : raw.trim();
    if (!isAbsoluteDirForPlatform(trimmed, platform)) return;
    const normalized = stripWindowsLongPathPrefix(resolveDirForPlatform(trimmed, platform));
    const key = platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    dirs.push(normalized);
  };
  for (const entry of rawPath.split(delimiter)) {
    addDir(entry);
  }
  if (platform === 'win32') {
    const programFiles = readPlatformEnvValue(env, 'ProgramFiles', 'win32')?.trim();
    const programFilesX86 = readPlatformEnvValue(env, 'ProgramFiles(x86)', 'win32')?.trim();
    const localAppData = readPlatformEnvValue(env, 'LOCALAPPDATA', 'win32')?.trim();
    const addWinSubdir = (base: string | undefined, ...parts: string[]) => {
      if (!base || !isAbsoluteDirForPlatform(base, 'win32')) return;
      const useWin32 = process.platform === 'win32' || isWindowsPathLike(base);
      addDir(useWin32 ? path.win32.join(base, ...parts) : path.join(base, ...parts));
    };
    addWinSubdir(programFiles, 'Git LFS');
    addWinSubdir(programFiles, 'Git', 'mingw64', 'bin');
    addWinSubdir(programFiles, 'Git', 'cmd');
    addWinSubdir(programFilesX86, 'Git LFS');
    addWinSubdir(localAppData, 'Programs', 'Git LFS');
    addWinSubdir(localAppData, 'Programs', 'Git', 'mingw64', 'bin');
  } else {
    const defaults = platform === 'darwin' ? TRUSTED_DARWIN_LFS_DIRS : TRUSTED_POSIX_LFS_DIRS;
    for (const dir of defaults) addDir(dir);
  }
  const checkExec = opts.isExecutable ?? ((candidate: string) => isExecutableRegularFileSync(candidate, platform));
  for (const dir of dirs) {
    const useWin32 = platform === 'win32' && (process.platform === 'win32' || isWindowsPathLike(dir));
    const candidate = useWin32 ? path.win32.join(dir, binName) : path.join(dir, binName);
    const segs = candidate.split(/[\\/]+/);
    if (segs.some((seg) => seg.toLowerCase() === '.git')) continue;
    if (checkExec(candidate)) {
      return candidate;
    }
  }
  return null;
}

function quoteGitFilterBinary(binPath: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === 'win32' ? stripWindowsLongPathPrefix(binPath).replace(/\\/g, '/') : binPath;
  return `'${normalized.replace(/'/g, `'\\''`)}'`;
}

/**
 * Builds explicit pinned `-c filter.lfs.*` arguments pointing to a verified system `git-lfs`
 * executable with fixed standard subcommands. Never reads command strings from `.git/config`.
 * Returns an empty array when `git-lfs` is not installed (preserving pointer-only fallback).
 */
export function buildTrustedGitLfsConfigArgs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  opts: ResolveTrustedGitLfsOptions = {},
): string[] {
  const bin = resolveTrustedGitLfsBinary(platform, env, opts);
  if (!bin) return [];
  const quoted = quoteGitFilterBinary(bin, platform);
  return [
    '-c', `filter.lfs.process=${quoted} filter-process`,
    '-c', `filter.lfs.smudge=${quoted} smudge -- %f`,
    '-c', `filter.lfs.clean=${quoted} clean -- %f`,
    '-c', 'filter.lfs.required=false',
  ];
}

function readGitAttributesHasLfsSync(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_GITATTRIBUTES_SCAN_BYTES) {
      return false;
    }
    const content = fs.readFileSync(filePath, 'utf8');
    return GIT_LFS_ATTR_RE.test(content);
  } catch {
    return false;
  }
}

function resolveGitCommonDirForLfsSync(repoDir: string): string | null {
  let cur = path.resolve(repoDir);
  for (let depth = 0; depth < MAX_GIT_PARENT_WALK_DEPTH; depth += 1) {
    const dotGit = path.join(cur, '.git');
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(dotGit);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) return null;
      if (st.isDirectory()) return dotGit;
      if (st.isFile()) {
        const dotGitText = readSmallRegularFileSync(dotGit);
        const match = dotGitText ? /^gitdir:\s*(.+)$/i.exec(dotGitText.trim()) : null;
        const rawGitDir = match?.[1]?.trim();
        if (!rawGitDir || /[\x00-\x1f\x7f]/.test(rawGitDir)) return null;
        const linkedGitDir = path.resolve(cur, rawGitDir);
        const commonRel = readSmallRegularFileSync(path.join(linkedGitDir, 'commondir'))?.trim();
        if (commonRel && !/[\x00-\x1f\x7f]/.test(commonRel)) {
          return path.resolve(linkedGitDir, commonRel);
        }
        return linkedGitDir;
      }
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Fast, read-only check for whether a repository uses Git LFS (`.gitattributes` with `filter=lfs`,
 * `<commonDir>/info/attributes` with `filter=lfs`, or an existing `<commonDir>/lfs` store).
 */
export function repoUsesGitLfsSync(repoDir: string, extraDirs?: readonly string[]): boolean {
  const dirs = [repoDir, ...(extraDirs ?? [])];
  for (const dir of dirs) {
    if (!dir) continue;
    if (readGitAttributesHasLfsSync(path.join(path.resolve(dir), '.gitattributes'))) {
      return true;
    }
  }
  const commonDir = resolveGitCommonDirForLfsSync(repoDir);
  if (commonDir) {
    if (readGitAttributesHasLfsSync(path.join(commonDir, 'info', 'attributes'))) {
      return true;
    }
    try {
      const lfsDirSt = fs.lstatSync(path.join(commonDir, 'lfs'));
      if (lfsDirSt.isDirectory() && !lfsDirSt.isSymbolicLink()) return true;
    } catch {
      // no local lfs directory
    }
  }
  return false;
}

function readSmallRegularFileSync(filePath: string): string | null {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > MAX_GIT_POINTER_FILE_BYTES) {
      return null;
    }
    return fs.readFileSync(filePath, 'utf8').replace(/\r?\n$/, '');
  } catch {
    return null;
  }
}

/**
 * Collects exact, validated `safe.directory` paths for `repoDir` (including linked worktree
 * `gitdir`, `commondir`, and parent repo root). Never emits wildcard `*`.
 */
export function collectExactSafeDirectories(
  repoDir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const seen = new Set<string>();
  const addDir = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '*' || /[\x00-\x1f\x7f]/.test(trimmed)) return;
    const useWin32 = platform === 'win32' && (process.platform === 'win32' || isWindowsPathLike(trimmed));
    const pathMod = useWin32 ? path.win32 : path;
    const resolved = stripWindowsLongPathPrefix(pathMod.resolve(trimmed));
    const candidates = [resolved];
    if (!useWin32 || process.platform === 'win32') {
      try {
        const real = stripWindowsLongPathPrefix(fs.realpathSync(resolved));
        if (real !== resolved) candidates.push(real);
      } catch {
        // Directory may not exist yet in unit tests.
      }
    }
    for (const candidate of candidates) {
      if (!candidate || pathMod.basename(candidate) === '*' || /[\x00-\x1f\x7f]/.test(candidate)) continue;
      seen.add(platform === 'win32' ? candidate.replace(/\\/g, '/') : candidate);
    }
  };
  addDir(repoDir);
  // Linked worktrees reference metadata under `<commonDir>/worktrees/<id>` and `<commonDir>`.
  // Scope-trust those exact validated paths (never `*`) so cross-UID host cleanup/archival
  // does not fail `git config` / `git status` with dubious-ownership errors.
  const useWin32Repo = platform === 'win32' && (process.platform === 'win32' || isWindowsPathLike(repoDir));
  if (useWin32Repo && process.platform !== 'win32') return [...seen];
  const resolvedRepo = path.resolve(repoDir);
  const dotGitText = readSmallRegularFileSync(path.join(resolvedRepo, '.git'));
  const gitdirMatch = dotGitText ? /^gitdir:\s*(.+)$/.exec(dotGitText) : null;
  const rawGitDir = gitdirMatch?.[1]?.trim();
  if (rawGitDir && !/[\x00-\x1f\x7f]/.test(rawGitDir)) {
    const linkedGitDir = path.isAbsolute(rawGitDir)
      ? path.resolve(rawGitDir)
      : path.resolve(resolvedRepo, rawGitDir);
    addDir(linkedGitDir);
    const commonRel = readSmallRegularFileSync(path.join(linkedGitDir, 'commondir'))?.trim();
    if (commonRel && !/[\x00-\x1f\x7f]/.test(commonRel)) {
      const commonDir = path.isAbsolute(commonRel)
        ? path.resolve(commonRel)
        : path.resolve(linkedGitDir, commonRel);
      addDir(commonDir);
      if (path.basename(commonDir) === '.git') {
        const parentRepo = path.dirname(commonDir);
        if (parentRepo && parentRepo !== commonDir) addDir(parentRepo);
      }
    }
  }
  return [...seen];
}

export interface NeutralizedGitDriverConfigOptions {
  /** Also neutralize `merge.<driver>.driver=` (used by worktree archive/checkout operations). */
  includeMerge?: boolean;
  /** Emit `diff.<driver>.cachetextconv=false` alongside `textconv=` / `command=` (default: true). */
  includeCacheTextconv?: boolean;
}

/**
 * Parses NUL-delimited `git config --name-only --null` keys into `-c` override arguments
 * that neutralize arbitrary `filter.<driver>.*`, `diff.<driver>.*` (and optionally `merge.<driver>.*`)
 * execution. Fails closed if any driver name contains `=`/control/`\uFFFD` characters or exceeds `maxDrivers`.
 */
export function buildNeutralizedGitDriverConfigArgs(
  rawKeys: string,
  maxDrivers: number = MAX_NEUTRALIZED_GIT_DRIVERS,
  opts: NeutralizedGitDriverConfigOptions = {},
): { ok: true; configArgs: string[] } | { ok: false; reason: 'unsafe-driver' | 'too-many-drivers' } {
  const includeMerge = opts.includeMerge === true;
  const includeCacheTextconv = opts.includeCacheTextconv !== false;
  const filterDrivers = new Set<string>();
  const diffDrivers = new Set<string>();
  const mergeDrivers = new Set<string>();

  for (const key of rawKeys.split('\0')) {
    if (!key) continue;
    const firstDot = key.indexOf('.');
    const lastDot = key.lastIndexOf('.');
    if (firstDot === -1 || lastDot <= firstDot) continue;
    const section = key.slice(0, firstDot).toLowerCase();
    if (section !== 'filter' && section !== 'diff' && !(includeMerge && section === 'merge')) continue;
    const driver = key.slice(firstDot + 1, lastDot);
    if (!driver) continue;
    // `git -c name=value` splits on the first `=`, so driver names containing `=`, control
    // characters, or replacement chars cannot be safely neutralized via `-c`; fail closed.
    if (/[=\x00-\x1f\uFFFD]/.test(driver)) {
      return { ok: false, reason: 'unsafe-driver' };
    }
    if (section === 'filter') {
      filterDrivers.add(driver);
    } else if (section === 'diff') {
      diffDrivers.add(driver);
    } else if (section === 'merge') {
      mergeDrivers.add(driver);
    }
    if (filterDrivers.size + diffDrivers.size + mergeDrivers.size > maxDrivers) {
      return { ok: false, reason: 'too-many-drivers' };
    }
  }

  const configArgs: string[] = [];
  for (const driver of filterDrivers) {
    configArgs.push(
      '-c', `filter.${driver}.clean=`,
      '-c', `filter.${driver}.smudge=`,
      '-c', `filter.${driver}.process=`,
      '-c', `filter.${driver}.required=false`,
    );
  }
  for (const driver of diffDrivers) {
    configArgs.push(
      '-c', `diff.${driver}.textconv=`,
      '-c', `diff.${driver}.command=`,
    );
    if (includeCacheTextconv) {
      configArgs.push('-c', `diff.${driver}.cachetextconv=false`);
    }
  }
  for (const driver of mergeDrivers) {
    configArgs.push('-c', `merge.${driver}.driver=`);
  }
  return { ok: true, configArgs };
}

export function buildHardenedGitPrefixArgs(platform: NodeJS.Platform = process.platform): readonly string[] {
  const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
  const safeGpgProgram = resolveSafeNoopBinary(platform);
  return [
    '--no-pager',
    '--no-optional-locks',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=keep',
    '-c', `core.hooksPath=${nullDevice}`,
    '-c', 'core.pager=cat',
    '-c', 'protocol.allow=never',
    '-c', 'protocol.file.allow=never',
    '-c', 'protocol.ext.allow=never',
    '-c', 'log.showSignature=false',
    '-c', `gpg.program=${safeGpgProgram}`,
    '-c', `gpg.openpgp.program=${safeGpgProgram}`,
    '-c', `gpg.x509.program=${safeGpgProgram}`,
    '-c', `gpg.ssh.program=${safeGpgProgram}`,
    '-c', 'diff.external=',
    '-c', 'diff.mnemonicPrefix=false',
    '-c', 'diff.noprefix=false',
    '-c', 'diff.submodule=short',
    '-c', 'submodule.recurse=false',
    '-c', 'fetch.negotiationAlgorithm=noop',
    '-c', 'gc.auto=0',
    '-c', 'color.ui=never',
    '-c', 'core.quotePath=false',
  ];
}

export const HARDENED_GIT_PREFIX_ARGS: readonly string[] = buildHardenedGitPrefixArgs();

export function buildSafeGitEnv(
  platform: NodeJS.Platform = process.platform,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (platform === 'win32') {
    const env: NodeJS.ProcessEnv = {
      PATH: readPlatformEnvValue(sourceEnv, 'PATH', 'win32') ?? '',
      SYSTEMROOT: readPlatformEnvValue(sourceEnv, 'SYSTEMROOT', 'win32') ?? '',
      WINDIR: readPlatformEnvValue(sourceEnv, 'WINDIR', 'win32') ?? '',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: 'NUL',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: '',
      GIT_PAGER: 'cat',
      GIT_OPTIONAL_LOCKS: '0',
    };
    for (const key of ['PATHEXT', 'TEMP', 'TMP'] as const) {
      const val = readPlatformEnvValue(sourceEnv, key, 'win32');
      if (val) env[key] = val;
    }
    return env;
  }
  return {
    PATH: platform === 'darwin'
      ? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'
      : '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    HOME: '/nonexistent',
    LANG: 'C.UTF-8',
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_PAGER: 'cat',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

