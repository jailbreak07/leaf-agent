import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { sendError, sendJson } from '../auth.ts';
import type { GatewayRoStore } from '../ro-store.ts';
import {
  admitAuth,
  checkAuth,
  getEphemeralUiState,
  readJsonBody,
  readEffectiveSettings,
  sendCaughtRouteError,
  type RouteContext,
  type RouteRequest,
} from './context.ts';
import { resolveAppVersionAndCommit } from './onboarding.ts';

export const DEFAULT_UPDATE_MANIFEST_URL = 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json';
export const DEFAULT_UPDATE_DOWNLOAD_URL = 'https://github.com/jailbreak07/leaf-agent/releases/latest';
export const DEFAULT_UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_UPDATE_ERROR_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 3_500;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_RELEASE_NOTES_CHARS = 600;

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly build: string | null;
  readonly normalized: string;
}

export interface ParsedUpdateManifest {
  readonly version: string;
  readonly downloadUrl: string | null;
  readonly releaseNotes: string | null;
  readonly publishedAt: string | null;
  readonly builtAt?: string | null;
  readonly buildSeq?: number | null;
  readonly buildSha: string | null;
  readonly sha256: string | null;
  readonly sizeBytes?: number | null;
  readonly platformSupported?: boolean;
}

export type LinuxPackageFormat = 'appimage' | 'deb';

export interface LinuxPackageProbeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly isAppImage?: boolean;
  readonly linuxPackageFormat?: LinuxPackageFormat;
  readonly execPath?: string;
  readonly osReleaseContent?: string | null;
  readonly debianVersionExists?: boolean;
  readonly dpkgExists?: boolean;
}

export type DesktopUpdateCheckStatus =
  | 'update_available'
  | 'up_to_date'
  | 'disabled'
  | 'offline'
  | 'error';

export interface DesktopUpdateCheckResult {
  readonly ok: true;
  readonly status: DesktopUpdateCheckStatus;
  readonly currentVersion: string;
  readonly latestVersion: string | null;
  readonly latestBuildSha: string | null;
  readonly sha256: string | null;
  readonly sizeBytes?: number | null;
  readonly updateAvailable: boolean;
  readonly downloadUrl: string | null;
  readonly releaseNotes: string | null;
  readonly publishedAt: string | null;
  readonly checkedAt: string;
  readonly cached: boolean;
  readonly message?: string;
}

const SEMVER_RE =
  /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const NUMERIC_IDENT_RE = /^\d+$/;
const SEMVER_IDENT_RE = /^[0-9A-Za-z-]+$/;

export function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;

  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  let prerelease: string[] = [];
  if (match[4] !== undefined) {
    const parts = match[4].split('.');
    for (const part of parts) {
      if (!part || !SEMVER_IDENT_RE.test(part)) return null;
      if (NUMERIC_IDENT_RE.test(part) && part.length > 1 && part.startsWith('0')) {
        return null;
      }
    }
    prerelease = parts;
  }

  let build: string | null = null;
  if (match[5] !== undefined) {
    const buildParts = match[5].split('.');
    for (const part of buildParts) {
      if (!part || !SEMVER_IDENT_RE.test(part)) return null;
    }
    build = match[5];
  }

  const normalized = `${major}.${minor}.${patch}${prerelease.length > 0 ? `-${prerelease.join('.')}` : ''}`;
  return { major, minor, patch, prerelease, build, normalized };
}

export function compareSemver(aRaw: string, bRaw: string): -1 | 0 | 1 | null {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return null;

  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;

    const aNum = NUMERIC_IDENT_RE.test(ai);
    const bNum = NUMERIC_IDENT_RE.test(bi);
    if (aNum && bNum) {
      const av = BigInt(ai);
      const bv = BigInt(bi);
      return av < bv ? -1 : 1;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(current: string, latest: string): boolean {
  return compareSemver(current, latest) === -1;
}

export function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function truncateNotes(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;
  if (normalized.length <= MAX_RELEASE_NOTES_CHARS) return normalized;
  return `${normalized.slice(0, MAX_RELEASE_NOTES_CHARS - 1).trimEnd()}…`;
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function normalizeBuildSeq(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
    }
  }
  return null;
}

const SHA256_DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;

export function normalizeSha256Digest(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = SHA256_DIGEST_RE.exec(trimmed);
  return match ? match[1]!.toLowerCase() : null;
}

function parseOptionalSha256Field(
  raw: unknown,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const normalized = normalizeSha256Digest(raw);
  return normalized ? { ok: true, value: normalized } : { ok: false };
}

function normalizeSizeBytes(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
  return null;
}

export function isDebianFamilyOsRelease(content: string): boolean {
  if (typeof content !== 'string' || !content.trim()) return false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key !== 'ID' && key !== 'ID_LIKE') continue;
    const val = line
      .slice(eq + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .toLowerCase();
    const tokens = val.split(/[\s,]+/).filter(Boolean);
    if (tokens.includes('debian') || tokens.includes('ubuntu')) {
      return true;
    }
  }
  return false;
}

