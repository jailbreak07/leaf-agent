import {
  PROVIDER_KIND_ALIASES,
  SETUP_PROVIDER_OPTIONS_HELP,
  apiKeyPipe,
  cliDispatchBlockReason,
  customApiSetupHint,
  defaultModelForApiProviderKind,
  isCliRuntimeConfirmedInPolicy,
  isCliVersionUnsupportedNote,
  nonEmpty,
  parseCanonicalCliDriverName,
  pickPreferredApiProvider,
  type LeafDoctorApiProviderInfo,
  type LeafDoctorCliInfo,
} from '../shared.ts';
import type { ParsedProviderKeysFile, RealApiProviderKind } from '../../../../runner/src/index.ts';
import { SUPPORTED_CLI_META } from '../../node-setup-sync.ts';
import { AUTH_RETRY_HINT } from '../diagnostics-tools.ts';
import { resolveConfiguredApiBaseUrl } from '../local-models.ts';

export function evaluateApiRootRuntime(params: {
  readonly settingsData: Record<string, unknown>;
  readonly configuredApiProviders: readonly LeafDoctorApiProviderInfo[];
  readonly unsetEnvApiProviders: readonly LeafDoctorApiProviderInfo[];
  readonly rejectedEnvByKind: ReadonlyMap<RealApiProviderKind, { envName: string; reason: string }>;
  readonly fileData: ParsedProviderKeysFile;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly hasMissingEnvWarning: boolean;
  readonly readyLocalModelsCount: number;
  readonly localFailure: { detail: string; fix: string } | undefined;
  readonly loopbackFailuresByProvider: ReadonlyMap<RealApiProviderKind, { detail: string; fix: string }>;
  readonly hasUsableConfiguredModel: boolean;
  readonly runtimeFailures: readonly { detail: string; fix: string }[];
}): { readonly issues: string[]; readonly fixes: string[] } {
  const {
    settingsData,
    configuredApiProviders,
    unsetEnvApiProviders,
    rejectedEnvByKind,
    fileData,
    env,
    platform,
    hasMissingEnvWarning,
    readyLocalModelsCount,
    localFailure,
    loopbackFailuresByProvider,
    hasUsableConfiguredModel,
    runtimeFailures,
  } = params;

  const rawProviderKind = (
    nonEmpty(settingsData.activeProviderKind) ?? nonEmpty(settingsData.providerKind)
  )?.toLowerCase();
  const configuredProvider = rawProviderKind ? PROVIDER_KIND_ALIASES[rawProviderKind] : undefined;
  const apiIssues: string[] = [];
  const apiFixes: string[] = [];
  let effectiveApiProvider: RealApiProviderKind | undefined = configuredProvider;
  let effectiveApiBaseUrl: string | undefined;

  if (rawProviderKind && !configuredProvider && rawProviderKind !== 'local_cli') {
    apiIssues.push(`Configured rootRuntime "api" references unrecognized provider "${rawProviderKind}"`);
    apiFixes.push(
      `Re-run \`leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin\` or \`leaf setup --runtime auto\``,
    );
  } else if (configuredProvider) {
    const activeMatch = configuredApiProviders.find((p) => p.provider === configuredProvider);
    if (!activeMatch) {
      const rejectedMatch = rejectedEnvByKind.get(configuredProvider);
      const unsetMatch = unsetEnvApiProviders.find((p) => p.provider === configuredProvider);
      if (rejectedMatch) {
        apiIssues.push(
          `Configured rootRuntime "api" (provider "${configuredProvider}") references disallowed apiKeyEnv "${rejectedMatch.envName}" (${rejectedMatch.reason})`,
        );
        if (!hasMissingEnvWarning) {
          apiFixes.push(
            `Re-run \`leaf setup --runtime api --provider ${configuredProvider} --api-key-env <UPPERCASE_API_KEY>\` using an uppercase *_API_KEY or *_KEY variable name`,
          );
        }
      } else if (unsetMatch?.apiKeyEnv) {
        apiIssues.push(
          `Configured rootRuntime "api" (provider "${configuredProvider}") has no active credentials (env var ${unsetMatch.apiKeyEnv} is unset)`,
        );
        if (!hasMissingEnvWarning) {
          apiFixes.push(
            `Export ${unsetMatch.apiKeyEnv} in your environment, or run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider ${configuredProvider} --api-key-stdin\``,
          );
        }
      } else {
        apiIssues.push(
          `Configured rootRuntime "api" (provider "${configuredProvider}") has no configured API credentials`,
        );
        apiFixes.push(
          `Run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider ${configuredProvider} --api-key-stdin\` or \`leaf setup --runtime auto\``,
        );
      }
    } else {
      effectiveApiBaseUrl = activeMatch.baseUrl ?? fileData.byKind.get(configuredProvider)?.baseUrl;
    }
  } else if (configuredApiProviders.length === 0) {
    // @leaf/runner does not auto-probe Ollama/LM Studio at turn time without a configured custom endpoint.
    apiIssues.push(
      readyLocalModelsCount > 0
        ? 'Configured rootRuntime "api" has no bound provider credentials (local model server detected but not yet bound)'
        : 'Configured rootRuntime "api" has no active API credentials',
    );
    apiFixes.push(
      readyLocalModelsCount > 0
        ? `Run \`leaf setup --runtime auto\` to bind the detected local model server, or \`${apiKeyPipe(platform)} leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin\``
        : `Run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin\` or \`leaf setup --runtime auto\``,
    );
  } else {
    const preferred = pickPreferredApiProvider(configuredApiProviders, env, fileData)!;
    effectiveApiProvider = preferred.provider;
    effectiveApiBaseUrl =
      preferred.baseUrl ?? fileData.byKind.get(effectiveApiProvider)?.baseUrl;
  }

  if (effectiveApiProvider) {
    if (effectiveApiProvider === 'custom' && localFailure) {
      apiIssues.push(localFailure.detail);
      apiFixes.push(localFailure.fix);
    }
    const loopbackFailure = loopbackFailuresByProvider.get(effectiveApiProvider);
    if (loopbackFailure) {
      apiIssues.push(loopbackFailure.detail);
      apiFixes.push(loopbackFailure.fix);
    }
    const resolvedCustomBaseUrl = resolveConfiguredApiBaseUrl(
      effectiveApiProvider,
      effectiveApiBaseUrl,
      fileData,
      env,
    );
    if (effectiveApiProvider === 'custom' && !resolvedCustomBaseUrl) {
      apiIssues.push(
        'Configured rootRuntime "api" (provider "custom") requires an explicit base URL (--base-url)',
      );
      apiFixes.push(customApiSetupHint(platform));
    }
    const defaultModel = defaultModelForApiProviderKind(effectiveApiProvider, resolvedCustomBaseUrl);
    const fileModel = nonEmpty(fileData.byKind.get(effectiveApiProvider)?.model);
    if (!defaultModel && !fileModel && !hasUsableConfiguredModel) {
      apiIssues.push(
        `Configured rootRuntime "api" (provider "${effectiveApiProvider}") requires an explicit model name (--model)`,
      );
      apiFixes.push(
        effectiveApiProvider === 'custom' ? customApiSetupHint(platform)
          : `Re-run \`leaf setup --runtime api --provider ${effectiveApiProvider} --model <model-id>\` (or set a default model in Console Settings)`,
      );
    }
  }

  for (const failure of runtimeFailures) {
    apiIssues.push(failure.detail);
    apiFixes.push(failure.fix);
  }

  return { issues: apiIssues, fixes: apiFixes };
}

