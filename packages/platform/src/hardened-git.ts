import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock } from './file-lock.ts';
import { isWindowsPathLike, stripWindowsLongPathPrefix } from './paths.ts';

export const HARDENED_GIT_DEFAULT_TIMEOUT_MS = 3_000;
export const HARDENED_GIT_DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
export const MAX_NEUTRALIZED_GIT_DRIVERS = 64;
const HARDENED_GIT_MAX_CONCURRENCY = 16;

const MAX_DRIVER_CONFIG_CACHE_ENTRIES = 256;
const MAX_PACKED_REFS_CACHE_ENTRIES = 64;
const MAX_GIT_POINTER_FILE_BYTES = 4 * 1024;
const MAX_CACHEABLE_GIT_CONFIG_BYTES = 64 * 1024;
const MAX_PACKED_REFS_BYTES = 1024 * 1024;
const MAX_GIT_PARENT_WALK_DEPTH = 32;
const GIT_CONFIG_INCLUDE_SECTION_RE = /^\s*\[include(?:if\b|\s*\])/im;
const FULL_GIT_OID_RE = /^[0-9a-f]{40,64}$/i;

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

export interface SafeGitRunResult {
  ok: boolean;
  stdout: Buffer;
  timedOut: boolean;
  truncatedBytes: boolean;
  truncatedLines: boolean;
  exitCode: number | null;
}

export interface GitDriverNeutralization {
  safeToRun: boolean;
  configArgs: string[];
  skipReason?: 'unsafe-driver' | 'config-error';
}

let activeGitSpawns = 0;
const gitSpawnWaitQueue: Array<() => void> = [];

function acquireGitSpawnSlot(): Promise<void> {
  if (activeGitSpawns < HARDENED_GIT_MAX_CONCURRENCY) {
    activeGitSpawns += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    gitSpawnWaitQueue.push(resolve);
  });
}

function releaseGitSpawnSlot(): void {
  const next = gitSpawnWaitQueue.shift();
  if (next) {
    next();
    return;
  }
  if (activeGitSpawns > 0) {
    activeGitSpawns -= 1;
  }
}

async function spawnHardenedGitRaw(
  cwd: string,
  args: readonly string[],
  opts: {
    timeoutMs?: number;
    maxBytes?: number;
    maxLines?: number;
    extraConfigArgs?: readonly string[];
  } = {},
): Promise<SafeGitRunResult> {
  const timeoutMs = opts.timeoutMs ?? HARDENED_GIT_DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? HARDENED_GIT_DEFAULT_MAX_BYTES;
  const maxLines = opts.maxLines;
  const extraConfigArgs = opts.extraConfigArgs ?? [];

  await acquireGitSpawnSlot();

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let truncatedBytes = false;
    let truncatedLines = false;
    let totalBytes = 0;
    let totalLines = 0;
    const chunks: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      releaseGitSpawnSlot();
      const stdout = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
      resolve({
        ok: !timedOut && exitCode === 0,
        stdout,
        timedOut,
        truncatedBytes,
        truncatedLines,
        exitCode,
      });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        resolveTrustedGitBinary(),
        [...HARDENED_GIT_PREFIX_ARGS, ...extraConfigArgs, '-C', cwd, ...args],
        {
          cwd,
          env: buildSafeGitEnv(),
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        },
      );
    } catch {
      finish(null);
      return;
    }

    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    };

    timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled || truncatedBytes || truncatedLines) return;
      let slice = chunk;

      if (maxLines !== undefined) {
        let idx = 0;
        while (idx < slice.length) {
          const nl = slice.indexOf(0x0a, idx);
          if (nl === -1) break;
          totalLines += 1;
          if (totalLines >= maxLines) {
            slice = slice.subarray(0, nl + 1);
            truncatedLines = true;
            break;
          }
          idx = nl + 1;
        }
      }

      if (totalBytes + slice.length > maxBytes) {
        const remaining = Math.max(0, maxBytes - totalBytes);
        slice = slice.subarray(0, remaining);
        truncatedBytes = true;
      }

      if (slice.length > 0) {
        chunks.push(slice);
        totalBytes += slice.length;
      }

      if (truncatedBytes || truncatedLines) {
        killChild();
      }
    });

    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

