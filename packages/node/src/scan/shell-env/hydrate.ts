import { clearEnvDiscoveryCache } from '../../../../platform/src/index.ts';
import { mergeHydratedEnvironment } from './merge-sanitize.ts';
import {
  applySystemProxyFallbackIfNeeded,
  probeUserEnvironmentWithinDeadline,
} from './probe.ts';
import {
  DEFAULT_BACKGROUND_RETRY_DELAY_MS,
  DEFAULT_BACKGROUND_RETRY_MAX_ATTEMPTS,
  DEFAULT_BACKGROUND_RETRY_TERMINATE_GRACE_MS,
  DEFAULT_BACKGROUND_RETRY_TIMEOUT_MS,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_HYDRATION_TIMEOUT_MS,
  DEFAULT_NEGATIVE_CACHE_TTL_MS,
  DEFAULT_TERMINATE_GRACE_MS,
  MAX_HYDRATION_TIMEOUT_MS,
  MIN_HYDRATION_TIMEOUT_MS,
  awaitWithinBudget,
  buildHydrationCacheKey,
  sourceRank,
  type BackgroundRetryOptions,
  type BackgroundRetryState,
  type CacheEntry,
  type HydrateUserEnvironmentOptions,
  type HydratedEnvSource,
  type HydratedEnvironmentResult,
  type HydrationListener,
  type ProbeOutcome,
} from './types.ts';

const hydrationCache = new Map<string, CacheEntry>();
const inFlightHydrations = new Map<string, Promise<ProbeOutcome>>();
const backgroundRetries = new Map<string, BackgroundRetryState>();
const hydrationListeners = new Set<HydrationListener>();

export function onShellEnvHydrated(
  listener: (result: HydratedEnvironmentResult) => void,
  scope?: { baseEnv: NodeJS.ProcessEnv; platform: NodeJS.Platform },
): () => void {
  const scopeKey = scope && buildHydrationCacheKey(scope.platform, scope.baseEnv);
  const subscription: HydrationListener = (result, key, captured) => {
    if (!scope) return listener(result);
    if (key !== scopeKey) return;
    // A retry may be shared by callers with different credentials or inherited PATHs.
    const merged = mergeHydratedEnvironment(scope.baseEnv, captured, scope.platform, { allowSecrets: true });
    listener({ ...result, ...merged });
  };
  hydrationListeners.add(subscription);
  return () => {
    hydrationListeners.delete(subscription);
  };
}

function cancelBackgroundRetry(cacheKey: string): void {
  const existing = backgroundRetries.get(cacheKey);
  if (!existing) return;
  existing.cancelled = true;
  if (existing.timer !== null) {
    clearTimeout(existing.timer);
    existing.timer = null;
  }
  backgroundRetries.delete(cacheKey);
}

export function stopBackgroundShellEnvRetries(): void {
  for (const state of backgroundRetries.values()) {
    state.cancelled = true;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }
  backgroundRetries.clear();
}

export function clearShellEnvHydrationCacheForTests(): void {
  stopBackgroundShellEnvRetries();
  hydrationCache.clear();
  inFlightHydrations.clear();
  hydrationListeners.clear();
  clearEnvDiscoveryCache();
}

export function getShellEnvHydrationCacheSnapshotForTests(): Array<{
  readonly cacheKey: string;
  readonly keys: readonly string[];
  readonly negative: boolean;
  readonly source: HydratedEnvSource;
  readonly expiresAt: number;
}> {
  return [...hydrationCache.entries()].map(([cacheKey, entry]) => ({
    cacheKey,
    keys: entry.capturedEnv ? Object.keys(entry.capturedEnv) : [],
    negative: entry.negative,
    source: entry.source,
    expiresAt: entry.expiresAt,
  }));
}

