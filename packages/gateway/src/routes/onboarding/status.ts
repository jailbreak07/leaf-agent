import path from 'node:path';
import {
  cliDispatchBlockReason,
  isCliProbeAuthCacheFresh,
  probeOfficialCliAuthStatusAsync,
  readCliProbeDiskCache,
  resolveHomeDir,
  scanCodingClis,
  shortIdToCliCatalogId,
} from '../../../../node/src/index.ts';
import {
  allowsLocalAmbientCliEnv,
  extractPrimaryProviderCredential,
  findProviderBlock,
  isCanonicalCliFamily,
  normalizeCanonicalProviderKey,
  parseCanonicalCliDriverName,
  probePiAiAvailable,
  redactSecrets,
  validateProviderBaseUrl,
  type CanonicalCliFamily,
  type RedactedProviderCredentialSummary,
} from '../../../../platform/src/index.ts';
import { isLocalModelPlaceholderKey, type ProviderStorageKind } from '@leaf/platform/provider-descriptors';
import { isLoopbackAddress, resolveGatewayDataDir, type GatewayConfig } from '../../config.ts';
import { inferRootRuntimeFromModel, isManagedRuntimeMode } from '../../managed-runtime.ts';
import type { RouteContext } from '../context.ts';
import {
  readRecentCliProbeSnapshot,
  readSharedShortCliProbeCache,
  type CliModelsProbeResult,
} from '../onboarding-cli-models.ts';
import { invalidateResponseCacheDomain } from '../response-cache.ts';
import { resolveAppVersionAndCommit } from './app-version.ts';
import { canonicalDesktopCliId } from './desktop-imports.ts';
import { probeDeferredLoopbackReadiness } from './local-models.ts';
import {
  defaultModelForOfficialGatewayProvider,
  readProviderKeysDocSync,
  readRedactedProviderCredentials,
  summarizeProviderCredentials,
} from './provider-credentials.ts';
import { readMergedSettings } from './settings-sync.ts';
import { nonEmpty } from './validation.ts';
import {
  buildWorkspaceQuickPaths,
  containerWorkspaceDir,
  detectLaunchProjectWorkspaceDir,
  evaluateOnboardingWorkspaceStatus,
  resolveEnvHomeDir,
} from './workspace.ts';

const DEFERRED_READY_CACHE_POSITIVE_TTL_MS = 15_000;
const DEFERRED_READY_CACHE_NEGATIVE_TTL_MS = 2_000;

interface DeferredReadinessCacheEntry {
  readonly ready: boolean;
  readonly expiresAt: number;
}

const deferredOnboardingProbeCache = new WeakMap<GatewayConfig, Map<string, DeferredReadinessCacheEntry>>();

function readDeferredProbeCache(config: GatewayConfig, key: string): boolean | undefined {
  const entry = deferredOnboardingProbeCache.get(config)?.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    deferredOnboardingProbeCache.get(config)?.delete(key);
    return undefined;
  }
  return entry.ready;
}

function writeDeferredProbeCache(config: GatewayConfig, key: string, ready: boolean): boolean {
  let map = deferredOnboardingProbeCache.get(config);
  if (!map) {
    map = new Map();
    deferredOnboardingProbeCache.set(config, map);
  }
  const prev = map.get(key)?.ready;
  map.set(key, {
    ready,
    expiresAt: Date.now() + (ready ? DEFERRED_READY_CACHE_POSITIVE_TTL_MS : DEFERRED_READY_CACHE_NEGATIVE_TTL_MS),
  });
  return prev !== ready;
}

function isUsableConfiguredModelId(raw: string | null | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === 'mock' || lower.startsWith('mock/')) return false;
  if (lower === 'api') return false;
  if (/^api:[^/]+\/\s*$/i.test(trimmed)) return false;
  if (lower.startsWith('api:') && !lower.includes('/') && Boolean(normalizeCanonicalProviderKey(lower.slice('api:'.length).trim()))) {
    return false;
  }
  return true;
}

