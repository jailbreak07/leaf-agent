import { resolveProviderAlias } from '@leaf/platform/provider-descriptors';
import { cliCatalogIdToShortId } from '../../../../node/src/index.ts';
import {
  hasDesktopRuntimeSettings,
  hasStagedProviderKeyInFile,
  inferHarnessCli,
  parseApiTargetSpec,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  resolveDelegateModelFromRolePolicy,
} from '../../../../platform/src/index.ts';
import { sendError } from '../../auth.ts';
import { isLoopbackAddress } from '../../config.ts';
import { readEffectiveSettingsStrict, type RouteRequest } from '../context.ts';
import { checkCliRuntimeReadiness } from '../onboarding-local-tools.ts';
import { sanitizeDesktopImportsForPersistence } from '../onboarding/desktop-imports.ts';
import { isKeylessLocalProviderTarget } from '../onboarding/local-models.ts';
import {
  hasProviderKeyConfiguredInEnv,
  readProviderActivationTarget,
  readRedactedProviderCredentials,
} from '../onboarding/provider-credentials.ts';
import { queryActiveRootActors } from './actor-sync.ts';
import { decodeScopedSettingKey, readSettingStr } from './keys.ts';
import {
  applyRuntimeModeToActorModel,
  canonicalizeRootModelSettingsPatch,
  canonicalizeRuntimeSettingsPatch,
  inferBareApiVendor,
  isBareClaudeCliAlias,
  isExplicitEmptyModelClear,
  isExplicitEmptyWorkerModelClear,
  isSettingModelIncompatibleWithRuntime,
  isUsableApiModel,
  normalizeModelSettings,
  runtimeFamily,
} from './models.ts';
import type { SettingsWrite } from './validate-write.ts';

function isLoopbackUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return isLoopbackAddress(new URL(raw).hostname);
  } catch {
    return false;
  }
}

function isKeylessLocalBaseUrl(raw: string | undefined, providerHint?: string): boolean {
  return isLoopbackUrl(raw) || isKeylessLocalProviderTarget(raw, providerHint);
}

function normalizeApiProviderSlot(raw: string | undefined): 'openai' | 'anthropic' | 'gemini' | 'custom' | null {
  const lower = raw?.trim().toLowerCase();
  return lower ? resolveProviderAlias('settingsSlot', lower) ?? null : null;
}

export interface PreparedSettingsWrite extends SettingsWrite {
  syncPatch: Record<string, unknown>;
  providerKeyStagingId?: string;
  customProfileId?: string;
  mappedSlot: ReturnType<typeof normalizeApiProviderSlot>;
  activateRootProvider: boolean;
}

type Settings = Record<string, unknown>;