export function evaluateCliRootRuntime(params: {
  readonly rootRuntime: string;
  readonly normalizedMode: string;
  readonly clis: readonly LeafDoctorCliInfo[];
  readonly settingsData: Record<string, unknown>;
  readonly onboardingCompleted: boolean;
  readonly policyDefaultModel: string | undefined;
  readonly previouslyBoundCli: string | null | undefined;
}): {
  readonly override: boolean;
  readonly ready?: boolean;
  readonly authUnconfirmed?: boolean;
  readonly detail?: string;
  readonly fix?: string;
} {
  const {
    rootRuntime,
    normalizedMode,
    clis,
    settingsData,
    onboardingCompleted,
    policyDefaultModel,
    previouslyBoundCli,
  } = params;

  const cliFamily = parseCanonicalCliDriverName(normalizedMode);
  const matchedCliMeta = cliFamily ? SUPPORTED_CLI_META.find((m) => m.id === cliFamily) : undefined;
  if (!matchedCliMeta) {
    return {
      override: true,
      ready: false,
      detail: `Configured rootRuntime "${rootRuntime}" is unsupported`,
      fix: 'Re-run `leaf setup --runtime auto`',
    };
  }
  const cliInfo = clis.find((c) => c.id === matchedCliMeta.id);
  const dispatchBlocked = Boolean(cliDispatchBlockReason(settingsData, matchedCliMeta.id));
  if (!cliInfo?.found) {
    return {
      override: true,
      ready: false,
      detail: `Configured rootRuntime "${rootRuntime}" is unavailable: "${matchedCliMeta.id}" binary not found on PATH`,
      fix: `Install ${matchedCliMeta.name}, ensure ${matchedCliMeta.id} is on PATH and run \`${matchedCliMeta.loginHint}\`, or re-run \`leaf setup --runtime auto\``,
    };
  }
  if (cliInfo.authStatus === 'unknown') {
    if (isCliVersionUnsupportedNote(cliInfo.detectionNote)) {
      return {
        override: true,
        ready: false,
        detail: `Configured rootRuntime "${rootRuntime}" is unavailable: ${cliInfo.detectionNote!.trim()}`,
        fix: `Upgrade ${matchedCliMeta.name} (\`${matchedCliMeta.binaryName}\`) to a supported version, or re-run \`leaf setup --runtime auto\``,
      };
    }
    const fromSetup = previouslyBoundCli !== undefined;
    const runtimeConfirmed =
      onboardingCompleted ||
      isCliRuntimeConfirmedInPolicy(policyDefaultModel, matchedCliMeta.id);
    if (dispatchBlocked && runtimeConfirmed && !fromSetup) {
      return {
        override: true,
        ready: false,
        detail: `Configured rootRuntime "${rootRuntime}" is not authorized in desktop.imports.codingCliIds`,
        fix: `Re-run \`leaf setup --runtime ${matchedCliMeta.id}\` or \`leaf setup --runtime auto\` (or authorize it in Settings -> Local Coding CLIs)`,
      };
    }
    return {
      override: true,
      authUnconfirmed: true,
      // A transient failure shouldn't invalidate an established binding or complete first-run setup.
      ready: (fromSetup ? previouslyBoundCli === cliInfo.id : runtimeConfirmed) && !dispatchBlocked,
      detail: `Configured rootRuntime "${rootRuntime}" login unconfirmed (offline, timed out or probe unavailable)`,
      fix: AUTH_RETRY_HINT,
    };
  }
  if (cliInfo.authStatus === 'unauthenticated') {
    return {
      override: true,
      ready: false,
      detail: `Configured rootRuntime "${rootRuntime}" is installed (${cliInfo.binaryPath}) but not logged in`,
      fix: `Run \`${matchedCliMeta.loginHint}\` or re-run \`leaf setup --runtime auto\``,
    };
  }
  if (dispatchBlocked) {
    return {
      override: true,
      ready: false,
      detail: `Configured rootRuntime "${rootRuntime}" is logged in (${cliInfo.binaryPath}) but not authorized in desktop.imports.codingCliIds`,
      fix: `Re-run \`leaf setup --runtime ${matchedCliMeta.id}\` or \`leaf setup --runtime auto\` (or authorize it in Settings -> Local Coding CLIs)`,
    };
  }
  return { override: false };
}
