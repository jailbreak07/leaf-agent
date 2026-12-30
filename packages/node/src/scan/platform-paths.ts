// Cross-platform path and environment helpers for passive local capability discovery.
// Handles Windows case-insensitive env vars, drive-letter normalization, UTF-8 BOM stripping,
// and simulated win32 path construction on POSIX hosts.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isWindowsAppsPath,
  isWindowsExecutableFile,
  lookPath,
  normalizeMacosPathKey,
  readEnvVar,
  readPathEnv,
} from '../../../platform/src/index.ts';

export { isWindowsAppsPath, isWindowsExecutableFile };

export const DEFAULT_WIN32_PATHEXT = '.COM;.EXE;.BAT;.CMD;.PS1';
export { readEnvVar as getEnvVar } from '../../../platform/src/index.ts';

export function ensureWindowsPathextWithPs1(rawPathext: string | undefined): string {
  const trimmed = rawPathext?.trim();
  if (!trimmed) return DEFAULT_WIN32_PATHEXT;
  const parts = trimmed
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (parts.length === 0) return DEFAULT_WIN32_PATHEXT;
  const lower = parts.map((entry) => entry.toLowerCase());
  if (lower.includes('.ps1')) {
    return trimmed;
  }
  // Only append .PS1 fallback when script/batch shims (.CMD/.BAT) are permitted,
  // preserving explicit .EXE-only restrictions in tests or locked-down environments.
  if (!lower.includes('.cmd') && !lower.includes('.bat')) {
    return trimmed;
  }
  return `${parts.join(';')};.PS1`;
}

const WIN_DRIVE_RE = /^[A-Za-z]:(?:[\\/]|$)/;
const WIN_LOWER_DRIVE_RE = /^([a-z]):([\\/]|$)/;

export function isWindowsDriveOrUncPath(p: string): boolean {
  // Treat both slash spellings as UNC when constructing simulated win32 paths.
  // path.posix.join('//server/share', 'tool.exe') would otherwise discard the
  // share root and produce '/server/share/tool.exe'.
  return WIN_DRIVE_RE.test(p) || p.startsWith('\\\\') || p.startsWith('//');
}

export function normalizeWindowsDriveLetter(p: string): string {
  const m = WIN_LOWER_DRIVE_RE.exec(p);
  if (!m) return p;
  return `${m[1]!.toUpperCase()}:${p.slice(2)}`;
}

export function joinPathForHost(base: string, ...segments: string[]): string {
  if (isWindowsDriveOrUncPath(base)) {
    return normalizeWindowsDriveLetter(path.win32.join(base, ...segments));
  }
  return base.startsWith('/') ? path.posix.join(base, ...segments) : path.join(base, ...segments);
}

export function normalizePathKey(p: string, platform: NodeJS.Platform): string {
  if (isWindowsDriveOrUncPath(p)) {
    const norm = path.win32.normalize(p);
    // Preserve root drive like "c:\" while stripping trailing backslash from non-root dirs
    const trimmed = /^[A-Za-z]:\\$/.test(norm) ? norm : norm.replace(/\\+$/, '');
    return trimmed.toLowerCase();
  }
  if (platform === 'darwin') return normalizeMacosPathKey(path.posix.resolve(p));
  const resolved = path.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function watchFilenameKey(name: string, platform: NodeJS.Platform): string {
  if (platform === 'darwin') return normalizeMacosPathKey(name);
  return platform === 'win32' || process.platform === 'win32' ? name.toLowerCase() : name;
}

export function resolveHomeDir(opts: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} = {}): string {
  if (opts.homeDir?.trim()) return opts.homeDir.trim();
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform === 'win32') {
    const userProfile = readEnvVar(env, 'USERPROFILE', 'win32')?.trim();
    if (userProfile) return normalizeWindowsDriveLetter(userProfile);
    const homeDrive = readEnvVar(env, 'HOMEDRIVE', 'win32')?.trim();
    const homePath = readEnvVar(env, 'HOMEPATH', 'win32')?.trim();
    if (homeDrive && homePath) {
      return normalizeWindowsDriveLetter(path.win32.join(homeDrive, homePath));
    }
  } else {
    const posixHome = readEnvVar(env, 'HOME', platform)?.trim();
    if (posixHome) return posixHome;
  }
  return os.homedir();
}

export interface PlatformUserDirs {
  appData: string;
  localAppData: string;
  xdgConfig: string;
  xdgData: string;
}

export function resolvePlatformUserDirs(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): PlatformUserDirs {
  const appDataRaw = readEnvVar(env, 'APPDATA', platform)?.trim();
  const localAppDataRaw = readEnvVar(env, 'LOCALAPPDATA', platform)?.trim();
  const xdgConfigRaw = readEnvVar(env, 'XDG_CONFIG_HOME', platform)?.trim();
  const xdgDataRaw = readEnvVar(env, 'XDG_DATA_HOME', platform)?.trim();

  return {
    appData: appDataRaw ? normalizeWindowsDriveLetter(appDataRaw) : joinPathForHost(homeDir, 'AppData', 'Roaming'),
    localAppData: localAppDataRaw ? normalizeWindowsDriveLetter(localAppDataRaw) : joinPathForHost(homeDir, 'AppData', 'Local'),
    xdgConfig: xdgConfigRaw || joinPathForHost(homeDir, '.config'),
    xdgData: xdgDataRaw || joinPathForHost(homeDir, '.local', 'share'),
  };
}

export function stripUtf8Bom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export function extractCrossPlatformBasename(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return '';
  if (trimmed.includes('\\') || WIN_DRIVE_RE.test(trimmed)) {
    const noTrailing = trimmed.replace(/[\\/]+$/, '');
    return path.win32.basename(noTrailing || trimmed);
  }
  const noTrailing = trimmed.replace(/\/+$/, '');
  return path.posix.basename(noTrailing || trimmed);
}

const MAX_NVM_BIN_DIRS = 16;
const MAX_WINDOWS_CODEX_MSIX_PACKAGES = 8;
const MAX_WINDOWS_CODEX_BUILD_DIRS = 8;
const MAX_MACOS_CLAUDE_DESKTOP_DIRS = 8;
const WINDOWS_CODEX_FAMILY_DIR_RE = /^OpenAI\.(?:Codex|ChatGPT-Desktop)_[A-Za-z0-9]+$/i;
const WINDOWS_CODEX_PACKAGE_DIR_RE =
  /^OpenAI\.(?:Codex|ChatGPT-Desktop)_(\d+(?:\.\d+){1,3})_([A-Za-z0-9-]+)__[A-Za-z0-9]+$/i;

export interface WindowsExecutableFsOps {
  statSync: (filePath: string) => Pick<fs.Stats, 'isFile'>;
  lstatSync: (filePath: string) => Pick<fs.Stats, 'isDirectory'>;
  readdirSync?: (dirPath: string) => string[];
}