function storeHydrationCacheEntry(
  cacheKey: string,
  outcome: ProbeOutcome,
  currentNow: number,
  ttlMs: number,
  negativeTtlMs: number,
): void {
  const nextRank = outcome.capturedEnv !== null ? sourceRank(outcome.source) : 0;
  const existing = hydrationCache.get(cacheKey);
  // Higher-rank capture (e.g. full login shell) is never clobbered by a lower-rank fallback while valid.
  if (existing && existing.expiresAt > currentNow && existing.rank > nextRank) {
    return;
  }
  if (outcome.capturedEnv !== null) {
    hydrationCache.set(cacheKey, {
      expiresAt: currentNow + ttlMs,
      // Probe outcomes always provide cacheableEnv. Keep a redacted empty fallback for
      // defensive callers that construct a legacy outcome without it.
      capturedEnv: outcome.cacheableEnv ?? {},
      source: outcome.source,
      rank: nextRank,
      negative: false,
    });
  } else {
    hydrationCache.set(cacheKey, {
      expiresAt: currentNow + negativeTtlMs,
      capturedEnv: null,
      source: 'fallback',
      rank: 0,
      negative: true,
    });
  }
}

function notifyHydrationListeners(
  cacheKey: string,
  captured: Record<string, string>,
  result: HydratedEnvironmentResult,
  onHydrated?: (result: HydratedEnvironmentResult) => void,
): void {
  if (onHydrated) {
    try {
      onHydrated(result);
    } catch {
      // Ignore listener errors
    }
  }
  for (const listener of hydrationListeners) {
    try {
      listener(result, cacheKey, captured);
    } catch {
      // Ignore listener errors
    }
  }
}

function scheduleBackgroundRetryIfNeeded(params: {
  readonly cacheKey: string;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly now: () => number;
  readonly ttlMs: number;
  readonly negativeTtlMs: number;
  readonly useCache: boolean;
  readonly retryOpts: BackgroundRetryOptions;
  readonly oarShellCapture?: HydrateUserEnvironmentOptions['oarShellCapture'];
  readonly posixShellCapture?: HydrateUserEnvironmentOptions['posixShellCapture'];
  readonly launchctlPathProbe?: HydrateUserEnvironmentOptions['launchctlPathProbe'];
  readonly macosPathFiles?: HydrateUserEnvironmentOptions['macosPathFiles'];
  readonly scutilRunner?: HydrateUserEnvironmentOptions['scutilRunner'];
}): void {
  const { cacheKey, baseEnv, platform, now, ttlMs, negativeTtlMs, useCache, retryOpts } = params;
  if (platform === 'win32') return;
  if (backgroundRetries.has(cacheKey)) return;

  const delayMs = Math.max(10, retryOpts.delayMs ?? DEFAULT_BACKGROUND_RETRY_DELAY_MS);
  const maxAttempts = Math.max(1, Math.min(20, retryOpts.maxAttempts ?? DEFAULT_BACKGROUND_RETRY_MAX_ATTEMPTS));
  const retryTimeoutMs = Math.max(
    MIN_HYDRATION_TIMEOUT_MS,
    Math.min(MAX_HYDRATION_TIMEOUT_MS, retryOpts.timeoutMs ?? DEFAULT_BACKGROUND_RETRY_TIMEOUT_MS),
  );
  const retryGraceMs = Math.max(
    50,
    retryOpts.terminateGraceMs ?? DEFAULT_BACKGROUND_RETRY_TERMINATE_GRACE_MS,
  );

  const state: BackgroundRetryState = { timer: null, cancelled: false, attempts: 0 };
  backgroundRetries.set(cacheKey, state);

  const scheduleNext = () => {
    if (state.cancelled || state.attempts >= maxAttempts) {
      if (backgroundRetries.get(cacheKey) === state) {
        backgroundRetries.delete(cacheKey);
      }
      return;
    }
    state.timer = setTimeout(async () => {
      state.timer = null;
      if (state.cancelled) return;
      state.attempts += 1;

      const attemptStartedAt = now();
      const outcome = await probeUserEnvironmentWithinDeadline({
        baseEnv,
        platform,
        timeoutMs: retryTimeoutMs,
        terminateGraceMs: retryGraceMs,
        now,
        oarShellCapture: params.oarShellCapture,
        posixShellCapture: params.posixShellCapture,
        launchctlPathProbe: params.launchctlPathProbe,
        macosPathFiles: params.macosPathFiles,
      });

      if (state.cancelled) return;

      const rank = outcome.capturedEnv !== null ? sourceRank(outcome.source) : 0;
      if (rank >= 2 && outcome.capturedEnv !== null) {
        if (useCache) {
          storeHydrationCacheEntry(cacheKey, outcome, now(), ttlMs, negativeTtlMs);
        }
        if (backgroundRetries.get(cacheKey) === state) {
          backgroundRetries.delete(cacheKey);
        }
        const merged = await applySystemProxyFallbackIfNeeded({
          merged: mergeHydratedEnvironment(baseEnv, outcome.capturedEnv, platform, { allowSecrets: true }),
          platform,
          budgetMs: Math.max(0, attemptStartedAt + retryTimeoutMs - now()),
          oarShellCapture: params.oarShellCapture,
          posixShellCapture: params.posixShellCapture,
          launchctlPathProbe: params.launchctlPathProbe,
          macosPathFiles: params.macosPathFiles,
          scutilRunner: params.scutilRunner,
        });
        if (state.cancelled) return;
        notifyHydrationListeners(
          cacheKey,
          outcome.capturedEnv,
          {
            env: merged.env,
            hydrated: true,
            source: outcome.source,
            appliedKeys: merged.appliedKeys,
          },
          retryOpts.onHydrated,
        );
        return;
      }

      scheduleNext();
    }, delayMs);
    state.timer.unref?.();
  };

  scheduleNext();
}

