// Single Source of Truth turn-target execution plan resolver unifying runtime mode,
// transport, CLI family, engine key, continuation key, driver ID, and policy metadata.

import {
  clampSandboxModeWithRolePolicy,
  normalizePolicyEffort,
  normalizePolicySandboxMode,
  resolveActorRoleModelPolicy,
  resolveModelFromPolicyAndEnv,
  type LeafRuntimePolicy,
  type PolicyEffortLevel,
  type PolicyRoleName,
  type PolicySandboxMode,
} from '../policy-schema.ts';
import { resolveProviderAlias } from '../provider-descriptors.ts';
import {
  DEFAULT_AGY_TOOL_MODEL,
  canonicalCliToRuntimeMode,
  extractApiModelFromDelegatePrefix,
  inferHarnessCli,
  isCanonicalCliFamily,
  nonEmpty,
  parseApiTargetSpec,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  stripCliModelPrefix,
  validateDelegateModelSyntax,
  type CanonicalCliFamily,
  type TurnRuntimeMode,
  type TurnTransportKind,
} from './model-specs.ts';
import {
  desktopRootCliModel,
  normalizeTurnRuntimeMode,
  parseTestForceDriver,
  resolveSettingsRuntimeMode,
} from './runtime-mode.ts';

export interface ResolveTurnExecutionPlanInput {
  readonly actor: { readonly id: string; readonly kind: string; readonly model?: string | null };
  readonly resolvedModel?: string | null;
  readonly explicitModel?: string | null;
  readonly explicitEffort?: PolicyEffortLevel | (string & {}) | null;
  readonly explicitSandboxMode?: PolicySandboxMode | null;
  readonly explicitRuntimeMode?: string | null;
  readonly explicitDriverId?: string | null;
  readonly role?: PolicyRoleName | (string & {}) | null;
  readonly policy?: LeafRuntimePolicy | null;
  readonly settings?: Record<string, unknown> | null;
  readonly env?: NodeJS.ProcessEnv;
}

export interface TurnExecutionPlan {
  readonly transport: TurnTransportKind;
  readonly runtimeMode: TurnRuntimeMode;
  readonly rawCli: string | null;
  readonly engine: string | null;
  readonly continuationKey: string | null;
  readonly driverId?: string;
  readonly modelRaw: string;
  readonly strippedModel?: string;
  readonly apiProviderHint?: string;
  readonly effort?: PolicyEffortLevel;
  readonly sandboxMode?: PolicySandboxMode;
  readonly matchedPolicyRole?: PolicyRoleName;
  readonly forcedByTestEnv?: boolean;
  readonly reason: string;
}

function isAgyModelSpec(rawModel: string | null | undefined): boolean {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed) return false;
  if (parseCliPrefixFromModel(trimmed)?.cli === 'agy') return true;
  const del = validateDelegateModelSyntax(trimmed);
  return Boolean(del?.ok && del.canonicalCli === 'agy');
}

