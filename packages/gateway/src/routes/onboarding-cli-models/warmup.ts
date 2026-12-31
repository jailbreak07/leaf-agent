import {
  cliCatalogIdToShortId,
  cliDispatchBlockReason,
  isBlankLocalCliProfile,
  isCliProbeAuthCacheFresh,
  normalizeCliCatalogId,
  readCliProbeDiskCache,
  resolveCodingCliBinaryPath,
  resolveHomeDir,
  resolvePlatformScanEnv,
} from '../../../../node/src/index.ts';
import { CANONICAL_CLI_FAMILIES } from '../../../../platform/src/index.ts';
import { resolveCliModelsCatalog } from './catalog-resolver.ts';
import type { WarmCliCatalogHarness, WarmCliCatalogsOptions } from './types.ts';

// Never downgrade a saved CLI selection to "needs_sign_in" on a passive scan.
// Its login may be provided by a wrapper or a nonstandard profile location.
export function canDeferBlankCliProfiles(settings: Record<string, unknown>): boolean {
  return !settings['desktop.imports'] && !settings.onboardingCompleted &&
    !settings.rootRuntime && !settings['runtime.root'];
}

/**
 * Lightweight background warmup/renewal for installed, authorized CLI catalogs.
 * Reuses the sanitized, single-flight onboarding prober and skips entries whose
 * authenticated disk cache is still fresh.
 */
export async function warmCliCatalogs(opts: WarmCliCatalogsOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  if (
    opts.signal?.aborted ||
    env.LEAF_SKIP_CLI_AUTH_PROBE?.trim() === '1' ||
    env.LEAF_MODEL_PROVIDER?.trim().toLowerCase() === 'mock' ||
    env.LEAF_TEST_FORCE_DRIVER?.trim().toLowerCase() === 'mock'
  ) {
    return;
  }
  const settings = opts.settings ?? {};
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? Date.now;
  const workspaceDir = typeof settings.workspaceDir === 'string' ? settings.workspaceDir : undefined;
  const scanEnv = resolvePlatformScanEnv(env, undefined, platform);
  const candidates: readonly WarmCliCatalogHarness[] = opts.harnesses
    ? opts.harnesses
    : CANONICAL_CLI_FAMILIES.map((name) => {
        const binaryPath = resolveCodingCliBinaryPath(name, scanEnv, platform);
        return { name, path: binaryPath, found: Boolean(binaryPath) };
      });
  await Promise.allSettled(
    candidates.map(async ({ name, path: binaryPath, found }) => {
      if (opts.signal?.aborted) return;
      const cliId = normalizeCliCatalogId(name);
      if (!found || !binaryPath || !cliId || cliDispatchBlockReason(settings, name)) return;
      const { entry } = readCliProbeDiskCache<{ authState?: string }>({
        cliId,
        binaryPath,
        env,
        platform,
        cachePath: opts.cachePath,
        cwd: workspaceDir || resolveHomeDir({ env, platform }),
        allowOtherCwds: true,
        now,
      });
      if (entry?.data?.authState === 'authenticated' && isCliProbeAuthCacheFresh(entry, now())) return;
      // Warming before the first inventory can itself create CLI profile directories.
      // Preserve configured imports and cache renewal, but leave a new home untouched.
      if (!entry && canDeferBlankCliProfiles(settings) &&
          isBlankLocalCliProfile(cliCatalogIdToShortId(cliId), scanEnv, platform)) return;
      if (opts.signal?.aborted) return;
      await resolveCliModelsCatalog({
        cliId,
        workspaceDir,
        env,
        platform,
        probeCliModels: opts.probeCliModels,
        cachePath: opts.cachePath,
        signal: opts.signal,
        refresh: !!entry,
        now,
      });
    }),
  );
}
