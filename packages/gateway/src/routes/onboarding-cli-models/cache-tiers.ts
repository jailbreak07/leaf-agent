import {
  DEFAULT_CLI_AUTH_CACHE_TTL_MS,
  getPassiveCliModelCatalog,
  invalidateCliProbeDiskCache,
  isCliProbeAuthCacheFresh,
  probeOfficialCliAuthStatusAsync,
  readCliProbeDiskCache,
  readPassiveCliDefaultModel,
  resolveHomeDir,
  type CanonicalCliCatalogId,
} from '../../../../node/src/index.ts';
import {
  allowsLocalAmbientCliEnv,
  projectCliAccountUsage,
} from '../../../../platform/src/index.ts';
import {
  MAX_CLI_MODELS_CACHE_ENTRIES,
  getCliGeneration,
  nextCliObservationSeq,
  readSharedShortCliProbeCache,
  setBoundedExpiringCacheEntry,
  type CacheEntry,
} from './cache.ts';
import {
  mergePassiveDefaultIntoLiveModels,
  normalizeModelOptions,
} from './env-and-normalize.ts';
import type {
  CliModelCatalogOption,
  CliModelsProbeResult,
  GatewayCliModelsProber,
} from './types.ts';

export function tryResolveSharedShortCliProbeHit(opts: {
  readonly cliId: CanonicalCliCatalogId;
  readonly candidateBinaryPath: string | null;
  readonly probeCliModels?: GatewayCliModelsProber;
  readonly refresh?: boolean;
  readonly preflight?: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly scanEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly now: () => number;
  readonly started: number;
  readonly ttlMs: number;
  readonly cacheMap: Map<string, CacheEntry>;
  readonly cacheKey: string;
}): CliModelsProbeResult | null {
  if (
    opts.probeCliModels ||
    opts.cliId !== 'cli-antigravity' ||
    !opts.candidateBinaryPath ||
    (opts.refresh && !opts.preflight)
  ) {
    return null;
  }
  const sharedHit = readSharedShortCliProbeCache({
    cliId: opts.cliId,
    binaryPath: opts.candidateBinaryPath,
    env: opts.scanEnv,
    platform: opts.platform,
    now: opts.now,
  });
  if (!sharedHit || sharedHit.models.length === 0 || sharedHit.catalogOrigin !== 'oar_acp') return null;

  const passive = getPassiveCliModelCatalog(opts.cliId, { env: opts.env });
  const merged = mergePassiveDefaultIntoLiveModels(
    [...sharedHit.models],
    sharedHit.defaultModel,
    passive?.configuredModel ?? null,
  );
  const sharedResult: CliModelsProbeResult = {
    ok: true,
    cliId: opts.cliId,
    source: 'live',
    authState: 'authenticated',
    installationState: 'available',
    ...(sharedHit.version ? { version: sharedHit.version } : {}),
    binaryPath: sharedHit.binaryPath,
    defaultModel: merged.defaultModel,
    models: merged.models,
    ...(sharedHit.subscriptionType ? { subscriptionType: sharedHit.subscriptionType } : {}),
    ...(sharedHit.subscriptionExpiresAt ? { subscriptionExpiresAt: sharedHit.subscriptionExpiresAt } : {}),
    ...(sharedHit.accountUsage ? { accountUsage: sharedHit.accountUsage } : {}),
    cached: true,
    cacheSource: 'memory',
    binaryFingerprint: sharedHit.fingerprint,
    latencyMs: Math.max(1, opts.now() - opts.started),
  };
  const sharedNow = opts.now();
  setBoundedExpiringCacheEntry(
    opts.cacheMap,
    opts.cacheKey,
    {
      probedAt: sharedHit.verifiedAt,
      seq: sharedHit.seq,
      expiresAt: Math.min(sharedHit.expiresAt, sharedNow + opts.ttlMs),
      fingerprint: sharedHit.fingerprint,
      authVerifiedAt: sharedHit.verifiedAt,
      result: { ...sharedResult, cached: false, cacheSource: 'none' },
    },
    sharedNow,
    MAX_CLI_MODELS_CACHE_ENTRIES,
  );
  return sharedResult;
}