function resolveWindowsHostArch(env: NodeJS.ProcessEnv): string {
  const procArch =
    readEnvVar(env, 'PROCESSOR_ARCHITEW6432', 'win32')?.trim() ||
    readEnvVar(env, 'PROCESSOR_ARCHITECTURE', 'win32')?.trim() ||
    '';
  const lower = procArch.toLowerCase();
  if (lower === 'amd64' || lower === 'x86_64') return 'x64';
  if (lower === 'arm64' || lower === 'aarch64') return 'arm64';
  if (lower === 'x86' || lower === 'ia32') return 'x86';
  return process.arch.toLowerCase();
}

function compareWindowsCodexMsixPackages(
  a: { name: string; version: number[]; arch: string; isCodexApp: boolean },
  b: { name: string; version: number[]; arch: string; isCodexApp: boolean },
  hostArch: string,
): number {
  const rankArch = (arch: string): number => {
    const lower = arch.toLowerCase();
    if (lower === hostArch) return 2;
    if (lower === 'neutral') return 1;
    return 0;
  };
  if (a.isCodexApp !== b.isCodexApp) return a.isCodexApp ? -1 : 1;
  const maxLen = Math.max(a.version.length, b.version.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (b.version[i] ?? 0) - (a.version[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return rankArch(b.arch) - rankArch(a.arch) || b.name.localeCompare(a.name);
}

/**
 * Passive, zero-subprocess discovery of bundled Codex CLI directories inside Windows
 * MSIX packages (`OpenAI.Codex_*` / `OpenAI.ChatGPT-Desktop_*`) via:
 * 1. `%LOCALAPPDATA%\Microsoft\WindowsApps\<family>\*.exe` alias symlink targets, and
 * 2. Readable `WindowsApps` package roots under `%ProgramW6432%` / `%ProgramFiles%` / `%LOCALAPPDATA%\Microsoft`.
 */
export function findWindowsCodexMsixBinDirs(
  localAppData: string,
  programFilesRoots: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const discoveredRoots = new Map<string, { name: string; root: string }>();

  const recordPackageRoot = (pkgName: string, pkgRoot: string): void => {
    const trimmedRoot = pkgRoot.trim().replace(/[\\/]+$/, '');
    if (!trimmedRoot || !WINDOWS_CODEX_PACKAGE_DIR_RE.test(pkgName)) return;
    const normalizedRoot = isWindowsDriveOrUncPath(trimmedRoot)
      ? normalizeWindowsDriveLetter(trimmedRoot)
      : trimmedRoot;
    const key = normalizedRoot.toLowerCase();
    if (!discoveredRoots.has(key)) {
      discoveredRoots.set(key, { name: pkgName, root: normalizedRoot });
    }
  };

  // 1. Resolve alias symlinks under %LOCALAPPDATA%\Microsoft\WindowsApps\OpenAI.*
  if (localAppData) {
    const localWindowsApps = joinPathForHost(localAppData, 'Microsoft', 'WindowsApps');
    try {
      const familyEntries = fs.readdirSync(localWindowsApps, { withFileTypes: true });
      for (const family of familyEntries) {
        if (!family.isDirectory() || !WINDOWS_CODEX_FAMILY_DIR_RE.test(family.name)) continue;
        const familyDir = joinPathForHost(localWindowsApps, family.name);
        let aliasFiles: string[];
        try {
          aliasFiles = fs.readdirSync(familyDir);
        } catch {
          continue;
        }
        for (const entryName of aliasFiles) {
          if (!entryName.toLowerCase().endsWith('.exe')) continue;
          let linkTarget: string;
          try {
            linkTarget = fs.readlinkSync(joinPathForHost(familyDir, entryName));
          } catch {
            continue;
          }
          const resolved =
            isWindowsDriveOrUncPath(linkTarget) || isWindowsDriveOrUncPath(familyDir)
              ? normalizeWindowsDriveLetter(path.win32.resolve(familyDir, linkTarget))
              : path.resolve(familyDir, linkTarget);
          const match = /^(.*[\\/]WindowsApps[\\/]([^\\/]+))(?:[\\/]|$)/i.exec(resolved);
          if (match) {
            recordPackageRoot(match[2]!, match[1]!);
          }
        }
      }
    } catch {
      // ignore missing/inaccessible local WindowsApps dir
    }
  }

  // 2. Scan readable WindowsApps package roots directly
  const appsRoots: string[] = [];
  const seenAppsRoots = new Set<string>();
  const addAppsRoot = (candidate: string): void => {
    const trimmed = candidate.trim().replace(/[\\/]+$/, '');
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seenAppsRoots.has(key)) return;
    seenAppsRoots.add(key);
    appsRoots.push(trimmed);
  };
  for (const pf of programFilesRoots) {
    if (pf.trim()) addAppsRoot(joinPathForHost(pf.trim(), 'WindowsApps'));
  }
  if (localAppData) {
    addAppsRoot(joinPathForHost(localAppData, 'Microsoft', 'WindowsApps'));
  }

  for (const appsRoot of appsRoots) {
    try {
      const entries = fs.readdirSync(appsRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !WINDOWS_CODEX_PACKAGE_DIR_RE.test(entry.name)) continue;
        recordPackageRoot(entry.name, joinPathForHost(appsRoot, entry.name));
      }
    } catch {
      // WindowsApps under Program Files is often ACL-restricted; silently ignore
    }
  }

  if (discoveredRoots.size === 0) return [];

  const hostArch = resolveWindowsHostArch(env);
  const parsed = [...discoveredRoots.values()]
    .flatMap(({ name, root }) => {
      const m = WINDOWS_CODEX_PACKAGE_DIR_RE.exec(name);
      if (!m) return [];
      return [
        {
          name,
          root,
          version: m[1]!.split('.').map((part) => Number.parseInt(part, 10) || 0),
          arch: m[2]!,
          isCodexApp: /^OpenAI\.Codex_/i.test(name),
        },
      ];
    })
    .sort((a, b) => compareWindowsCodexMsixPackages(a, b, hostArch))
    .slice(0, MAX_WINDOWS_CODEX_MSIX_PACKAGES);

  const binDirs: string[] = [];
  const seenBinDirs = new Set<string>();
  for (const pkg of parsed) {
    const candidates = [
      joinPathForHost(pkg.root, 'app', 'resources', 'codex-cli', 'bin'),
      joinPathForHost(pkg.root, 'app', 'resources'),
    ];
    for (const dir of candidates) {
      const key = dir.toLowerCase();
      if (seenBinDirs.has(key)) continue;
      try {
        if (fs.statSync(dir).isDirectory()) {
          seenBinDirs.add(key);
          binDirs.push(dir);
        }
      } catch {
        // skip nonexistent subpath
      }
    }
  }
  return binDirs;
}

function parseNumericVersionSegments(raw: string): number[] {
  const cleaned = raw.trim().replace(/^v/i, '');
  const parts = cleaned.split(/[^0-9]+/).filter(Boolean);
  if (parts.length === 0) return [0];
  return parts.slice(0, 6).map((p) => Number.parseInt(p, 10) || 0);
}

function compareVersionSegmentsDesc(a: readonly number[], b: readonly number[]): number {
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Passive discovery of Windows Codex Desktop build-hash CLI subdirectories under:
 * - `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\<build-hash>`
 * - `%LOCALAPPDATA%\OpenAI\Codex\bin\<build-hash>`
 * Sorted newest mtime first (tie-broken lexicographically descending).
 */
export function findWindowsCodexDesktopBinDirs(localAppData: string): string[] {
  const trimmed = localAppData.trim();
  if (!trimmed) return [];
  const roots = [
    joinPathForHost(trimmed, 'Programs', 'OpenAI', 'Codex', 'bin'),
    joinPathForHost(trimmed, 'OpenAI', 'Codex', 'bin'),
  ];
  const discovered: Array<{ dir: string; mtimeMs: number; name: string }> = [];
  const seen = new Set<string>();

  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subDir = joinPathForHost(root, entry.name);
      const key = subDir.toLowerCase();
      if (seen.has(key)) continue;
      let mtimeMs = 0;
      try {
        const st = fs.statSync(subDir);
        if (!st.isDirectory()) continue;
        mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
      } catch {
        continue;
      }
      seen.add(key);
      discovered.push({ dir: subDir, mtimeMs, name: entry.name });
    }
  }

  discovered.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return discovered.slice(0, MAX_WINDOWS_CODEX_BUILD_DIRS).map((item) => item.dir);
}