const GIT_DRIVER_CONFIG_QUERY_ARGS = [
  'config',
  '--includes',
  '--name-only',
  '--null',
  '--get-regexp',
  '^(filter\\.|diff\\.|merge\\..*\\.driver$)',
] as const;

const driverConfigCache = new Map<string, GitDriverNeutralization>();
const inFlightDriverConfigProbes = new Map<string, Promise<GitDriverNeutralization>>();
const configSlotIncludeCache = new Map<string, { sig: string; cacheable: boolean }>();
const packedRefsCache = new Map<string, { sig: string; refs: Map<string, string> }>();

/** Clears cached read-only Git driver config metadata (primarily for deterministic tests). */
export function clearHardenedGitCache(): void {
  driverConfigCache.clear();
  inFlightDriverConfigProbes.clear();
  configSlotIncludeCache.clear();
  packedRefsCache.clear();
}

function cloneDriverNeutralization(entry: GitDriverNeutralization): GitDriverNeutralization {
  return {
    safeToRun: entry.safeToRun,
    configArgs: [...entry.configArgs],
    ...(entry.skipReason ? { skipReason: entry.skipReason } : {}),
  };
}

async function inspectCacheableConfigSlot(filePath: string): Promise<string | null> {
  let st: fs.BigIntStats;
  try {
    st = await lstat(filePath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return '0';
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size > BigInt(MAX_CACHEABLE_GIT_CONFIG_BYTES)) {
    return null;
  }
  const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const hit = configSlotIncludeCache.get(filePath);
  if (hit && hit.sig === sig) {
    configSlotIncludeCache.delete(filePath);
    configSlotIncludeCache.set(filePath, hit);
    return hit.cacheable ? sig : null;
  }
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
  // External `[include]` / `[includeIf]` targets can mutate independently of `.git/config` or
  // vary across branch switches; bypass cache so `git config --includes` evaluates them fresh.
  const cacheable = !GIT_CONFIG_INCLUDE_SECTION_RE.test(raw);
  configSlotIncludeCache.delete(filePath);
  if (configSlotIncludeCache.size >= MAX_DRIVER_CONFIG_CACHE_ENTRIES) {
    const oldest = configSlotIncludeCache.keys().next().value;
    if (oldest !== undefined) configSlotIncludeCache.delete(oldest);
  }
  configSlotIncludeCache.set(filePath, { sig, cacheable });
  return cacheable ? sig : null;
}

function readNonSymlinkFileWithinSync(baseDir: string, relSubpath: string, maxBytes: number): string | null {
  const parts = relSubpath.split('/');
  if (parts.length === 0) return null;
  let cur = baseDir;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\0')) {
      return null;
    }
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return null;
    } else {
      if (!st.isFile() || st.size > maxBytes) return null;
    }
  }
  try {
    return fs.readFileSync(cur, 'utf8');
  } catch {
    return null;
  }
}

function lookupPackedRefOidSync(commonGitDir: string, refName: string): string | null {
  const packedPath = path.join(commonGitDir, 'packed-refs');
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(packedPath, { bigint: true });
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size > BigInt(MAX_PACKED_REFS_BYTES)) {
    return null;
  }
  const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  let entry = packedRefsCache.get(packedPath);
  if (!entry || entry.sig !== sig) {
    let raw: string;
    try {
      raw = fs.readFileSync(packedPath, 'utf8');
    } catch {
      return null;
    }
    const refs = new Map<string, string>();
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx <= 0) continue;
      const oid = line.slice(0, spaceIdx).trim();
      const name = line.slice(spaceIdx + 1).trim();
      if (FULL_GIT_OID_RE.test(oid) && name.startsWith('refs/')) {
        refs.set(name, oid);
      }
    }
    packedRefsCache.delete(packedPath);
    if (packedRefsCache.size >= MAX_PACKED_REFS_CACHE_ENTRIES) {
      const oldest = packedRefsCache.keys().next().value;
      if (oldest !== undefined) packedRefsCache.delete(oldest);
    }
    entry = { sig, refs };
    packedRefsCache.set(packedPath, entry);
  }
  return entry.refs.get(refName) ?? null;
}

