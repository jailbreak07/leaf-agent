// Atomic executable-fingerprint disk cache (`realPath|size|mtimeMs|ino`) for local CLI version & model probes.
// Persists across desktop restarts, invalidates immediately when the binary changes on disk,
// degrades dynamic shims/launchers (volta-shim, mise, aqua-proxy, .cmd/.shim/#! scripts) to a short TTL,
// and strictly refuses to write any secret-like material.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  findSecretViolation,
  readRegularFileStrictSync,
  resolveDefaultLocalDataDir,
  writeAtomicPrivateFileSync,
} from '../../../platform/src/index.ts';
import {
  getEnvVar,
  isWindowsDriveOrUncPath,
  joinPathForHost,
  normalizeWindowsDriveLetter,
  stripUtf8Bom,
} from './platform-paths.ts';

// Older entries did not record which CLI profile was verified.
export const CLI_PROBE_CACHE_SCHEMA_VERSION = 3 as const;
export const CLI_PROBE_CACHE_FILENAME = 'cli-probe-cache.json';
export const DEFAULT_NATIVE_BINARY_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_DYNAMIC_LAUNCHER_CACHE_TTL_MS = 5 * 60 * 1_000;
/**
 * Maximum age for trusting a cached `authState: 'authenticated'` without live re-verification.
 * Model catalogs can safely live for 24h tied to the binary fingerprint, but OAuth tokens or
 * external terminal logouts do not modify the CLI binary and must not falsely show `ready` for 24h.
 */
export const DEFAULT_CLI_AUTH_CACHE_TTL_MS = 5 * 60 * 1_000;
const MAX_CACHE_FILE_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 64;

export function isCliProbeAuthCacheFresh(
  entry: Pick<CliProbeCacheEntry, 'cachedAt'> | null | undefined,
  nowMs: number = Date.now(),
  maxAgeMs: number = DEFAULT_CLI_AUTH_CACHE_TTL_MS,
): boolean {
  if (!entry || typeof entry.cachedAt !== 'number' || !Number.isFinite(entry.cachedAt)) {
    return false;
  }
  const effectiveMaxAge = Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : 0;
  return nowMs >= entry.cachedAt && nowMs - entry.cachedAt <= effectiveMaxAge;
}

const DYNAMIC_LAUNCHER_NAME_RE =
  /(?:^|[\\/._-])(?:volta-shim|mise|aqua-proxy|asdf|fnm|nodenv|corepack)(?:$|[\\/._-])/i;
const WINDOWS_SHIM_EXT_RE = /\.(?:cmd|bat|ps1|shim|bunx)$/i;

export interface BinaryFingerprint {
  readonly realPath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
  /** Canonical fingerprint key: `${realPath}|${size}|${mtimeMs}|${ino}`. */
  readonly key: string;
  /** True for dynamic forwarding shims / shebang scripts whose underlying CLI may change independently. */
  readonly isDynamicLauncher: boolean;
}

export interface CliProbeCacheEntry<T = unknown> {
  readonly cliId: string;
  readonly cwd: string;
  readonly binaryPath: string;
  readonly fingerprint: string;
  readonly isDynamicLauncher: boolean;
  readonly cachedAt: number;
  readonly expiresAt: number;
  readonly data: T;
}

interface CliProbeDiskCachePayload {
  schemaVersion: typeof CLI_PROBE_CACHE_SCHEMA_VERSION;
  updatedAt: number;
  entries: Record<string, CliProbeCacheEntry>;
}

