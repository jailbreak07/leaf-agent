import {
  buildCliProbeTimeoutDiagnostics,
  cliCatalogIdToShortId,
  cliProbeProfileKey,
  computeBinaryFingerprint,
  getPassiveCliModelCatalog,
  invalidateCliProbeDiskCache,
  resolveCodingCliBinaryPath,
  resolvePlatformScanEnv,
  sanitizeCliModelId,
  writeCliProbeDiskCache,
  type CanonicalCliCatalogId,
} from '../../../../node/src/index.ts';
import {
  allowsLocalAmbientCliEnv,
  projectCliAccountUsage,
  redactSecrets,
} from '../../../../platform/src/index.ts';
import {
  DEFAULT_CACHE_BUCKET,
  MAX_CLI_MODELS_CACHE_ENTRIES,
  awaitInFlightWithSignal,
  bumpCliGeneration,
  getCacheMap,
  getCliGeneration,
  getInFlightMap,
  nextCliObservationSeq,
  setBoundedExpiringCacheEntry,
  type CacheEntry,
  type InFlightEntry,
} from './cache.ts';
import {
  readDiskCachedCliModelsSync,
  revalidateDiskCachedCliModelsAuth,
  tryResolvePreviewCliModels,
  tryResolveSharedShortCliProbeHit,
} from './cache-tiers.ts';
import {
  buildFallbackResult,
  mergePassiveDefaultIntoLiveModels,
  normalizeModelOptions,
  resolveCliModelsCacheCwd,
  resolveSafeOnboardingCwd,
  runWithTimeout,
  sanitizeCliModelsProbeEnv,
} from './env-and-normalize.ts';
import { probeOarCliModels } from './oar-probe.ts';
import {
  CLI_MODELS_CACHE_TTL_MS,
  CLI_MODELS_UNKNOWN_CACHE_TTL_MS,
  PREFLIGHT_MAX_AGE_MS,
  resolveEffectiveCliModelsTimeoutMs,
  type CliModelsProbeRequest,
  type CliModelsProbeResult,
  type GatewayCliModelsProber,
} from './types.ts';

