import { shortIdToCliCatalogId } from '../../../../node/src/index.ts';
import { SUPPORTED_CLI_META, formatCliPolicyModel } from '../../node-setup-sync.ts';
import { buildDesktopImports } from '../diagnostics-tools.ts';
import { placeholderKeyForLocalModel } from '../local-models.ts';
import {
  applySettingsPatchInMemory,
  findDisallowedSetupApiKeyEnvTargetReason,
  inferApiProvider,
  inspectProviderCredentials,
  setSetupDefaultProviderInKeyFile,
  upsertSetupProviderKeyFile,
} from '../providers.ts';
import {
  PolicyStore,
  canonicalCliToRuntimeMode,
  customApiSetupHint,
  defaultModelForApiProviderKind,
  extractPrimaryProviderCredential,
  findProviderBlock,
  formatApiWorkerModel,
  maskApiKey,
  nonEmpty,
  originsMatchForKeyInheritance,
  parseApiTargetSpec,
  parseCliPrefixFromModel,
  pickPreferredApiProvider,
  probePiAiAvailable,
  readProviderKeysDocumentSafeSync,
  redactSecrets,
  validateProviderApiKeyEnv,
  type SetupApiProvider,
  type SetupRuntimeChoice,
} from '../shared.ts';
import type { SetupPreflightContext, SetupStagingArea } from './preflight.ts';
import type { ResolvedSetupRuntime } from './runtime-discovery.ts';

type PolicySnapshotPolicy = ReturnType<PolicyStore['getSnapshot']>['policy'];

export interface StagedRuntimePlan {
  readonly effectiveRuntime: Exclude<SetupRuntimeChoice, 'auto'>;
  readonly rootRuntime: string;
  readonly projectRuntime: string;
  readonly providerLabel: string;
  readonly persistedModel: string | null;
  readonly nodeModel: string | undefined;
  readonly defaultWorkerModel: string | null;
  readonly persistedBaseUrl: string | null;
  readonly keyFingerprint: string | undefined;
  readonly apiKeyEnvWritten: string | undefined;
  readonly stagedProviderKeyUpsert: Parameters<typeof upsertSetupProviderKeyFile>[1] | undefined;
  readonly stagedDefaultProviderSync: SetupApiProvider | undefined;
  readonly stagedKeysPath: string | undefined;
  initialSettingsPatch: Record<string, unknown>;
  stagedSettings: Record<string, unknown>;
  readonly policyPatch: Record<string, unknown>;
  readonly unsetPaths: string[];
  readonly proposedDefault: string | null | undefined;
}

type StagedRuntimeCore = Omit<StagedRuntimePlan, 'policyPatch' | 'unsetPaths' | 'proposedDefault'>;