function normalizeRuntimePatch(
  { req, res }: RouteRequest,
  patch: Settings,
  existingSettings: Settings,
  replace: boolean,
): Settings | null {
  // Normalize all runtime aliases before validation, actor sync, and disk
  // persistence.  This makes a single settings save the source of truth for
  // both root and project runtime readers, including legacy runtimeMode-only
  // clients.
  patch = canonicalizeRuntimeSettingsPatch(patch, existingSettings);
  // `defaultModel` is the legacy spelling of `model.root`. Persist both on a
  // write so policy, onboarding, and runtime readers cannot select different
  // models after a partial settings save.
  patch = canonicalizeRootModelSettingsPatch(patch);

  // Flat root + worker model unification: fold legacy `model.project` / `model.worker`
  // writes into canonical `worker` and purge competing alias keys from persisted settings.
  const hasPatchWorker = Object.prototype.hasOwnProperty.call(patch, 'worker');
  const hasPatchModelWorker = Object.prototype.hasOwnProperty.call(patch, 'model.worker');
  const hasPatchModelProject = Object.prototype.hasOwnProperty.call(patch, 'model.project');
  if (hasPatchWorker || hasPatchModelWorker || hasPatchModelProject) {
    const folded: Record<string, unknown> = { ...patch };
    const nextWorkerVal =
      readSettingStr(patch, 'worker', 'model.worker', 'model.project') ??
      (hasPatchWorker ? patch.worker : hasPatchModelWorker ? patch['model.worker'] : patch['model.project']);
    folded.worker = nextWorkerVal;
    if (!replace && (hasPatchModelWorker || Object.prototype.hasOwnProperty.call(existingSettings, 'model.worker'))) {
      folded['model.worker'] = undefined;
    } else {
      delete folded['model.worker'];
    }
    if (!replace && (hasPatchModelProject || Object.prototype.hasOwnProperty.call(existingSettings, 'model.project'))) {
      folded['model.project'] = undefined;
    } else {
      delete folded['model.project'];
    }
    patch = folded;
  }

  // Sanitize desktop.imports on raw Settings saves too (strip retired CLI IDs & invalid primary),
  // preserving previously imported non-CLI selections when omitted by a partial update (e.g. custom_api clearing CLIs).
  if (
    patch['desktop.imports'] &&
    typeof patch['desktop.imports'] === 'object' &&
    !Array.isArray(patch['desktop.imports'])
  ) {
    const incomingImports = patch['desktop.imports'] as Record<string, unknown>;
    const prevImports =
      !replace &&
      existingSettings['desktop.imports'] &&
      typeof existingSettings['desktop.imports'] === 'object' &&
      !Array.isArray(existingSettings['desktop.imports'])
        ? (existingSettings['desktop.imports'] as Record<string, unknown>)
        : null;
    if (req.headers['x-leaf-root-token'] !== undefined && (!Array.isArray(prevImports?.codingCliIds) ||
        !prevImports.codingCliIds.includes(incomingImports.primaryCodingCliId))) {
      sendError(res, 400, 'BAD_REQUEST', 'Select an already imported CLI');
      return null;
    }
    const mergedImports: Record<string, unknown> = { ...incomingImports };
    if (prevImports) {
      for (const keepKey of ['codingCliIds', 'mcpServerIds', 'gitRepoIds', 'browserProfileIds', 'modelRuntimeIds'] as const) {
        if (!Object.hasOwn(incomingImports, keepKey) && Array.isArray(prevImports[keepKey])) {
          mergedImports[keepKey] = prevImports[keepKey];
        }
      }
    }
    const sanitizedImports = sanitizeDesktopImportsForPersistence(mergedImports);
    patch = { ...patch, 'desktop.imports': sanitizedImports };
  }
  return patch;
}

function runtimeSelection(patch: Settings, existingSettings: Settings) {
  const nextProjectRuntime = readSettingStr(patch, 'projectRuntime', 'runtime.project');
  const prevProjectRuntime = readSettingStr(existingSettings, 'projectRuntime', 'runtime.project', 'rootRuntime', 'runtime.root', 'runtimeMode');
  const nextRootRuntime = readSettingStr(patch, 'rootRuntime', 'runtime.root');
  const prevRootRuntime = readSettingStr(existingSettings, 'rootRuntime', 'runtime.root', 'runtimeMode');
  const nextFallbackRuntime = readSettingStr(patch, 'runtimeMode');
  return { nextProjectRuntime, prevProjectRuntime, nextRootRuntime, prevRootRuntime, nextFallbackRuntime };
}

type RuntimeSelection = ReturnType<typeof runtimeSelection>;

function requestedDrivers(
  patch: Settings,
  { nextRootRuntime, nextProjectRuntime, nextFallbackRuntime }: RuntimeSelection,
): Set<string> {
  const requestedCliDrivers = new Set<string>();
  const collectCliDriver = (mode: unknown) => {
    const cli = typeof mode === 'string' ? parseCanonicalCliDriverName(mode.trim().toLowerCase()) : null;
    if (cli) requestedCliDrivers.add(cli);
  };
  collectCliDriver(nextRootRuntime);
  collectCliDriver(nextProjectRuntime);
  collectCliDriver(nextFallbackRuntime);
  for (const [storageKey, rawVal] of Object.entries(patch)) {
    const decoded = decodeScopedSettingKey(storageKey);
    if (decoded.scope && (decoded.key === 'runtimeMode' || decoded.key === 'runtime')) collectCliDriver(rawVal);
    else if (!decoded.scope && decoded.key.startsWith('runtime.') && decoded.key !== 'runtime.root' && decoded.key !== 'runtime.project') {
      collectCliDriver(rawVal);
    }
  }
  if (patch.actorRuntimes && typeof patch.actorRuntimes === 'object' && !Array.isArray(patch.actorRuntimes)) {
    for (const rawVal of Object.values(patch.actorRuntimes)) collectCliDriver(rawVal);
  }
  const patchedImports = patch['desktop.imports'];
  if (patchedImports && typeof patchedImports === 'object' && !Array.isArray(patchedImports)) {
    const primaryId = (patchedImports as Record<string, unknown>).primaryCodingCliId;
    if (typeof primaryId === 'string' && primaryId.trim()) {
      const shortCli = cliCatalogIdToShortId(primaryId.trim() as Parameters<typeof cliCatalogIdToShortId>[0]);
      if (shortCli) requestedCliDrivers.add(shortCli);
    }
  }
  return requestedCliDrivers;
}