function isLinuxAppImageRuntime(env: NodeJS.ProcessEnv | undefined, execPath?: string): boolean {
  if (env?.APPIMAGE?.trim() || env?.APPDIR?.trim()) return true;
  const candidatePaths = [
    execPath,
    env?.LEAF_RUNTIME_ROOT,
    process.platform === 'linux' ? process.execPath : undefined,
  ];
  for (const candidate of candidatePaths) {
    if (typeof candidate !== 'string') continue;
    const normalized = candidate.trim().replaceAll('\\', '/').toLowerCase();
    if (!normalized) continue;
    if (
      normalized.includes('/squashfs-root/') ||
      normalized.endsWith('/squashfs-root') ||
      normalized.endsWith('.appimage')
    ) {
      return true;
    }
  }
  return false;
}

function readHostOsReleaseSync(): string | null {
  for (const candidate of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate, 'utf8');
      }
    } catch {
      // ignore unreadable os-release
    }
  }
  return null;
}

function probeHostLinuxDebianSupport(opts?: LinuxPackageProbeOptions): boolean {
  const hasSyntheticProbe =
    opts?.osReleaseContent !== undefined ||
    opts?.debianVersionExists !== undefined ||
    opts?.dpkgExists !== undefined;
  if (hasSyntheticProbe) {
    const dpkgAvailable = opts?.dpkgExists ?? true;
    if (!dpkgAvailable) return false;
    if (opts?.debianVersionExists === true) return true;
    if (typeof opts?.osReleaseContent === 'string' && isDebianFamilyOsRelease(opts.osReleaseContent)) {
      return true;
    }
    return false;
  }

  if (process.platform !== 'linux') {
    return true;
  }
  const dpkgAvailable = fs.existsSync('/usr/bin/dpkg') || fs.existsSync('/bin/dpkg');
  if (!dpkgAvailable) return false;
  if (fs.existsSync('/etc/debian_version')) return true;
  const osRelease = readHostOsReleaseSync();
  return osRelease !== null ? isDebianFamilyOsRelease(osRelease) : false;
}

export function resolveLinuxPackagePreference(
  opts?: LinuxPackageProbeOptions,
): { readonly format: LinuxPackageFormat; readonly allowDebFallback: boolean } {
  if (opts?.linuxPackageFormat === 'appimage') {
    return { format: 'appimage', allowDebFallback: probeHostLinuxDebianSupport(opts) };
  }
  if (opts?.linuxPackageFormat === 'deb') {
    return { format: 'deb', allowDebFallback: true };
  }
  if (opts?.isAppImage !== undefined) {
    return {
      format: opts.isAppImage ? 'appimage' : 'deb',
      allowDebFallback: opts.isAppImage ? probeHostLinuxDebianSupport(opts) : true,
    };
  }
  const envHint = opts?.env?.LEAF_LINUX_PACKAGE_FORMAT?.trim().toLowerCase();
  if (envHint === 'appimage') {
    return { format: 'appimage', allowDebFallback: probeHostLinuxDebianSupport(opts) };
  }
  if (envHint === 'deb') {
    return { format: 'deb', allowDebFallback: true };
  }
  const isDebian = probeHostLinuxDebianSupport(opts);
  if (!isDebian) {
    return { format: 'appimage', allowDebFallback: false };
  }
  if (isLinuxAppImageRuntime(opts?.env, opts?.execPath)) {
    return { format: 'appimage', allowDebFallback: true };
  }
  return { format: 'deb', allowDebFallback: true };
}

interface ResolvedPlatformManifestMatch {
  readonly url: string | null;
  readonly buildSha?: string | null;
  readonly builtAt?: string | null;
  readonly buildSeq?: number | null;
  readonly sha256?: string | null;
  readonly sizeBytes?: number | null;
  readonly invalidSha256?: boolean;
}