/**
 * Fast, zero-subprocess read-only `.git/HEAD` (+ loose/packed ref) inspection for cold first-screen
 * projections while full hardened `git status` probes run asynchronously in the background.
 * Never traverses symlinks or executes Git hooks/filters.
 */
export function readFastGitHeadBasisSync(cwd: string): { branch?: string; headSha?: string } | null {
  let cur = path.resolve(cwd);
  let gitDir: string | null = null;
  let commonGitDir: string | null = null;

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
      if (st.isDirectory()) {
        gitDir = dotGit;
        commonGitDir = dotGit;
        break;
      }
      if (st.isFile()) {
        if (st.size > MAX_GIT_POINTER_FILE_BYTES) return null;
        let pointerText: string;
        try {
          pointerText = fs.readFileSync(dotGit, 'utf8');
        } catch {
          return null;
        }
        const match = /^gitdir:\s*(.+?)\s*$/i.exec(pointerText.trim());
        if (!match?.[1]) return null;
        gitDir = path.resolve(cur, match[1]);
        try {
          const gitDirSt = fs.lstatSync(gitDir);
          if (gitDirSt.isSymbolicLink() || !gitDirSt.isDirectory()) return null;
        } catch {
          return null;
        }
        const commonDirRaw = readNonSymlinkFileWithinSync(gitDir, 'commondir', MAX_GIT_POINTER_FILE_BYTES);
        if (commonDirRaw !== null) {
          const relCommon = commonDirRaw.trim();
          if (!relCommon) return null;
          commonGitDir = path.resolve(gitDir, relCommon);
          try {
            const commonDirSt = fs.lstatSync(commonGitDir);
            if (commonDirSt.isSymbolicLink() || !commonDirSt.isDirectory()) return null;
          } catch {
            return null;
          }
        } else {
          commonGitDir = gitDir;
        }
        break;
      }
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!gitDir || !commonGitDir) return null;
  const headRaw = readNonSymlinkFileWithinSync(gitDir, 'HEAD', MAX_GIT_POINTER_FILE_BYTES);
  if (!headRaw) return null;
  const headTrimmed = headRaw.trim();
  if (FULL_GIT_OID_RE.test(headTrimmed)) {
    return { headSha: headTrimmed };
  }
  const refMatch = /^ref:\s*(refs\/[^\s\x00-\x1f\x7f]+)\s*$/.exec(headTrimmed);
  if (!refMatch?.[1]) return null;
  const refName = refMatch[1];
  const branch = refName.startsWith('refs/heads/') ? refName.slice('refs/heads/'.length) : undefined;
  const looseRaw =
    readNonSymlinkFileWithinSync(gitDir, refName, MAX_GIT_POINTER_FILE_BYTES) ??
    (commonGitDir !== gitDir ? readNonSymlinkFileWithinSync(commonGitDir, refName, MAX_GIT_POINTER_FILE_BYTES) : null);
  const looseOid = looseRaw?.trim();
  const headSha =
    looseOid && FULL_GIT_OID_RE.test(looseOid)
      ? looseOid
      : lookupPackedRefOidSync(commonGitDir, refName) ?? undefined;
  if (!branch && !headSha) return null;
  return {
    ...(branch ? { branch } : {}),
    ...(headSha ? { headSha } : {}),
  };
}