type DeferredOnboardingEvaluation =
  | { readonly ready: boolean; readonly needsAsyncProbe: false }
  | {
      readonly ready: false;
      readonly needsAsyncProbe: true;
      readonly kind: 'cli';
      readonly cacheKey: string;
      readonly cliFamily: CanonicalCliFamily;
      readonly binaryPath?: string;
      readonly homeDir: string;
    }
  | {
      readonly ready: false;
      readonly needsAsyncProbe: true;
      readonly kind: 'loopback';
      readonly cacheKey: string;
      readonly baseUrl: string;
      readonly slotKey?: string;
    };

function evaluateDeferredRuntimeReadinessSync(
  ctx: RouteContext,
  merged: Record<string, unknown>,
): DeferredOnboardingEvaluation {
  const env = ctx.env ?? process.env;
  const rawRootRuntime =
    nonEmpty(merged.rootRuntime)?.toLowerCase() ??
    nonEmpty(merged['runtime.root'])?.toLowerCase() ??
    null;
  const hasExplicitConfigRecord = Boolean(
    rawRootRuntime ||
      nonEmpty(merged.providerKind) ||
      nonEmpty(merged.activeProviderKind) ||
      nonEmpty(merged['model.root']) ||
      nonEmpty(merged.providerBaseUrl),
  );
  if (!hasExplicitConfigRecord) {
    return { ready: false, needsAsyncProbe: false };
  }

  if (rawRootRuntime && rawRootRuntime !== 'api') {
    if (rawRootRuntime === 'harness') {
      return { ready: false, needsAsyncProbe: false };
    }
    const cliFamily = parseCanonicalCliDriverName(rawRootRuntime);
    if (!isCanonicalCliFamily(cliFamily) || cliDispatchBlockReason(merged, cliFamily)) {
      return { ready: false, needsAsyncProbe: false };
    }
    const homeDir = resolveHomeDir({ env, platform: process.platform });
    const cacheKey = `cli:${cliFamily}:${homeDir}`;
    const catalogId = shortIdToCliCatalogId(cliFamily);
    const recentProbe = readRecentCliProbeSnapshot(ctx, catalogId);
    if (recentProbe?.installationState === 'available' && recentProbe.authState === 'authenticated') {
      return { ready: true, needsAsyncProbe: false };
    }
    if (
      recentProbe?.authState === 'unauthenticated' ||
      recentProbe?.installationState === 'not_found' ||
      recentProbe?.installationState === 'unsupported'
    ) {
      return { ready: false, needsAsyncProbe: false };
    }
    const cached = readDeferredProbeCache(ctx.config, cacheKey);
    if (cached !== undefined) {
      return { ready: cached, needsAsyncProbe: false };
    }
    if (ctx.scanLocalOnboardingTools) {
      return {
        ready: false,
        needsAsyncProbe: true,
        kind: 'cli',
        cacheKey,
        cliFamily,
        homeDir,
      };
    }
    const scanned = scanCodingClis({ env, homeDir, platform: process.platform }).find((c) => c.id === cliFamily);
    if (!scanned?.found || !scanned.binaryPath) {
      return { ready: false, needsAsyncProbe: false };
    }
    const shared = readSharedShortCliProbeCache({
      cliId: catalogId,
      binaryPath: scanned.binaryPath,
      env,
      platform: process.platform,
    });
    if (shared && shared.models.length > 0) {
      return { ready: true, needsAsyncProbe: false };
    }
    try {
      const disk = readCliProbeDiskCache<CliModelsProbeResult>({
        cliId: catalogId,
        cwd: homeDir,
        binaryPath: scanned.binaryPath,
        env,
        platform: process.platform,
      });
      if (disk.hit && disk.entry?.data?.authState === 'authenticated' && isCliProbeAuthCacheFresh(disk.entry)) {
        return { ready: true, needsAsyncProbe: false };
      }
    } catch {
      // fall through to async probe on /api/onboarding/status
    }
    return {
      ready: false,
      needsAsyncProbe: true,
      kind: 'cli',
      cacheKey,
      cliFamily,
      binaryPath: scanned.binaryPath,
      homeDir,
    };
  }

  // API runtime mode: require pi-ai, explicit/configured target provider with active credentials, valid baseUrl, and usable model.
  if (!probePiAiAvailable(env)) {
    return { ready: false, needsAsyncProbe: false };
  }
  const doc = ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
  const rawProvider = nonEmpty(merged.activeProviderKind) ?? nonEmpty(merged.providerKind);
  const selectedProvider = rawProvider
    ? normalizeCanonicalProviderKey(rawProvider)
    : normalizeCanonicalProviderKey(doc?.defaultProvider ?? doc?.activeProvider);
  if (!selectedProvider) {
    return { ready: false, needsAsyncProbe: false };
  }
  const providers = summarizeProviderCredentials(doc, env);
  const cred = providers.find((p) => p.provider === selectedProvider && p.configured);
  if (!cred) {
    return { ready: false, needsAsyncProbe: false };
  }
  const block = findProviderBlock(doc?.providers, selectedProvider);
  const { apiKey: slotKey, baseUrl: blockBaseUrl } = extractPrimaryProviderCredential(block);
  const effectiveBaseUrl =
    nonEmpty(merged.providerBaseUrl) ??
    cred.baseUrl ??
    blockBaseUrl ??
    (selectedProvider === 'custom' ? nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL) : undefined);
  if (selectedProvider === 'custom' && !effectiveBaseUrl) {
    return { ready: false, needsAsyncProbe: false };
  }
  const candidateModel =
    nonEmpty(merged['model.root']) ??
    nonEmpty(merged.defaultModel) ??
    nonEmpty(block?.model) ??
    nonEmpty(ctx.config.defaultModel) ??
    defaultModelForOfficialGatewayProvider(selectedProvider, effectiveBaseUrl);
  if (!isUsableConfiguredModelId(candidateModel)) {
    return { ready: false, needsAsyncProbe: false };
  }
  if (effectiveBaseUrl) {
    const checkedUrl = validateProviderBaseUrl(effectiveBaseUrl);
    if (!checkedUrl.ok) {
      return { ready: false, needsAsyncProbe: false };
    }
    if (checkedUrl.isLoopback) {
      const placeholderTag = isLocalModelPlaceholderKey(slotKey) ? slotKey! : 'keyed';
      const cacheKey = `loopback:${checkedUrl.normalized}:${placeholderTag}`;
      const cached = readDeferredProbeCache(ctx.config, cacheKey);
      if (cached !== undefined) {
        return { ready: cached, needsAsyncProbe: false };
      }
      return {
        ready: false,
        needsAsyncProbe: true,
        kind: 'loopback',
        cacheKey,
        baseUrl: checkedUrl.normalized,
        ...(slotKey ? { slotKey } : {}),
      };
    }
  }
  return { ready: true, needsAsyncProbe: false };
}