export function tryResolvePreviewCliModels(opts: {
  readonly cliId: CanonicalCliCatalogId;
  readonly cacheCwd: string;
  readonly candidateBinaryPath: string;
  readonly cachePath?: string;
  readonly diskCacheEnabled: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly now: () => number;
  readonly started: number;
  readonly authCacheTtlMs?: number;
}): CliModelsProbeResult | null {
  const diskEntry = opts.diskCacheEnabled
    ? readCliProbeDiskCache<CliModelsProbeResult>({
        cliId: opts.cliId,
        cwd: opts.cacheCwd,
        binaryPath: opts.candidateBinaryPath,
        cachePath: opts.cachePath,
        env: opts.env,
        platform: opts.platform,
        now: opts.now,
      }).entry
    : undefined;
  const disk = diskEntry?.data;
  const diskAuthFresh =
    disk?.cliId === opts.cliId &&
    disk.authState === 'authenticated' &&
    isCliProbeAuthCacheFresh(diskEntry, opts.now(), opts.authCacheTtlMs ?? DEFAULT_CLI_AUTH_CACHE_TTL_MS);
  const live = disk?.cliId === opts.cliId && disk.authState === 'authenticated' && disk.source === 'live'
    ? normalizeModelOptions(disk.models, 'live').filter(m => m.source === 'live')
    : [];
  // A disabled entry must not reappear via the configured default.
  const configured = live.length ? null : readPassiveCliDefaultModel(opts.cliId, { env: opts.env, platform: opts.platform }).model;
  const models: CliModelCatalogOption[] = configured
    ? [{ id: configured, source: 'local_config', isDefault: true }]
    : live.filter(m => !m.disabledReason);
  if (!models.length) return null;

  const previewUsage = !configured && diskAuthFresh ? projectCliAccountUsage(disk?.accountUsage) : undefined;
  return {
    ok: true,
    cliId: opts.cliId,
    preview: true,
    authState: 'unknown',
    source: configured ? 'local_config' : 'live',
    models,
    defaultModel: configured ?? models.find(m => m.id === disk?.defaultModel || m.isDefault)?.id ?? null,
    ...(!configured && diskAuthFresh && disk?.subscriptionType ? { subscriptionType: disk.subscriptionType } : {}),
    ...(!configured && diskAuthFresh && disk?.subscriptionExpiresAt ? { subscriptionExpiresAt: disk.subscriptionExpiresAt } : {}),
    ...(previewUsage ? { accountUsage: previewUsage } : {}),
    cached: !configured,
    cacheSource: configured ? 'none' : 'disk',
    latencyMs: Math.max(1, opts.now() - opts.started),
  };
}

export type DiskCacheReadOutcome =
  | { readonly kind: 'hit'; readonly result: CliModelsProbeResult }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'retry' }
  | { readonly kind: 'miss' };

type DiskCacheEntryRecord = NonNullable<ReturnType<typeof readCliProbeDiskCache<CliModelsProbeResult>>['entry']>;

function commitAndBuildDiskCacheResult(opts: {
  readonly entry: DiskCacheEntryRecord;
  readonly liveVerifiedNow: boolean;
  readonly now: () => number;
  readonly started: number;
  readonly ttlMs: number;
  readonly cacheMap: Map<string, CacheEntry>;
  readonly cacheKey: string;
}): CliModelsProbeResult {
  const projectedUsage = projectCliAccountUsage(opts.entry.data.accountUsage);
  const sanitizedDiskData: CliModelsProbeResult = {
    ...opts.entry.data,
    ...(projectedUsage ? { accountUsage: projectedUsage } : { accountUsage: undefined }),
  };
  const diskResult: CliModelsProbeResult = {
    ...sanitizedDiskData,
    cached: true,
    cacheSource: 'disk',
    binaryFingerprint: opts.entry.fingerprint,
    latencyMs: Math.max(1, opts.now() - opts.started),
  };
  const diskNow = opts.now();
  setBoundedExpiringCacheEntry(
    opts.cacheMap,
    opts.cacheKey,
    {
      probedAt: opts.liveVerifiedNow ? diskNow : opts.entry.cachedAt,
      seq: opts.liveVerifiedNow ? nextCliObservationSeq() : 0,
      expiresAt: Math.min(opts.entry.expiresAt, diskNow + opts.ttlMs),
      fingerprint: opts.entry.fingerprint,
      result: sanitizedDiskData,
    },
    diskNow,
    MAX_CLI_MODELS_CACHE_ENTRIES,
  );
  return diskResult;
}