function resolveProviderActivation(
  { ctx, res }: RouteRequest,
  patch: Settings,
  existingSettings: Settings,
  { nextRootRuntime, prevRootRuntime, nextProjectRuntime, nextFallbackRuntime }: RuntimeSelection,
  providerKeyStagingId?: string,
  customProfileId?: string,
) {
  const rawActiveProvider = readSettingStr(patch, 'activeProviderKind', 'defaultProvider') ??
    (patch.rootRuntime === 'api' || patch.projectRuntime === 'api' ? readSettingStr(patch, 'providerKind') : undefined);
  let mappedSlot = normalizeApiProviderSlot(rawActiveProvider);
  const explicitProviderActivation = Boolean(mappedSlot);

  // Block switching to API without configured credentials or resolvable API model.
  const switchingRootToApi = runtimeFamily(nextRootRuntime) === 'api' || (!nextRootRuntime && runtimeFamily(nextFallbackRuntime) === 'api');
  const switchingProjectToApi = runtimeFamily(nextProjectRuntime) === 'api' || (!nextProjectRuntime && runtimeFamily(nextFallbackRuntime) === 'api');
  const isActivatingApi = (switchingRootToApi || switchingProjectToApi) && !providerKeyStagingId;
  if (isActivatingApi) {
    const configuredCreds = readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env).filter((c) => c.configured);
    const effectiveBaseUrl = readSettingStr(patch, 'providerBaseUrl') ?? readSettingStr(existingSettings, 'providerBaseUrl');
    const providerHint = rawActiveProvider ?? readSettingStr(existingSettings, 'activeProviderKind', 'providerKind');
    const hasKeylessLocalBaseUrl = isKeylessLocalBaseUrl(effectiveBaseUrl, providerHint);
    const existingApiSlot = normalizeApiProviderSlot(readSettingStr(existingSettings, 'activeProviderKind', 'providerKind'));
    const hasSlotCred = (slot: 'openai' | 'anthropic' | 'gemini' | 'custom'): boolean =>
      slot === 'custom' && customProfileId
        ? configuredCreds.some((c) => c.provider === 'custom' && c.profileId === customProfileId)
        : configuredCreds.some((c) => c.provider === slot) ||
          hasProviderKeyConfiguredInEnv(slot, ctx.env) ||
          (slot === 'custom' && hasKeylessLocalBaseUrl);

    if (mappedSlot) {
      if (!hasSlotCred(mappedSlot)) {
        sendError(
          res,
          400,
          'PROVIDER_NOT_CONFIGURED',
          `目标模型提供商 "${mappedSlot}" 尚未配置有效凭证，无法切换运行槽位`,
        );
        return null;
      }
    } else {
      const resolvedSlot =
        (existingApiSlot && hasSlotCred(existingApiSlot) ? existingApiSlot : null) ??
        configuredCreds[0]?.provider ??
        null;
      if (!resolvedSlot && !hasKeylessLocalBaseUrl) {
        sendError(
          res,
          400,
          'API_NOT_CONFIGURED',
          'API 尚未配置可用凭证，请先在「模型服务与 API Key」添加并保存服务商配置后再切换。',
        );
        return null;
      }
      if (resolvedSlot && (!existingApiSlot || readSettingStr(existingSettings, 'providerKind') === 'local_cli')) {
        mappedSlot = resolvedSlot;
        patch = { ...patch, activeProviderKind: resolvedSlot, providerKind: resolvedSlot };
      }
    }
  }

  // The Console's "set default" PUT carries only the provider and runtimes.
  // Derive the model before actor/policy sync so all writes share the same rollback.
  const activateRootProvider = mappedSlot && !providerKeyStagingId && (explicitProviderActivation || switchingRootToApi) && runtimeFamily(nextRootRuntime ?? prevRootRuntime ?? 'api') === 'api';
  if (activateRootProvider && mappedSlot) {
    const target = readProviderActivationTarget(
      ctx,
      mappedSlot,
      mappedSlot === 'custom' ? customProfileId : undefined,
    );
    patch = { ...patch, activeProviderKind: mappedSlot, providerKind: mappedSlot, providerBaseUrl: target.providerBaseUrl };
    if (!isExplicitEmptyModelClear(patch)) {
      const model = readSettingStr(patch, 'model.root', 'defaultModel') ?? target['model.root'];
      patch['model.root'] = patch.defaultModel = model;
    }
  }
  if (isActivatingApi && !explicitProviderActivation) {
    const activeBaseUrl = readSettingStr(patch, 'providerBaseUrl') ?? readSettingStr(existingSettings, 'providerBaseUrl');
    const activeProviderHint = readSettingStr(patch, 'activeProviderKind', 'providerKind') ?? readSettingStr(existingSettings, 'activeProviderKind', 'providerKind');
    const resolvedSlot =
      mappedSlot ??
      normalizeApiProviderSlot(readSettingStr(existingSettings, 'activeProviderKind', 'providerKind')) ??
      (isKeylessLocalBaseUrl(activeBaseUrl, activeProviderHint) ? 'custom' : null);
    const providerTargetModel = resolvedSlot
      ? readProviderActivationTarget(
          ctx,
          resolvedSlot,
          resolvedSlot === 'custom' ? customProfileId : undefined,
        )['model.root']
      : undefined;
    const patchRootModel = readSettingStr(patch, 'model.root', 'defaultModel');
    const patchWorkerModel = readSettingStr(patch, 'worker');
    const existingRootModel = !isExplicitEmptyModelClear(patch)
      ? readSettingStr(existingSettings, 'model.root', 'defaultModel')
      : undefined;
    const existingWorkerModel = !isExplicitEmptyWorkerModelClear(patch, nextProjectRuntime !== undefined)
      ? readSettingStr(existingSettings, 'worker', 'model.worker', 'model.project')
      : undefined;
    const hasRootActorApiModel = () =>
      queryActiveRootActors(ctx.store).some((a) => isUsableApiModel(applyRuntimeModeToActorModel(a.model, 'api', resolvedSlot ?? undefined)));
    const hasRootApiModel =
      isUsableApiModel(patchRootModel) ||
      isUsableApiModel(existingRootModel) ||
      isUsableApiModel(providerTargetModel) ||
      isUsableApiModel(ctx.config.defaultModel) ||
      (isKeylessLocalBaseUrl(activeBaseUrl, activeProviderHint) && hasRootActorApiModel());
    const hasWorkerApiModel =
      isUsableApiModel(patchWorkerModel) ||
      hasRootApiModel ||
      isUsableApiModel(existingWorkerModel);
    if ((switchingRootToApi && !hasRootApiModel) || (switchingProjectToApi && !hasWorkerApiModel)) {
      sendError(
        res,
        400,
        'API_MODEL_REQUIRED',
        'API 尚未设置默认模型，请先选择或填写默认模型后再保存。',
      );
      return null;
    }
  }
  return { patch, mappedSlot, activateRootProvider: Boolean(activateRootProvider) };
}

