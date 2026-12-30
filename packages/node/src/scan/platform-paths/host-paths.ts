// Cross-platform host path, environment, home/user-dir, loopback URL, and bounded JSON helpers.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeMacosPathKey,
  readEnvVar,
} from '../../../../platform/src/index.ts';

export const DEFAULT_WIN32_PATHEXT = '.COM;.EXE;.BAT;.CMD;.PS1';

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
