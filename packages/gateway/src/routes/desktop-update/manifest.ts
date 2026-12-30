import fs from 'node:fs';
import {
  DEFAULT_UPDATE_DOWNLOAD_URL, DEFAULT_UPDATE_MANIFEST_URL, MAX_RELEASE_NOTES_CHARS,
  type LinuxPackageFormat, type LinuxPackageProbeOptions,
  type ParsedSemver, type ParsedUpdateManifest,
} from './types.ts';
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

export function normalizeBuildSeq(raw: unknown): number | null {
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