// An empty model signals an actor reset. The corresponding setting must be removed from disk.
function reconcileRuntimeModels(
  { ctx, res }: RouteRequest,
  patch: Settings,
  existingSettings: Settings,
  { nextRootRuntime, prevRootRuntime, nextProjectRuntime, prevProjectRuntime }: RuntimeSelection,
  replace: boolean,
  providerKeyStagingId?: string,
) {
  if (runtimeFamily(nextRootRuntime) === 'harness' && !isExplicitEmptyModelClear(patch) &&
      !readSettingStr(patch, 'model.root', 'defaultModel')) {
    const saved = readSettingStr(existingSettings, 'model.root', 'defaultModel');
    if (saved && inferHarnessCli(saved)) patch['model.root'] = saved;
  }
  const effectiveApiProvider = readSettingStr(patch, 'activeProviderKind', 'providerKind') ?? readSettingStr(existingSettings, 'activeProviderKind', 'providerKind');
  normalizeModelSettings(patch, effectiveApiProvider);
  const projectRuntimeChanged = Boolean(nextProjectRuntime && prevProjectRuntime && runtimeFamily(nextProjectRuntime) !== runtimeFamily(prevProjectRuntime));
  const rootRuntimeChanged = Boolean(nextRootRuntime && prevRootRuntime && runtimeFamily(nextRootRuntime) !== runtimeFamily(prevRootRuntime));
  // A bare name from the last CLI can look valid to another driver. Treat a
  // primary CLI change without a new model as a reset, including partial PUTs.
  if (nextRootRuntime && runtimeFamily(nextRootRuntime) !== 'api' && (!prevRootRuntime || rootRuntimeChanged) &&
      !readSettingStr(patch, 'model.root', 'defaultModel') && hasDesktopRuntimeSettings({ ...existingSettings, ...patch })) {
    patch['model.root'] = '';
  }
  const syncPatch: Record<string, unknown> = { ...patch };
  const effectiveApiProviderHasCustomBaseUrl = (() => {
    if (!effectiveApiProvider) return false;
    const parsed = parseApiTargetSpec(effectiveApiProvider)?.provider;
    if (!parsed || parsed === 'custom') return true;
    const creds = readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env);
    const match = creds.find((c) => c.provider === parsed && c.configured);
    return Boolean(match?.baseUrl && match.baseUrl.trim());
  })();
  const isExplicitApiProviderMismatch = (
    key: 'worker' | 'model.root',
    targetRuntime: string | undefined,
    runtimeChanged: boolean,
  ): string | null => {
    if (!targetRuntime || runtimeFamily(targetRuntime) !== 'api' || runtimeChanged || providerKeyStagingId) return null;
    if (!Object.prototype.hasOwnProperty.call(patch, key)) return null;
    const candidate = patch[key];
    if (typeof candidate !== 'string' || !candidate.trim()) return null;
    const trimmed = candidate.trim();
    if (trimmed.includes('/') || trimmed.includes(':')) return null;
    const lower = trimmed.toLowerCase();
    if (isBareClaudeCliAlias(lower) || parseCliPrefixFromModel(trimmed) || resolveDelegateModelFromRolePolicy(trimmed, 'auto')) return null;
    if (effectiveApiProviderHasCustomBaseUrl) return null;
    const provider = effectiveApiProvider ? parseApiTargetSpec(effectiveApiProvider)?.provider : undefined;
    if (!provider || provider === 'custom') return null;
    const inferred = inferBareApiVendor(lower);
    if (inferred && inferred !== provider) return trimmed;
    return null;
  };
  const mismatchedExplicitApiModel =
    isExplicitApiProviderMismatch('model.root', nextRootRuntime, rootRuntimeChanged) ??
    isExplicitApiProviderMismatch('worker', nextProjectRuntime, projectRuntimeChanged);
  if (mismatchedExplicitApiModel) {
    sendError(
      res,
      400,
      'MODEL_PROVIDER_MISMATCH',
      `模型 "${mismatchedExplicitApiModel}" 与当前默认 API 服务商（${effectiveApiProvider}）不兼容，请先在「模型服务与 API Key」切换默认服务商或选择匹配模型`,
    );
    return null;
  }
  const shouldClearIncompatibleModel = (
    key: 'worker' | 'model.root',
    targetRuntime: string | undefined,
    runtimeChanged: boolean,
  ): boolean => {
    if (!targetRuntime) return false;
    const hasInPatch = Object.prototype.hasOwnProperty.call(patch, key);
    const candidate = hasInPatch
      ? patch[key]
      : key === 'worker'
        ? readSettingStr(existingSettings, 'worker', 'model.worker', 'model.project')
        : existingSettings[key];
    if (typeof candidate !== 'string' || !candidate.trim()) return false;
    if (hasInPatch && !runtimeChanged && runtimeFamily(targetRuntime) === 'api' && effectiveApiProviderHasCustomBaseUrl) {
      const trimmed = candidate.trim();
      const lower = trimmed.toLowerCase();
      if (!trimmed.includes('/') && !trimmed.includes(':') && !isBareClaudeCliAlias(lower) && !parseCliPrefixFromModel(trimmed) && !resolveDelegateModelFromRolePolicy(trimmed, 'auto')) {
        return false;
      }
    }
    if (!isSettingModelIncompatibleWithRuntime(candidate, targetRuntime, effectiveApiProvider)) return false;
    return !hasInPatch || runtimeChanged || (!candidate.includes('/') && !candidate.includes(':'));
  };

  const incompatibleWorkerClear = shouldClearIncompatibleModel('worker', nextProjectRuntime, projectRuntimeChanged);
  const incompatibleRootModelClear = shouldClearIncompatibleModel('model.root', nextRootRuntime, rootRuntimeChanged);

  const projectRuntimeTargeted = Boolean(
    nextProjectRuntime ||
      (!readSettingStr(existingSettings, 'projectRuntime', 'runtime.project') &&
        readSettingStr(patch, 'runtimeMode')),
  );
  const explicitModelClear =
    (!(typeof patch['model.root'] === 'string' && patch['model.root'].trim()) &&
      isExplicitEmptyModelClear(patch)) ||
    incompatibleRootModelClear;
  const explicitWorkerModelClear =
    (!(typeof patch.worker === 'string' && patch.worker.trim()) &&
      isExplicitEmptyWorkerModelClear(patch, projectRuntimeTargeted)) ||
    incompatibleWorkerClear;
  if (
    explicitModelClear ||
    explicitWorkerModelClear ||
    Object.prototype.hasOwnProperty.call(patch, 'clearDefaultModel')
  ) {
    const cleanedPatch: Record<string, unknown> = { ...patch };
    delete cleanedPatch.clearDefaultModel;
    if (explicitModelClear) {
      cleanedPatch['model.root'] = undefined;
      cleanedPatch.defaultModel = undefined;
      if (incompatibleRootModelClear) syncPatch['model.root'] = '';
    }
    if (explicitWorkerModelClear) {
      cleanedPatch.worker = undefined;
      if (!replace && Object.prototype.hasOwnProperty.call(existingSettings, 'model.worker')) {
        cleanedPatch['model.worker'] = undefined;
      }
      if (!replace && Object.prototype.hasOwnProperty.call(existingSettings, 'model.project')) {
        cleanedPatch['model.project'] = undefined;
      }
      if (incompatibleWorkerClear) syncPatch.worker = '';
    }
    patch = cleanedPatch;
  }
  return { patch, syncPatch };
}