function evaluateDeferredOnboardingReadinessSync(
  ctx: RouteContext,
  merged: Record<string, unknown>,
): DeferredOnboardingEvaluation {
  const env = ctx.env ?? process.env;
  const hasBoundWorkspace = Boolean(
    nonEmpty(merged.workspaceDir) ||
      (env.LEAF_ISOLATED_INSTANCE === '1' && nonEmpty(env.LEAF_WORKSPACE_DIR)),
  );
  if (!hasBoundWorkspace) {
    return { ready: false, needsAsyncProbe: false };
  }
  return evaluateDeferredRuntimeReadinessSync(ctx, merged);
}

export async function refreshDeferredOnboardingReadiness(ctx: RouteContext): Promise<void> {
  const merged = readMergedSettings(ctx);
  if (merged.onboardingCompleted !== false) return;
  const evalRes = evaluateDeferredRuntimeReadinessSync(ctx, merged);
  if (!evalRes.needsAsyncProbe) return;

  const env = ctx.env ?? process.env;
  let ready = false;
  if (evalRes.kind === 'cli') {
    if (ctx.scanLocalOnboardingTools) {
      try {
        const scanned = await ctx.scanLocalOnboardingTools({
          env,
          platform: process.platform,
          skipLocalModels: true,
        });
        const catalogId = shortIdToCliCatalogId(evalRes.cliFamily);
        const match = scanned.codingClis.find((c) => c.id === catalogId);
        ready = match?.readiness === 'ready';
      } catch {
        ready = false;
      }
    } else if (evalRes.binaryPath) {
      try {
        const probed = await probeOfficialCliAuthStatusAsync(evalRes.cliFamily, evalRes.binaryPath, {
          homeDir: evalRes.homeDir,
          env,
          platform: process.platform,
          preserveAmbientProviderKeys: allowsLocalAmbientCliEnv(env),
        });
        ready = probed.status === 'authenticated';
      } catch {
        ready = false;
      }
    }
  } else {
    ready = await probeDeferredLoopbackReadiness(evalRes.baseUrl, evalRes.slotKey, ctx.fetchImpl);
  }

  const changed = writeDeferredProbeCache(ctx.config, evalRes.cacheKey, ready);
  if (changed) {
    invalidateResponseCacheDomain(ctx.store, 'bootstrap');
  }
}