function isAgyHeliumUnavailable(
  settings?: Record<string, unknown> | null,
  env?: NodeJS.ProcessEnv,
): boolean {
  const envFlag = env?.LEAF_DISABLE_AGY_HELIUM?.trim().toLowerCase();
  if (envFlag === '1' || envFlag === 'true' || envFlag === 'yes') return true;
  if (settings?.['tool.disableAgyHelium'] === true) return true;
  const disabled = settings?.disabledModels;
  if (Array.isArray(disabled)) {
    for (const entry of disabled) {
      if (typeof entry !== 'string') continue;
      const norm = entry.trim().toLowerCase();
      if (norm === 'gemini-helium' || norm === 'agy/gemini-helium' || norm === 'agy-cli/gemini-helium') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Single Source of Truth turn-target resolver unifying runtime mode, transport, CLI family,
 * engine key, continuation key, driver ID, and stripped model name.
 *
 * Hard routing invariants:
 * 1. Explicit `delegate:*` always routes to `'delegate-cli'` (never hijacked by `LEAF_MODEL_PROVIDER`).
 * 2. Explicit `api:*` always routes to `'http-api'` (unless `LEAF_TEST_FORCE_DRIVER=mock`).
 * 3. `explicitRuntimeMode` (programmatic caller override) beats `LEAF_TEST_FORCE_DRIVER`.
 * 4. `LEAF_TEST_FORCE_DRIVER` is the sole env-level test override (`'mock'`, `'api'`, `'api:<vendor>'`, `'agy-cli'`, `'codex'`, `'claude'`, `'opencode'`).
 * 5. Explicit `mock` / `mock/*` models route to `'in-process-mock'`.
 * 6. Explicit CLI model prefixes (`agy-cli/<m>`, `agy/<m>`, `oar-agy/<m>`, `codex/<m>`, `claude/<m>`, `opencode/<m>`)
 *    ALWAYS route to `'native-cli'` — `LEAF_MODEL_PROVIDER` NEVER overrides them.
 * 7. `settings.json` (`actorRuntimes`, `rootRuntime`, `projectRuntime`, `runtimeMode`) selects native CLI for
 *    bare coordinator models — `LEAF_MODEL_PROVIDER` NEVER overrides `settings.json`.
 * 8. `LEAF_MODEL_PROVIDER` is strictly scoped to HTTP API vendor selection (and bare non-CLI fallback
 *    when `=== 'mock'` if no native runtime is configured).
 */
export function resolveTurnExecutionPlan(input: ResolveTurnExecutionPlanInput): TurnExecutionPlan {
  const env = input.env ?? process.env;
  const rolePolicy = input.policy
    ? resolveActorRoleModelPolicy(input.policy, input.actor, input.role)
    : undefined;
  const rawActorModel = (input.actor.model ?? '').trim();
  const explicitModel = nonEmpty(input.explicitModel) ??
    (!rawActorModel ? desktopRootCliModel(input.actor, input.settings) : undefined);
  const isTool = input.role?.trim().toLowerCase() === 'tool';
  const rawSettingsToolModel = isTool ? nonEmpty(input.settings?.['model.tool']) : null;
  const settingsToolModel =
    rawSettingsToolModel &&
    rawSettingsToolModel.toLowerCase() !== 'auto' &&
    rawSettingsToolModel.toLowerCase() !== 'default'
      ? rawSettingsToolModel
      : undefined;
  const roleModel = nonEmpty(rolePolicy?.model) ?? settingsToolModel;
  const explicitOrActorRaw = explicitModel ?? (rawActorModel || undefined);
  const explicitOrRoleRaw = explicitOrActorRaw ?? roleModel;
  const lowerConfiguredModel = (explicitOrRoleRaw ?? '').toLowerCase();
  const passedResolvedModel = nonEmpty(input.resolvedModel);

  // When the tool role runs on agy without an explicit tool model pin,
  // default to the low-cost fast agy-cli/gemini-helium model unless explicitly disabled.
  let defaultToolAgyModel: string | undefined;
  if (isTool && !explicitOrRoleRaw && !isAgyHeliumUnavailable(input.settings, env)) {
    const explicitMode = normalizeTurnRuntimeMode(input.explicitRuntimeMode);
    const settingsMode = resolveSettingsRuntimeMode(input.actor, input.settings);
    const lowerPassed = (passedResolvedModel ?? '').toLowerCase();
    const passedCli = parseCliPrefixFromModel(passedResolvedModel)?.cli;
    const passedDelegate = validateDelegateModelSyntax(passedResolvedModel);
    const passedHasNonAgyExplicitTarget = Boolean(
      lowerPassed.startsWith('api:') ||
        lowerPassed === 'api' ||
        (passedCli && passedCli !== 'agy') ||
        (passedDelegate?.ok && passedDelegate.canonicalCli !== 'agy'),
    );
    const agyByExplicitMode = explicitMode ? parseCanonicalCliDriverName(explicitMode) === 'agy' : false;
    const agyBySettingsMode =
      !explicitMode &&
      !passedHasNonAgyExplicitTarget &&
      Boolean(
        settingsMode &&
          (parseCanonicalCliDriverName(settingsMode) === 'agy' ||
            (settingsMode === 'harness' &&
              inferHarnessCli(
                passedResolvedModel ??
                  nonEmpty(input.policy?.defaultModel) ??
                  nonEmpty(input.settings?.['model.root']) ??
                  nonEmpty(input.settings?.defaultModel),
              ) === 'agy')),
      );
    const agyByPassedOrPolicyModel =
      !explicitMode &&
      (isAgyModelSpec(passedResolvedModel) ||
        (!passedResolvedModel && isAgyModelSpec(input.policy?.defaultModel)));
    if (agyByExplicitMode || agyBySettingsMode || agyByPassedOrPolicyModel) {
      defaultToolAgyModel = DEFAULT_AGY_TOOL_MODEL;
    }
  }

  const modelRaw = (
    explicitModel
      ? (input.policy ? resolveModelFromPolicyAndEnv(explicitModel, input.policy, env, explicitModel) : explicitModel)
      : rawActorModel
        ? (passedResolvedModel ??
            (input.policy ? resolveModelFromPolicyAndEnv(rawActorModel, input.policy, env, rawActorModel) : rawActorModel))
        : roleModel
          ? (input.policy ? resolveModelFromPolicyAndEnv(roleModel, input.policy, env, roleModel) : roleModel)
          : defaultToolAgyModel
            ? (input.policy
                ? resolveModelFromPolicyAndEnv(defaultToolAgyModel, input.policy, env, defaultToolAgyModel)
                : defaultToolAgyModel)
            : (passedResolvedModel ??
                (input.policy ? resolveModelFromPolicyAndEnv(undefined, input.policy, env, '') : ''))
  ).trim();
  const lowerModel = modelRaw.toLowerCase();
  const explicitDriverId = nonEmpty(input.explicitDriverId) ?? undefined;
  const apiProviderFromEnv = nonEmpty(env.LEAF_MODEL_PROVIDER)?.toLowerCase() ?? undefined;
  const activeProvider = parseApiTargetSpec(nonEmpty(input.settings?.activeProviderKind))?.provider;
  const resolvedEffort = normalizePolicyEffort(input.explicitEffort) ?? rolePolicy?.effort;
  const resolvedSandboxMode = clampSandboxModeWithRolePolicy(
    normalizePolicySandboxMode(input.explicitSandboxMode),
    rolePolicy?.sandboxMode,
  );
  const withPolicyMeta = (plan: TurnExecutionPlan): TurnExecutionPlan => ({
    ...plan,
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    ...(resolvedSandboxMode ? { sandboxMode: resolvedSandboxMode } : {}),
    ...(rolePolicy?.role ? { matchedPolicyRole: rolePolicy.role } : {}),
  });

  // 1. Explicit delegate:<cli>[/<model>] (unwrap non-CLI API/local delegate specs to http-api)
  const apiFromDelegate = lowerModel.startsWith('delegate:')
    ? extractApiModelFromDelegatePrefix(modelRaw)
    : null;
  if (lowerModel.startsWith('delegate:') && !apiFromDelegate) {
    const rest = modelRaw.slice('delegate:'.length).trim();
    const slash = rest.indexOf('/');
    const engineCli = (slash === -1 ? rest : rest.slice(0, slash)).trim().toLowerCase() || 'custom';
    const delegateModel = slash === -1 ? undefined : nonEmpty(rest.slice(slash + 1)) ?? undefined;
    return withPolicyMeta({
      transport: 'delegate-cli',
      runtimeMode: 'api',
      rawCli: engineCli,
      engine: `delegate:${engineCli}`,
      continuationKey: engineCli,
      modelRaw,
      ...(delegateModel ? { strippedModel: delegateModel } : {}),
      reason: 'explicit_delegate_prefix',
    });
  }

  // 2. Explicit api:<vendor>/<model>, bare api, or unwrapped delegate:<api|openai|ollama|custom>
  const effectiveApiModelRaw = apiFromDelegate ?? modelRaw;
  const lowerEffectiveApiModel = effectiveApiModelRaw.toLowerCase();
  if (apiFromDelegate || lowerEffectiveApiModel.startsWith('api:') || lowerEffectiveApiModel === 'api') {
    const forcedTest = parseTestForceDriver(env.LEAF_TEST_FORCE_DRIVER);
    if (forcedTest?.kind === 'mock') {
      return withPolicyMeta({
        transport: 'in-process-mock',
        runtimeMode: 'api',
        rawCli: 'mock',
        engine: 'mock',
        continuationKey: 'mock',
        driverId: 'mock',
        modelRaw: effectiveApiModelRaw,
        forcedByTestEnv: true,
        reason: 'test_force_driver_mock',
      });
    }
    const withoutApi = lowerEffectiveApiModel.startsWith('api:')
      ? effectiveApiModelRaw.slice('api:'.length).trim()
      : '';
    const slash = withoutApi.indexOf('/');
    const lowerWithoutApi = withoutApi.toLowerCase();
    const vendor =
      slash > 0
        ? withoutApi.slice(0, slash).trim().toLowerCase()
        : resolveProviderAlias('apiTarget', lowerWithoutApi);
    const effectiveVendor =
      (forcedTest?.kind === 'api' ? forcedTest.apiProviderHint : undefined) ??
      (apiProviderFromEnv !== 'mock' ? apiProviderFromEnv : undefined) ??
      vendor ?? activeProvider;
    return withPolicyMeta({
      transport: 'http-api',
      runtimeMode: 'api',
      rawCli: null,
      engine: effectiveVendor ? `api:${effectiveVendor}` : 'api',
      continuationKey: 'api',
      modelRaw: effectiveApiModelRaw,
      strippedModel: withoutApi || undefined,
      ...(effectiveVendor ? { apiProviderHint: effectiveVendor } : {}),
      ...(forcedTest?.kind === 'api' ? { forcedByTestEnv: true } : {}),
      reason: apiFromDelegate ? 'delegate_api_model' : 'explicit_api_prefix',
    });
  }

  // 3. Programmatic caller explicit runtimeMode override
  const explicitMode = normalizeTurnRuntimeMode(input.explicitRuntimeMode);
  if (explicitMode) {
    if (explicitMode === 'api') {
      const isMockModel = lowerModel === 'mock' || lowerModel.startsWith('mock/');
      const vendor = apiProviderFromEnv ?? activeProvider;
      const isMockFallback = isMockModel || apiProviderFromEnv === 'mock';
      return withPolicyMeta({
        transport: isMockFallback ? 'in-process-mock' : 'http-api',
        runtimeMode: 'api',
        rawCli: isMockFallback ? 'mock' : null,
        engine: isMockFallback ? 'mock' : vendor ? `api:${vendor}` : 'api',
        continuationKey: isMockFallback ? 'mock' : 'api',
        ...(isMockFallback ? { driverId: 'mock' } : {}),
        modelRaw,
        strippedModel: stripCliModelPrefix(modelRaw),
        ...(vendor ? { apiProviderHint: vendor } : {}),
        reason: 'explicit_runtime_mode_api',
      });
    }
    const modeCli = explicitMode === 'harness' ? inferHarnessCli(modelRaw) : parseCanonicalCliDriverName(explicitMode);
    const cliFamily: CanonicalCliFamily = isCanonicalCliFamily(modeCli) ? modeCli : 'agy';
    return withPolicyMeta({
      transport: 'native-cli',
      runtimeMode: explicitMode,
      rawCli: cliFamily,
      engine: `pool:${cliFamily}`,
      continuationKey: cliFamily,
      driverId: explicitDriverId ?? (explicitMode === 'harness' ? undefined : cliFamily),
      modelRaw,
      strippedModel: stripCliModelPrefix(modelRaw, cliFamily),
      reason: 'explicit_runtime_mode_native',
    });
  }

  // 4. Canonical test/override env knob: LEAF_TEST_FORCE_DRIVER
  const forcedTest = parseTestForceDriver(env.LEAF_TEST_FORCE_DRIVER);
  if (forcedTest) {
    if (forcedTest.kind === 'mock') {
      return withPolicyMeta({
        transport: 'in-process-mock',
        runtimeMode: 'api',
        rawCli: 'mock',
        engine: 'mock',
        continuationKey: 'mock',
        driverId: 'mock',
        modelRaw,
        forcedByTestEnv: true,
        reason: 'test_force_driver_mock',
      });
    }
    if (forcedTest.kind === 'api') {
      const vendor = forcedTest.apiProviderHint ?? (apiProviderFromEnv !== 'mock' ? apiProviderFromEnv : undefined);
      return withPolicyMeta({
        transport: 'http-api',
        runtimeMode: 'api',
        rawCli: null,
        engine: vendor ? `api:${vendor}` : 'api',
        continuationKey: 'api',
        modelRaw,
        strippedModel: stripCliModelPrefix(modelRaw),
        ...(vendor ? { apiProviderHint: vendor } : {}),
        forcedByTestEnv: true,
        reason: 'test_force_driver_api',
      });
    }
    const cli: CanonicalCliFamily = forcedTest.cli ?? inferHarnessCli(modelRaw) ?? 'agy';
    return withPolicyMeta({
      transport: 'native-cli',
      runtimeMode: forcedTest.kind === 'harness' ? 'harness' : canonicalCliToRuntimeMode(cli),
      rawCli: cli,
      engine: `pool:${cli}`,
      continuationKey: cli,
      driverId: explicitDriverId ?? forcedTest.driverId ?? cli,
      modelRaw,
      strippedModel: stripCliModelPrefix(modelRaw, cli),
      forcedByTestEnv: true,
      reason: 'test_force_driver_cli',
    });
  }

  // 5. Explicit actor-level or role-policy mock / mock/* model (or explicit non-empty modelMap -> mock/* rewrite;
  // do NOT let null/empty actor.model fallback 'mock/leaf-agent' hijack settings.json!)
  if (
    lowerConfiguredModel === 'mock' ||
    lowerConfiguredModel.startsWith('mock/') ||
    (Boolean(explicitOrRoleRaw) && (lowerModel === 'mock' || lowerModel.startsWith('mock/')))
  ) {
    return withPolicyMeta({
      transport: 'in-process-mock',
      runtimeMode: 'api',
      rawCli: 'mock',
      engine: 'mock',
      continuationKey: 'mock',
      driverId: 'mock',
      modelRaw,
      reason: 'explicit_mock_model',
    });
  }

  // 6. Explicit CLI model prefix (NEVER overridden by LEAF_MODEL_PROVIDER).
  // Also preserve explicit CLI prefix from rawActorModel / roleModel when policy/env modelMap
  // maps e.g. "agy-cli/<model>" -> "<model>" (bare alias without switching
  // transport to delegate:/api:/mock, handled in Steps 1/2/5/8).
  const cliPrefixFallbackSource = explicitOrActorRaw ?? roleModel ?? defaultToolAgyModel ?? '';
  const parsedResolvedCliPrefix = parseCliPrefixFromModel(modelRaw);
  const parsedRawCliPrefix =
    !parsedResolvedCliPrefix && lowerModel !== 'mock' && !lowerModel.startsWith('mock/')
      ? parseCliPrefixFromModel(cliPrefixFallbackSource)
      : null;
  const parsedCliPrefix = parsedResolvedCliPrefix ?? parsedRawCliPrefix;
  if (parsedCliPrefix) {
    const strippedModel = parsedResolvedCliPrefix
      ? parsedResolvedCliPrefix.strippedModel
      : (modelRaw || parsedCliPrefix.strippedModel);
    return withPolicyMeta({
      transport: 'native-cli',
      runtimeMode: canonicalCliToRuntimeMode(parsedCliPrefix.cli),
      rawCli: parsedCliPrefix.cli,
      engine: `pool:${parsedCliPrefix.cli}`,
      continuationKey: parsedCliPrefix.cli,
      ...(explicitDriverId ?? parsedCliPrefix.preferredDriverId
        ? { driverId: explicitDriverId ?? parsedCliPrefix.preferredDriverId }
        : {}),
      modelRaw,
      ...(strippedModel ? { strippedModel } : {}),
      reason: 'explicit_cli_model_prefix',
    });
  }

  // 7. settings.json role/actor native runtime override (NEVER overridden by LEAF_MODEL_PROVIDER)
  const settingsMode = resolveSettingsRuntimeMode(input.actor, input.settings);
  if (settingsMode && settingsMode !== 'api') {
    const modeCli = settingsMode === 'harness' ? inferHarnessCli(modelRaw) : parseCanonicalCliDriverName(settingsMode);
    const cliFamily: CanonicalCliFamily = isCanonicalCliFamily(modeCli) ? modeCli : 'agy';
    return withPolicyMeta({
      transport: 'native-cli',
      runtimeMode: settingsMode,
      rawCli: cliFamily,
      engine: `pool:${cliFamily}`,
      continuationKey: cliFamily,
      driverId: explicitDriverId ?? (settingsMode === 'harness' ? undefined : cliFamily),
      modelRaw,
      strippedModel: stripCliModelPrefix(modelRaw, cliFamily),
      reason: 'settings_native_runtime',
    });
  }

  // 8. Fallback mock model or bare/vendor-prefixed non-CLI fallback (LEAF_MODEL_PROVIDER applies ONLY here)
  if (lowerModel === 'mock' || lowerModel.startsWith('mock/')) {
    return withPolicyMeta({
      transport: 'in-process-mock',
      runtimeMode: 'api',
      rawCli: 'mock',
      engine: 'mock',
      continuationKey: 'mock',
      driverId: 'mock',
      modelRaw,
      reason: 'fallback_mock_model',
    });
  }
  if (apiProviderFromEnv === 'mock') {
    return withPolicyMeta({
      transport: 'in-process-mock',
      runtimeMode: 'api',
      rawCli: 'mock',
      engine: 'mock',
      continuationKey: 'mock',
      driverId: 'mock',
      modelRaw,
      apiProviderHint: 'mock',
      reason: 'env_model_provider_mock_fallback',
    });
  }

  const slash = modelRaw.indexOf('/');
  const modelVendor = slash > 0 ? modelRaw.slice(0, slash).trim().toLowerCase() : undefined;
  // A custom relay's model ID can itself be vendor-qualified (e.g. google/gemini-*).
  const effectiveVendor = apiProviderFromEnv ?? (activeProvider === 'custom' ? activeProvider : modelVendor ?? activeProvider);
  return withPolicyMeta({
    transport: 'http-api',
    runtimeMode: 'api',
    rawCli: null,
    engine: effectiveVendor ? `api:${effectiveVendor}` : 'api',
    continuationKey: 'api',
    modelRaw,
    ...(modelRaw ? { strippedModel: modelRaw } : {}),
    ...(effectiveVendor ? { apiProviderHint: effectiveVendor } : {}),
    reason: 'default_http_api',
  });
}