// Runtime writes read the latest committed settings inside the runtime queue.
export async function prepareSettingsWrite(
  request: RouteRequest,
  { patch, replace, plan }: SettingsWrite,
): Promise<PreparedSettingsWrite | null> {
  const { ctx, res } = request;
  patch = { ...patch };

  // Extract optional staged provider-key activation token before persisting settings
  let providerKeyStagingId: string | undefined;
  if (Object.prototype.hasOwnProperty.call(patch, 'providerKeyStagingId')) {
    const rawStaging = patch.providerKeyStagingId;
    delete patch.providerKeyStagingId;
    if (typeof rawStaging === 'string' && rawStaging.trim()) {
      providerKeyStagingId = rawStaging.trim();
      if (
        !ctx.config.providerKeysPath ||
        !hasStagedProviderKeyInFile(ctx.config.providerKeysPath, providerKeyStagingId)
      ) {
        sendError(
          res,
          400,
          'STAGED_PROVIDER_NOT_FOUND',
          '待激活的模型凭证已过期或不存在，请重新保存模型配置',
        );
        return null;
      }
    }
  }

  let customProfileId: string | undefined;
  if (Object.prototype.hasOwnProperty.call(patch, 'customProfileId')) {
    const rawCustomProfile = patch.customProfileId;
    delete patch.customProfileId;
    if (typeof rawCustomProfile === 'string' && rawCustomProfile.trim()) {
      const candidate = rawCustomProfile.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(candidate)) {
        sendError(res, 400, 'BAD_REQUEST', 'Invalid customProfileId');
        return null;
      }
      customProfileId = candidate;
    }
  }

  const existingSettings = replace ? {} : readEffectiveSettingsStrict(ctx, { bypassCache: true });
  const normalized = normalizeRuntimePatch(request, patch, existingSettings, replace);
  if (!normalized) return null;
  const selection = runtimeSelection(normalized, existingSettings);
  for (const cliDriver of requestedDrivers(normalized, selection)) {
    const cliErr = await checkCliRuntimeReadiness(ctx, cliDriver);
    if (cliErr) {
      sendError(res, 400, cliErr.code, cliErr.message);
      return null;
    }
  }

  const provider = resolveProviderActivation(
    request, normalized, existingSettings, selection, providerKeyStagingId, customProfileId,
  );
  if (!provider) return null;
  const models = reconcileRuntimeModels(
    request, provider.patch, existingSettings, selection, replace, providerKeyStagingId,
  );
  if (!models) return null;

  return {
    ...models, replace, plan, providerKeyStagingId, customProfileId,
    mappedSlot: provider.mappedSlot,
    activateRootProvider: provider.activateRootProvider,
  };
}