async function resolveCacheableGitConfigKey(cwd: string): Promise<string | null> {
  let cur = path.resolve(cwd);
  let gitDir: string | null = null;
  let commonGitDir: string | null = null;

  for (let depth = 0; depth < MAX_GIT_PARENT_WALK_DEPTH; depth += 1) {
    const dotGit = path.join(cur, '.git');
    let st: fs.Stats | null = null;
    try {
      st = await lstat(dotGit);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) return null;
      if (st.isDirectory()) {
        gitDir = dotGit;
        commonGitDir = dotGit;
        break;
      }
      if (st.isFile()) {
        if (st.size > MAX_GIT_POINTER_FILE_BYTES) return null;
        let pointerText: string;
        try {
          pointerText = await readFile(dotGit, 'utf8');
        } catch {
          return null;
        }
        const match = /^gitdir:\s*(.+?)\s*$/i.exec(pointerText.trim());
        if (!match?.[1]) return null;
        gitDir = path.resolve(cur, match[1]);
        const commonDirFile = path.join(gitDir, 'commondir');
        try {
          const commonSt = await lstat(commonDirFile);
          if (commonSt.isSymbolicLink() || !commonSt.isFile() || commonSt.size > MAX_GIT_POINTER_FILE_BYTES) {
            return null;
          }
          const relCommon = (await readFile(commonDirFile, 'utf8')).trim();
          if (!relCommon) return null;
          commonGitDir = path.resolve(gitDir, relCommon);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            commonGitDir = gitDir;
          } else {
            return null;
          }
        }
        break;
      }
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!gitDir || !commonGitDir) return null;

  let canonicalCommonGitDir: string;
  let canonicalGitDir: string;
  try {
    canonicalCommonGitDir = await realpath(commonGitDir);
    canonicalGitDir = gitDir === commonGitDir ? canonicalCommonGitDir : await realpath(gitDir);
  } catch {
    return null;
  }

  const commonCfgSig = await inspectCacheableConfigSlot(path.join(canonicalCommonGitDir, 'config'));
  if (commonCfgSig === null) return null;
  const gitDirCfgSig =
    canonicalGitDir !== canonicalCommonGitDir ? await inspectCacheableConfigSlot(path.join(canonicalGitDir, 'config')) : '0';
  if (gitDirCfgSig === null) return null;
  const worktreeCfgSig = await inspectCacheableConfigSlot(path.join(canonicalGitDir, 'config.worktree'));
  if (worktreeCfgSig === null) return null;

  // Linked worktrees without per-worktree overrides share the exact main-repo config signature.
  if (gitDirCfgSig === '0' && worktreeCfgSig === '0') {
    return `${canonicalCommonGitDir}|${commonCfgSig}|0|0`;
  }
  return `${canonicalCommonGitDir}|${canonicalGitDir}|${commonCfgSig}|${gitDirCfgSig}|${worktreeCfgSig}`;
}

async function queryNeutralizedGitDriverArgsUncached(
  cwd: string,
  opts: { timeoutMs?: number; maxBytes?: number },
): Promise<GitDriverNeutralization> {
  const res = await spawnHardenedGitRaw(
    cwd,
    GIT_DRIVER_CONFIG_QUERY_ARGS,
    {
      timeoutMs: opts.timeoutMs ?? HARDENED_GIT_DEFAULT_TIMEOUT_MS,
      maxBytes: opts.maxBytes ?? 256 * 1024,
    },
  );
  return parseDriverConfigResult(res);
}

function parseDriverConfigResult(res: SafeGitRunResult): GitDriverNeutralization {
  if (res.timedOut || res.truncatedBytes) {
    return { safeToRun: false, configArgs: [], skipReason: 'config-error' };
  }
  // `git config --get-regexp` exits with code 1 when no keys match.
  if (res.exitCode === 1) {
    return { safeToRun: true, configArgs: [] };
  }
  if (!res.ok) {
    return { safeToRun: false, configArgs: [], skipReason: 'config-error' };
  }
  const parsed = buildNeutralizedGitDriverConfigArgs(
    res.stdout.toString('utf8'),
    MAX_NEUTRALIZED_GIT_DRIVERS,
    { includeMerge: true },
  );
  if (!parsed.ok) {
    return { safeToRun: false, configArgs: [], skipReason: 'unsafe-driver' };
  }
  return { safeToRun: true, configArgs: parsed.configArgs };
}

/**
 * Inspects effective repo-local git config (including `[include]`/`[includeIf]` and `config.worktree`)
 * and builds `-c` overrides that neutralize every `filter.<driver>.*` and `diff.<driver>.*` driver.
 * Fails closed if config inspection fails/truncates, if a driver name contains `=`/control chars
 * (which cannot be overridden via `-c name=value`), or if too many drivers are defined.
 */