function resolvePlatformManifestUrl(
  platforms: unknown,
  platform: NodeJS.Platform,
  arch: string,
  opts?: { linuxFormat?: LinuxPackageFormat; allowDebFallback?: boolean },
): ResolvedPlatformManifestMatch {
  if (!platforms || typeof platforms !== 'object' || Array.isArray(platforms)) return { url: null };
  const record = platforms as Record<string, unknown>;
  const candidates: string[] = [];
  if (platform === 'darwin') {
    if (arch === 'arm64') candidates.push('macos-arm64', 'darwin-aarch64', 'darwin-arm64', 'macos');
    else candidates.push('macos-x64', 'darwin-x86_64', 'darwin-x64', 'macos');
  } else if (platform === 'win32') {
    if (arch === 'arm64') candidates.push('windows-arm64', 'windows-aarch64', 'win32-arm64');
    else candidates.push('windows-x64', 'windows-x86_64', 'win32-x64', 'windows');
  } else if (platform === 'linux') {
    const linuxFormat = opts?.linuxFormat ?? 'deb';
    const allowDebFallback = opts?.allowDebFallback ?? true;
    if (arch === 'arm64') {
      if (linuxFormat === 'appimage') {
        candidates.push('linux-arm64-appimage', 'linux-aarch64-appimage');
        if (allowDebFallback) candidates.push('linux-arm64-deb', 'linux-aarch64-deb');
      } else {
        candidates.push('linux-arm64-deb', 'linux-aarch64-deb', 'linux-arm64-appimage', 'linux-aarch64-appimage');
      }
      candidates.push('linux-aarch64', 'linux-arm64', 'linux');
    } else if (linuxFormat === 'appimage') {
      candidates.push('linux-x64-appimage');
      if (allowDebFallback) candidates.push('linux-x64-deb');
      candidates.push('linux-x86_64', 'linux-x64', 'linux');
    } else {
      candidates.push('linux-x64-deb', 'linux-x64-appimage', 'linux-x86_64', 'linux-x64', 'linux');
    }
  }
  let matchedMeta: { buildSha?: string | null; builtAt?: string | null; buildSeq?: number | null } | null = null;
  for (const key of candidates) {
    const entry = record[key];
    if (typeof entry === 'string') {
      const safe = sanitizeHttpUrl(entry);
      if (safe) return { url: safe };
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      const hasSha256 = Object.prototype.hasOwnProperty.call(obj, 'sha256') && obj.sha256 !== undefined;
      const parsedSha256 = hasSha256 ? parseOptionalSha256Field(obj.sha256) : { ok: true as const, value: null };
      if (!parsedSha256.ok) {
        return { url: null, invalidSha256: true };
      }
      const hasSizeBytes = Object.prototype.hasOwnProperty.call(obj, 'sizeBytes') && obj.sizeBytes !== undefined;
      const entrySizeBytes = hasSizeBytes ? normalizeSizeBytes(obj.sizeBytes) : undefined;
      const hasBuildSha = Object.prototype.hasOwnProperty.call(obj, 'buildSha') && obj.buildSha !== undefined;
      const entryBuildSha = hasBuildSha
        ? typeof obj.buildSha === 'string' && obj.buildSha.trim()
          ? obj.buildSha.trim()
          : null
        : undefined;
      const hasBuiltAt =
        (Object.prototype.hasOwnProperty.call(obj, 'builtAt') && obj.builtAt !== undefined) ||
        (Object.prototype.hasOwnProperty.call(obj, 'publishedAt') && obj.publishedAt !== undefined);
      const entryBuiltAt = hasBuiltAt ? normalizeIsoTimestamp(obj.builtAt ?? obj.publishedAt) : undefined;
      const hasBuildSeq =
        (Object.prototype.hasOwnProperty.call(obj, 'buildSeq') && obj.buildSeq !== undefined) ||
        (Object.prototype.hasOwnProperty.call(obj, 'buildNumber') && obj.buildNumber !== undefined);
      const entryBuildSeq = hasBuildSeq ? normalizeBuildSeq(obj.buildSeq ?? obj.buildNumber) : undefined;
      const meta: { buildSha?: string | null; builtAt?: string | null; buildSeq?: number | null } = {};
      if (hasBuildSha) meta.buildSha = entryBuildSha;
      if (hasBuiltAt) meta.builtAt = entryBuiltAt;
      if (hasBuildSeq) meta.buildSeq = entryBuildSeq;

      const safe = sanitizeHttpUrl(obj.url ?? obj.downloadUrl);
      if (safe) {
        return {
          url: safe,
          ...meta,
          ...(hasSha256 ? { sha256: parsedSha256.value } : {}),
          ...(hasSizeBytes ? { sizeBytes: entrySizeBytes } : {}),
        };
      }
      if ((hasBuildSha || hasBuiltAt || hasBuildSeq) && !matchedMeta) {
        matchedMeta = meta;
      }
    }
  }
  return matchedMeta ? { url: null, ...matchedMeta } : { url: null };
}

export interface ParseUpdateManifestOptions extends LinuxPackageProbeOptions {
  readonly fallbackDownloadUrl?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}

