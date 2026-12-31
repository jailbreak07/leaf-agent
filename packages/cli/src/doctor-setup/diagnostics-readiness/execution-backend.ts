import {
  LOCAL_MODEL_LABELS_COMPACT,
  PROVIDER_KIND_ALIASES,
  SETUP_CLI_RUNTIME_IDS,
  SETUP_NON_AUTO_RUNTIME_OPTIONS_HELP,
  SETUP_PROVIDER_OPTIONS_HELP,
  apiKeyPipe,
  customApiSetupHint,
  defaultModelForApiProviderKind,
  nonEmpty,
  normalizeTurnRuntimeMode,
  probePiAiAvailable,
  readProviderEnvForKind,
  type LeafDoctorApiProviderInfo,
  type LeafDoctorCheck,
  type LeafDoctorCliInfo,
} from '../shared.ts';
import { isExplicitStrictSandboxRequested, resolveBundledPiEntrypoints } from '../../../../platform/src/index.ts';
import { probeBwrapAvailable, probeStandaloneSeatbelt, resolveBwrapBin, resolveStrictAllowNetwork } from '../../../../execd/src/index.ts';
import type { FetchLike, LocalModelEndpointDiscovery } from '../../../../node/src/index.ts';
import type { ParsedProviderKeysFile, RealApiProviderKind } from '../../../../runner/src/index.ts';
import { AUTH_RETRY_HINT, type ReadinessProbeCache } from '../diagnostics-tools.ts';
import {
  evaluateBoundLocalModelFailure,
  identifyLoopbackApiProbeTargets,
  probeConfiguredLoopbackApiEndpoints,
  resolveConfiguredApiBaseUrl,
  type ConfiguredLocalModelBinding,
} from '../local-models.ts';
import type { LocalRuntimesEvaluation } from './checks.ts';
import { evaluateApiRootRuntime, evaluateCliRootRuntime } from './root-runtime.ts';

function checkApiRuntime(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const failures: { detail: string; fix: string }[] = [];
  if (!probePiAiAvailable(env)) {
    failures.push({
      detail: 'API / local model runtime requires optional package "@earendil-works/pi-ai", which is not installed',
      fix: 'Install @earendil-works/pi-ai (`npm install @earendil-works/pi-ai`) or set LEAF_PI_AI_PATH',
    });
  }
  if (!resolveBundledPiEntrypoints()) {
    failures.push({
      detail: 'Bundled @earendil-works/pi-coding-agent is missing or incomplete (rpc-entry.js or cli.js)',
      fix: 'Reinstall Leaf to restore @earendil-works/pi-coding-agent',
    });
  }
  if (isExplicitStrictSandboxRequested(env)) {
    try {
      if (platform === 'linux') {
        probeBwrapAvailable(resolveBwrapBin(undefined, env), platform, {
          allowNetwork: resolveStrictAllowNetwork({ hostEnv: env }),
        });
      } else if (platform === 'darwin') {
        const probe = probeStandaloneSeatbelt(platform);
        if (!probe.available) throw new Error(probe.reason);
      } else throw new Error(`unsupported platform "${platform}"`);
    } catch (error) {
      failures.push({
        detail: `Strict sandbox unavailable: ${error instanceof Error ? error.message : String(error)}`,
        fix: 'Restore the required OS sandbox before running API or local model turns',
      });
    }
  }
  return failures;
}

function isUsableConfiguredModel(rawModel: string | null | undefined): boolean {
  const trimmed = rawModel?.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === 'mock' || lower.startsWith('mock/')) return false;
  if (lower === 'api') return false;
  if (/^api:[^/]+\/\s*$/i.test(trimmed)) return false;
  if (
    lower.startsWith('api:') &&
    !lower.includes('/') &&
    Boolean(PROVIDER_KIND_ALIASES[lower.slice('api:'.length).trim()])
  ) {
    return false;
  }
  return true;
}

export interface ExecutionBackendEvaluation {
  readonly executionBackendReady: boolean;
  readonly executionBackendFix: string | undefined;
  readonly authUnconfirmed: boolean;
  readonly check: LeafDoctorCheck;
}

