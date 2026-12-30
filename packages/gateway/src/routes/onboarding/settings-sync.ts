import path from 'node:path';
import {
  NODE_SETUP_POLICY_FILENAME,
  loadNodeSetupPolicy,
  resolveSyncableNodeRuntime,
  saveNodeSetupPolicy,
  syncNodeSetupPolicySelection,
} from '../../../../node/src/index.ts';
import {
  PolicyStore,
  extractPrimaryProviderCredential,
  findProviderBlock,
  isDefaultWorkerModel,
  normalizeCanonicalProviderKey,
  normalizeProviderEndpoint,
  parseApiTargetSpec,
  parseCanonicalCliDriverName,
} from '../../../../platform/src/index.ts';
import { RuntimeSettingsStore } from '../../settings-store.ts';
import {
  readEffectiveSettings,
  withRuntimeSettingsSyncQueue,
  withSettingsWriteQueue,
  type RouteContext,
} from '../context.ts';
import { invalidateResponseCacheDomain } from '../response-cache.ts';
import { applyConcurrencySettings } from '../runner-concurrency.ts';
import {
  canonicalizeRootModelSettingsPatch,
  canonicalizeRuntimeSettingsPatch,
  syncActorsForRuntimeSettings,
  syncSettingsPolicy,
} from '../settings.ts';
import { publishSettingsUpdated } from '../sync-and-sse.ts';
import { readProviderKeysDocSync } from './provider-credentials.ts';
import { nonEmpty, validateNonSecretSettingsPatch } from './validation.ts';

export function readMergedSettings(ctx: RouteContext): Record<string, unknown> {
  if (ctx.settingsStore) {
    return readEffectiveSettings(ctx);
  }
  const fallbackSettingsPath =
    nonEmpty(ctx.config.settingsPath) ?? nonEmpty(ctx.env?.LEAF_SETTINGS_PATH);
  const disk = fallbackSettingsPath
    ? new RuntimeSettingsStore(path.resolve(fallbackSettingsPath)).readAll()
    : {};
  return {
    ...disk,
    ...Object.fromEntries(ctx.settingsOverlay.entries()),
  };
}

export function syncNodeSetupPolicyBestEffort(
  ctx: RouteContext,
  input: { readonly runtime: string; readonly model?: string | null; readonly baseUrl?: string | null },
): void {
  if (!ctx.settingsStore) return;
  const rawRuntime = input.runtime.trim().toLowerCase();
  if (!rawRuntime) return;
  const resolved = resolveSyncableNodeRuntime(input);
  try {
    const dataDir = path.dirname(ctx.settingsStore.filePath);
    const policyPath = path.join(dataDir, NODE_SETUP_POLICY_FILENAME);
    const env = ctx.env ?? process.env;
    const platform = process.platform;
    if (resolved) {
      syncNodeSetupPolicySelection({
        policyPath,
        dataDir,
        runtimeId: resolved.runtimeId,
        model: resolved.model,
        selectionOrigin: 'explicit_user',
        env,
        platform,
        ...(ctx.now ? { now: ctx.now } : {}),
      });
      return;
    }
    if (rawRuntime === 'api') {
      const storeOpts = { policyPath, env, platform };
      const existing = loadNodeSetupPolicy(storeOpts);
      if (
        existing &&
        (existing.defaultRuntimeId !== null || existing.defaultModel !== null || existing.selectionOrigin !== null)
      ) {
        const ts = (ctx.now ?? Date.now)();
        saveNodeSetupPolicy(
          {
            ...existing,
            policyRev: existing.policyRev + 1,
            updatedAt: ts,
            defaultRuntimeId: null,
            defaultModel: null,
            selectionOrigin: null,
          },
          { ...storeOpts, expectedBasePolicyRev: existing.policyRev },
        );
      }
    }
  } catch {
    // Best-effort: never fail onboarding/settings if node-setup-policy.json is unavailable or read-only.
  }
}

export function clearWorkerOnTargetChange(previous: Record<string, unknown>, patch: Record<string, unknown>): void {
  const keys = ['worker', 'model.worker', 'model.project'];
  if (!keys.some(key => Object.hasOwn(previous, key))) return;

  // Dispatch follows the worker runtime first. Re-selecting the same target
  // (e.g. changing just the root model) must preserve an independent override.
  const prior = nonEmpty(previous.projectRuntime) ?? nonEmpty(previous['runtime.project']) ??
    nonEmpty(previous.rootRuntime) ?? nonEmpty(previous['runtime.root']) ?? nonEmpty(previous.runtimeMode);
  const next = nonEmpty(patch.projectRuntime);
  const family = (runtime?: string) => parseCanonicalCliDriverName(runtime) ?? runtime?.toLowerCase();
  const providerChanged = next === 'api' && (
    normalizeCanonicalProviderKey(previous.activeProviderKind ?? previous.providerKind) !==
      normalizeCanonicalProviderKey(patch.activeProviderKind ?? patch.providerKind) ||
    (Object.hasOwn(patch, 'providerBaseUrl') &&
      normalizeProviderEndpoint(nonEmpty(previous.providerBaseUrl)) !== normalizeProviderEndpoint(nonEmpty(patch.providerBaseUrl)))
  );
  if (family(prior) === family(next) && !providerChanged) return;

  // Leaving a legacy alias behind would promote it back to the worker model.
  for (const key of keys) {
    if (Object.hasOwn(previous, key)) patch[key] = undefined;
  }
}