/**
 * Passive discovery of macOS Claude Desktop versioned bundled Claude Code CLI directories:
 * `~/Library/Application Support/Claude/claude-code/<version>/<build>/claude.app/Contents/MacOS`
 * Sorted newest version/build first.
 */
export function findMacosClaudeDesktopCliDirs(homeDir: string): string[] {
  const trimmed = homeDir.trim();
  if (!trimmed) return [];
  const claudeCodeRoot = joinPathForHost(trimmed, 'Library', 'Application Support', 'Claude', 'claude-code');
  let versionEntries: fs.Dirent[];
  try {
    versionEntries = fs.readdirSync(claudeCodeRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates: Array<{
    versionSegs: number[];
    versionRaw: string;
    buildSegs: number[];
    buildRaw: string;
    binDir: string;
  }> = [];
  const seen = new Set<string>();

  for (const versionEntry of versionEntries) {
    if (!versionEntry.isDirectory()) continue;
    const versionDir = joinPathForHost(claudeCodeRoot, versionEntry.name);
    const versionSegs = parseNumericVersionSegments(versionEntry.name);

    const directMacOsDir = joinPathForHost(versionDir, 'claude.app', 'Contents', 'MacOS');
    try {
      if (fs.statSync(directMacOsDir).isDirectory() && !seen.has(directMacOsDir)) {
        seen.add(directMacOsDir);
        candidates.push({
          versionSegs,
          versionRaw: versionEntry.name,
          buildSegs: [0],
          buildRaw: '',
          binDir: directMacOsDir,
        });
      }
    } catch {
      // check nested <build> subdirs below
    }

    let buildEntries: fs.Dirent[];
    try {
      buildEntries = fs.readdirSync(versionDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const buildEntry of buildEntries) {
      if (!buildEntry.isDirectory() || buildEntry.name.toLowerCase() === 'claude.app') continue;
      const macOsDir = joinPathForHost(versionDir, buildEntry.name, 'claude.app', 'Contents', 'MacOS');
      if (seen.has(macOsDir)) continue;
      try {
        if (!fs.statSync(macOsDir).isDirectory()) continue;
      } catch {
        continue;
      }
      seen.add(macOsDir);
      candidates.push({
        versionSegs,
        versionRaw: versionEntry.name,
        buildSegs: parseNumericVersionSegments(buildEntry.name),
        buildRaw: buildEntry.name,
        binDir: macOsDir,
      });
    }
  }

  candidates.sort(
    (a, b) =>
      compareVersionSegmentsDesc(a.versionSegs, b.versionSegs) ||
      b.versionRaw.localeCompare(a.versionRaw) ||
      compareVersionSegmentsDesc(a.buildSegs, b.buildSegs) ||
      b.buildRaw.localeCompare(a.buildRaw),
  );

  return candidates.slice(0, MAX_MACOS_CLAUDE_DESKTOP_DIRS).map((item) => item.binDir);
}

function normalizePosixRoot(p: string): string {
  const normalized = path.posix.normalize(p);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

export function findNvmBinDirs(
  homeDir: string,
  env?: NodeJS.ProcessEnv,
  platform: Exclude<NodeJS.Platform, 'win32'> = 'linux',
): string[] {
  const roots: string[] = [];
  const seenRoots = new Set<string>();
  const addRoot = (candidate: string): void => {
    const trimmed = candidate.trim();
    if (!trimmed || !path.posix.isAbsolute(trimmed)) return;
    const key = normalizePosixRoot(trimmed);
    if (seenRoots.has(key)) return;
    seenRoots.add(key);
    roots.push(key);
  };

  if (env) {
    const rawNvmDir = readEnvVar(env, 'NVM_DIR', platform)?.trim() || '';
    if (rawNvmDir) addRoot(rawNvmDir);
    const rawXdgConfigHome = readEnvVar(env, 'XDG_CONFIG_HOME', platform)?.trim() || '';
    if (rawXdgConfigHome && path.posix.isAbsolute(rawXdgConfigHome)) {
      addRoot(joinPathForHost(rawXdgConfigHome, 'nvm'));
    }
  }

  const trimmedHome = homeDir.trim();
  if (trimmedHome) {
    addRoot(joinPathForHost(trimmedHome, '.nvm'));
    addRoot(joinPathForHost(trimmedHome, '.config', 'nvm'));
  }

  const results: string[] = [];
  const seenBins = new Set<string>();

  for (const root of roots) {
    if (results.length >= MAX_NVM_BIN_DIRS) break;
    const nvmNodeDir = joinPathForHost(root, 'versions', 'node');
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(nvmNodeDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const parsed: Array<{ major: number; minor: number; patch: number; raw: string; binDir: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const binDir = joinPathForHost(nvmNodeDir, entry.name, 'bin');
      try {
        if (!fs.statSync(binDir).isDirectory()) continue;
      } catch {
        continue;
      }
      const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(entry.name.trim());
      parsed.push({
        major: m ? Number.parseInt(m[1]!, 10) : 0,
        minor: m?.[2] ? Number.parseInt(m[2], 10) : 0,
        patch: m?.[3] ? Number.parseInt(m[3], 10) : 0,
        raw: entry.name,
        binDir,
      });
    }
    parsed.sort(
      (a, b) =>
        b.major - a.major ||
        b.minor - a.minor ||
        b.patch - a.patch ||
        b.raw.localeCompare(a.raw),
    );
    for (const item of parsed) {
      if (results.length >= MAX_NVM_BIN_DIRS) break;
      const key = normalizePosixRoot(item.binDir);
      if (seenBins.has(key)) continue;
      seenBins.add(key);
      results.push(item.binDir);
    }
  }

  return results;
}

const MAX_VERSIONED_NODE_BIN_DIRS = 8;

function findVersionedNodeBinDirs(
  candidateRoots: readonly string[],
  containerSubpath: readonly string[],
  tailSubpath: readonly string[],
  maxDirs: number = MAX_VERSIONED_NODE_BIN_DIRS,
): string[] {
  const roots: string[] = [];
  const seenRoots = new Set<string>();
  for (const candidate of candidateRoots) {
    const trimmed = candidate.trim();
    if (!trimmed || !path.posix.isAbsolute(trimmed)) continue;
    const key = normalizePosixRoot(trimmed);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    roots.push(key);
  }

  const results: string[] = [];
  const seenBins = new Set<string>();

  for (const root of roots) {
    if (results.length >= maxDirs) break;
    const containerDir = joinPathForHost(root, ...containerSubpath);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(containerDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const parsed: Array<{ major: number; minor: number; patch: number; raw: string; binDir: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const binDir = joinPathForHost(containerDir, entry.name, ...tailSubpath);
      try {
        if (!fs.statSync(binDir).isDirectory()) continue;
      } catch {
        continue;
      }
      const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(entry.name.trim());
      parsed.push({
        major: m ? Number.parseInt(m[1]!, 10) : 0,
        minor: m?.[2] ? Number.parseInt(m[2], 10) : 0,
        patch: m?.[3] ? Number.parseInt(m[3], 10) : 0,
        raw: entry.name,
        binDir,
      });
    }
    parsed.sort(
      (a, b) =>
        b.major - a.major ||
        b.minor - a.minor ||
        b.patch - a.patch ||
        b.raw.localeCompare(a.raw),
    );
    for (const item of parsed) {
      if (results.length >= maxDirs) break;
      const key = normalizePosixRoot(item.binDir);
      if (seenBins.has(key)) continue;
      seenBins.add(key);
      results.push(item.binDir);
    }
  }

  return results;
}

export function findFnmVersionedBinDirs(
  homeDir: string,
  env?: NodeJS.ProcessEnv,
  platform: Exclude<NodeJS.Platform, 'win32'> = 'linux',
): string[] {
  const roots: string[] = [];
  if (env) {
    const rawFnmDir = readEnvVar(env, 'FNM_DIR', platform)?.trim() || '';
    if (rawFnmDir) roots.push(rawFnmDir);
    const rawXdgDataHome = readEnvVar(env, 'XDG_DATA_HOME', platform)?.trim() || '';
    if (rawXdgDataHome && path.posix.isAbsolute(rawXdgDataHome)) {
      roots.push(joinPathForHost(rawXdgDataHome, 'fnm'));
    }
  }
  const trimmedHome = homeDir.trim();
  if (trimmedHome) {
    roots.push(joinPathForHost(trimmedHome, '.fnm'));
    roots.push(joinPathForHost(trimmedHome, '.local', 'share', 'fnm'));
    if (platform === 'darwin') {
      roots.push(joinPathForHost(trimmedHome, 'Library', 'Application Support', 'fnm'));
    }
  }
  return findVersionedNodeBinDirs(roots, ['node-versions'], ['installation', 'bin']);
}

export function findMiseNodeBinDirs(
  homeDir: string,
  env?: NodeJS.ProcessEnv,
  platform: Exclude<NodeJS.Platform, 'win32'> = 'linux',
): string[] {
  const roots: string[] = [];
  if (env) {
    const rawMiseDataDir = readEnvVar(env, 'MISE_DATA_DIR', platform)?.trim() || '';
    if (rawMiseDataDir) roots.push(rawMiseDataDir);
    const rawXdgDataHome = readEnvVar(env, 'XDG_DATA_HOME', platform)?.trim() || '';
    if (rawXdgDataHome && path.posix.isAbsolute(rawXdgDataHome)) {
      roots.push(joinPathForHost(rawXdgDataHome, 'mise'));
    }
  }
  const trimmedHome = homeDir.trim();
  if (trimmedHome) {
    roots.push(joinPathForHost(trimmedHome, '.local', 'share', 'mise'));
  }
  return findVersionedNodeBinDirs(roots, ['installs', 'node'], ['bin']);
}

export function findAsdfNodeBinDirs(
  homeDir: string,
  env?: NodeJS.ProcessEnv,
  platform: Exclude<NodeJS.Platform, 'win32'> = 'linux',
): string[] {
  const roots: string[] = [];
  if (env) {
    const rawAsdfDataDir = readEnvVar(env, 'ASDF_DATA_DIR', platform)?.trim() || '';
    if (rawAsdfDataDir) roots.push(rawAsdfDataDir);
    const rawAsdfDir = readEnvVar(env, 'ASDF_DIR', platform)?.trim() || '';
    if (rawAsdfDir) roots.push(rawAsdfDir);
  }
  const trimmedHome = homeDir.trim();
  if (trimmedHome) {
    roots.push(joinPathForHost(trimmedHome, '.asdf'));
  }
  return findVersionedNodeBinDirs(roots, ['installs', 'nodejs'], ['bin']);
}

function findWindowsVersionedDirs(
  candidateRoots: readonly string[],
  containerSubpath: readonly string[],
  tailVariants: readonly (readonly string[])[],
  maxDirs: number = MAX_VERSIONED_NODE_BIN_DIRS,
): string[] {
  const roots: string[] = [];
  const seenRoots = new Set<string>();
  for (const candidate of candidateRoots) {
    const trimmed = candidate.trim();
    if (!trimmed || (!isWindowsDriveOrUncPath(trimmed) && !path.posix.isAbsolute(trimmed))) continue;
    const key = normalizePathKey(trimmed, 'win32');
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    roots.push(trimmed);
  }

  const results: string[] = [];
  const seenBins = new Set<string>();
  for (const root of roots) {
    if (results.length >= maxDirs) break;
    const containerDir = joinPathForHost(root, ...containerSubpath);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(containerDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const parsed: Array<{ major: number; minor: number; patch: number; raw: string; dirs: string[] }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const matchedDirs: string[] = [];
      for (const tail of tailVariants) {
        const candDir =
          tail.length > 0
            ? joinPathForHost(containerDir, entry.name, ...tail)
            : joinPathForHost(containerDir, entry.name);
        try {
          if (fs.statSync(candDir).isDirectory()) {
            matchedDirs.push(candDir);
          }
        } catch {
          // ignore missing variant
        }
      }
      if (matchedDirs.length === 0) continue;
      const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(entry.name.trim());
      parsed.push({
        major: m ? Number.parseInt(m[1]!, 10) : 0,
        minor: m?.[2] ? Number.parseInt(m[2], 10) : 0,
        patch: m?.[3] ? Number.parseInt(m[3], 10) : 0,
        raw: entry.name,
        dirs: matchedDirs,
      });
    }
    parsed.sort(
      (a, b) =>
        b.major - a.major ||
        b.minor - a.minor ||
        b.patch - a.patch ||
        b.raw.localeCompare(a.raw),
    );
    for (const item of parsed) {
      for (const binDir of item.dirs) {
        if (results.length >= maxDirs) break;
        const key = normalizePathKey(binDir, 'win32');
        if (seenBins.has(key)) continue;
        seenBins.add(key);
        results.push(binDir);
      }
      if (results.length >= maxDirs) break;
    }
  }
  return results;
}

export function findWindowsFnmVersionedBinDirs(candidateRoots: readonly string[]): string[] {
  // Windows fnm places node.exe and npm shims directly inside `<root>\node-versions\<ver>\installation`.
  return findWindowsVersionedDirs(candidateRoots, ['node-versions'], [['installation']]);
}

export function findWindowsMiseNodeBinDirs(candidateRoots: readonly string[]): string[] {
  // Windows mise extracts Node zips directly to `<root>\installs\node\<ver>` (or `<ver>\bin`).
  return findWindowsVersionedDirs(candidateRoots, ['installs', 'node'], [['bin'], []]);
}

/**
 * Canonical Windows standard CLI & runtime install directories.
 * Single source of truth shared by passive capability scanning (`resolvePlatformScanEnv`),
 * inline runtime PATH enrichment (`buildEnrichedLocalInlinePath`), and Tauri Rust sidecar
 * PATH enrichment (`windows_standard_cli_dirs` in `apps/desktop/src-tauri/src/sidecar.rs`).
 */
export function resolveWindowsStandardCliDirs(
  env: NodeJS.ProcessEnv,
  homeDir?: string,
): string[] {
  const userProfile = homeDir?.trim() || readEnvVar(env, 'USERPROFILE', 'win32')?.trim() || '';
  const appData =
    readEnvVar(env, 'APPDATA', 'win32')?.trim() ||
    (userProfile ? joinPathForHost(userProfile, 'AppData', 'Roaming') : '');
  const localAppData =
    readEnvVar(env, 'LOCALAPPDATA', 'win32')?.trim() ||
    (userProfile ? joinPathForHost(userProfile, 'AppData', 'Local') : '');
  const programFiles = readEnvVar(env, 'ProgramFiles', 'win32')?.trim() || '';
  const programFilesW6432 = readEnvVar(env, 'ProgramW6432', 'win32')?.trim() || '';
  const programFilesX86 = readEnvVar(env, 'ProgramFiles(x86)', 'win32')?.trim() || '';
  const programData = readEnvVar(env, 'ProgramData', 'win32')?.trim() || 'C:\\ProgramData';
  const codexInstallDir = readEnvVar(env, 'CODEX_INSTALL_DIR', 'win32')?.trim() || '';
  const kimiInstallDir = readEnvVar(env, 'KIMI_INSTALL_DIR', 'win32')?.trim() || '';
  const piAgentDir =
    readEnvVar(env, 'OAR_PI_AGENT_DIR', 'win32')?.trim() ||
    readEnvVar(env, 'PI_CODING_AGENT_DIR', 'win32')?.trim() ||
    (userProfile ? joinPathForHost(userProfile, '.pi', 'agent') : '');
  const nvmSymlink = readEnvVar(env, 'NVM_SYMLINK', 'win32')?.trim() || '';
  const fnmDir = readEnvVar(env, 'FNM_DIR', 'win32')?.trim() || '';
  const voltaHome = readEnvVar(env, 'VOLTA_HOME', 'win32')?.trim() || '';
  const pnpmHome = readEnvVar(env, 'PNPM_HOME', 'win32')?.trim() || '';
  const bunInstall = readEnvVar(env, 'BUN_INSTALL', 'win32')?.trim() || '';
  const miseDataDir = readEnvVar(env, 'MISE_DATA_DIR', 'win32')?.trim() || '';
  const scoop = readEnvVar(env, 'SCOOP', 'win32')?.trim() || '';
  const scoopGlobal = readEnvVar(env, 'SCOOP_GLOBAL', 'win32')?.trim() || '';

  return [
    appData ? joinPathForHost(appData, 'npm') : '',
    appData ? joinPathForHost(appData, 'pnpm') : '',
    // Windows fnm default alias stores node.exe/shims directly with no `bin` subdirectory
    appData ? joinPathForHost(appData, 'fnm', 'aliases', 'default') : '',
    localAppData ? joinPathForHost(localAppData, 'agy', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'devin', 'cli', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'claude') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'codex') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'OpenAI', 'Codex', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'agy') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'Antigravity') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'Antigravity', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'Antigravity', 'resources', 'app', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'nodejs') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'Git', 'cmd') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'Ollama') : '',
    localAppData ? joinPathForHost(localAppData, 'Microsoft', 'WinGet', 'Links') : '',
    localAppData ? joinPathForHost(localAppData, 'Microsoft', 'WindowsApps') : '',
    localAppData ? joinPathForHost(localAppData, 'pnpm') : '',
    localAppData ? joinPathForHost(localAppData, 'Yarn', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'Volta', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'fnm', 'aliases', 'default') : '',
    localAppData ? joinPathForHost(localAppData, 'mise', 'shims') : '',
    programFiles ? joinPathForHost(programFiles, 'Ollama') : '',
    programFiles ? joinPathForHost(programFiles, 'nodejs') : '',
    programFiles ? joinPathForHost(programFiles, 'Git', 'cmd') : '',
    programFiles ? joinPathForHost(programFiles, 'Antigravity', 'bin') : '',
    programFiles ? joinPathForHost(programFiles, 'Antigravity', 'resources', 'app', 'bin') : '',
    programFilesW6432 && programFilesW6432.toLowerCase() !== programFiles.toLowerCase()
      ? joinPathForHost(programFilesW6432, 'Git', 'cmd')
      : '',
    programFilesX86 ? joinPathForHost(programFilesX86, 'Ollama') : '',
    programFilesX86 ? joinPathForHost(programFilesX86, 'Git', 'cmd') : '',
    programFilesX86 ? joinPathForHost(programFilesX86, 'Antigravity', 'bin') : '',
    programFilesX86 ? joinPathForHost(programFilesX86, 'Antigravity', 'resources', 'app', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.local', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.gemini', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.claude', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.claude', 'local') : '',
    userProfile ? joinPathForHost(userProfile, '.opencode', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.kimi-code', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.antigravity', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.antigravity', 'antigravity', 'bin') : '',
    ...(piAgentDir
      ? [
          joinPathForHost(piAgentDir, 'install'),
          joinPathForHost(piAgentDir, 'install', 'bin'),
        ]
      : []),
    ...(kimiInstallDir ? [joinPathForHost(kimiInstallDir, 'bin'), kimiInstallDir] : []),
    userProfile ? joinPathForHost(userProfile, '.volta', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.fnm', 'aliases', 'default') : '',
    userProfile ? joinPathForHost(userProfile, '.bun', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.cargo', 'bin') : '',
    scoop ? joinPathForHost(scoop, 'shims') : '',
    userProfile ? joinPathForHost(userProfile, 'scoop', 'shims') : '',
    codexInstallDir,
    nvmSymlink,
    'C:\\nvm4w\\nodejs',
    joinPathForHost(programData, 'chocolatey', 'bin'),
    scoopGlobal ? joinPathForHost(scoopGlobal, 'shims') : '',
    joinPathForHost(programData, 'scoop', 'shims'),
    voltaHome ? joinPathForHost(voltaHome, 'bin') : '',
    pnpmHome,
    bunInstall ? joinPathForHost(bunInstall, 'bin') : '',
    miseDataDir ? joinPathForHost(miseDataDir, 'shims') : '',
    ...(fnmDir ? [joinPathForHost(fnmDir, 'aliases', 'default')] : []),
    ...findWindowsFnmVersionedBinDirs([
      fnmDir,
      appData ? joinPathForHost(appData, 'fnm') : '',
      localAppData ? joinPathForHost(localAppData, 'fnm') : '',
      userProfile ? joinPathForHost(userProfile, '.fnm') : '',
    ]),
    ...findWindowsMiseNodeBinDirs([
      miseDataDir,
      localAppData ? joinPathForHost(localAppData, 'mise') : '',
    ]),
    ...(localAppData ? findWindowsCodexDesktopBinDirs(localAppData) : []),
    ...findWindowsCodexMsixBinDirs(
      localAppData,
      [programFilesW6432, programFiles].filter(Boolean),
      env,
    ),
  ].filter(Boolean);
}

export function shouldScanSystemDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const skip = readEnvVar(env, 'LEAF_SCAN_SKIP_SYSTEM_DIRS', platform)?.trim();
  return !/^(?:1|true|yes|on)$/i.test(skip ?? '');
}

export interface ResolvePlatformScanEnvOptions {
  /**
   * Include OS-level system CLI directories (`/opt/homebrew/bin`, `/usr/local/bin`,
   * `/Applications/Antigravity.app/Contents/Resources/app/bin`).
   * Defaults to true unless LEAF_SCAN_SKIP_SYSTEM_DIRS is set to 1, true, yes or on.
   */
  includeSystemDirs?: boolean;
  /** Inline runtime and Node bins follow the inherited PATH, before standard fallbacks. */
  runtimeDirs?: readonly string[];
}

/**
 * Canonical POSIX (macOS / Linux) standard CLI & runtime install directories.
 * Single source of truth shared by passive capability scanning (`resolvePlatformScanEnv`),
 * inline runtime PATH enrichment (`buildEnrichedLocalInlinePath`), and Tauri Rust sidecar
 * PATH enrichment (`posix_standard_cli_dirs` in `apps/desktop/src-tauri/src/sidecar.rs`).
 */
export function resolvePosixStandardCliDirs(
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
  platform: Exclude<NodeJS.Platform, 'win32'>,
  opts: ResolvePlatformScanEnvOptions = {},
): string[] {
  const posixHome = homeDir?.trim() || readEnvVar(env, 'HOME', platform)?.trim() || '';
  const codexInstallDir = readEnvVar(env, 'CODEX_INSTALL_DIR', platform)?.trim() || '';
  const kimiInstallDir = readEnvVar(env, 'KIMI_INSTALL_DIR', platform)?.trim() || '';
  const piAgentDir =
    readEnvVar(env, 'OAR_PI_AGENT_DIR', platform)?.trim() ||
    readEnvVar(env, 'PI_CODING_AGENT_DIR', platform)?.trim() ||
    (posixHome ? joinPathForHost(posixHome, '.pi', 'agent') : '');
  const rawFnmDir = readEnvVar(env, 'FNM_DIR', platform)?.trim() || '';
  const fnmDir = rawFnmDir && path.posix.isAbsolute(rawFnmDir) ? rawFnmDir : '';
  const rawXdgDataHome = readEnvVar(env, 'XDG_DATA_HOME', platform)?.trim() || '';
  const xdgDataHome = rawXdgDataHome && path.posix.isAbsolute(rawXdgDataHome) ? rawXdgDataHome : '';
  const readAbsolutePosixEnvDir = (key: string): string => {
    const val = readEnvVar(env, key, platform)?.trim() || '';
    return val && path.posix.isAbsolute(val) ? val : '';
  };
  const miseDataDir = readAbsolutePosixEnvDir('MISE_DATA_DIR');
  const asdfDataDir = readAbsolutePosixEnvDir('ASDF_DATA_DIR');
  const asdfDir = readAbsolutePosixEnvDir('ASDF_DIR');
  const voltaHome = readAbsolutePosixEnvDir('VOLTA_HOME');
  const pnpmHome = readAbsolutePosixEnvDir('PNPM_HOME');
  const bunInstall = readAbsolutePosixEnvDir('BUN_INSTALL');
  const homebrewPrefix = readAbsolutePosixEnvDir('HOMEBREW_PREFIX');
  const dirs: string[] = [];

  if (posixHome) {
    dirs.push(
      joinPathForHost(posixHome, '.local', 'bin'),
      joinPathForHost(posixHome, '.gemini', 'bin'),
      joinPathForHost(posixHome, '.gemini', 'antigravity-cli', 'bin'),
      joinPathForHost(posixHome, '.npm-global', 'bin'),
      joinPathForHost(posixHome, '.claude', 'bin'),
      joinPathForHost(posixHome, '.claude', 'local'),
      joinPathForHost(posixHome, '.opencode', 'bin'),
      joinPathForHost(posixHome, '.kimi-code', 'bin'),
      joinPathForHost(posixHome, '.antigravity', 'bin'),
      joinPathForHost(posixHome, '.antigravity', 'antigravity', 'bin'),
      ...(piAgentDir
        ? [joinPathForHost(piAgentDir, 'install'), joinPathForHost(piAgentDir, 'install', 'bin')]
        : []),
      ...(platform === 'darwin'
        ? [
            joinPathForHost(posixHome, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin'),
            joinPathForHost(posixHome, 'Library', 'pnpm'),
          ]
        : []),
      joinPathForHost(posixHome, '.local', 'share', 'pnpm'),
      joinPathForHost(posixHome, '.volta', 'bin'),
      joinPathForHost(posixHome, '.asdf', 'shims'),
      joinPathForHost(posixHome, '.local', 'share', 'mise', 'shims'),
      joinPathForHost(posixHome, '.fnm', 'current', 'bin'),
      joinPathForHost(posixHome, '.fnm', 'aliases', 'default', 'bin'),
      joinPathForHost(posixHome, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
      ...(platform === 'darwin'
        ? [joinPathForHost(posixHome, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin')]
        : []),
      joinPathForHost(posixHome, '.bun', 'bin'),
      joinPathForHost(posixHome, '.cargo', 'bin'),
      joinPathForHost(posixHome, 'go', 'bin'),
      joinPathForHost(posixHome, '.yarn', 'bin'),
      joinPathForHost(posixHome, '.config', 'yarn', 'global', 'node_modules', '.bin'),
      joinPathForHost(posixHome, '.nix-profile', 'bin'),
      joinPathForHost(posixHome, 'bin'),
    );
  }
  dirs.push(
    ...findNvmBinDirs(posixHome, env, platform),
    ...findFnmVersionedBinDirs(posixHome, env, platform),
    ...findMiseNodeBinDirs(posixHome, env, platform),
    ...findAsdfNodeBinDirs(posixHome, env, platform),
  );
  if (miseDataDir) {
    dirs.push(joinPathForHost(miseDataDir, 'shims'));
  }
  if (asdfDataDir) {
    dirs.push(joinPathForHost(asdfDataDir, 'shims'));
  }
  if (asdfDir) {
    dirs.push(joinPathForHost(asdfDir, 'shims'));
  }
  if (voltaHome) {
    dirs.push(joinPathForHost(voltaHome, 'bin'));
  }
  if (pnpmHome) {
    dirs.push(pnpmHome);
  }
  if (bunInstall) {
    dirs.push(joinPathForHost(bunInstall, 'bin'));
  }
  if (homebrewPrefix) {
    dirs.push(joinPathForHost(homebrewPrefix, 'bin'), joinPathForHost(homebrewPrefix, 'sbin'));
  }
  if (fnmDir) {
    dirs.push(joinPathForHost(fnmDir, 'aliases', 'default', 'bin'));
  }
  if (xdgDataHome) {
    const xdgFnmDir = joinPathForHost(xdgDataHome, 'fnm', 'aliases', 'default', 'bin');
    if (!dirs.includes(xdgFnmDir)) {
      dirs.push(xdgFnmDir);
    }
  }
  if (codexInstallDir) {
    dirs.push(codexInstallDir);
  }
  if (kimiInstallDir) {
    dirs.push(joinPathForHost(kimiInstallDir, 'bin'), kimiInstallDir);
  }
  if (!posixHome && piAgentDir) {
    dirs.push(joinPathForHost(piAgentDir, 'install'), joinPathForHost(piAgentDir, 'install', 'bin'));
  }

  const includeSystemDirs = opts.includeSystemDirs ?? shouldScanSystemDirs(env, platform);
  if (includeSystemDirs) {
    if (platform === 'darwin') {
      dirs.push(
        '/opt/homebrew/opt/node@24/bin',
        '/opt/homebrew/opt/node@22/bin',
        '/opt/homebrew/opt/node@20/bin',
        '/usr/local/opt/node@24/bin',
        '/usr/local/opt/node@22/bin',
        '/usr/local/opt/node@20/bin',
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        '/opt/local/bin',
        '/nix/var/nix/profiles/default/bin',
        '/Applications/Antigravity.app/Contents/Resources/app/bin',
      );
    } else {
      dirs.push(
        '/usr/local/bin',
        '/snap/bin',
        '/home/linuxbrew/.linuxbrew/bin',
        '/nix/var/nix/profiles/default/bin',
      );
    }
  }

  // Bundled macOS desktop-app Codex & Claude Desktop CLI fallbacks placed after standalone/system
  // CLI dirs so standalone user/Homebrew/MacPorts/Nix installs always take precedence.
  if (platform === 'darwin') {
    if (posixHome) {
      dirs.push(
        joinPathForHost(posixHome, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex-cli', 'bin'),
        joinPathForHost(posixHome, 'Applications', 'Codex.app', 'Contents', 'Resources'),
        joinPathForHost(posixHome, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin'),
        joinPathForHost(posixHome, 'Applications', 'ChatGPT.app', 'Contents', 'Resources'),
        ...findMacosClaudeDesktopCliDirs(posixHome),
      );
    }
    if (includeSystemDirs) {
      dirs.push(
        '/Applications/Codex.app/Contents/Resources/codex-cli/bin',
        '/Applications/Codex.app/Contents/Resources',
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin',
        '/Applications/ChatGPT.app/Contents/Resources',
      );
    }
  }
  return dirs;
}

/**
 * Augments `env` with canonical per-user (and OS-standard) CLI install directories so GUI-launched
 * desktop shells and terminal CLI sessions discover identical local runtimes without mutating the
 * caller's environment object.
 *
 * - Windows (`win32`): appends canonical directories from `resolveWindowsStandardCliDirs`
 *   (including OAR-verified `%LOCALAPPDATA%\agy\bin`, `%LOCALAPPDATA%\devin\cli\bin`, `APPDATA\npm`,
 *   `Programs\*`, `WinGet\Links`, `pnpm`, `scoop\shims`, `.bun\bin`, `.cargo\bin`, `.volta\bin`,
 *   `CODEX_INSTALL_DIR`, `NVM_SYMLINK`) and ensures canonical `PATHEXT`.
 * - macOS (`darwin`) / Linux (`linux`): appends canonical directories from
 *   `resolvePosixStandardCliDirs` (including user-scoped home bin directories, up to 16 semver-sorted
 *   NVM node bin dirs, `CODEX_INSTALL_DIR`, and OS-standard Homebrew / `/usr/local/bin` /
 *   `Antigravity.app` directories regardless of minimal GUI `PATH`).
 */
export function resolvePlatformScanEnv(
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
  opts: ResolvePlatformScanEnvOptions = {},
): NodeJS.ProcessEnv {
  if (platform === 'win32') {
    const extraDirs = [...(opts.runtimeDirs ?? []), ...resolveWindowsStandardCliDirs(env, homeDir)];

    const existingPath = readPathEnv(env, 'win32');
    const existingEntries = existingPath
      .split(';')
      .map((entry) => entry.trim())
      .filter(Boolean);

    const seen = new Set<string>();
    const merged: string[] = [];
    for (const dir of [...existingEntries, ...extraDirs]) {
      const key = dir.replace(/[\\/]+$/, '').toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(dir);
    }

    const pathext = ensureWindowsPathextWithPs1(readEnvVar(env, 'PATHEXT', 'win32'));
    const cleanedEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(env)) {
      if (/^path$/i.test(k) || /^pathext$/i.test(k)) continue;
      cleanedEnv[k] = v;
    }
    return {
      ...cleanedEnv,
      PATH: merged.join(';'),
      PATHEXT: pathext,
    };
  }

  const existingPath = readEnvVar(env, 'PATH', platform) ?? '';
  const existingEntries = existingPath
    .split(':')
    .map((entry) => entry.trim())
    .filter(Boolean);

  const extraDirs = [...(opts.runtimeDirs ?? []), ...resolvePosixStandardCliDirs(env, homeDir, platform, opts)];
  if (extraDirs.length === 0) return env;

  const seen = new Set<string>();
  const merged: string[] = [];
  for (const dir of [...existingEntries, ...extraDirs]) {
    const key = dir.replace(/\/+$/, '') || '/';
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(dir);
  }

  return {
    ...env,
    PATH: merged.join(':'),
  };
}

/**
 * Validates and normalizes an explicit loopback-only base URL (`127.0.0.1`, `localhost`, `::1`).
 * Rejects any non-loopback host, embedded credentials, query/hash, or non-http(s) scheme fail-closed.
 */
export function parseStrictLoopbackBaseUrl(rawHost: string | undefined): string | null {
  const trimmed = rawHost?.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
      return `${parsed.protocol}//${parsed.host}`;
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveLoopbackBaseUrl(rawHost: string | undefined, fallback: string): string {
  return parseStrictLoopbackBaseUrl(rawHost) ?? fallback;
}

/**
 * Cross-platform passive binary lookup on `PATH` with Windows case-insensitive `PATHEXT`
 * precedence and WindowsApps reparse point (App Execution Alias) support, zero subprocesses.
 */
export function lookupBinaryOnPath(
  binaryName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  fsOps?: WindowsExecutableFsOps,
): string | null {
  if (platform !== 'win32') {
    const resolved = lookPath(binaryName, { env, platform });
    if (!resolved) return null;
    // Preserve clean POSIX PATH symlink (e.g. `~/.nvm/.../bin/claude`) when npm packages
    // such as `@anthropic-ai/claude-code` symlink a POSIX bin entry to a `.exe` target.
    if (/\.exe$/i.test(resolved) && !/\.exe$/i.test(binaryName) && !binaryName.includes('/')) {
      const pathRaw = readEnvVar(env, 'PATH', platform) ?? '';
      for (const rawDir of pathRaw.split(':')) {
        const dir = rawDir.trim();
        if (!dir) continue;
        const candidate = path.posix.join(dir, binaryName);
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
          if ((fs.realpathSync.native ?? fs.realpathSync)(candidate) === resolved) {
            return candidate;
          }
        } catch {
          // try next PATH dir
        }
      }
    }
    return resolved;
  }

  const trimmed = binaryName.trim();
  if (!trimmed) return null;
  const effectivePathext = ensureWindowsPathextWithPs1(readEnvVar(env, 'PATHEXT', 'win32'));
  const exts = effectivePathext
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith('.'));

  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  const existingExt = path.win32.extname(trimmed).toLowerCase();
  const candidateExts = existingExt ? [''] : exts;
  const winFs: WindowsExecutableFsOps = fsOps ?? fs;
  const readDirFn = fsOps ? fsOps.readdirSync : (dirPath: string) => fs.readdirSync(dirPath);

  const readDirLowerMap = (dirPath: string): Map<string, string[]> | null => {
    if (!readDirFn) return null;
    try {
      const entries = readDirFn(dirPath);
      const map = new Map<string, string[]>();
      for (const name of entries) {
        const lower = name.toLowerCase();
        const existing = map.get(lower);
        if (existing) existing.push(name);
        else map.set(lower, [name]);
      }
      return map;
    } catch {
      return null;
    }
  };

  // Resolve matched filenames against directory entries when accessible so case-insensitive
  // filesystems (APFS, NTFS) and case-sensitive filesystems (ext4) both return exact on-disk
  // entry casing while preserving PATHEXT precedence.
  const resolveCandidateInDir = (
    directName: string,
    lowerMap: Map<string, string[]> | null,
    buildPath: (entryName: string) => string,
  ): string | null => {
    if (lowerMap) {
      const matches = lowerMap.get(directName.toLowerCase());
      if (!matches || matches.length === 0) return null;
      const ordered =
        matches.length > 1 && matches.includes(directName)
          ? [directName, ...matches.filter((m) => m !== directName)]
          : matches;
      for (const entryName of ordered) {
        const full = buildPath(entryName);
        if (path.win32.extname(full) && isWindowsExecutableFile(full, winFs)) {
          return normalizeWindowsDriveLetter(full);
        }
      }
      return null;
    }
    const directFull = buildPath(directName);
    if (path.win32.extname(directFull) && isWindowsExecutableFile(directFull, winFs)) {
      return normalizeWindowsDriveLetter(directFull);
    }
    return null;
  };

  if (hasSeparator) {
    const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    const prefix = trimmed.slice(0, lastSep + 1);
    const rawParent = trimmed.slice(0, lastSep);
    const parentDir =
      lastSep === 0
        ? trimmed.slice(0, 1)
        : rawParent.endsWith(':')
          ? `${rawParent}\\`
          : rawParent;
    const baseName = trimmed.slice(lastSep + 1);
    if (!baseName) return null;
    const lowerMap = readDirLowerMap(parentDir);
    for (const ext of candidateExts) {
      const resolved = resolveCandidateInDir(`${baseName}${ext}`, lowerMap, (entryName) => `${prefix}${entryName}`);
      if (resolved) return resolved;
    }
    return null;
  }

  const pathRaw = readPathEnv(env, 'win32');

  for (const rawDir of pathRaw.split(';')) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;

    const lowerMap = readDirLowerMap(dir);

    for (const ext of candidateExts) {
      const resolved = resolveCandidateInDir(`${trimmed}${ext}`, lowerMap, (entryName) => joinPathForHost(dir, entryName));
      if (resolved) return resolved;
    }
  }
  return null;
}

/**
 * Passive lookup for the `ollama` binary (`ollama.exe` / `ollama.cmd` on Windows, `ollama` on
 * macOS/Linux) across the platform-augmented PATH with zero subprocess execution.
 */
export function discoverOllamaCliBinary(
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
  platform: NodeJS.Platform,
): string | null {
  const effectiveEnv = resolvePlatformScanEnv(env, homeDir, platform);
  return lookupBinaryOnPath('ollama', effectiveEnv, platform);
}

/**
 * Passively reads and parses a bounded UTF-8 JSON object file (returns `null` on missing,
 * non-regular, oversized, invalid JSON, or non-object payload).
 */
export function readJsonCapped(filePath: string, maxBytes: number): Record<string, unknown> | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    const parsed = JSON.parse(stripUtf8Bom(fs.readFileSync(filePath, 'utf8')));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