export function parseUpdateManifestWithReason(
  raw: unknown,
  opts?: ParseUpdateManifestOptions,
): { readonly manifest: ParsedUpdateManifest | null; readonly invalidSha256: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { manifest: null, invalidSha256: false };
  }
  const obj = raw as Record<string, unknown>;
  const platform = opts?.platform ?? process.platform;
  const arch = opts?.arch ?? process.arch;
  const fallbackDownload = sanitizeHttpUrl(opts?.fallbackDownloadUrl) ?? DEFAULT_UPDATE_DOWNLOAD_URL;

  // GitHub Releases API shape: { tag_name, html_url, body, published_at, draft }
  if (typeof obj.tag_name === 'string') {
    if (obj.draft === true) return { manifest: null, invalidSha256: false };
    const parsed = parseSemver(obj.tag_name);
    if (!parsed) return { manifest: null, invalidSha256: false };
    const downloadUrl = sanitizeHttpUrl(obj.html_url) ?? fallbackDownload;
    const releaseNotes = truncateNotes(obj.body ?? obj.name);
    const publishedAt = typeof obj.published_at === 'string' && obj.published_at.trim() ? obj.published_at.trim() : null;
    return {
      manifest: {
        version: parsed.normalized,
        downloadUrl,
        releaseNotes,
        publishedAt,
        buildSha: null,
        sha256: null,
        sizeBytes: null,
      },
      invalidSha256: false,
    };
  }

  // Leaf manifest JSON shape: { version, downloadUrl?, notes?, releaseNotes?, publishedAt?, buildSha?, sha256?, platforms? }
  const rawVersion = typeof obj.version === 'string' ? obj.version : typeof obj.latestVersion === 'string' ? obj.latestVersion : null;
  if (!rawVersion) return { manifest: null, invalidSha256: false };
  const parsed = parseSemver(rawVersion);
  if (!parsed) return { manifest: null, invalidSha256: false };

  const hasTopSha256 = Object.prototype.hasOwnProperty.call(obj, 'sha256') && obj.sha256 !== undefined;
  const topSha256 = hasTopSha256 ? parseOptionalSha256Field(obj.sha256) : { ok: true as const, value: null };
  if (!topSha256.ok) {
    return { manifest: null, invalidSha256: true };
  }

  const linuxPref =
    platform === 'linux'
      ? resolveLinuxPackagePreference({
          env: opts?.env ?? process.env,
          isAppImage: opts?.isAppImage,
          linuxPackageFormat: opts?.linuxPackageFormat,
          execPath: opts?.execPath,
          osReleaseContent: opts?.osReleaseContent,
          debianVersionExists: opts?.debianVersionExists,
          dpkgExists: opts?.dpkgExists,
        })
      : undefined;
  const platformMatch = resolvePlatformManifestUrl(
    obj.platforms,
    platform,
    arch,
    linuxPref
      ? { linuxFormat: linuxPref.format, allowDebFallback: linuxPref.allowDebFallback }
      : undefined,
  );
  if (platformMatch.invalidSha256) {
    return { manifest: null, invalidSha256: true };
  }

  const hasPlatformMap =
    Boolean(obj.platforms && typeof obj.platforms === 'object' && !Array.isArray(obj.platforms)) &&
    Object.keys(obj.platforms as Record<string, unknown>).length > 0;
  const platformSupported = !hasPlatformMap || platformMatch.url !== null;
  const topDownloadUrl = sanitizeHttpUrl(obj.downloadUrl ?? obj.url ?? obj.homepage);
  const downloadUrl = hasPlatformMap
    ? platformMatch.url
    : (topDownloadUrl ?? fallbackDownload);
  const releaseNotes = truncateNotes(obj.releaseNotes ?? obj.notes ?? obj.summary);
  const topPublishedAt =
    typeof obj.publishedAt === 'string' && obj.publishedAt.trim()
      ? obj.publishedAt.trim()
      : typeof obj.pub_date === 'string' && obj.pub_date.trim()
        ? obj.pub_date.trim()
        : null;
  const topBuiltAt = normalizeIsoTimestamp(obj.builtAt ?? topPublishedAt);
  const builtAt = platformMatch.builtAt !== undefined ? platformMatch.builtAt : topBuiltAt;
  const publishedAt = platformMatch.builtAt ?? topPublishedAt;
  const topBuildSeq = normalizeBuildSeq(obj.buildSeq ?? obj.buildNumber);
  const buildSeq = platformMatch.buildSeq !== undefined ? platformMatch.buildSeq : topBuildSeq;
  const topBuildSha = typeof obj.buildSha === 'string' && obj.buildSha.trim() ? obj.buildSha.trim() : null;
  const buildSha =
    platformMatch.buildSha !== undefined
      ? platformMatch.buildSha
      : platformSupported
        ? topBuildSha
        : null;
  const topSizeBytes = normalizeSizeBytes(obj.sizeBytes);
  const sha256 =
    platformMatch.url !== null
      ? platformMatch.sha256 !== undefined
        ? platformMatch.sha256
        : topSha256.value
      : !hasPlatformMap && topDownloadUrl !== null
        ? topSha256.value
        : null;
  const sizeBytes =
    platformMatch.url !== null
      ? platformMatch.sizeBytes !== undefined
        ? platformMatch.sizeBytes
        : topSizeBytes
      : !hasPlatformMap && topDownloadUrl !== null
        ? topSizeBytes
        : null;

  return {
    manifest: {
      version: parsed.normalized,
      downloadUrl,
      releaseNotes,
      publishedAt,
      builtAt,
      buildSeq,
      buildSha,
      sha256,
      sizeBytes,
      platformSupported,
    },
    invalidSha256: false,
  };
}

function isDisabledEnv(env: NodeJS.ProcessEnv): boolean {
  return [env.LEAF_NO_UPDATE_CHECK, env.LEAF_DISABLE_UPDATE_CHECK].some(
    value => /^(?:1|true|yes|on)$/i.test(value?.trim() ?? ''),
  );
}

function resolvePositiveIntEnv(
  env: NodeJS.ProcessEnv | undefined,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env?.[key]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function isGitHubApiOrWebHttpsUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return parsed.protocol === 'https:' && (parsed.hostname === 'github.com' || parsed.hostname === 'api.github.com');
  } catch {
    return false;
  }
}

function parseGitHubLatestReleaseAssetUrl(
  urlStr: string,
): { readonly owner: string; readonly repo: string; readonly assetName: string } | null {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return null;
    const match = /^\/([^/]+)\/([^/]+)\/releases\/latest\/download\/([^/]+)$/.exec(parsed.pathname);
    if (!match) return null;
    return {
      owner: decodeURIComponent(match[1]!),
      repo: decodeURIComponent(match[2]!),
      assetName: decodeURIComponent(match[3]!),
    };
  } catch {
    return null;
  }
}

function buildUpdateFetchHeaders(
  targetUrl: string,
  currentVersion: string,
  githubUpdateToken: string,
  accept = 'application/json, application/vnd.github+json',
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    'User-Agent': `LeafAgent-Desktop/${currentVersion}`,
  };
  if (githubUpdateToken && isGitHubApiOrWebHttpsUrl(targetUrl)) {
    headers.Authorization = `Bearer ${githubUpdateToken}`;
    headers['X-GitHub-Api-Version'] = '2022-11-28';
  }
  return headers;
}