function mapHostPlatformToOnboardingPlatform(platform: NodeJS.Platform): 'macos' | 'windows' | 'linux' {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

function resolveReadyDeploymentEnvApiProvider(
  ctx: RouteContext,
  merged: Record<string, unknown>,
  providers: readonly RedactedProviderCredentialSummary[],
): { provider: ProviderStorageKind; model: string; baseUrl: string | null } | null {
  const env = ctx.env ?? process.env;
  const isExplicitEnvDeployment =
    nonEmpty(env.LEAF_MODE)?.toLowerCase() === 'server' ||
    ctx.config.requireAuth ||
    Boolean(nonEmpty(ctx.config.authPassphrase)) ||
    !isLoopbackAddress(ctx.config.host) ||
    Boolean(
      nonEmpty(env.LEAF_ACTIVE_PROVIDER) ||
      nonEmpty(env.LEAF_DEFAULT_PROVIDER) ||
      nonEmpty(env.LEAF_PROVIDER),
    );
  if (!isExplicitEnvDeployment || !probePiAiAvailable(env)) return null;

  const preferred = normalizeCanonicalProviderKey(
    nonEmpty(merged.activeProviderKind) ??
    nonEmpty(merged.providerKind) ??
    nonEmpty(env.LEAF_ACTIVE_PROVIDER) ??
    nonEmpty(env.LEAF_DEFAULT_PROVIDER) ??
    nonEmpty(env.LEAF_PROVIDER),
  );
  const configured = providers.filter((p) => p.configured);
  if (configured.length === 0) return null;
  const summary =
    (preferred ? configured.find((p) => p.provider === preferred) : undefined) ?? configured[0];
  if (!summary) return null;
  const canonical = normalizeCanonicalProviderKey(summary.provider);
  if (!canonical) return null;

  const doc = ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
  const blockModel = nonEmpty(findProviderBlock(doc?.providers, canonical)?.model);
  const baseUrl = nonEmpty(merged.providerBaseUrl) ?? summary.baseUrl ?? null;
  const model =
    blockModel ??
    (ctx.config.defaultModel ? nonEmpty(ctx.config.defaultModel) : undefined) ??
    defaultModelForOfficialGatewayProvider(canonical, baseUrl ?? undefined);
  if (!model || !isUsableConfiguredModelId(model)) return null;
  return { provider: canonical, model, baseUrl };
}

/**
 * Single authoritative onboarding completion predicate shared by `GET /api/onboarding/status`
 * and `GET /api/bootstrap`.
 *
 * Credentials (including inherited shell keys and staged provider keys) indicate
 * availability, not a choice of runtime. Keep explicit model and runtime settings
 * as the upgrade path for installations predating the completion flag, and unlock
 * deferred CLI `leaf setup` installations (`onboardingCompleted: false`) once the
 * explicitly configured runtime actually becomes ready.
 */
export function isOnboardingCompletedForContext(
  ctx: RouteContext,
  merged = readMergedSettings(ctx),
): boolean {
  if (isManagedRuntimeMode(ctx.env ?? process.env)) return true;
  if (merged.onboardingCompleted === true) return true;
  if (merged.onboardingCompleted === false) return evaluateDeferredOnboardingReadinessSync(ctx, merged).ready;
  if (ctx.config.availableModels.length > 0 || Boolean(ctx.config.defaultModel?.trim())) return true;
  const rootRuntime =
    nonEmpty(merged.rootRuntime)?.toLowerCase() ??
    nonEmpty(merged['runtime.root'])?.toLowerCase() ??
    null;
  if (rootRuntime && rootRuntime !== 'api') return true;
  if (nonEmpty(merged['model.root']) || nonEmpty(merged.providerBaseUrl)) return true;
  const providers = readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env);
  return resolveReadyDeploymentEnvApiProvider(ctx, merged, providers) !== null;
}