function stageApiRuntimeSetup(
  preflight: SetupPreflightContext,
  selection: ResolvedSetupRuntime,
  workspace: string | null,
  prevPolicy: PolicySnapshotPolicy,
  staging: SetupStagingArea,
  warnings: string[],
): StagedRuntimeCore {
  const {
    opts,
    env,
    platform,
    providerKeysPath,
    normalizedBaseUrl,
    isLoopbackBaseUrl,
    providerKeysCorrupt,
    settingsCorrupt,
    previousSettings,
    wasOnboardingCompleted,
  } = preflight;
  const { detectedLocalModelBaseUrl, detectedLocalModel, detectedLocalModelProvider, autoDetectedApiProvider } =
    selection;

  const finalBaseUrl = normalizedBaseUrl ?? detectedLocalModelBaseUrl;
  const finalIsLoopback = normalizedBaseUrl ? isLoopbackBaseUrl : Boolean(detectedLocalModelBaseUrl);
  const stdinKey = opts.apiKeyFromStdin?.trim();
  const existingCreds = inspectProviderCredentials(providerKeysPath, env, platform);
  const fallbackConfiguredProvider =
    !opts.provider && !finalBaseUrl && !opts.apiKeyEnv && !opts.model && !stdinKey
      ? pickPreferredApiProvider(
          existingCreds.providers.filter((p) => p.configured),
          env,
          existingCreds.fileData,
        )?.provider
      : undefined;
  const provider = inferApiProvider({
    explicit:
      opts.provider ??
      (detectedLocalModelBaseUrl ? 'custom' : autoDetectedApiProvider ?? fallbackConfiguredProvider),
    baseUrl: finalBaseUrl,
    apiKey: stdinKey,
    apiKeyEnv: opts.apiKeyEnv,
    model: opts.model ?? detectedLocalModel,
  });

  const rawExistingDoc = readProviderKeysDocumentSafeSync(providerKeysPath, {
    strictPermissions: false,
    platform,
  });
  const rawExistingBlock = findProviderBlock(rawExistingDoc.providers, provider);
  const primaryExistingCred = extractPrimaryProviderCredential(rawExistingBlock);
  const primaryFileHasCreds = Boolean(
    primaryExistingCred.apiKey ||
      (primaryExistingCred.apiKeyEnv &&
        !findDisallowedSetupApiKeyEnvTargetReason(
          primaryExistingCred.apiKeyEnv,
          provider,
          primaryExistingCred.baseUrl,
          env,
        ) &&
        nonEmpty(env[primaryExistingCred.apiKeyEnv])),
  );
  const rawExistingForProvider = existingCreds.providers.find(
    (p) => p.provider === provider && p.configured,
  );
  // Never reuse a flat top-level apiKey when a keyless primary slot exists in provider-keys.json.
  const existingForProvider =
    rawExistingForProvider?.source === 'provider-keys.json' && !primaryFileHasCreds
      ? undefined
      : rawExistingForProvider;
  const existingFileEntry = existingCreds.fileData.byKind.get(provider);
  const existingOriginBaseUrl =
    primaryExistingCred.baseUrl ?? existingFileEntry?.baseUrl ?? existingForProvider?.baseUrl;
  const sameOriginForTarget =
    finalBaseUrl !== undefined
      ? originsMatchForKeyInheritance(provider, existingOriginBaseUrl, finalBaseUrl, false)
      : true;
  const canReuseExistingCreds = Boolean(existingForProvider && sameOriginForTarget);
  const rawModel = nonEmpty(opts.model) ?? detectedLocalModel;

  if (opts.apiKeyEnv !== undefined) {
    const targetEnvErr = findDisallowedSetupApiKeyEnvTargetReason(
      opts.apiKeyEnv,
      provider,
      finalBaseUrl ?? (sameOriginForTarget ? existingOriginBaseUrl : undefined),
      env,
    );
    if (targetEnvErr) {
      throw new Error(`Invalid --api-key-env "${opts.apiKeyEnv}": ${targetEnvErr}`);
    }
  }

  if (!stdinKey && !opts.apiKeyEnv && !finalIsLoopback) {
    if (!existingForProvider) {
      throw new Error(
        `API credentials required for --runtime api (${provider}): pass --api-key-stdin or --api-key-env <ENV_VAR>`,
      );
    }
    if (!sameOriginForTarget && finalBaseUrl) {
      throw new Error(
        `Refusing to inherit existing ${provider} credentials across a different origin (${redactSecrets(finalBaseUrl)}): pass --api-key-stdin or --api-key-env <ENV_VAR>`,
      );
    }
  }

  const loopbackPlaceholderKey = placeholderKeyForLocalModel(detectedLocalModelProvider);
  const effectiveApiKey =
    stdinKey || (!opts.apiKeyEnv && finalIsLoopback && !canReuseExistingCreds ? loopbackPlaceholderKey : undefined);
  const inferredEnvApiKeyRef =
    !stdinKey &&
    !opts.apiKeyEnv &&
    !effectiveApiKey &&
    !primaryFileHasCreds &&
    canReuseExistingCreds &&
    existingForProvider?.source === 'env' &&
    existingForProvider.apiKeyEnv &&
    !/^LEAF_[A-Z0-9_]+_KEYS$/.test(existingForProvider.apiKeyEnv) &&
    validateProviderApiKeyEnv(existingForProvider.apiKeyEnv).ok &&
    !findDisallowedSetupApiKeyEnvTargetReason(
      existingForProvider.apiKeyEnv,
      provider,
      finalBaseUrl ?? (sameOriginForTarget ? existingOriginBaseUrl : undefined),
      env,
    )
      ? existingForProvider.apiKeyEnv
      : undefined;
  const effectiveApiKeyEnv = opts.apiKeyEnv ?? inferredEnvApiKeyRef;
  if (opts.apiKeyEnv && !nonEmpty(env[opts.apiKeyEnv])) {
    warnings.push(`Environment variable ${opts.apiKeyEnv} is not currently set in this shell`);
  }

  const needsKeyFileWrite = Boolean(
    stdinKey ||
      effectiveApiKeyEnv ||
      finalBaseUrl ||
      opts.apiMode ||
      (primaryFileHasCreds && (existingCreds.defaultProvider !== provider || rawModel !== undefined)),
  );
  const needsDefaultProviderSyncOnly =
    !needsKeyFileWrite &&
    existingCreds.fileExists &&
    Boolean(existingForProvider) &&
    (existingCreds.defaultProvider !== provider || existingCreds.fileData.kinds.some((k) => k !== provider));

  let stagedProviderKeyUpsert: Parameters<typeof upsertSetupProviderKeyFile>[1] | undefined;
  let stagedDefaultProviderSync: SetupApiProvider | undefined;
  let stagedKeysPath: string | undefined;

  const effectiveApiMode = opts.apiMode ?? (detectedLocalModelBaseUrl ? 'chat' : undefined);
  if (needsKeyFileWrite) {
    stagedProviderKeyUpsert = {
      provider,
      onlyIfAbsent: Boolean(detectedLocalModelBaseUrl),
      ...(effectiveApiKey ? { apiKey: effectiveApiKey } : {}),
      ...(effectiveApiKeyEnv ? { apiKeyEnv: effectiveApiKeyEnv } : {}),
      ...(finalBaseUrl ? { baseUrl: finalBaseUrl } : {}),
      ...(effectiveApiMode ? { apiMode: effectiveApiMode } : {}),
      ...(rawModel ? { model: rawModel } : {}),
    };
    stagedKeysPath = staging.stageKeysFile(providerKeysPath, !providerKeysCorrupt);
    upsertSetupProviderKeyFile(stagedKeysPath, stagedProviderKeyUpsert);
  } else if (needsDefaultProviderSyncOnly) {
    stagedDefaultProviderSync = provider;
    stagedKeysPath = staging.stageKeysFile(providerKeysPath, !providerKeysCorrupt);
    setSetupDefaultProviderInKeyFile(stagedKeysPath, provider);
  } else if (providerKeysCorrupt) {
    stagedKeysPath = staging.stageKeysFile(providerKeysPath, false);
  }

  let keyFingerprint: string | undefined;
  if (effectiveApiKey) {
    keyFingerprint = maskApiKey(effectiveApiKey);
  } else if (effectiveApiKeyEnv && nonEmpty(env[effectiveApiKeyEnv])) {
    keyFingerprint = maskApiKey(env[effectiveApiKeyEnv]!);
  } else if (
    canReuseExistingCreds &&
    primaryExistingCred.apiKey &&
    existingForProvider?.source === 'provider-keys.json'
  ) {
    keyFingerprint = maskApiKey(primaryExistingCred.apiKey);
  } else if (canReuseExistingCreds && existingForProvider?.keyFingerprint) {
    keyFingerprint = existingForProvider.keyFingerprint;
  }

  const effectiveTargetBaseUrl = finalBaseUrl ?? (sameOriginForTarget ? existingOriginBaseUrl : undefined);
  const officialDefault = defaultModelForApiProviderKind(provider, effectiveTargetBaseUrl);
  // A key-only setup must not replace a model pinned in policy for the same official provider.
  const previousTarget = parseApiTargetSpec(prevPolicy.defaultModel);
  const existingSavedModel = nonEmpty(rawExistingBlock?.model) ?? existingFileEntry?.model;
  const effectiveModel =
    rawModel ??
    (sameOriginForTarget ? existingSavedModel : undefined) ??
    (officialDefault && sameOriginForTarget && previousTarget?.provider === provider
      ? previousTarget.model
      : undefined) ??
    officialDefault;

  if (provider === 'custom' && !effectiveTargetBaseUrl) {
    warnings.push(
      'Custom API provider "custom" requires an explicit --base-url <url>; re-run with --base-url <url> and --api-key-stdin (or --api-key-env <ENV_VAR>) before starting Leaf',
    );
  }
  if (!effectiveModel) {
    warnings.push(
      provider === 'custom'
        ? `Custom API provider "custom" requires an explicit --model <model-id>. ${customApiSetupHint(platform)}`
        : `Custom API provider "${provider}" requires an explicit --model <model-id>; re-run with --model <id> before starting Leaf`,
    );
  }
  if (!probePiAiAvailable(env)) {
    warnings.push(
      'Optional package @earendil-works/pi-ai is not installed; run `npm install @earendil-works/pi-ai` (or set LEAF_PI_AI_PATH) before starting Leaf',
    );
  }

  const persistedModel = effectiveModel ? formatApiWorkerModel(provider, effectiveModel) : null;
  const defaultWorkerModel = persistedModel ?? formatApiWorkerModel(provider);
  const persistedBaseUrl = finalBaseUrl ?? (canReuseExistingCreds ? existingForProvider?.baseUrl ?? null : null);
  const initialSettingsPatch: Record<string, unknown> = {
    ...(wasOnboardingCompleted ? {} : { onboardingCompleted: false }),
    rootRuntime: 'api',
    projectRuntime: 'api',
    providerKind: provider,
    activeProviderKind: provider,
    providerBaseUrl: persistedBaseUrl ?? undefined,
    'model.root': effectiveModel,
    defaultModel: effectiveModel,
    ...(workspace ? { workspaceDir: workspace } : {}),
  };

  return {
    effectiveRuntime: 'api',
    rootRuntime: 'api',
    projectRuntime: 'api',
    providerLabel: provider,
    persistedModel,
    nodeModel: effectiveModel,
    defaultWorkerModel,
    persistedBaseUrl,
    keyFingerprint,
    apiKeyEnvWritten: effectiveApiKeyEnv,
    stagedProviderKeyUpsert,
    stagedDefaultProviderSync,
    stagedKeysPath,
    initialSettingsPatch,
    stagedSettings: applySettingsPatchInMemory(settingsCorrupt ? {} : previousSettings, initialSettingsPatch),
  };
}