/**
 * Captures the user's real login shell (POSIX / Fish / Nushell) or Registry + Profile (Windows)
 * environment once with a single shared deadline (`<= timeoutMs`), singleflight deduplication,
 * rank-ordered caching, background self-healing retries for slow profiles, and minimal key
 * retention (`PATH` + `CRITICAL_HYDRATED_ENV_KEYS`).
 * Never throws; on timeout or failure returns `baseEnv` (with macOS UTF-8 locale fallback if needed).
 */
export async function hydrateUserEnvironment(
  opts: HydrateUserEnvironmentOptions = {},
): Promise<HydratedEnvironmentResult> {
  const baseEnv = opts.baseEnv ?? process.env;
  const platform = opts.platform ?? process.platform;
  const timeoutMs = Math.max(
    MIN_HYDRATION_TIMEOUT_MS,
    Math.min(MAX_HYDRATION_TIMEOUT_MS, opts.timeoutMs ?? DEFAULT_HYDRATION_TIMEOUT_MS),
  );
  const terminateGraceMs = Math.max(50, opts.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS);
  const now = opts.now ?? Date.now;
  const startedAtMs = now();
  const remainingBudgetMs = (): number => Math.max(0, startedAtMs + timeoutMs - now());
  const ttlMs = Math.max(0, opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  const negativeTtlMs = Math.max(0, opts.negativeCacheTtlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS);
  const cacheKey = buildHydrationCacheKey(platform, baseEnv);

  const hasCustomSeam = Boolean(
    opts.oarShellCapture ||
      opts.posixShellCapture ||
      opts.launchctlPathProbe ||
      opts.macosPathFiles ||
      opts.scutilRunner ||
      opts.regQueryRunner ||
      opts.windowsPowerShellCapture ||
      opts.windowsGitBashCapture,
  );
  // Explicit `bypassCache: false` opts into cache + singleflight even with test seams.
  const useCache = opts.bypassCache === false ? true : !opts.bypassCache && !hasCustomSeam;

  const finalizeMerged = (captured: Readonly<Record<string, string>>) =>
    applySystemProxyFallbackIfNeeded({
      merged: mergeHydratedEnvironment(baseEnv, captured, platform, { allowSecrets: true }),
      platform,
      budgetMs: remainingBudgetMs(),
      bypassCache: opts.bypassCache,
      oemCodePage: opts.oemCodePage,
      oarShellCapture: opts.oarShellCapture,
      posixShellCapture: opts.posixShellCapture,
      launchctlPathProbe: opts.launchctlPathProbe,
      macosPathFiles: opts.macosPathFiles,
      scutilRunner: opts.scutilRunner,
      regQueryRunner: opts.regQueryRunner,
      windowsPowerShellCapture: opts.windowsPowerShellCapture,
      windowsGitBashCapture: opts.windowsGitBashCapture,
    });

  if (useCache) {
    const cached = hydrationCache.get(cacheKey);
    if (cached && cached.expiresAt > now()) {
      if (cached.negative || cached.capturedEnv === null) {
        const merged = await finalizeMerged({});
        return {
          env: merged.env,
          hydrated: false,
          source: 'fallback',
          appliedKeys: merged.appliedKeys,
        };
      }
      const merged = await finalizeMerged(cached.capturedEnv);
      return {
        env: merged.env,
        hydrated: true,
        source: 'cache',
        appliedKeys: merged.appliedKeys,
      };
    }

    const existingInFlight = inFlightHydrations.get(cacheKey);
    if (existingInFlight) {
      const joined = await awaitWithinBudget(existingInFlight, timeoutMs);
      const outcome: ProbeOutcome =
        joined.status === 'resolved'
          ? joined.value
          : { capturedEnv: null, source: 'fallback' };
      const merged = await finalizeMerged(outcome.capturedEnv ?? {});
      return {
        env: merged.env,
        hydrated: outcome.capturedEnv !== null,
        source: outcome.source,
        appliedKeys: merged.appliedKeys,
      };
    }
  }

  const probePromise = probeUserEnvironmentWithinDeadline({
    baseEnv,
    platform,
    timeoutMs,
    terminateGraceMs,
    now,
    oemCodePage: opts.oemCodePage,
    oarShellCapture: opts.oarShellCapture,
    posixShellCapture: opts.posixShellCapture,
    launchctlPathProbe: opts.launchctlPathProbe,
    macosPathFiles: opts.macosPathFiles,
    regQueryRunner: opts.regQueryRunner,
    windowsPowerShellCapture: opts.windowsPowerShellCapture,
    windowsGitBashCapture: opts.windowsGitBashCapture,
  });

  if (useCache) {
    inFlightHydrations.set(cacheKey, probePromise);
  }

  let outcome: ProbeOutcome;
  try {
    outcome = await probePromise;
    if (useCache) {
      storeHydrationCacheEntry(cacheKey, outcome, now(), ttlMs, negativeTtlMs);
    }
  } finally {
    if (useCache && inFlightHydrations.get(cacheKey) === probePromise) {
      inFlightHydrations.delete(cacheKey);
    }
  }

  // Cancel any pending background retry once a full-rank capture succeeds; otherwise arm
  // background self-healing retries when POSIX login-shell hydration failed or degraded.
  const outcomeRank = outcome.capturedEnv !== null ? sourceRank(outcome.source) : 0;
  if (outcomeRank >= 2) {
    cancelBackgroundRetry(cacheKey);
  }
  const shouldScheduleRetry =
    platform !== 'win32' &&
    outcomeRank < 2 &&
    opts.backgroundRetry !== false &&
    (useCache || typeof opts.backgroundRetry === 'object');
  if (shouldScheduleRetry) {
    scheduleBackgroundRetryIfNeeded({
      cacheKey,
      baseEnv,
      platform,
      now,
      ttlMs,
      negativeTtlMs,
      useCache,
      retryOpts: typeof opts.backgroundRetry === 'object' ? opts.backgroundRetry : {},
      oarShellCapture: opts.oarShellCapture,
      posixShellCapture: opts.posixShellCapture,
      launchctlPathProbe: opts.launchctlPathProbe,
      macosPathFiles: opts.macosPathFiles,
      scutilRunner: opts.scutilRunner,
    });
  }

  const merged = await finalizeMerged(outcome.capturedEnv ?? {});
  return {
    env: merged.env,
    hydrated: outcome.capturedEnv !== null,
    source: outcome.source,
    appliedKeys: merged.appliedKeys,
  };
}

/**
 * Convenience helper for CLI/sidecar startup entrypoints: resolves the hydrated environment
 * unless explicitly skipped (`opts.skip`, `LEAF_SKIP_SHELL_ENV_HYDRATE=1`, or
 * `LEAF_SKIP_SHELL_ENV_HYDRATION=1`). A completed `LEAF_ENV_HYDRATED=1` capture still runs the
 * platform proxy fallback without repeating login-shell hydration.
 */
export async function hydrateProcessEnvIfNeeded(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: Omit<HydrateUserEnvironmentOptions, 'baseEnv'> & {
    skip?: boolean;
    recovery?: { signal: AbortSignal; apply: (env: NodeJS.ProcessEnv) => void };
  } = {},
): Promise<NodeJS.ProcessEnv> {
  if (
    opts.skip === true ||
    baseEnv.LEAF_SKIP_SHELL_ENV_HYDRATE === '1' ||
    baseEnv.LEAF_SKIP_SHELL_ENV_HYDRATION === '1'
  ) {
    return baseEnv;
  }
  const { recovery, skip: _skip, ...options } = opts;
  const platform = options.platform ?? process.platform;
  // Rust performs a bounded login-shell probe before creating the WebView and marks the
  // environment as hydrated. That marker means the shell capture is complete, but it must not
  // suppress the platform proxy fallback. GUI macOS sessions commonly keep proxy settings in
  // scutil and leave HTTP_PROXY/HTTPS_PROXY unset in the login shell.
  if (baseEnv.LEAF_ENV_HYDRATED === '1') {
    const merged = await applySystemProxyFallbackIfNeeded({
      merged: { env: { ...baseEnv }, appliedKeys: [] },
      platform,
      budgetMs: options.timeoutMs ?? DEFAULT_HYDRATION_TIMEOUT_MS,
      bypassCache: options.bypassCache,
      oemCodePage: options.oemCodePage,
      oarShellCapture: options.oarShellCapture,
      posixShellCapture: options.posixShellCapture,
      launchctlPathProbe: options.launchctlPathProbe,
      macosPathFiles: options.macosPathFiles,
      scutilRunner: options.scutilRunner,
      regQueryRunner: options.regQueryRunner,
      windowsPowerShellCapture: options.windowsPowerShellCapture,
      windowsGitBashCapture: options.windowsGitBashCapture,
    });
    return merged.env === baseEnv ? baseEnv : { ...merged.env, LEAF_ENV_HYDRATED: '1' };
  }
  const result = await hydrateUserEnvironment({ ...options, baseEnv });
  // This also covers callers that joined a cached fallback or a shared probe.
  const mayRetry =
    platform !== 'win32' &&
    options.backgroundRetry !== false &&
    ((sourceRank(result.source) < 2 && result.source !== 'cache') ||
      backgroundRetries.has(buildHydrationCacheKey(platform, baseEnv)));
  if (recovery && !recovery.signal.aborted && mayRetry) {
    const unsubscribe = onShellEnvHydrated(
      ({ env }) => recovery.apply({ ...env, LEAF_ENV_HYDRATED: '1' }),
      { baseEnv, platform },
    );
    recovery.signal.addEventListener('abort', unsubscribe, { once: true });
  }
  if (!result.hydrated) {
    // Only filling default macOS LC_CTYPE on a timed-out/empty probe must never
    // poison LEAF_ENV_HYDRATED=1 and permanently short-circuit future probes.
    return result.appliedKeys.length === 0 ? baseEnv : result.env;
  }
  if (platform !== 'win32' && result.source === 'macos_launchctl') {
    // Degraded launchctl PATH-only fallback still arms background login-shell retry;
    // leave LEAF_ENV_HYDRATED unset until full shell hydration succeeds.
    return result.env;
  }
  return {
    ...result.env,
    LEAF_ENV_HYDRATED: '1',
  };
}