export interface CliProbeCachePathOptions {
  readonly cachePath?: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

export function resolveCliProbeCachePath(opts: CliProbeCachePathOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const explicitOrEnv =
    opts.cachePath?.trim() ||
    getEnvVar(env, 'LEAF_CLI_PROBE_CACHE_PATH', platform)?.trim();
  if (explicitOrEnv) {
    return isWindowsDriveOrUncPath(explicitOrEnv)
      ? normalizeWindowsDriveLetter(path.win32.normalize(explicitOrEnv))
      : path.resolve(explicitOrEnv);
  }
  const dataDir = resolveDefaultLocalDataDir({
    platform,
    env,
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  });
  return joinPathForHost(dataDir, CLI_PROBE_CACHE_FILENAME);
}

function hasShebangPrefixSync(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(2);
    const bytesRead = fs.readSync(fd, buf, 0, 2, 0);
    return bytesRead === 2 && buf[0] === 0x23 && buf[1] === 0x21; // '#!'
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

export function isDynamicCliLauncher(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!filePath) return false;
  const normalized = filePath.replace(/\\/g, '/');
  if (DYNAMIC_LAUNCHER_NAME_RE.test(normalized)) return true;
  if (normalized.includes('/.bunx/') || normalized.endsWith('.bunx') || normalized.endsWith('.shim')) {
    return true;
  }
  if (platform === 'win32' && WINDOWS_SHIM_EXT_RE.test(filePath)) {
    return true;
  }
  return hasShebangPrefixSync(filePath);
}

/**
 * Computes a deterministic executable fingerprint (`realPath|size|mtimeMs|ino`)
 * and classifies whether the target is a native binary or a dynamic shim/launcher.
 */
export function computeBinaryFingerprint(
  binaryPath: string | null | undefined,
  opts: { platform?: NodeJS.Platform } = {},
): BinaryFingerprint | null {
  const trimmed = typeof binaryPath === 'string' ? binaryPath.trim() : '';
  if (!trimmed) return null;
  const platform = opts.platform ?? process.platform;

  let realPath: string;
  try {
    realPath = fs.realpathSync.native ? fs.realpathSync.native(trimmed) : fs.realpathSync(trimmed);
  } catch {
    try {
      realPath = path.resolve(trimmed);
    } catch {
      return null;
    }
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  const size = Number.isFinite(stat.size) ? stat.size : 0;
  const mtimeMs = Number.isFinite(stat.mtimeMs) ? Math.trunc(stat.mtimeMs) : 0;
  const ino = Number.isFinite(stat.ino) ? stat.ino : 0;
  const normalizedRealPath = platform === 'win32' ? realPath.toLowerCase() : realPath;
  const key = `${normalizedRealPath}|${size}|${mtimeMs}|${ino}`;
  const isDynamicLauncher =
    isDynamicCliLauncher(trimmed, platform) ||
    (realPath !== trimmed && isDynamicCliLauncher(realPath, platform));

  return {
    realPath,
    size,
    mtimeMs,
    ino,
    key,
    isDynamicLauncher,
  };
}

// Shell hydration can change a profile without changing PATH or the executable.
// Keep profile paths and pool configuration out of the persisted key.
const PROFILE_KEYS = [
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GEMINI_HOME', 'GEMINI_CLI_HOME', 'AGY_HOME',
  'OPENCODE_CONFIG_DIR', 'KIMI_CODE_HOME', 'PI_CODING_AGENT_DIR', 'OAR_PI_AGENT_DIR',
  'LEAF_DELEGATE_AGY_ACCOUNTS_JSON',
];

export function cliProbeProfileKey(env = process.env, platform = process.platform): string {
  const values = PROFILE_KEYS.map(key => getEnvVar(env, key, platform) ?? '');
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24);
}

function readDiskCachePayloadSafe(
  targetPath: string,
  platform: NodeJS.Platform,
): CliProbeDiskCachePayload {
  const empty: CliProbeDiskCachePayload = {
    schemaVersion: CLI_PROBE_CACHE_SCHEMA_VERSION,
    updatedAt: 0,
    entries: {},
  };
  let raw: string;
  try {
    raw = stripUtf8Bom(
      readRegularFileStrictSync(targetPath, {
        maxBytes: MAX_CACHE_FILE_BYTES,
        forbidHardlinks: false,
        platform,
      }),
    );
  } catch {
    return empty;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const rec = parsed as Record<string, unknown>;
    if (rec.schemaVersion !== CLI_PROBE_CACHE_SCHEMA_VERSION) return empty;
    if (!rec.entries || typeof rec.entries !== 'object' || Array.isArray(rec.entries)) return empty;
    return {
      schemaVersion: CLI_PROBE_CACHE_SCHEMA_VERSION,
      updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
      entries: { ...(rec.entries as Record<string, CliProbeCacheEntry>) },
    };
  } catch {
    return empty;
  }
}

function pruneAndCapEntries(
  entries: Record<string, CliProbeCacheEntry>,
  nowMs: number,
): Record<string, CliProbeCacheEntry> {
  const valid: Array<[string, CliProbeCacheEntry]> = [];
  for (const [k, v] of Object.entries(entries)) {
    if (!v || typeof v !== 'object') continue;
    if (typeof v.fingerprint !== 'string' || !v.fingerprint) continue;
    if (typeof v.expiresAt !== 'number' || !Number.isFinite(v.expiresAt)) continue;
    // Retain dynamic-launcher entries (5m expiresAt) on disk for up to the 24h native window
    // so unrelated writes/invalidations do not erase last-known authenticated records used by
    // allowExpired readers (UI/probe readers still enforce entry.expiresAt > nowMs).
    const retainUntil =
      typeof v.cachedAt === 'number' && Number.isFinite(v.cachedAt)
        ? Math.max(v.expiresAt, v.cachedAt + DEFAULT_NATIVE_BINARY_CACHE_TTL_MS)
        : v.expiresAt;
    if (retainUntil <= nowMs) {
      continue;
    }
    valid.push([k, v]);
  }
  if (valid.length > MAX_CACHE_ENTRIES) {
    valid.sort((a, b) => (b[1].cachedAt ?? 0) - (a[1].cachedAt ?? 0));
    valid.length = MAX_CACHE_ENTRIES;
  }
  const out: Record<string, CliProbeCacheEntry> = {};
  for (const [k, v] of valid) out[k] = v;
  return out;
}

export function readCliProbeDiskCache<T>(opts: CliProbeCachePathOptions & {
  readonly cliId: string;
  readonly cwd: string;
  readonly binaryPath: string | null | undefined;
  /** Model capability readers may reuse the newest valid probe for this executable. */
  readonly allowOtherCwds?: boolean;
  /** World capability readers may reuse the last authenticated probe for the same binary fingerprint past TTL until invalidated. */
  readonly allowExpired?: boolean;
  readonly now?: () => number;
}): {
  readonly hit: boolean;
  readonly fingerprint: BinaryFingerprint | null;
  readonly entry: CliProbeCacheEntry<T> | null;
} {
  const platform = opts.platform ?? process.platform;
  const nowMs = (opts.now ?? Date.now)();
  const fingerprint = computeBinaryFingerprint(opts.binaryPath, { platform });
  if (!fingerprint) {
    return { hit: false, fingerprint: null, entry: null };
  }

  const targetPath = resolveCliProbeCachePath(opts);
  const payload = readDiskCachePayloadSafe(targetPath, platform);
  const prefix = `${opts.cliId}|${cliProbeProfileKey(opts.env, platform)}|`;
  const key = prefix + opts.cwd;
  const valid = (entry: CliProbeCacheEntry | undefined): entry is CliProbeCacheEntry<T> =>
    !!entry && entry.cliId === opts.cliId && entry.fingerprint === fingerprint.key &&
    Number.isFinite(entry.cachedAt) && entry.cachedAt <= nowMs &&
    Number.isFinite(entry.expiresAt) && (opts.allowExpired === true || entry.expiresAt > nowMs) &&
    !findSecretViolation(entry.data, 'cliProbeCache');

  const exact = payload.entries[key];
  if (valid(exact)) return { hit: true, fingerprint, entry: exact };
  let entry: CliProbeCacheEntry<T> | null = null;
  if (opts.allowOtherCwds) {
    for (const [candidateKey, candidate] of Object.entries(payload.entries)) {
      if (candidateKey.startsWith(prefix) && valid(candidate) && (!entry || candidate.cachedAt > entry.cachedAt)) entry = candidate;
    }
  }
  return { hit: !!entry, fingerprint, entry };
}

export function writeCliProbeDiskCache<T>(opts: CliProbeCachePathOptions & {
  readonly cliId: string;
  readonly cwd: string;
  readonly binaryPath: string | null | undefined;
  readonly data: T;
  readonly now?: () => number;
  /** Optional explicit TTL cap (overrides default if shorter). */
  readonly ttlMs?: number;
  readonly nativeTtlMs?: number;
  readonly dynamicLauncherTtlMs?: number;
}): {
  readonly written: boolean;
  readonly fingerprint: BinaryFingerprint | null;
  readonly expiresAt?: number;
  readonly cachePath?: string;
} {
  const platform = opts.platform ?? process.platform;
  const nowMs = (opts.now ?? Date.now)();
  const fingerprint = computeBinaryFingerprint(opts.binaryPath, { platform });
  if (!fingerprint) {
    return { written: false, fingerprint: null };
  }
  if (findSecretViolation(opts.data, 'cliProbeCache')) {
    return { written: false, fingerprint };
  }

  const nativeTtl = opts.nativeTtlMs ?? DEFAULT_NATIVE_BINARY_CACHE_TTL_MS;
  const dynamicTtl = opts.dynamicLauncherTtlMs ?? DEFAULT_DYNAMIC_LAUNCHER_CACHE_TTL_MS;
  const baseTtl = fingerprint.isDynamicLauncher ? dynamicTtl : nativeTtl;
  const effectiveTtl =
    typeof opts.ttlMs === 'number' && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
      ? Math.min(baseTtl, Math.floor(opts.ttlMs))
      : baseTtl;
  const expiresAt = nowMs + effectiveTtl;

  const targetPath = resolveCliProbeCachePath(opts);
  const existing = readDiskCachePayloadSafe(targetPath, platform);
  const pruned = pruneAndCapEntries(existing.entries, nowMs);
  const key = `${opts.cliId}|${cliProbeProfileKey(opts.env, platform)}|${opts.cwd}`;
  pruned[key] = {
    cliId: opts.cliId,
    cwd: opts.cwd,
    binaryPath: fingerprint.realPath,
    fingerprint: fingerprint.key,
    isDynamicLauncher: fingerprint.isDynamicLauncher,
    cachedAt: nowMs,
    expiresAt,
    data: opts.data,
  };

  const nextPayload: CliProbeDiskCachePayload = {
    schemaVersion: CLI_PROBE_CACHE_SCHEMA_VERSION,
    updatedAt: nowMs,
    entries: pruneAndCapEntries(pruned, nowMs),
  };

  try {
    writeAtomicPrivateFileSync(targetPath, `${JSON.stringify(nextPayload, null, 2)}\n`, {
      mode: 0o600,
      ensureDir: true,
      platform,
    });
    return {
      written: true,
      fingerprint,
      expiresAt,
      cachePath: targetPath,
    };
  } catch {
    return { written: false, fingerprint, cachePath: targetPath };
  }
}

export function invalidateCliProbeDiskCache(opts: CliProbeCachePathOptions & {
  readonly cliId: string;
  readonly cwd?: string;
  readonly now?: () => number;
}): boolean {
  const platform = opts.platform ?? process.platform;
  const nowMs = (opts.now ?? Date.now)();
  const targetPath = resolveCliProbeCachePath(opts);
  const existing = readDiskCachePayloadSafe(targetPath, platform);
  let removed = false;

  if (opts.cwd !== undefined) {
    const key = `${opts.cliId}|${cliProbeProfileKey(opts.env, platform)}|${opts.cwd}`;
    if (Object.prototype.hasOwnProperty.call(existing.entries, key)) {
      delete existing.entries[key];
      removed = true;
    }
  } else {
    const prefix = `${opts.cliId}|`;
    for (const k of Object.keys(existing.entries)) {
      if (k.startsWith(prefix)) {
        delete existing.entries[k];
        removed = true;
      }
    }
  }

  if (!removed) return false;

  const nextPayload: CliProbeDiskCachePayload = {
    schemaVersion: CLI_PROBE_CACHE_SCHEMA_VERSION,
    updatedAt: nowMs,
    entries: pruneAndCapEntries(existing.entries, nowMs),
  };
  try {
    writeAtomicPrivateFileSync(targetPath, `${JSON.stringify(nextPayload, null, 2)}\n`, {
      mode: 0o600,
      ensureDir: true,
      platform,
    });
    return true;
  } catch {
    return false;
  }
}