export async function collectNeutralizedGitDriverArgs(
  cwd: string,
  opts: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<GitDriverNeutralization> {
  const cacheKey = await resolveCacheableGitConfigKey(cwd);
  if (!cacheKey) {
    return queryNeutralizedGitDriverArgsUncached(cwd, opts);
  }
  const hit = driverConfigCache.get(cacheKey);
  if (hit) {
    driverConfigCache.delete(cacheKey);
    driverConfigCache.set(cacheKey, hit);
    return cloneDriverNeutralization(hit);
  }
  const existing = inFlightDriverConfigProbes.get(cacheKey);
  if (existing) {
    return cloneDriverNeutralization(await existing);
  }
  const pending = queryNeutralizedGitDriverArgsUncached(cwd, opts).then((result) => {
    if (inFlightDriverConfigProbes.get(cacheKey) === pending) {
      inFlightDriverConfigProbes.delete(cacheKey);
      if (result.safeToRun || result.skipReason === 'unsafe-driver') {
        driverConfigCache.delete(cacheKey);
        if (driverConfigCache.size >= MAX_DRIVER_CONFIG_CACHE_ENTRIES) {
          const oldest = driverConfigCache.keys().next().value;
          if (oldest !== undefined) driverConfigCache.delete(oldest);
        }
        driverConfigCache.set(cacheKey, cloneDriverNeutralization(result));
      }
    }
    return result;
  });
  inFlightDriverConfigProbes.set(cacheKey, pending);
  return cloneDriverNeutralization(await pending);
}

function needsDriverNeutralization(args: readonly string[], explicit?: boolean): boolean {
  // Both commands can consult repository-defined drivers even for read-only probes.
  return explicit === true || args[0] === 'status' || args[0] === 'diff';
}

function failedGitRun(timedOut = false): SafeGitRunResult {
  return {
    ok: false, stdout: Buffer.alloc(0), timedOut,
    truncatedBytes: false, truncatedLines: false, exitCode: null,
  };
}

/** For synchronous callers only. The config check and command share one timeout budget. */
export function runHardenedGitSync(
  cwd: string,
  args: readonly string[],
  opts: { timeoutMs?: number; maxBytes?: number; neutralizeDrivers?: boolean } = {},
): SafeGitRunResult {
  const deadline = performance.now() + (opts.timeoutMs ?? HARDENED_GIT_DEFAULT_TIMEOUT_MS);
  const run = (cmd: readonly string[], maxBuffer: number, extraConfigArgs: string[] = []): SafeGitRunResult => {
    const timeout = Math.floor(deadline - performance.now());
    if (timeout < 1) return failedGitRun(true);
    const result = spawnSync(resolveTrustedGitBinary(), [...HARDENED_GIT_PREFIX_ARGS, ...extraConfigArgs, '-C', cwd, ...cmd], {
      env: buildSafeGitEnv(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      timeout, killSignal: 'SIGKILL', maxBuffer,
    });
    const error = (result.error as NodeJS.ErrnoException | undefined)?.code;
    return {
      ok: !result.error && result.status === 0,
      stdout: result.stdout ?? Buffer.alloc(0),
      timedOut: error === 'ETIMEDOUT',
      truncatedBytes: error === 'ENOBUFS',
      truncatedLines: false,
      exitCode: result.error ? null : result.status,
    };
  };
  let extraConfigArgs: string[] = [];
  if (needsDriverNeutralization(args, opts.neutralizeDrivers)) {
    const probe = run(GIT_DRIVER_CONFIG_QUERY_ARGS, 256 * 1024);
    const neutralized = parseDriverConfigResult(probe);
    if (!neutralized.safeToRun) return failedGitRun(probe.timedOut);
    extraConfigArgs = neutralized.configArgs;
  }
  return run(args, opts.maxBytes ?? HARDENED_GIT_DEFAULT_MAX_BYTES, extraConfigArgs);
}

export async function runHardenedGit(
  cwd: string,
  args: readonly string[],
  opts: {
    timeoutMs?: number;
    maxBytes?: number;
    maxLines?: number;
    neutralizeDrivers?: boolean;
    allowTrustedGitLfs?: boolean;
    lfsEnv?: NodeJS.ProcessEnv;
    configTimeoutMs?: number;
  } = {},
): Promise<SafeGitRunResult> {
  let extraConfigArgs: readonly string[] = [];
  if (needsDriverNeutralization(args, opts.neutralizeDrivers)) {
    const neutralized = await collectNeutralizedGitDriverArgs(cwd, {
      timeoutMs: opts.configTimeoutMs ?? opts.timeoutMs,
    });
    if (!neutralized.safeToRun) return failedGitRun();
    if (opts.allowTrustedGitLfs && repoUsesGitLfsSync(cwd)) {
      const trustedLfsArgs = buildTrustedGitLfsConfigArgs(process.platform, opts.lfsEnv ?? process.env);
      extraConfigArgs = trustedLfsArgs.length > 0
        ? [...neutralized.configArgs, ...trustedLfsArgs]
        : neutralized.configArgs;
    } else {
      extraConfigArgs = neutralized.configArgs;
    }
  }
  return spawnHardenedGitRaw(cwd, args, { ...opts, extraConfigArgs });
}

const GIT_SCRUB_ENV_KEYS_UPPER = new Set<string>([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_SUPER_PREFIX',
  'GIT_LITERAL_PATHSPECS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_SSH_VARIANT',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_ASKPASS_REQUIRE',
  'GIT_EXTERNAL_DIFF',
  'GIT_TEMPLATE_DIR',
  'GIT_EXEC_PATH',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_PROXY_COMMAND',
  'GIT_ALLOW_PROTOCOL',
  'GIT_ATTR_NOSYSTEM',
  'GIT_ATTR_SOURCE',
  'GIT_FSMONITOR_TEST',
  'GIT_UPLOAD_PACK',
  'GIT_RECEIVE_PACK',
  'GIT_DIFF_OPTS',
  'GIT_PROTOCOL',
]);

export interface BuildCleanGitEnvOptions {
  /** When true, sets `GIT_OPTIONAL_LOCKS=0` alongside `--no-optional-locks` to prevent read-only `.git/index.lock` contention. */
  noOptionalLocks?: boolean;
  /** Cleanly sets `GIT_INDEX_FILE` after scrubbing inherited git override variables. */
  gitIndexFile?: string;
  /** When true, also strips `LEAF_*` environment variables. */
  stripLeafEnv?: boolean;
  /** Optional raw environment variable overrides applied after scrubbing. */
  overrides?: NodeJS.ProcessEnv;
}

function isBuildCleanGitEnvOptions(
  value: NodeJS.ProcessEnv | BuildCleanGitEnvOptions | undefined,
): value is BuildCleanGitEnvOptions {
  if (!value || typeof value !== 'object') return false;
  return 'noOptionalLocks' in value || 'gitIndexFile' in value || 'stripLeafEnv' in value || 'overrides' in value;
}

/**
 * Returns a clean child env with inherited git repository-override variables scrubbed so
 * `git -C <dir>` can never be silently hijacked by caller `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`.
 *
 * Backward-compatibly accepts either legacy raw env overrides or `{ noOptionalLocks, gitIndexFile, stripLeafEnv, overrides }`
 * as the second argument (and optional options as the third argument).
 */
export function buildCleanGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overridesOrOptions?: NodeJS.ProcessEnv | BuildCleanGitEnvOptions,
  options?: BuildCleanGitEnvOptions,
): NodeJS.ProcessEnv {
  let resolvedOpts: BuildCleanGitEnvOptions = {};
  const rawOverrides: Array<NodeJS.ProcessEnv | undefined> = [];
  if (isBuildCleanGitEnvOptions(overridesOrOptions)) {
    rawOverrides.push(overridesOrOptions.overrides);
    resolvedOpts = {
      noOptionalLocks: overridesOrOptions.noOptionalLocks,
      gitIndexFile: overridesOrOptions.gitIndexFile,
      stripLeafEnv: overridesOrOptions.stripLeafEnv,
    };
  } else {
    rawOverrides.push(overridesOrOptions);
  }
  if (options) {
    rawOverrides.push(options.overrides);
    if (options.noOptionalLocks !== undefined) resolvedOpts.noOptionalLocks = options.noOptionalLocks;
    if (options.gitIndexFile !== undefined) resolvedOpts.gitIndexFile = options.gitIndexFile;
    if (options.stripLeafEnv !== undefined) resolvedOpts.stripLeafEnv = options.stripLeafEnv;
  }

  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (GIT_SCRUB_ENV_KEYS_UPPER.has(upper) || upper === 'GIT_CONFIG' || upper.startsWith('GIT_CONFIG_')) {
      continue;
    }
    if (resolvedOpts.stripLeafEnv && upper.startsWith('LEAF_')) {
      continue;
    }
    cleaned[key] = value;
  }
  cleaned.GIT_TERMINAL_PROMPT = '0';
  cleaned.GIT_CONFIG_NOSYSTEM = '1';
  cleaned.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  cleaned.GIT_ATTR_NOSYSTEM = '1';
  cleaned.GIT_ALLOW_PROTOCOL = '';
  cleaned.GIT_PAGER = 'cat';

  for (const raw of rawOverrides) {
    if (!raw) continue;
    for (const [k, v] of Object.entries(raw)) {
      if (v === undefined) delete cleaned[k];
      else cleaned[k] = v;
    }
  }

  // Git can otherwise use the macOS system language even when no locale is inherited.
  cleaned.LC_ALL = 'C';
  cleaned.LANG = 'C';
  cleaned.LANGUAGE = 'C';

  if (resolvedOpts.noOptionalLocks) {
    cleaned.GIT_OPTIONAL_LOCKS = '0';
  }
  if (resolvedOpts.gitIndexFile !== undefined && resolvedOpts.gitIndexFile.trim() !== '') {
    cleaned.GIT_INDEX_FILE = resolvedOpts.gitIndexFile;
  }

  return cleaned;
}