export type SyncDiskCacheProbe =
  | { readonly kind: 'hit'; readonly result: CliModelsProbeResult }
  | { readonly kind: 'miss' }
  | { readonly kind: 'needs_auth_recheck'; readonly entry: DiskCacheEntryRecord };

/**
 * Synchronous fast-path disk cache lookup so misses and fresh hits NEVER yield a
 * microtask before `inFlightMap.set(...)` registers single-flight deduplication.
 */
export function readDiskCachedCliModelsSync(opts: {
  readonly cliId: CanonicalCliCatalogId;
  readonly cacheCwd: string;
  readonly candidateBinaryPath: string;
  readonly cachePath?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly scanEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly now: () => number;
  readonly started: number;
  readonly ttlMs: number;
  readonly authCacheTtlMs?: number;
  readonly probeCliModels?: GatewayCliModelsProber;
  readonly cacheMap: Map<string, CacheEntry>;
  readonly cacheKey: string;
}): SyncDiskCacheProbe {
  const disk = readCliProbeDiskCache<CliModelsProbeResult>({
    cliId: opts.cliId,
    cwd: opts.cacheCwd,
    binaryPath: opts.candidateBinaryPath,
    cachePath: opts.cachePath,
    env: opts.env,
    platform: opts.platform,
    now: opts.now,
  });
  if (!disk.hit || !disk.entry) return { kind: 'miss' };

  const authFresh =
    disk.entry.data.authState !== 'authenticated' ||
    isCliProbeAuthCacheFresh(disk.entry, opts.now(), opts.authCacheTtlMs ?? DEFAULT_CLI_AUTH_CACHE_TTL_MS);
  if (authFresh) {
    return {
      kind: 'hit',
      result: commitAndBuildDiskCacheResult({
        entry: disk.entry,
        liveVerifiedNow: false,
        now: opts.now,
        started: opts.started,
        ttlMs: opts.ttlMs,
        cacheMap: opts.cacheMap,
        cacheKey: opts.cacheKey,
      }),
    };
  }
  if (!opts.probeCliModels && opts.scanEnv.LEAF_SKIP_CLI_AUTH_PROBE?.trim() !== '1') {
    return { kind: 'needs_auth_recheck', entry: disk.entry };
  }
  return { kind: 'miss' };
}

export async function revalidateDiskCachedCliModelsAuth(opts: {
  readonly entry: DiskCacheEntryRecord;
  readonly cliId: CanonicalCliCatalogId;
  readonly shortId: ReturnType<typeof import('../../../../node/src/index.ts').cliCatalogIdToShortId>;
  readonly candidateBinaryPath: string;
  readonly cachePath?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly scanEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly now: () => number;
  readonly started: number;
  readonly ttlMs: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly bucket: object;
  readonly currentGeneration: number;
  readonly cacheMap: Map<string, CacheEntry>;
  readonly cacheKey: string;
}): Promise<DiskCacheReadOutcome> {
  const preserveAmbientProviderKeys = allowsLocalAmbientCliEnv(opts.scanEnv);
  const { status: verifiedAuth } = await probeOfficialCliAuthStatusAsync(opts.shortId, opts.candidateBinaryPath, {
    env: opts.scanEnv,
    platform: opts.platform,
    homeDir: resolveHomeDir({ env: opts.scanEnv, platform: opts.platform }),
    preserveAmbientProviderKeys,
    cliAuthProbeTimeoutMs: Math.min(opts.timeoutMs, 5_000),
    signal: opts.signal,
  });
  if (opts.signal?.aborted) return { kind: 'aborted' };
  if (getCliGeneration(opts.bucket, opts.cliId) !== opts.currentGeneration) return { kind: 'retry' };
  if (verifiedAuth === 'authenticated') {
    return {
      kind: 'hit',
      result: commitAndBuildDiskCacheResult({
        entry: opts.entry,
        liveVerifiedNow: true,
        now: opts.now,
        started: opts.started,
        ttlMs: opts.ttlMs,
        cacheMap: opts.cacheMap,
        cacheKey: opts.cacheKey,
      }),
    };
  }
  if (verifiedAuth === 'unauthenticated') {
    invalidateCliProbeDiskCache({
      cliId: opts.cliId,
      cachePath: opts.cachePath,
      env: opts.env,
      platform: opts.platform,
      now: opts.now,
    });
  }
  return { kind: 'miss' };
}
