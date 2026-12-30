import {
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  uiSnapshot,
} from '../../../../platform/src/index.ts';
import { activeDiscoveryProject } from '../../../../store/src/index.ts';
import {
  inferRootRuntimeFromModel,
  isManagedRuntimeMode,
  readManagedQuotaStatusForContext,
} from '../../managed-runtime.ts';
import { getEphemeralUiState, readEffectiveSettings, type RouteContext } from '../context.ts';
import { resolveAppVersionAndCommit } from '../onboarding/app-version.ts';
import { readRedactedProviderCredentials } from '../onboarding/provider-credentials.ts';
import { defaultMaxConcurrent } from '../runner-concurrency.ts';
import { readBudgetLimits } from '../workspace-budget.ts';
import { decodeScopedSettingKey, readSettingStr } from './keys.ts';
import { canonicalizeWorkerModelSettings, normalizeModelSettings, settingsModelId } from './models.ts';

const NON_OWNER_READABLE_SETTING_KEYS = new Set([
  'uiPrefs',
  'uiPrefsUpdatedAt',
  'theme',
  'onboardingCompleted',
  'rootRuntime',
  'projectRuntime',
  'runtimeMode',
  'runtime.root',
  'runtime.project',
  'model.root',
  'defaultModel',
  'worker',
  'model.worker',
  'model.tool',
  'workerEnd',
  'providerKind',
  'activeProviderKind',
  'defaultProvider',
  'reasoningEffort',
]);

export function getSettingsChangedAt(store: RouteContext['store']): Map<string, number> {
  return getEphemeralUiState(store).settingsChangedAt;
}

function settingAppliesMode(key: string): 'now' | 'new' {
  if (key === 'worker' || key === 'workerEnd' || key.startsWith('model.') || key.startsWith('engine.')) return 'new';
  return 'now';
}

interface WireSettingEntry {
  key: string;
  scope?: string;
  value: unknown;
  file: unknown;
  changed?: { value: unknown; at: number; by: string; ignored?: string };
  applies: 'now' | 'new';
}