export async function syncAndPersistSettings(
  ctx: RouteContext,
  settingsPatch: Record<string, unknown>,
  syncPatch: Record<string, unknown> = settingsPatch,
  onRollback?: () => void | Promise<void>,
): Promise<void> {
  const existing = readMergedSettings(ctx);
  const normalizedSettingsPatch = canonicalizeRootModelSettingsPatch(
    canonicalizeRuntimeSettingsPatch(settingsPatch, existing),
  );
  const normalizedSyncPatch =
    syncPatch === settingsPatch
      ? normalizedSettingsPatch
      : canonicalizeRootModelSettingsPatch(canonicalizeRuntimeSettingsPatch(syncPatch, existing));
  validateNonSecretSettingsPatch(normalizedSettingsPatch);
  await withRuntimeSettingsSyncQueue(ctx, async () => {
    let rollbackPolicy: (() => void) | undefined;
    let actorSync: Awaited<ReturnType<typeof syncActorsForRuntimeSettings>> | undefined;
    try {
      actorSync = await syncActorsForRuntimeSettings(ctx, normalizedSyncPatch, { patch: normalizedSettingsPatch, replace: false });
      await withSettingsWriteQueue(ctx, () => {
        const persist = () => {
          if (normalizedSettingsPatch.onboardingCompleted === true) {
            applyConcurrencySettings(normalizedSettingsPatch, readMergedSettings(ctx), ctx.config.policyStore);
            rollbackPolicy = syncSettingsPolicy(ctx, normalizedSettingsPatch);
          }
          ctx.settingsStore?.setPatch(normalizedSettingsPatch, false);
        };
        if (ctx.settingsStore) {
          ctx.settingsStore.withWriteLock(persist);
        } else {
          persist();
        }
        for (const [k, v] of Object.entries(normalizedSettingsPatch)) {
          if (v === undefined) ctx.settingsOverlay.delete(k);
          else ctx.settingsOverlay.set(k, v);
        }
        invalidateResponseCacheDomain(ctx.store, 'bootstrap');
        publishSettingsUpdated(ctx, Object.keys(normalizedSettingsPatch));
      });
    } catch (err) {
      try { rollbackPolicy?.(); } catch { /* A concurrent policy edit takes precedence. */ }
      await onRollback?.();
      await actorSync?.rollback();
      throw err;
    }
  });
}

export function syncDefaultWorkerModel(
  ctx: RouteContext,
  previous: Record<string, unknown>,
  target?: string,
  previousPolicyDefault?: string,
): void {
  updateWorkerRoleModel(ctx, (current, policyDefault) =>
    isDefaultWorkerModel(current, previous, previousPolicyDefault ?? policyDefault) ? target : current,
  );
  if (target === undefined) {
    const settings = readMergedSettings(ctx);
    const runtime = nonEmpty(settings.rootRuntime) ?? nonEmpty(settings.projectRuntime);
    if (runtime) {
      const doc = ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
      const activeProvider =
        normalizeCanonicalProviderKey(settings.activeProviderKind) ??
        normalizeCanonicalProviderKey(settings.providerKind) ??
        normalizeCanonicalProviderKey(doc?.defaultProvider ?? doc?.activeProvider);
      const activeBlock = activeProvider ? findProviderBlock(doc?.providers, activeProvider) : undefined;
      const rawModel =
        nonEmpty(settings['model.root']) ??
        nonEmpty(settings.defaultModel) ??
        nonEmpty(activeBlock?.model);
      const parsedApiModel = rawModel ? parseApiTargetSpec(rawModel)?.model : undefined;
      const model =
        runtime.trim().toLowerCase() === 'api'
          ? (parsedApiModel ?? rawModel ?? null)
          : (rawModel ?? null);
      const baseUrl =
        nonEmpty(settings.providerBaseUrl) ??
        (activeBlock ? extractPrimaryProviderCredential(activeBlock).baseUrl : undefined) ??
        null;
      syncNodeSetupPolicyBestEffort(ctx, { runtime, model, baseUrl });
    }
  }
}

export function updateWorkerRoleModel(
  ctx: RouteContext,
  resolve: (current: string | undefined, policyDefault?: string) => string | undefined,
): void {
  const policyStore =
    ctx.config.policyStore ??
    (ctx.config.policyFilePath
      ? new PolicyStore({
          policyFilePath: ctx.config.policyFilePath,
          env: ctx.env ?? process.env,
          warnStream: { write: () => true },
        })
      : undefined);
  if (!policyStore) return;
  try {
    const { policy: prevPolicy, revision } = policyStore.getSnapshot({ force: true });
    const current = nonEmpty(prevPolicy.roleModels?.worker?.model);
    const target = resolve(current, prevPolicy.defaultModel);
    const options = { actorId: target ? 'onboarding' : 'settings', expectedRevision: revision };
    if (current === target) return;
    if (target) {
      policyStore.update({ roleModels: { worker: { model: target } } }, options);
    } else {
      policyStore.update({}, { ...options, unsetPaths: ['roleModels.worker.model'] });
    }
  } catch {
    // Best-effort: never fail onboarding if policy.json is unavailable or read-only.
  }
}