function fallbackDownloadUrlFromManifest(manifestUrl: string): string {
  try {
    const parsed = new URL(manifestUrl);
    if (parsed.hostname === 'api.github.com') {
      const m = /^\/repos\/([^/]+)\/([^/]+)\/releases/.exec(parsed.pathname);
      if (m) return `https://github.com/${m[1]}/${m[2]}/releases`;
    }
    if (parsed.hostname === 'github.com') {
      const match = /^(\/[^/]+\/[^/]+\/releases)\/latest\/download\//.exec(parsed.pathname);
      if (match) return `${parsed.origin}${match[1]}/latest`;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_UPDATE_DOWNLOAD_URL;
  }
}

interface CacheEntry {
  readonly cacheKey: string;
  readonly expiresAtMs: number;
  readonly result: DesktopUpdateCheckResult;
}

interface DesktopUpdateCacheState {
  entry: CacheEntry | null;
  inFlight: Map<string, Promise<DesktopUpdateCheckResult>>;
}

const cacheByStore = new WeakMap<GatewayRoStore, DesktopUpdateCacheState>();

function getStoreCache(store: GatewayRoStore): DesktopUpdateCacheState {
  let state = cacheByStore.get(store);
  if (!state) {
    state = { entry: null, inFlight: new Map() };
    cacheByStore.set(store, state);
  }
  return state;
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Update manifest exceeds maximum allowed size');
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw new Error('Update manifest exceeds maximum allowed size');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function classifyFetchError(err: unknown): 'offline' | 'error' {
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'AbortError' || name === 'TimeoutError') return 'offline';
  }
  if (err instanceof TypeError) return 'offline';
  const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  if (
    message.includes('timeout') ||
    message.includes('aborted') ||
    message.includes('fetch failed') ||
    message.includes('enotfound') ||
    message.includes('econnrefused') ||
    message.includes('enetunreach') ||
    message.includes('ehostunreach') ||
    message.includes('econnreset') ||
    message.includes('offline')
  ) {
    return 'offline';
  }
  return 'error';
}

function normalizeBuildSha(value: string | null): string | null {
  const sha = value?.trim().toLowerCase();
  if (!sha) return null;
  if (/^[0-9a-f]{7,40}$/.test(sha)) return sha;
  const stamped = /^\d{12}\.([0-9a-f]{7,40})$/.exec(sha);
  return stamped ? stamped[1]! : null;
}