function stageCliRuntimeSetup(
  preflight: SetupPreflightContext,
  selection: ResolvedSetupRuntime,
  effectiveRuntime: Exclude<SetupRuntimeChoice, 'auto' | 'api'>,
  workspace: string | null,
  staging: SetupStagingArea,
): StagedRuntimeCore {
  const {
    opts,
    providerKeysPath,
    runtimeChoice,
    providerKeysCorrupt,
    settingsCorrupt,
    previousSettings,
    wasOnboardingCompleted,
  } = preflight;

  const cliMeta = SUPPORTED_CLI_META.find((m) => m.id === effectiveRuntime)!;
  const primaryCliCatalogId = shortIdToCliCatalogId(cliMeta.id);
  const codingCliIds = runtimeChoice === 'auto' ? selection.autoCodingCliIds : [primaryCliCatalogId];
  const rootRuntime = canonicalCliToRuntimeMode(cliMeta.id);
  const rawModel = nonEmpty(opts.model);
  const persistedModel = formatCliPolicyModel(rootRuntime, rawModel);
  const defaultWorkerModel =
    rawModel && rawModel.toLowerCase() !== 'default'
      ? parseCliPrefixFromModel(rawModel)
        ? rawModel
        : `${cliMeta.id}/${rawModel}`
      : cliMeta.id;
  const stagedKeysPath = providerKeysCorrupt ? staging.stageKeysFile(providerKeysPath, false) : undefined;
  const baseSettings = settingsCorrupt ? {} : previousSettings;
  const initialSettingsPatch: Record<string, unknown> = {
    ...(wasOnboardingCompleted ? {} : { onboardingCompleted: false }),
    rootRuntime,
    projectRuntime: rootRuntime,
    providerKind: 'local_cli',
    activeProviderKind: 'local_cli',
    providerBaseUrl: undefined,
    'model.root': rawModel ?? undefined,
    defaultModel: undefined,
    'desktop.imports': buildDesktopImports(baseSettings, codingCliIds, primaryCliCatalogId),
    ...(workspace ? { workspaceDir: workspace } : {}),
  };

  return {
    effectiveRuntime,
    rootRuntime,
    projectRuntime: rootRuntime,
    providerLabel: 'local_cli',
    persistedModel,
    nodeModel: rawModel,
    defaultWorkerModel,
    persistedBaseUrl: null,
    keyFingerprint: undefined,
    apiKeyEnvWritten: undefined,
    stagedProviderKeyUpsert: undefined,
    stagedDefaultProviderSync: undefined,
    stagedKeysPath,
    initialSettingsPatch,
    stagedSettings: applySettingsPatchInMemory(baseSettings, initialSettingsPatch),
  };
}