export async function evaluateExecutionBackend(params: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly skipLocalModels: boolean;
  readonly localModelTimeoutMs: number;
  readonly fetchFn: FetchLike;
  readonly probeCache: ReadinessProbeCache | undefined;
  readonly binding: ConfiguredLocalModelBinding | undefined;
  readonly clis: readonly LeafDoctorCliInfo[];
  readonly localModels: readonly LocalModelEndpointDiscovery[];
  readonly localRuntimes: LocalRuntimesEvaluation;
  readonly configuredApiProviders: readonly LeafDoctorApiProviderInfo[];
  readonly unsetEnvApiProviders: readonly LeafDoctorApiProviderInfo[];
  readonly rejectedEnvByKind: ReadonlyMap<RealApiProviderKind, { envName: string; reason: string }>;
  readonly fileData: ParsedProviderKeysFile;
  readonly credsFileValid: boolean;
  readonly hasMissingEnvWarning: boolean;
  readonly configOk: boolean;
  readonly settingsData: Record<string, unknown>;
  readonly policyDefaultModel: string | undefined;
  readonly configured: {
    readonly rootRuntime: string | null;
    readonly defaultModel: string | null;
    readonly onboardingCompleted: boolean;
  };
  readonly previouslyBoundCli: string | null | undefined;
}): Promise<ExecutionBackendEvaluation> {
  const {
    env,
    platform,
    skipLocalModels,
    localModelTimeoutMs,
    fetchFn,
    probeCache,
    binding,
    clis,
    localModels,
    localRuntimes,
    configuredApiProviders,
    unsetEnvApiProviders,
    rejectedEnvByKind,
    fileData,
    credsFileValid,
    hasMissingEnvWarning,
    configOk,
    settingsData,
    policyDefaultModel,
    configured,
    previouslyBoundCli,
  } = params;

  const {
    authenticatedClis,
    unauthenticatedClis,
    unconfirmedClis,
    unsupportedVersionClis,
    readyLocalModels,
    unconfirmed,
    uniqueLocalFixHints,
  } = localRuntimes;

  const hasUsableConfiguredModel = isUsableConfiguredModel(configured.defaultModel);
  const boundLocal = localModels.find((m) => m.provider === binding?.provider);
  const customResolved = readProviderEnvForKind('custom', env, fileData);
  const { authGated: authGatedBoundLocal, failure: localFailure } = evaluateBoundLocalModelFailure(
    boundLocal,
    customResolved.apiKey,
    customResolved.hasCreds,
  );

  let loopbackFailuresByProvider = new Map<RealApiProviderKind, { detail: string; fix: string }>(
    probeCache?.loopbackFailuresByProvider ?? [],
  );
  if (!skipLocalModels && !probeCache?.loopbackFailuresByProvider) {
    const loopbackTargets = identifyLoopbackApiProbeTargets(configuredApiProviders, fileData, env, boundLocal);
    loopbackFailuresByProvider = await probeConfiguredLoopbackApiEndpoints(
      loopbackTargets,
      localModelTimeoutMs,
      fetchFn,
    );
    if (probeCache) {
      probeCache.loopbackFailuresByProvider = new Map(loopbackFailuresByProvider);
    }
  }

  const readyApiProviders: LeafDoctorApiProviderInfo[] = [];
  const incompleteApiProviders: Array<{
    provider: RealApiProviderKind;
    missingBaseUrl: boolean;
    missingModel: boolean;
  }> = [];
  for (const p of configuredApiProviders) {
    const resolvedBaseUrl = resolveConfiguredApiBaseUrl(p.provider, p.baseUrl, fileData, env);
    const missingBaseUrl = p.provider === 'custom' && !resolvedBaseUrl;
    const defaultModel = defaultModelForApiProviderKind(p.provider, resolvedBaseUrl);
    const fileModel = nonEmpty(fileData.byKind.get(p.provider)?.model);
    const missingModel = !defaultModel && !fileModel && !hasUsableConfiguredModel;
    if (!missingBaseUrl && !missingModel) {
      // A local binding is counted only through readyLocalModels unless auth-gated with an explicit real API key.
      if (
        (p.provider !== 'custom' || !boundLocal || authGatedBoundLocal) &&
        !loopbackFailuresByProvider.has(p.provider)
      ) {
        readyApiProviders.push(p);
      }
    } else {
      incompleteApiProviders.push({ provider: p.provider, missingBaseUrl, missingModel });
    }
  }

  const hasReadyCli = authenticatedClis.length > 0;
  const hasAnyApiOrLocalModel = readyLocalModels.length > 0 || readyApiProviders.length > 0;
  const runtimeFailures = hasAnyApiOrLocalModel || configured.rootRuntime === 'api'
    ? checkApiRuntime(env, platform) : [];
  const hasAnyExecutionBackend = hasReadyCli || (hasAnyApiOrLocalModel && !runtimeFailures.length);
  const firstIncompleteApi = incompleteApiProviders[0];
  let executionBackendReady = hasAnyExecutionBackend;
  let executionBackendDetail = hasAnyExecutionBackend
    ? `Ready (${authenticatedClis.length} authenticated CLI(s), ${readyLocalModels.length} local model server(s), ${readyApiProviders.length} API provider(s))`
    : !hasReadyCli && hasAnyApiOrLocalModel && runtimeFailures.length
      ? runtimeFailures.map(f => f.detail).join('; ')
      : firstIncompleteApi
        ? firstIncompleteApi.missingBaseUrl && firstIncompleteApi.missingModel
          ? `Configured API provider "${firstIncompleteApi.provider}" requires an explicit base URL (--base-url) and model name (--model); no other ready backend configured`
          : firstIncompleteApi.missingBaseUrl
            ? `Configured API provider "${firstIncompleteApi.provider}" requires an explicit base URL (--base-url); no other ready backend configured`
            : `Configured API provider "${firstIncompleteApi.provider}" requires an explicit model name (--model); no other ready backend configured`
        : unauthenticatedClis.length > 0
          ? `Detected CLI(s) are not logged in (${unauthenticatedClis.map((c) => c.id).join(', ')}); no usable authenticated CLI, loaded local model server, or API key configured`
          : unsupportedVersionClis.length > 0
            ? `Detected CLI(s) have unsupported versions (${unsupportedVersionClis.map((c) => c.id).join(', ')}); no usable authenticated CLI, loaded local model server, or API key configured`
            : 'No usable authenticated CLI, loaded local model server, or API key configured';
  let executionBackendFix: string | undefined = !hasAnyExecutionBackend
    ? !hasReadyCli && hasAnyApiOrLocalModel && runtimeFailures.length
      ? runtimeFailures.map(f => f.fix).join('; ')
      : firstIncompleteApi
        ? firstIncompleteApi.provider === 'custom'
          ? customApiSetupHint(platform)
          : firstIncompleteApi.missingBaseUrl
          ? `Run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider ${firstIncompleteApi.provider} --base-url <url> --model <model-id> --api-key-stdin\` (or pass \`--api-key-env <ENV_VAR>\`)`
          : `Run \`leaf setup --runtime api --provider ${firstIncompleteApi.provider} --model <model-id>\` (or set a default model in Console Settings)`
        : uniqueLocalFixHints.length > 0
          ? `${uniqueLocalFixHints.join('; ')}; or run: ${apiKeyPipe(platform)} leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin`
          : `Install and log in to ${SETUP_CLI_RUNTIME_IDS.join('/')}, load a model in ${LOCAL_MODEL_LABELS_COMPACT}, or run: ${apiKeyPipe(platform)} leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin`
    : undefined;

  const firstLoopbackFailure = localFailure ?? loopbackFailuresByProvider.values().next().value;
  if (!hasAnyExecutionBackend && firstLoopbackFailure) {
    executionBackendDetail = firstLoopbackFailure.detail;
    executionBackendFix = firstLoopbackFailure.fix;
  }

  let authUnconfirmed = false;
  if (!configured.rootRuntime && !hasAnyExecutionBackend && unconfirmedClis.length > 0 && !firstLoopbackFailure && !firstIncompleteApi && !hasAnyApiOrLocalModel) {
    authUnconfirmed = true;
    executionBackendDetail = unconfirmed;
    executionBackendFix = AUTH_RETRY_HINT;
  }

  if (configOk && configured.rootRuntime) {
    const normalizedMode = normalizeTurnRuntimeMode(configured.rootRuntime);
    if (!normalizedMode) {
      executionBackendReady = false;
      executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is unrecognized`;
      executionBackendFix =
        `Re-run \`leaf setup --runtime auto\` or configure a valid runtime (${SETUP_NON_AUTO_RUNTIME_OPTIONS_HELP})`;
    } else if (normalizedMode === 'api') {
      const apiEval = evaluateApiRootRuntime({
        settingsData,
        configuredApiProviders,
        unsetEnvApiProviders,
        rejectedEnvByKind,
        fileData,
        env,
        platform,
        hasMissingEnvWarning,
        readyLocalModelsCount: readyLocalModels.length,
        localFailure,
        loopbackFailuresByProvider,
        hasUsableConfiguredModel,
        runtimeFailures,
      });
      if (apiEval.issues.length > 0) {
        executionBackendReady = false;
        executionBackendDetail = apiEval.issues.join('; ');
        executionBackendFix = [...new Set(apiEval.fixes)].join('; ') || undefined;
      }
    } else if (normalizedMode !== 'harness') {
      const cliEval = evaluateCliRootRuntime({
        rootRuntime: configured.rootRuntime,
        normalizedMode,
        clis,
        settingsData,
        onboardingCompleted: configured.onboardingCompleted,
        policyDefaultModel,
        previouslyBoundCli,
      });
      if (cliEval.override) {
        if (cliEval.authUnconfirmed) authUnconfirmed = true;
        if (cliEval.ready !== undefined) executionBackendReady = cliEval.ready;
        if (cliEval.detail !== undefined) executionBackendDetail = cliEval.detail;
        if (cliEval.fix !== undefined) executionBackendFix = cliEval.fix;
      }
    }
  }

  if (!configOk || !credsFileValid) executionBackendFix = undefined;

  const check: LeafDoctorCheck = {
    id: 'execution_backend',
    label: 'Execution backend',
    status: authUnconfirmed ? 'warn' : executionBackendReady ? 'ok' : 'fail',
    detail: executionBackendDetail,
    ...(executionBackendFix ? { fix: executionBackendFix } : {}),
  };

  return {
    executionBackendReady,
    executionBackendFix,
    authUnconfirmed,
    check,
  };
}