// Desktop builds and release manifests may abbreviate the same Git commit.
function sameCommit(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

function parseBuildTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.trunc(raw * 1000) : Math.trunc(raw);
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const compactMatch = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.[0-9a-f]{4,40})?$/i.exec(trimmed);
  if (compactMatch) {
    const year = Number.parseInt(compactMatch[1]!, 10);
    const month = Number.parseInt(compactMatch[2]!, 10);
    const day = Number.parseInt(compactMatch[3]!, 10);
    const hour = Number.parseInt(compactMatch[4]!, 10);
    const minute = Number.parseInt(compactMatch[5]!, 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && minute <= 59) {
      return Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    }
  }
  if (/^\d{10}$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10) * 1000;
  }
  if (/^\d{13}$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveCurrentBuildTimestampMs(
  env: NodeJS.ProcessEnv | undefined,
  appVersion: string,
  buildId: string | undefined,
  buildCommit: string,
): number | null {
  const envRaw =
    env?.LEAF_DESKTOP_BUILT_AT ??
    env?.LEAF_DESKTOP_BUILD_AT ??
    env?.LEAF_DESKTOP_BUILD_TIME ??
    env?.LEAF_BUILD_TIME;
  const fromEnv = parseBuildTimestampMs(envRaw);
  if (fromEnv !== null) return fromEnv;

  const fromCommit = parseBuildTimestampMs(buildCommit);
  if (fromCommit !== null) return fromCommit;

  const parsedApp = parseSemver(appVersion);
  if (parsedApp?.build) {
    const fromAppBuild = parseBuildTimestampMs(parsedApp.build);
    if (fromAppBuild !== null) return fromAppBuild;
  }

  if (buildId) {
    const parsedBuildId = parseSemver(buildId);
    if (parsedBuildId?.build) {
      const fromBuildId = parseBuildTimestampMs(parsedBuildId.build);
      if (fromBuildId !== null) return fromBuildId;
    }
  }

  return null;
}

export function resolveCurrentBuildSeq(env: NodeJS.ProcessEnv | undefined): number | null {
  return normalizeBuildSeq(env?.LEAF_DESKTOP_BUILD_SEQ ?? env?.LEAF_BUILD_SEQ);
}

export interface CheckDesktopUpdateOptions extends Omit<LinuxPackageProbeOptions, 'env'> {
  readonly force?: boolean;
  readonly currentVersion?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}

export async function checkDesktopUpdate(
  ctx: RouteContext,
  opts?: CheckDesktopUpdateOptions,
): Promise<DesktopUpdateCheckResult> {
  const env = ctx.env ?? process.env;
  const nowMs = ctx.now ? ctx.now() : Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const host = await resolveAppVersionAndCommit(ctx);
  const appVersion = opts?.currentVersion ?? host.appVersion;
  const parsedCurrent = parseSemver(appVersion);
  const currentVersion = parsedCurrent?.normalized ?? appVersion;
  const buildCommit = opts?.currentVersion === undefined ? host.buildCommit : parsedCurrent?.build ?? '';
  const currentSha = normalizeBuildSha(buildCommit);
  const hostSha = normalizeBuildSha(host.buildCommit);
  // Tauri sends version+sha even to its own gateway. Never borrow build ordering
  // from the gateway for a different client or a version without a commit.
  const useHostBuild = opts?.currentVersion === undefined || (
    currentVersion === parseSemver(host.appVersion)?.normalized &&
    currentSha !== null && hostSha !== null && sameCommit(currentSha, hostSha)
  );
  const currentBuiltAtMs = useHostBuild
    ? resolveCurrentBuildTimestampMs(env, host.appVersion, ctx.config.buildId, host.buildCommit)
    : parseBuildTimestampMs(buildCommit);
  const currentBuildSeq = useHostBuild ? resolveCurrentBuildSeq(env) : null;

  function unavailable(
    status: 'disabled' | 'error' | 'offline',
    message: string,
    downloadUrl: string | null = null,
  ): DesktopUpdateCheckResult {
    return {
      ok: true,
      status,
      currentVersion,
      latestVersion: null,
      latestBuildSha: null,
      sha256: null,
      sizeBytes: null,
      updateAvailable: false,
      downloadUrl,
      releaseNotes: null,
      publishedAt: null,
      checkedAt,
      cached: false,
      message,
    };
  }

  if (isDisabledEnv(env)) {
    return unavailable('disabled', '已通过环境配置禁用自动更新检查');
  }

  const rawManifestUrl = env.LEAF_UPDATE_FEED_URL?.trim() || env.LEAF_UPDATE_MANIFEST_URL?.trim();
  const manifestUrl = rawManifestUrl ? sanitizeHttpUrl(rawManifestUrl) : DEFAULT_UPDATE_MANIFEST_URL;
  if (!manifestUrl) {
    return unavailable('error', '更新清单地址配置无效，已跳过检查');
  }

  const githubUpdateToken = env.LEAF_GITHUB_UPDATE_TOKEN?.trim() || '';
  const authCacheTag = githubUpdateToken
    ? `auth:${createHash('sha256').update(githubUpdateToken).digest('hex').slice(0, 8)}`
    : 'anon';

  const ttlMs = resolvePositiveIntEnv(env, 'LEAF_UPDATE_CHECK_TTL_MS', DEFAULT_UPDATE_CHECK_TTL_MS, 1_000, 7 * 24 * 60 * 60 * 1000);
  const timeoutMs = resolvePositiveIntEnv(env, 'LEAF_UPDATE_CHECK_TIMEOUT_MS', DEFAULT_UPDATE_CHECK_TIMEOUT_MS, 200, 15_000);
  const force = opts?.force === true;
  const effectivePlatform = opts?.platform ?? process.platform;
  const effectiveArch = opts?.arch ?? process.arch;
  const linuxProbeOpts: LinuxPackageProbeOptions | undefined =
    effectivePlatform === 'linux'
      ? {
          env,
          isAppImage: opts?.isAppImage,
          linuxPackageFormat: opts?.linuxPackageFormat,
          execPath: opts?.execPath,
          osReleaseContent: opts?.osReleaseContent,
          debianVersionExists: opts?.debianVersionExists,
          dpkgExists: opts?.dpkgExists,
        }
      : undefined;
  const linuxPref = linuxProbeOpts ? resolveLinuxPackagePreference(linuxProbeOpts) : undefined;
  const linuxCacheTag = linuxPref ? `${linuxPref.format}:${linuxPref.allowDebFallback ? 'deb-fb' : 'no-deb'}` : 'default';
  const cacheKey = `${manifestUrl}::${authCacheTag}::${currentVersion}::${currentSha ?? ""}::${currentBuiltAtMs ?? ""}::${currentBuildSeq ?? ""}::${effectivePlatform}::${effectiveArch}::${linuxCacheTag}`;
  const storeCache = getStoreCache(ctx.store);

  if (!force && storeCache.entry && storeCache.entry.cacheKey === cacheKey && nowMs < storeCache.entry.expiresAtMs) {
    return { ...storeCache.entry.result, cached: true };
  }

  const inFlightKey = `${cacheKey}::${force ? 'force' : 'auto'}`;
  const existingFlight = storeCache.inFlight.get(inFlightKey);
  if (existingFlight) {
    return existingFlight;
  }

  function failedCheck(status: 'error' | 'offline', message: string): DesktopUpdateCheckResult {
    const result = unavailable(status, message, fallbackDownloadUrlFromManifest(manifestUrl!));
    if (!force) {
      storeCache.entry = { cacheKey, expiresAtMs: nowMs + Math.min(ttlMs, DEFAULT_UPDATE_ERROR_TTL_MS), result };
    }
    return result;
  }

  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  const run = (async (): Promise<DesktopUpdateCheckResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      let response = await fetchImpl(manifestUrl, {
        method: 'GET',
        headers: buildUpdateFetchHeaders(manifestUrl, currentVersion, githubUpdateToken),
        signal: controller.signal,
      });

      let json: unknown;
      let hasParsedJson = false;

      // Private GitHub repositories return 404 on unauthenticated or Bearer-header web release URLs.
      // When LEAF_GITHUB_UPDATE_TOKEN is configured, fall back to the GitHub Releases REST API to
      // fetch the private release asset (e.g. latest.json) or release metadata.
      if (!response.ok && (response.status === 404 || response.status === 401) && githubUpdateToken) {
        const ghAsset = parseGitHubLatestReleaseAssetUrl(manifestUrl);
        if (ghAsset) {
          const releaseApiUrl = `https://api.github.com/repos/${encodeURIComponent(ghAsset.owner)}/${encodeURIComponent(ghAsset.repo)}/releases/latest`;
          const apiRes = await fetchImpl(releaseApiUrl, {
            method: 'GET',
            headers: buildUpdateFetchHeaders(releaseApiUrl, currentVersion, githubUpdateToken, 'application/vnd.github+json'),
            signal: controller.signal,
          });
          if (apiRes.ok) {
            const releaseText = await readResponseTextBounded(apiRes, MAX_MANIFEST_BYTES);
            let releaseJson: unknown;
            try {
              releaseJson = JSON.parse(releaseText);
            } catch {
              return failedCheck('error', '更新清单格式异常，请稍后重试');
            }
            const assets =
              releaseJson && typeof releaseJson === 'object' && Array.isArray((releaseJson as { assets?: unknown }).assets)
                ? ((releaseJson as { assets: unknown[] }).assets)
                : [];
            const matchedAsset = assets.find(
              (a): a is { name?: unknown; url?: unknown } =>
                Boolean(a && typeof a === 'object' && (a as { name?: unknown }).name === ghAsset.assetName),
            );
            const assetApiUrl = sanitizeHttpUrl(matchedAsset?.url);
            if (assetApiUrl && isGitHubApiOrWebHttpsUrl(assetApiUrl)) {
              response = await fetchImpl(assetApiUrl, {
                method: 'GET',
                headers: buildUpdateFetchHeaders(assetApiUrl, currentVersion, githubUpdateToken, 'application/octet-stream'),
                signal: controller.signal,
              });
            } else {
              json = releaseJson;
              hasParsedJson = true;
              response = apiRes;
            }
          } else {
            response = apiRes;
          }
        }
      }

      if (!hasParsedJson && !response.ok) {
        if (response.status === 404 && !githubUpdateToken) {
          const noPublicFeedResult: DesktopUpdateCheckResult = {
            ok: true,
            status: 'up_to_date',
            currentVersion,
            latestVersion: null,
            latestBuildSha: null,
            sha256: null,
            sizeBytes: null,
            updateAvailable: false,
            downloadUrl: fallbackDownloadUrlFromManifest(manifestUrl),
            releaseNotes: null,
            publishedAt: null,
            checkedAt,
            cached: false,
            message: '当前未检测到公开更新源，已保持当前版本正常运行（若为私有仓库，可配置 LEAF_GITHUB_UPDATE_TOKEN 启用鉴权检查）',
          };
          if (!force) {
            storeCache.entry = {
              cacheKey,
              expiresAtMs: nowMs + Math.min(ttlMs, DEFAULT_UPDATE_ERROR_TTL_MS),
              result: noPublicFeedResult,
            };
          }
          return noPublicFeedResult;
        }
        if ((response.status === 401 || response.status === 403) && githubUpdateToken) {
          return failedCheck('error', `GitHub 更新令牌无效或无权访问发布源（HTTP ${response.status}），请检查 LEAF_GITHUB_UPDATE_TOKEN`);
        }
        return failedCheck('error', `更新服务暂不可用（HTTP ${response.status}），请稍后重试`);
      }

      if (!hasParsedJson) {
        const rawText = await readResponseTextBounded(response, MAX_MANIFEST_BYTES);
        try {
          json = JSON.parse(rawText);
        } catch {
          return failedCheck('error', '更新清单格式异常，请稍后重试');
        }
      }

      const parsedManifest = parseUpdateManifestWithReason(json, {
        fallbackDownloadUrl: fallbackDownloadUrlFromManifest(manifestUrl),
        platform: effectivePlatform,
        arch: effectiveArch,
        ...(linuxProbeOpts ?? { env }),
      });
      if (!parsedManifest.manifest) {
        return failedCheck(
          'error',
          parsedManifest.invalidSha256
            ? '更新清单 SHA-256 校验摘要格式无效，请稍后重试'
            : '更新清单缺少有效版本号，请稍后重试',
        );
      }
      const manifest = parsedManifest.manifest;

      const latestBuildSha = normalizeBuildSha(manifest.buildSha);
      const differentBuild = currentSha !== null && latestBuildSha !== null
        && !sameCommit(currentSha, latestBuildSha);
      const manifestBuiltAtMs = parseBuildTimestampMs(manifest.builtAt ?? manifest.publishedAt);
      const manifestBuildSeq = manifest.buildSeq ?? null;
      const olderOrSameBySeq =
        currentBuildSeq !== null && manifestBuildSeq !== null && manifestBuildSeq <= currentBuildSeq;
      const olderOrSameByTime =
        currentBuiltAtMs !== null && manifestBuiltAtMs !== null && manifestBuiltAtMs <= currentBuiltAtMs;
      const sameVersionNewerBuild =
        currentVersion === manifest.version && differentBuild && !olderOrSameBySeq && !olderOrSameByTime;
      const platformSupported = manifest.platformSupported !== false && manifest.downloadUrl !== null;
      const updateAvailable =
        platformSupported && (isNewerVersion(currentVersion, manifest.version) || sameVersionNewerBuild);
      const result: DesktopUpdateCheckResult = {
        ok: true,
        status: updateAvailable ? 'update_available' : 'up_to_date',
        currentVersion,
        latestVersion: manifest.version,
        latestBuildSha,
        sha256: manifest.sha256,
        sizeBytes: manifest.sizeBytes ?? null,
        updateAvailable,
        downloadUrl: manifest.downloadUrl,
        releaseNotes: manifest.releaseNotes,
        publishedAt: manifest.publishedAt,
        checkedAt,
        cached: false,
        ...(!platformSupported ? { message: '当前系统或硬件架构暂未提供可用更新安装包' } : {}),
      };
      storeCache.entry = { cacheKey, expiresAtMs: nowMs + ttlMs, result };
      return result;
    } catch (err) {
      const kind = classifyFetchError(err);
      return failedCheck(kind, kind === 'offline'
        ? '当前处于离线或受限网络环境，暂无法检查更新'
        : '更新检查暂时失败，请稍后重试');
    } finally {
      clearTimeout(timer);
      storeCache.inFlight.delete(inFlightKey);
    }
  })();

  storeCache.inFlight.set(inFlightKey, run);
  return run;
}