export async function buildWireSettingsPayload(ctx: RouteContext, isOwner = false): Promise<Record<string, unknown>> {
  const managed = isManagedRuntimeMode(ctx.env ?? process.env);
  const baseSettings = { ...(ctx.settingsStore?.readAll() ?? ctx.store.getSettings()) };
  const overrideSettings: Record<string, unknown> = readEffectiveSettings(ctx);
  if (isOwner && !managed) {
    const project = activeDiscoveryProject(ctx.store.db, ctx.env);
    if (project) overrideSettings.workspaceDir = project.selected;
  }
  if (managed) {
    for (const secretPathKey of ['workspaceDir', 'defaultWorkspace', 'workFileRoots', 'workPathAliases']) {
      delete baseSettings[secretPathKey];
      delete overrideSettings[secretPathKey];
    }
  }
  const policySnapshot = ctx.config.policyStore?.getSnapshot({ force: true }).policy;
  const policyLimit = policySnapshot?.runnerMaxConcurrency;
  if (policyLimit !== undefined) overrideSettings.maxConcurrent = policyLimit;
  const policyToolModel = policySnapshot?.roleModels?.tool?.model;
  if (
    typeof policyToolModel === 'string' &&
    policyToolModel.trim() &&
    overrideSettings['model.tool'] === undefined &&
    baseSettings['model.tool'] === undefined
  ) {
    const rootRt = readSettingStr(overrideSettings, 'rootRuntime', 'runtime.root', 'runtimeMode') ??
      readSettingStr(baseSettings, 'rootRuntime', 'runtime.root', 'runtimeMode') ??
      inferRootRuntimeFromModel(
        readSettingStr(overrideSettings, 'model.root', 'defaultModel') ??
          readSettingStr(baseSettings, 'model.root', 'defaultModel') ??
          ctx.config.defaultModel,
      ) ??
      undefined;
    const rootCli = parseCanonicalCliDriverName(rootRt);
    const parsedToolCli = parseCliPrefixFromModel(policyToolModel);
    overrideSettings['model.tool'] =
      parsedToolCli && parsedToolCli.strippedModel && rootCli === parsedToolCli.cli
        ? parsedToolCli.strippedModel
        : policyToolModel.trim();
  }
  const provider = readSettingStr(overrideSettings, 'activeProviderKind', 'providerKind') ??
    readSettingStr(baseSettings, 'activeProviderKind', 'providerKind');
  normalizeModelSettings(baseSettings, provider);
  normalizeModelSettings(overrideSettings, provider);
  canonicalizeWorkerModelSettings(baseSettings);
  canonicalizeWorkerModelSettings(overrideSettings);
  const explicitRootRuntime =
    readSettingStr(overrideSettings, 'rootRuntime', 'runtime.root', 'runtimeMode') ??
    readSettingStr(baseSettings, 'rootRuntime', 'runtime.root', 'runtimeMode');
  const inferredRootRuntime = explicitRootRuntime
    ? null
    : inferRootRuntimeFromModel(
        readSettingStr(overrideSettings, 'model.root', 'defaultModel') ??
          readSettingStr(baseSettings, 'model.root', 'defaultModel') ??
          ctx.config.defaultModel,
      );
  const explicitProjectRuntime =
    readSettingStr(overrideSettings, 'projectRuntime', 'runtime.project', 'runtimeMode') ??
    readSettingStr(baseSettings, 'projectRuntime', 'runtime.project', 'runtimeMode');
  const inferredProjectRuntime = explicitProjectRuntime
    ? null
    : inferRootRuntimeFromModel(
        readSettingStr(overrideSettings, 'worker') ??
          readSettingStr(baseSettings, 'worker') ??
          ctx.config.defaultModel,
      ) ?? inferredRootRuntime;
  const fullMergedSettings: Record<string, unknown> = {
    ...baseSettings,
    ...overrideSettings,
    ...readBudgetLimits(ctx),
    ...uiSnapshot(overrideSettings),
    ...(inferredRootRuntime ? { rootRuntime: inferredRootRuntime } : {}),
    ...(inferredProjectRuntime ? { projectRuntime: inferredProjectRuntime } : {}),
  };
  if (managed) {
    delete fullMergedSettings.workspaceDir;
    delete fullMergedSettings.defaultWorkspace;
    delete fullMergedSettings.workFileRoots;
    delete fullMergedSettings.workPathAliases;
  }
  const mergedSettings: Record<string, unknown> = isOwner
    ? fullMergedSettings
    : Object.fromEntries(
        Object.entries(fullMergedSettings).filter(([k]) => NON_OWNER_READABLE_SETTING_KEYS.has(k)),
      );
  const models = [...new Set(ctx.config.availableModels.map(model => settingsModelId(model, provider)))];
  const defaultModel = settingsModelId(ctx.config.defaultModel ?? models[0] ?? '', provider);
  if (defaultModel && !models.includes(defaultModel)) models.unshift(defaultModel);

  const defaults: Record<string, unknown> = {
    worker: defaultModel,
    projectRuntime: inferredProjectRuntime ?? 'api',
    rootRuntime: inferredRootRuntime ?? 'api',
    maxConcurrent: defaultMaxConcurrent(fullMergedSettings),
    workerEnd: 'idle',
  };
  const changedAt = getSettingsChangedAt(ctx.store);
  const allKeys = new Set<string>([...Object.keys(defaults), ...Object.keys(baseSettings), ...Object.keys(overrideSettings)]);

  const fields: WireSettingEntry[] = [];
  for (const storageKey of allKeys) {
    if (!isOwner && !NON_OWNER_READABLE_SETTING_KEYS.has(storageKey)) continue;
    const { key, scope } = decodeScopedSettingKey(storageKey);
    const hasBase = Object.prototype.hasOwnProperty.call(baseSettings, storageKey);
    const hasDefault = Object.prototype.hasOwnProperty.call(defaults, storageKey);
    const hasOverride = Object.prototype.hasOwnProperty.call(overrideSettings, storageKey) && overrideSettings[storageKey] !== undefined;
    const fileVal = hasBase ? baseSettings[storageKey] : hasDefault ? defaults[storageKey] : null;
    const value = hasOverride ? overrideSettings[storageKey] : fileVal;
    const entry: WireSettingEntry = {
      key, ...(scope ? { scope } : {}), value: value ?? null, file: fileVal ?? null, applies: settingAppliesMode(key),
    };
    if (hasOverride) {
      const changedTs =
        storageKey === 'worker'
          ? (changedAt.get('worker') ?? changedAt.get('model.worker') ?? changedAt.get('model.project'))
          : changedAt.get(storageKey);
      entry.changed = { value: overrideSettings[storageKey], at: changedTs ?? ctx.startedAt, by: 'user' };
    }
    fields.push(entry);
  }

  const credentials = isOwner && !managed ? readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env) : [];
  const managedQuota = readManagedQuotaStatusForContext(ctx);
  const buildVersion = await (async () => {
    const rawBuild = ctx.config.buildId?.trim() || null;
    if (rawBuild && rawBuild !== 'leaf-agent') return rawBuild;
    const { appVersion, buildCommit } = await resolveAppVersionAndCommit(ctx);
    if (appVersion && appVersion !== 'unknown') {
      return buildCommit && buildCommit !== 'dev' ? `${appVersion}+${buildCommit}` : appVersion;
    }
    return buildCommit || rawBuild;
  })();
  return {
    ...(managed ? { managedRuntime: true } : {}),
    ...(managedQuota ? { managedQuota } : {}),
    settings: mergedSettings, fields, credentials, models, engines: [],
    file: {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      retries: 3, rootBudgetDollars: 0, rootModel: defaultModel,
    },
    channels: {
      ...Object.fromEntries(ctx.adapters.list().map((a) => [a.channel, true])),
      editor: { configured: ctx.config.editorToken !== null },
    },
    about: {
      build: buildVersion,
      startedAt: new Date(ctx.startedAt).toISOString(),
      uptimeS: Math.max(0, Math.floor((Date.now() - ctx.startedAt) / 1000)),
      storeBytes: null, backups: [],
    },
  };
}