export function planAndStageRuntimeSetup(
  preflight: SetupPreflightContext,
  selection: ResolvedSetupRuntime,
  effectiveRuntime: Exclude<SetupRuntimeChoice, 'auto'>,
  workspace: string | null,
  prevPolicy: PolicySnapshotPolicy,
  staging: SetupStagingArea,
  warnings: string[],
): StagedRuntimePlan {
  const core =
    effectiveRuntime === 'api'
      ? stageApiRuntimeSetup(preflight, selection, workspace, prevPolicy, staging, warnings)
      : stageCliRuntimeSetup(preflight, selection, effectiveRuntime, workspace, staging);

  // Persist schema-valid runtime policy (`defaultModel` + `workFileRoots`) to policy.json
  const policyPatch: Record<string, unknown> = {};
  const unsetPaths: string[] = [];
  if (core.persistedModel) {
    policyPatch.defaultModel = core.persistedModel;
  } else if (prevPolicy.defaultModel) {
    // Switching to `--runtime api` (or another API provider) without `--model`:
    // clear stale defaultModel if it belongs to a CLI runtime or a different API provider.
    const prevModelLower = prevPolicy.defaultModel.trim().toLowerCase();
    const expectedPrefix = `api:${core.providerLabel.toLowerCase()}/`;
    if (!prevModelLower.startsWith(expectedPrefix)) {
      unsetPaths.push('defaultModel');
    }
  }
  if (workspace) {
    const currentRoots = prevPolicy.workFileRoots ?? [];
    policyPatch.workFileRoots = [...new Set([...currentRoots, workspace])];
  }
  const proposedDefault = core.persistedModel ?? (unsetPaths.includes('defaultModel') ? null : undefined);

  return {
    ...core,
    policyPatch,
    unsetPaths,
    proposedDefault,
  };
}