export interface GitStatusEntry {
  readonly status: string;
  readonly path: string;
  readonly origPath?: string;
}

/**
 * Parses `git status --porcelain -z` NUL-delimited output (`Buffer` or UTF-8 `string`)
 * into structured status entries, handling rename/copy (`R`/`C`) paired paths.
 */
export function parseGitStatusPorcelainZ(raw: Buffer | string): GitStatusEntry[] {
  const text = typeof raw === 'string' ? raw : raw.byteLength === 0 ? '' : raw.toString('utf8');
  if (!text) return [];
  const rawParts = text.split('\0');
  const entries: GitStatusEntry[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const token = rawParts[i]!;
    if (!token) continue;
    if (token.length < 4 || token[2] !== ' ') continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    const x = status[0]!;
    const y = status[1]!;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = rawParts[i + 1] ?? '';
      i += 1;
      entries.push({ status, path: filePath, ...(origPath ? { origPath } : {}) });
    } else {
      entries.push({ status, path: filePath });
    }
  }
  return entries;
}

export const GIT_WORKTREE_LOCK_FILENAME = 'leaf-worktree.lock';
export const DEFAULT_GIT_WORKTREE_LOCK_TIMEOUT_MS = 30_000;
export const DEFAULT_GIT_WORKTREE_LOCK_STALE_MS = 60_000;
export const DEFAULT_GIT_WORKTREE_LOCK_HEARTBEAT_MS = 10_000;

export interface GitWorktreeCommonDirLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  heartbeatMs?: number;
  pollMs?: number;
}

/**
 * Acquires the cross-process `<repoCommonDir>/leaf-worktree.lock` file lock around `fn`.
 */
export async function withGitWorktreeLockOnCommonDir<T>(
  repoCommonDir: string,
  op: string,
  fn: () => Promise<T>,
  options: GitWorktreeCommonDirLockOptions = {},
): Promise<T> {
  const lockPath = path.join(repoCommonDir, GIT_WORKTREE_LOCK_FILENAME);
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(50, options.timeoutMs)
      : DEFAULT_GIT_WORKTREE_LOCK_TIMEOUT_MS;
  const staleMs =
    typeof options.staleMs === 'number' && Number.isFinite(options.staleMs)
      ? Math.max(100, options.staleMs)
      : DEFAULT_GIT_WORKTREE_LOCK_STALE_MS;
  const heartbeatMs =
    typeof options.heartbeatMs === 'number' && Number.isFinite(options.heartbeatMs)
      ? Math.max(25, options.heartbeatMs)
      : Math.max(50, Math.min(Math.floor(staleMs / 3), DEFAULT_GIT_WORKTREE_LOCK_HEARTBEAT_MS));
  return await withFileLock(lockPath, fn, {
    timeoutMs,
    staleMs,
    pollMs: options.pollMs ?? 20,
    mode: 0o660,
    heartbeatMs,
    metadata: { op },
    onTimeout: (resolved, ms) =>
      new Error(`Timed out waiting for git worktree lock "${resolved}" (${op}) after ${ms}ms`),
  });
}