export async function buildOnboardingStatusPayload(ctx: RouteContext, probeWorkspace = true): Promise<Record<string, unknown>> {
  const env = ctx.env ?? process.env;
  const managedRuntime = isManagedRuntimeMode(env);
  const merged = readMergedSettings(ctx);
  const providers = managedRuntime ? [] : readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env);
  const explicitRootRuntime = nonEmpty(merged.rootRuntime) ?? nonEmpty(merged['runtime.root']) ?? null;
  const inferredRootRuntime = explicitRootRuntime
    ? null
    : inferRootRuntimeFromModel(nonEmpty(merged['model.root']) ?? nonEmpty(merged.defaultModel) ?? ctx.config.defaultModel);
  const rootRuntime = explicitRootRuntime ?? inferredRootRuntime;
  const explicitProjectRuntime = nonEmpty(merged.projectRuntime) ?? nonEmpty(merged['runtime.project']) ?? null;
  const inferredProjectRuntime = explicitProjectRuntime
    ? null
    : inferRootRuntimeFromModel(
        nonEmpty(merged.worker) ?? nonEmpty(merged['model.worker']) ?? nonEmpty(merged['model.project']),
      ) ?? inferredRootRuntime;
  const projectRuntime = explicitProjectRuntime ?? inferredProjectRuntime;
  const preferredEnvProvider = normalizeCanonicalProviderKey(
    nonEmpty(ctx.env?.LEAF_ACTIVE_PROVIDER) ??
    nonEmpty(ctx.env?.LEAF_DEFAULT_PROVIDER) ??
    nonEmpty(ctx.env?.LEAF_PROVIDER),
  );
  const matchedEnvProvider = preferredEnvProvider
    ? providers.find((p) => p.provider === preferredEnvProvider && p.configured)?.provider
    : undefined;
  const providerKind =
    nonEmpty(merged.activeProviderKind) ??
    nonEmpty(merged.providerKind) ??
    matchedEnvProvider ??
    providers.find((p) => p.configured)?.provider ??
    providers[0]?.provider ??
    null;
  const selectedSummary = providers.find((p) => p.provider === providerKind);
  const providerBaseUrl = managedRuntime ? null : nonEmpty(merged.providerBaseUrl) ?? selectedSummary?.baseUrl ?? null;
  const doc = !managedRuntime && ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
  const selectedApiProvider = normalizeCanonicalProviderKey(providerKind);
  const blockModel = selectedApiProvider
    ? nonEmpty(findProviderBlock(doc?.providers, selectedApiProvider)?.model)
    : undefined;
  const onboardingCompleted = managedRuntime || isOnboardingCompletedForContext(ctx, merged);
  const vendorFallbackModel =
    onboardingCompleted && selectedApiProvider && selectedSummary?.configured
      ? defaultModelForOfficialGatewayProvider(selectedApiProvider, providerBaseUrl ?? undefined) ?? null
      : null;
  const defaultModel =
    nonEmpty(merged['model.root']) ??
    (inferredRootRuntime
      ? nonEmpty(merged.defaultModel) ?? (ctx.config.defaultModel ? nonEmpty(ctx.config.defaultModel) ?? null : null)
      : rootRuntime && rootRuntime !== 'api'
        ? null
        : nonEmpty(merged.defaultModel) ??
          blockModel ??
          (ctx.config.defaultModel ? nonEmpty(ctx.config.defaultModel) ?? null : null) ??
          vendorFallbackModel);
  const workspaceDir = managedRuntime ? null : nonEmpty(merged.workspaceDir) ?? null;
  const isolatedWorkspace = !managedRuntime && ctx.env?.LEAF_ISOLATED_INSTANCE === '1' ? (nonEmpty(ctx.env.LEAF_WORKSPACE_DIR) ?? null) : null;
  const containerIsolated = env.LEAF_CONTAINER_ISOLATED === '1';
  const containerWorkspace = !managedRuntime && probeWorkspace ? await containerWorkspaceDir(env, containerIsolated) : null;
  const defaultWorkspaceDir = managedRuntime ? null : containerWorkspace ?? path.join(resolveEnvHomeDir(ctx.env), 'LeafAgent');
  const launchProjectDir = !managedRuntime && probeWorkspace && !isolatedWorkspace && !containerWorkspace ? await detectLaunchProjectWorkspaceDir(ctx) : null;
  const suggestedWorkspaceDir = managedRuntime ? null : workspaceDir ?? isolatedWorkspace ?? launchProjectDir ?? defaultWorkspaceDir;
  const workspaceQuickPaths = managedRuntime
    ? []
    : buildWorkspaceQuickPaths({
        workspaceDir,
        isolatedWorkspace,
        launchProjectDir,
        defaultWorkspaceDir: defaultWorkspaceDir!,
      });
  // Even validation alone resolves symlinks via lstat. The discovery
  // consent preview needs only the configured string, never a live probe.
  const workspaceStatus = !managedRuntime && probeWorkspace ? await evaluateOnboardingWorkspaceStatus(workspaceDir ?? suggestedWorkspaceDir!, {
    env: ctx.env,
    config: ctx.config,
  }) : undefined;
  const { appVersion, buildCommit } = await resolveAppVersionAndCommit(ctx);
  const importsRec =
    merged['desktop.imports'] && typeof merged['desktop.imports'] === 'object' && !Array.isArray(merged['desktop.imports'])
      ? (merged['desktop.imports'] as Record<string, unknown>)
      : undefined;
  const importedCliCount = Array.isArray(importsRec?.codingCliIds)
    ? importsRec.codingCliIds.filter((id) => typeof id === 'string' && Boolean(canonicalDesktopCliId(id))).length
    : 0;
  const cliRuntimeCount = Math.max(importedCliCount, rootRuntime && rootRuntime !== 'api' ? 1 : 0);
  const configuredApiCount = providers.filter((p) => p.configured).length;
  // Console skips the wizard for a positive count. Keep pending choices in
  // rootRuntime, providerKind and defaultModel until setup is ready.
  const configuredRuntimeCount = onboardingCompleted ? Math.max(1, cliRuntimeCount + configuredApiCount) : 0;
  // Headless CLI callers (`leaf run`) supply their own workspace via cwd/--cwd;
  // distinguish a genuinely ready runtime backend from incomplete web workspace onboarding.
  const runtimeConfigured =
    onboardingCompleted ||
    (merged.onboardingCompleted === false && evaluateDeferredRuntimeReadinessSync(ctx, merged).ready);
  const configuredModels: string[] = [];
  if (onboardingCompleted) {
    for (const candidate of [defaultModel, ...ctx.config.availableModels]) {
      if (typeof candidate === 'string' && isUsableConfiguredModelId(candidate)) {
        const trimmed = candidate.trim();
        if (!configuredModels.includes(trimmed)) configuredModels.push(trimmed);
      }
    }
  }
  const platform = mapHostPlatformToOnboardingPlatform(process.platform);

  return {
    ok: true,
    ...(managedRuntime ? { managedRuntime: true } : {}),
    configured: onboardingCompleted,
    runtimeConfigured,
    containerIsolated,
    onboardingCompleted,
    configuredRuntimeCount,
    configuredModels,
    platform,
    rootRuntime: rootRuntime ?? 'api',
    projectRuntime: projectRuntime ?? 'api',
    providerKind,
    activeProviderKind: nonEmpty(merged.activeProviderKind) ?? null,
    providerBaseUrl: providerBaseUrl ? redactSecrets(providerBaseUrl) : null,
    ...(!managedRuntime ? { dataDir: resolveGatewayDataDir(env) } : {}),
    defaultModel,
    workspaceDir,
    suggestedWorkspaceDir,
    defaultWorkspaceDir,
    launchWorkspaceDir: launchProjectDir,
    workspaceQuickPaths,
    workspaceExists: workspaceStatus?.workspaceExists,
    workspaceValid: workspaceStatus?.workspaceValid,
    workspaceError: workspaceStatus?.workspaceError,
    appVersion,
    buildCommit,
    providers,
  };
}
