import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  SsrfBlockedError,
  fetchWithSsrfGuard,
  findBlockedPublicAddressReason,
} from '../../../../platform/src/ssrf.ts';
import type { GatewayRoStore } from '../../ro-store.ts';
import type { RouteContext } from '../context.ts';
import { resolveAppVersionAndCommit } from '../onboarding.ts';
import {
  DEFAULT_UPDATE_ERROR_TTL_MS, DEFAULT_UPDATE_CHECK_TTL_MS, DEFAULT_UPDATE_CHECK_TIMEOUT_MS, MAX_MANIFEST_BYTES,
  DEFAULT_UPDATE_MANIFEST_URL, DEFAULT_UPDATE_DOWNLOAD_URL,
  type DesktopUpdateCheckResult, type LinuxPackageProbeOptions, type CheckDesktopUpdateOptions,
} from './types.ts';
import {
  isNewerVersion, parseSemver, parseUpdateManifestWithReason,
  resolveLinuxPackagePreference, sanitizeHttpUrl, normalizeBuildSeq,
} from './manifest.ts';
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
  if (err instanceof SsrfBlockedError) return 'error';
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
  try {
    const blockedReason = findBlockedPublicAddressReason(new URL(manifestUrl).hostname);
    if (blockedReason) {
      return unavailable('error', '更新清单地址属于受保护或非法网段，已跳过检查');
    }
  } catch {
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

    const fetchUpdateText = async (
      targetUrl: string,
      accept?: string,
    ): Promise<{ ok: boolean; status: number; text: string }> => {
      await using guarded = await fetchWithSsrfGuard(
        targetUrl,
        {
          method: 'GET',
          headers: buildUpdateFetchHeaders(targetUrl, currentVersion, githubUpdateToken, accept),
          signal: controller.signal,
        },
        {
          fetchImpl,
          env,
          addressPolicy: 'public',
          maxRedirects: 5,
        },
      );
      const { response } = guarded;
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, status: response.status, text: '' };
      }
      const text = await readResponseTextBounded(response, MAX_MANIFEST_BYTES);
      return { ok: true, status: response.status, text };
    };

    try {
      let response = await fetchUpdateText(manifestUrl);

      let json: unknown;
      let hasParsedJson = false;

      // Private GitHub repositories return 404 on unauthenticated or Bearer-header web release URLs.
      // When LEAF_GITHUB_UPDATE_TOKEN is configured, fall back to the GitHub Releases REST API to
      // fetch the private release asset (e.g. latest.json) or release metadata.
      if (!response.ok && (response.status === 404 || response.status === 401) && githubUpdateToken) {
        const ghAsset = parseGitHubLatestReleaseAssetUrl(manifestUrl);
        if (ghAsset) {
          const releaseApiUrl = `https://api.github.com/repos/${encodeURIComponent(ghAsset.owner)}/${encodeURIComponent(ghAsset.repo)}/releases/latest`;
          const apiRes = await fetchUpdateText(releaseApiUrl, 'application/vnd.github+json');
          if (apiRes.ok) {
            let releaseJson: unknown;
            try {
              releaseJson = JSON.parse(apiRes.text);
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
              response = await fetchUpdateText(assetApiUrl, 'application/octet-stream');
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
        try {
          json = JSON.parse(response.text);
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