export async function resolveCliModelsCatalog(opts: {
  cliId: CanonicalCliCatalogId;
  workspaceDir?: string;
  binaryPath?: string;
  refresh?: boolean;
  /** Settings can paint a model-only snapshot, then join a live probe for account facts. */
  catalogMode?: 'preview' | 'revalidate';
  /** Only the final onboarding check may reuse a recent live verification on refresh. */
  preflight?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  probeCliModels?: GatewayCliModelsProber;
  cachePath?: string;
  useDiskCache?: boolean;
  now?: () => number;
  ttlMs?: number;
  authCacheTtlMs?: number;
}): Promise<CliModelsProbeResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  // The desktop can hydrate its shared environment while this probe is in flight.
  // Persist the result under the same profile that started the probe.
  const env = { ...(opts.env ?? process.env) };
  const platform = opts.platform ?? process.platform;
  const ttlMs = opts.ttlMs ?? CLI_MODELS_CACHE_TTL_MS;
  const timeoutMs = resolveEffectiveCliModelsTimeoutMs(opts.cliId, opts.timeoutMs);
  const cwd = resolveSafeOnboardingCwd(opts.workspaceDir, env, platform);
  const cacheCwd = resolveCliModelsCacheCwd(opts.workspaceDir, env, platform);
  const bucket: object = opts.probeCliModels ?? DEFAULT_CACHE_BUCKET;
  const cacheMap = getCacheMap(bucket);
  const inFlightMap = getInFlightMap(bucket);
  const cacheKey = `${opts.cliId}|${cliProbeProfileKey(env, platform)}|${cacheCwd}`;
  const shortId = cliCatalogIdToShortId(opts.cliId);
  const scanEnv = resolvePlatformScanEnv(env, undefined, platform);
  const candidateBinaryPath =
    opts.binaryPath?.trim() || resolveCodingCliBinaryPath(shortId, scanEnv, platform) || null;
  const currentFingerprint = candidateBinaryPath
    ? computeBinaryFingerprint(candidateBinaryPath, { platform })
    : null;
  const diskCacheEnabled = opts.useDiskCache !== false;

  const currentGeneration = getCliGeneration(bucket, opts.cliId);
  const refresh = opts.refresh || opts.preflight;
  const cached = cacheMap.get(cacheKey);
  if (cached && cached.expiresAt <= started) {
    cacheMap.delete(cacheKey);
  }
  const fingerprintMatches = currentFingerprint !== null && cached?.fingerprint === currentFingerprint.key;
  const freshForPreflight = opts.preflight && fingerprintMatches && cached?.authVerifiedAt !== undefined &&
    started >= cached.authVerifiedAt && started - cached.authVerifiedAt < PREFLIGHT_MAX_AGE_MS;
  if (cached && cached.expiresAt > started &&
      (freshForPreflight || (!refresh && (!cached.fingerprint || fingerprintMatches)))) {
    cacheMap.delete(cacheKey);
    cacheMap.set(cacheKey, cached);
    return {
      ...cached.result,
      cached: true,
      cacheSource: 'memory',
      latencyMs: Math.max(1, now() - started),
    };
  }

  // Reuse a fresh local-tools `agy models` live scan within the short TTL so the wizard
  // does not run two slow Antigravity probes back-to-back.
  const sharedHit = tryResolveSharedShortCliProbeHit({
    cliId: opts.cliId,
    candidateBinaryPath,
    probeCliModels: opts.probeCliModels,
    refresh: opts.refresh,
    preflight: opts.preflight,
    env,
    scanEnv,
    platform,
    now,
    started,
    ttlMs,
    cacheMap,
    cacheKey,
  });
  if (sharedHit) return sharedHit;

  // Never promote an unverified snapshot into the auth/usage caches. Even when
  // another caller is probing, the picker can render before that probe finishes.
  if (!refresh && opts.catalogMode === 'preview' && currentFingerprint && candidateBinaryPath) {
    const preview = tryResolvePreviewCliModels({
      cliId: opts.cliId,
      cacheCwd,
      candidateBinaryPath,
      cachePath: opts.cachePath,
      diskCacheEnabled,
      env,
      platform,
      now,
      started,
      authCacheTtlMs: opts.authCacheTtlMs,
    });
    if (preview) return preview;
  }

  const revalidate = !refresh && opts.catalogMode !== undefined;
  const buildAbortedFallback = (): CliModelsProbeResult =>
    buildFallbackResult(opts.cliId, env, Math.max(1, now() - started), {
      authState: 'unknown',
      ...(candidateBinaryPath ? { binaryPath: candidateBinaryPath } : {}),
      timedOut: true,
      note: '模型探测已取消',
    });

  if (opts.signal?.aborted) return buildAbortedFallback();

  if (!refresh) {
    const pending = inFlightMap.get(cacheKey);
    if (pending && pending.generation === currentGeneration && !pending.controller.signal.aborted) {
      pending.waiters += 1;
      const shared = await awaitInFlightWithSignal(pending, opts.signal, buildAbortedFallback);
      return {
        ...shared,
        cached: !opts.signal?.aborted,
        cacheSource: opts.signal?.aborted ? 'none' : (shared.cacheSource ?? 'memory'),
        latencyMs: Math.max(1, now() - started),
      };
    }

    // Serve fresh disk cache entries immediately (including preserved subscription/usage metadata)
    // so restarts and Settings opens avoid redundant cold CLI probes while revalidating in background.
    if (!revalidate && diskCacheEnabled && candidateBinaryPath) {
      const syncDisk = readDiskCachedCliModelsSync({
        cliId: opts.cliId,
        cacheCwd,
        candidateBinaryPath,
        cachePath: opts.cachePath,
        env,
        scanEnv,
        platform,
        now,
        started,
        ttlMs,
        authCacheTtlMs: opts.authCacheTtlMs,
        probeCliModels: opts.probeCliModels,
        cacheMap,
        cacheKey,
      });
      if (syncDisk.kind === 'hit') return syncDisk.result;
      if (syncDisk.kind === 'needs_auth_recheck') {
        const diskOutcome = await revalidateDiskCachedCliModelsAuth({
          entry: syncDisk.entry,
          cliId: opts.cliId,
          shortId,
          candidateBinaryPath,
          cachePath: opts.cachePath,
          env,
          scanEnv,
          platform,
          now,
          started,
          ttlMs,
          timeoutMs,
          signal: opts.signal,
          bucket,
          currentGeneration,
          cacheMap,
          cacheKey,
        });
        if (diskOutcome.kind === 'aborted') return buildAbortedFallback();
        if (diskOutcome.kind === 'retry') return resolveCliModelsCatalog(opts);
        if (diskOutcome.kind === 'hit') return diskOutcome.result;
      }
    }
  }

  // Generations fence in-flight writes. Keep committed snapshots readable until
  // the newest refresh has a definite result, including during timeouts.
  const probeGeneration = refresh ? bumpCliGeneration(bucket, opts.cliId) : currentGeneration;
  function commitSnapshot(entry: CacheEntry): boolean {
    if (getCliGeneration(bucket, opts.cliId) !== probeGeneration) return false;
    if (refresh) {
      for (const key of cacheMap.keys()) {
        if (key !== cacheKey && key.startsWith(`${opts.cliId}|`)) cacheMap.delete(key);
      }
    }
    setBoundedExpiringCacheEntry(
      cacheMap,
      cacheKey,
      entry,
      now(),
      MAX_CLI_MODELS_CACHE_ENTRIES,
    );
    return true;
  }

  function shouldPreserveAuthenticatedSnapshot(atMs: number): boolean {
    if (!refresh && !revalidate) return false;
    const current = cacheMap.get(cacheKey);
    if (!current || current.expiresAt <= atMs || current.result.authState !== 'authenticated') return false;
    return !current.fingerprint || (currentFingerprint !== null && current.fingerprint === currentFingerprint.key);
  }

  const probeController = new AbortController();
  const skipAuthProbe = scanEnv.LEAF_SKIP_CLI_AUTH_PROBE?.trim() === '1';
  const preserveAmbientProviderKeys = allowsLocalAmbientCliEnv(scanEnv);
  const probeEnv = sanitizeCliModelsProbeEnv(scanEnv, { preserveAmbientProviderKeys });
  const customProber = opts.probeCliModels;
  async function runProbe(): Promise<CliModelsProbeResult> {
    try {
      const raced = await runWithTimeout(
        (signal) => {
          const probeReq: CliModelsProbeRequest = {
            cliId: opts.cliId,
            workspaceDir: cwd,
            ...(opts.binaryPath ? { binaryPath: opts.binaryPath } : {}),
            refresh,
            timeoutMs,
            env: probeEnv,
            signal,
          };
          return customProber
            ? customProber(probeReq)
            : probeOarCliModels(probeReq, {
                preResolvedScanEnv: true,
                platform,
                candidate: candidateBinaryPath,
                skipAuthProbe,
                poolSourceEnv: scanEnv,
              });
        },
        timeoutMs,
        probeController.signal,
      );

      const elapsed = Math.max(1, now() - started);
      if (raced.timedOut) {
        if (raced.aborted) return buildAbortedFallback();
        const diag = buildCliProbeTimeoutDiagnostics(opts.cliId, elapsed);
        return buildFallbackResult(opts.cliId, env, elapsed, {
          authState: 'unknown',
          ...(candidateBinaryPath ? { binaryPath: candidateBinaryPath } : {}),
          timedOut: true,
          diagnosticHints: diag.diagnosticHints,
          note: diag.note,
        });
      }

      const raw = raced.value;
      if (!raw) {
        const fallback = buildFallbackResult(opts.cliId, env, elapsed, {
          ...(candidateBinaryPath ? { binaryPath: candidateBinaryPath } : {}),
        });
        const atMs = now();
        if (!shouldPreserveAuthenticatedSnapshot(atMs)) {
          commitSnapshot({
            probedAt: atMs,
            seq: nextCliObservationSeq(),
            expiresAt: atMs + Math.min(ttlMs, CLI_MODELS_UNKNOWN_CACHE_TTL_MS),
            fingerprint: currentFingerprint?.key ?? null,
            result: fallback,
          });
        }
        return fallback;
      }

      const authState =
        raw.authState === 'authenticated' || raw.authState === 'unauthenticated' || raw.authState === 'unknown'
          ? raw.authState
          : 'unknown';
      const installationState =
        raw.installationState === 'available' ||
        raw.installationState === 'unsupported' ||
        raw.installationState === 'not_found'
          ? raw.installationState
          : undefined;
      const installationCode =
        typeof raw.installationCode === 'string' && raw.installationCode.trim()
          ? raw.installationCode.trim()
          : undefined;
      const version =
        typeof raw.version === 'string' && raw.version.trim()
          ? raw.version.trim()
          : raw.version === null
            ? null
            : undefined;
      const binaryPath =
        typeof raw.binaryPath === 'string' && raw.binaryPath.trim()
          ? raw.binaryPath.trim()
          : raw.binaryPath === null
            ? null
            : undefined;
      const fallbackModelSource = raw.source && raw.source !== 'none' ? raw.source : 'live';
      const normalizedModels = normalizeModelOptions(raw.models, fallbackModelSource);
      const passive = getPassiveCliModelCatalog(opts.cliId, { env });
      const effectiveBinaryPath = binaryPath ?? candidateBinaryPath ?? null;
      const effectiveFingerprint = effectiveBinaryPath
        ? computeBinaryFingerprint(effectiveBinaryPath, { platform })
        : null;

      // The catalog source describes model names, not how login was checked.
      // A live agy auth probe can succeed even if ACP supplied no model menu.
      const verifiedAuth = authState === 'authenticated' && raw.ok !== false && !raw.cached && !raw.timedOut &&
        currentFingerprint !== null && currentFingerprint.key === effectiveFingerprint?.key;
      const subscription = authState === 'authenticated' ? {
        subscriptionType: raw.subscriptionType,
        subscriptionExpiresAt: raw.subscriptionExpiresAt,
        accountUsage: projectCliAccountUsage(raw.accountUsage),
      } : {};

      if (normalizedModels.length > 0 && raw.source !== 'curated' && raw.source !== 'none') {
        const merged = mergePassiveDefaultIntoLiveModels(
          normalizedModels,
          sanitizeCliModelId(raw.defaultModel),
          passive?.configuredModel ?? null,
        );
        const finalResult: CliModelsProbeResult = {
          ok: true,
          cliId: opts.cliId,
          source: raw.source === 'local_config' ? 'local_config' : 'live',
          authState,
          ...(installationState ? { installationState } : {}),
          ...(installationCode ? { installationCode } : {}),
          ...(version !== undefined ? { version } : {}),
          ...(binaryPath !== undefined ? { binaryPath } : effectiveBinaryPath ? { binaryPath: effectiveBinaryPath } : {}),
          defaultModel: merged.defaultModel,
          models: merged.models,
          ...subscription,
          cached: false,
          cacheSource: 'none',
          ...(effectiveFingerprint ? { binaryFingerprint: effectiveFingerprint.key } : {}),
          latencyMs: typeof raw.latencyMs === 'number' && Number.isFinite(raw.latencyMs) ? Math.max(1, Math.round(raw.latencyMs)) : elapsed,
          ...(raw.note ? { note: redactSecrets(raw.note) } : {}),
        };
        const verifiedAt = now();
        // An inconclusive refresh is returned to the caller without replacing
        // a fresh authenticated snapshot or extending its verification window.
        if (raw.timedOut || (authState === 'unknown' && shouldPreserveAuthenticatedSnapshot(verifiedAt))) {
          return finalResult;
        }
        const authenticated = authState === 'authenticated';
        const committed = commitSnapshot({
          probedAt: verifiedAt,
          seq: nextCliObservationSeq(),
          expiresAt: verifiedAt + (authenticated ? ttlMs : Math.min(ttlMs, CLI_MODELS_UNKNOWN_CACHE_TTL_MS)),
          fingerprint: effectiveFingerprint?.key ?? null,
          ...(verifiedAuth ? { authVerifiedAt: verifiedAt } : {}),
          result: finalResult,
        });
        if (committed && diskCacheEnabled) {
          if (authenticated && effectiveBinaryPath && finalResult.source === 'live') {
            const persistedUsage = projectCliAccountUsage(finalResult.accountUsage);
            writeCliProbeDiskCache({
              cliId: opts.cliId,
              cwd: cacheCwd,
              binaryPath: effectiveBinaryPath,
              // Persist projected non-PII subscription & usage metadata alongside cachedAt
              // so restarts and Settings opens render cached status immediately while revalidating.
              data: {
                ...finalResult,
                ...(persistedUsage ? { accountUsage: persistedUsage } : { accountUsage: undefined }),
              },
              cachePath: opts.cachePath,
              env,
              platform,
              now,
              ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
            });
          } else if ((refresh || revalidate) && authState === 'unauthenticated') {
            invalidateCliProbeDiskCache({ cliId: opts.cliId, cachePath: opts.cachePath, env, platform, now });
          }
        }
        return finalResult;
      }

      const fallback = {
        ...buildFallbackResult(opts.cliId, env, elapsed, {
          authState,
          installationState,
          installationCode,
          version,
          binaryPath,
          timedOut: raw.timedOut === true,
          diagnosticHints: raw.diagnosticHints,
          note: raw.note,
        }),
        ...subscription,
      };
      const unavailable = installationState === 'unsupported' || installationState === 'not_found';
      if (verifiedAuth && installationState === 'available') {
        const verifiedAt = now();
        commitSnapshot({
          probedAt: verifiedAt,
          seq: nextCliObservationSeq(),
          expiresAt: verifiedAt + Math.min(ttlMs, PREFLIGHT_MAX_AGE_MS),
          fingerprint: currentFingerprint.key,
          authVerifiedAt: verifiedAt,
          result: fallback,
        });
      } else if (!raw.timedOut && (authState === 'unauthenticated' || unavailable)) {
        const atMs = now();
        const committed = commitSnapshot({
          probedAt: atMs,
          seq: nextCliObservationSeq(),
          expiresAt: atMs + Math.min(ttlMs, unavailable ? 15_000 : CLI_MODELS_UNKNOWN_CACHE_TTL_MS),
          fingerprint: effectiveFingerprint?.key ?? null,
          result: fallback,
        });
        if (committed && diskCacheEnabled && (refresh || revalidate)) {
          invalidateCliProbeDiskCache({ cliId: opts.cliId, cachePath: opts.cachePath, env, platform, now });
        }
      } else if (!raw.timedOut && authState === 'unknown') {
        const atMs = now();
        if (!shouldPreserveAuthenticatedSnapshot(atMs)) {
          commitSnapshot({
            probedAt: atMs,
            seq: nextCliObservationSeq(),
            expiresAt: atMs + Math.min(ttlMs, CLI_MODELS_UNKNOWN_CACHE_TTL_MS),
            fingerprint: effectiveFingerprint?.key ?? null,
            result: fallback,
          });
        }
      }
      return fallback;
    } catch {
      if (probeController.signal.aborted) return buildAbortedFallback();
      const diag = opts.cliId === 'cli-antigravity' ? buildCliProbeTimeoutDiagnostics(opts.cliId, now() - started) : null;
      const fallback = buildFallbackResult(opts.cliId, env, Math.max(1, now() - started), {
        authState: 'unknown',
        ...(diag ? { diagnosticHints: diag.diagnosticHints } : {}),
        note: '实时模型探测失败，当前展示常用模型预设；可点击「重新检测」重试',
      });
      const atMs = now();
      if (!shouldPreserveAuthenticatedSnapshot(atMs)) {
        commitSnapshot({
          probedAt: atMs,
          seq: nextCliObservationSeq(),
          expiresAt: atMs + Math.min(ttlMs, CLI_MODELS_UNKNOWN_CACHE_TTL_MS),
          fingerprint: currentFingerprint?.key ?? null,
          result: fallback,
        });
      }
      return fallback;
    } finally {
      const active = inFlightMap.get(cacheKey);
      if (active && active.promise === execute) {
        inFlightMap.delete(cacheKey);
      }
    }
  }

  const execute = runProbe();
  const entry: InFlightEntry = {
    generation: probeGeneration,
    promise: execute,
    controller: probeController,
    waiters: 1,
  };
  inFlightMap.set(cacheKey, entry);
  return await awaitInFlightWithSignal(entry, opts.signal, buildAbortedFallback);
}