export async function handleDesktopUpdateRoute(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;
  if (pathname === '/api/desktop/update-drain') {
    const uiState = getEphemeralUiState(ctx.store);
    if (method === 'GET') {
      if (!admitAuth(ctx, req, res, 'read')) return true;
      const gate = await ctx.bridge.getExecutionGate();
      const draining = Boolean(uiState.updateDraining || gate.updateDraining);
      sendJson(res, 200, {
        ok: true,
        draining,
        nodePaused: Boolean(gate.nodePaused),
        panicEngaged: Boolean(gate.panicEngaged),
      });
      return true;
    }
    if (method !== 'PUT') {
      res.setHeader('Allow', 'GET, PUT');
      sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Only GET and PUT are supported for /api/desktop/update-drain');
      return true;
    }
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req, 16 * 1024);
    } catch (err) {
      return sendCaughtRouteError(res, err, 'BAD_REQUEST');
    }
    if (typeof body.draining !== 'boolean') {
      sendError(res, 400, 'BAD_REQUEST', 'Field "draining" must be a boolean');
      return true;
    }
    const draining = body.draining;
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 120).toLowerCase() : undefined;
    const panic = reason === 'panic_stop' || reason?.startsWith('panic_stop:');
    try {
      // Panic and desktop node holds must reach Kernel in both modes. Only a
      // software update drain can stay local to the inline runner, allowing
      // worker handoffs to finish while holding new user messages and timers.
      // A stale panic latch can survive a desktop pause. When settings already
      // record that panic was cleared, engage node_paused first, then clear the
      // desktop latch so the node remains paused throughout both RPCs.
      let gateRes: Awaited<ReturnType<RouteContext['bridge']['setExecutionGate']>> | undefined;
      const pauseWithClearedPanic =
        reason === 'node_paused' && draining && readEffectiveSettings(ctx)['desktop.panicEngaged'] === false;
      if (pauseWithClearedPanic) {
        gateRes = await ctx.bridge.setExecutionGate({ draining, reason });
        gateRes = await ctx.bridge.setExecutionGate({ draining: false, reason: 'desktop_execution_gate' });
      } else if (!ctx.onUpdateDrainChange || panic || reason === 'desktop_execution_gate'
        || reason === 'node_paused' || reason === 'node_resumed') {
        gateRes = await ctx.bridge.setExecutionGate({ draining, reason });
      }
      const hookRes = await ctx.onUpdateDrainChange?.({
        draining,
        reason: panic ? 'panic_stop' : reason,
      });
      uiState.updateDraining = hookRes?.draining ?? gateRes?.updateDraining ?? draining;
      const activeTurnCount = hookRes?.activeTurnCount ?? gateRes?.activeTurnCount;
      const effectiveDraining = Boolean(uiState.updateDraining || gateRes?.updateDraining === true);
      sendJson(res, 200, {
        ok: true,
        draining: effectiveDraining,
        ...(gateRes?.nodePaused !== undefined ? { nodePaused: gateRes.nodePaused } : {}),
        ...(gateRes?.panicEngaged !== undefined ? { panicEngaged: gateRes.panicEngaged } : {}),
        ...(activeTurnCount !== undefined ? { activeTurnCount } : {}),
      });
      return true;
    } catch (err) {
      return sendCaughtRouteError(res, err, 'INTERNAL_ERROR');
    }
  }
  if (pathname !== '/api/desktop/update-check') return false;
  if (method !== 'GET') {
    sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Only GET is supported for /api/desktop/update-check');
    return true;
  }
  if (!checkAuth(ctx, req, res, 'read')) return true;

  const forceRaw = url.searchParams.get('force')?.trim().toLowerCase();
  const force = forceRaw === '1' || forceRaw === 'true';
  const os = url.searchParams.get('platform')?.toLowerCase();
  const cpu = url.searchParams.get('arch')?.toLowerCase();
  const platform = os === 'macos' ? 'darwin' : os === 'windows' ? 'win32' : os;
  const arch = cpu === 'aarch64' ? 'arm64' : cpu === 'x86_64' ? 'x64' : cpu;
  const currentVersion = url.searchParams.get('currentVersion') ?? undefined;
  if ((platform !== undefined && platform !== 'darwin' && platform !== 'win32' && platform !== 'linux') ||
      (arch !== undefined && arch !== 'arm64' && arch !== 'x64') ||
      (currentVersion !== undefined && (currentVersion.length > 128 || !parseSemver(currentVersion)))) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid desktop platform, arch or currentVersion');
    return true;
  }
  const result = await checkDesktopUpdate(ctx, { force, platform, arch, currentVersion });
  sendJson(res, 200, result);
  return true;
}
