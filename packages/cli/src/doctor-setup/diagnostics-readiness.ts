import path from 'node:path';
import * as shared from './shared.ts';

const {
  execFileAsync,
  MIN_NODE_MAJOR,
  MIN_NODE_MINOR,
  MIN_NODE_VERSION,
  SYSTEM_TOOL_PROBE_TIMEOUT_MS,
  DOCTOR_SHELL_HYDRATION_TIMEOUT_MS,
  DEFAULT_GATEWAY_PORT,
  GATEWAY_HEALTH_TIMEOUT_MS,
  MAX_PROBE_TIMEOUT_MS,
  MAX_KEYS_FILE_BYTES,
  MAX_STDIN_KEY_BYTES,
  ENV_VAR_NAME_RE,
  STRICT_UINT_RE,
  CONTROL_CHAR_RE,
  CANONICAL_API_PROVIDERS,
  SETUP_CLI_RUNTIME_IDS,
  VALID_RUNTIME_CHOICES,
  SETUP_RUNTIME_OPTIONS_HELP,
  SETUP_NON_AUTO_RUNTIME_OPTIONS_HELP,
  SETUP_PROVIDER_OPTIONS_HELP,
  LOCAL_MODEL_LABELS_SLASH,
  LOCAL_MODEL_LABELS_COMPACT,
  DEFAULT_LOOPBACK_PLACEHOLDER_MODEL,
  DOCTOR_HELP,
  SETUP_HELP,
  maskApiKey,
  isCliRuntimeConfirmedInPolicy,
  meetsMinNodeVersion,
  expandLeadingTilde,
  normalizeHomeDirOption,
  resolveDataDir,
  pickPreferredApiProvider,
  resolveProviderKeysPath,
  resolveSettingsPath,
  checkDataDirWritable,
  isWorkspaceDirectory,
  isValidDotGitEntry,
  findEnclosingGitRepoRoot,
  readFilesystemDeviceId,
  resolveDoctorWorktreeBaseDir,
  checkWorktreeVolumeCow,
  readJsonObjectSafe,
  SETUP_VENDOR_ENV_ORIGIN_RULES,
  apiKeyPipe,
  nonEmpty, errorMessage, redactSecrets, readEnvVar, normalizeGatewayConnectUrl, cliDispatchBlockReason,
  defaultModelForApiProviderKind, probePiAiAvailable, PROVIDER_KIND_ALIASES, scanLocalModels,
  initialMaxConcurrent, validateProviderApiKeyEnv,
  PolicyStore, RELEASE_CANARY_ACTOR_ID, canonicalCliToRuntimeMode, extractPrimaryProviderCredential,
  findBlockedProviderAddressReason, findProviderBlock, findSecretViolation, formatApiWorkerModel, formatGatewayConnectUrl,
  isDefaultWorkerModel, isSameOrWithinDir, isWithinLeafOwnRuntimeInstall, lookPath, maskProviderApiKeyFingerprint,
  normalizeTurnRuntimeMode, originsMatchForKeyInheritance, parseApiTargetSpec, parseCanonicalCliDriverName, parseCliPrefixFromModel,
  parseLocalRuntimeRunnersState, readProviderKeysDocumentSafeSync, readProxyEnvConfig, resolveConfiguredPath,
  resolveDefaultLocalDataDir, resolveDelegateModelFromRolePolicy, resolvePolicyFilePath, resolveSafeWorkspaceDir,
  resolveSettingsRuntimeMode, safeRealpath, setDefaultProviderInKeyFile, stripAnsiEscapeSequences, upsertProviderKeyInFile,
  validateWorkspaceDirCandidate, withFileLockSync, writeAtomicPrivateFileSync, buildDiagnosticsBundle, KernelClient,
  resolveHomeDir, hydrateProcessEnvIfNeeded, parseStrictLoopbackBaseUrl, scanCanonicalCodingClis, readProviderEnvForKind, isCliProbeCrashNote,
} = shared;

import type {
  SetupRuntimeChoice, SetupApiProvider, SetupApiMode, LeafDoctorCheck, LeafDoctorApiProviderInfo, LeafDoctorCliInfo,
  LeafDoctorLocalModelInfo, LeafDoctorPerfHistogram, LeafDoctorGatewayPerf, LeafDoctorReport, RunLeafDoctorOptions,
  RunLeafSetupOptions, LeafSetupResult, DoctorSetupCliIoOptions, LocalRuntime,
} from './shared.ts';

import type { FetchLike } from '../../../node/src/index.ts';
import type { RealApiProviderKind } from '../../../runner/src/index.ts';
import {
  SUPPORTED_CLI_META, formatCliPolicyModel,
} from '../node-setup-sync.ts';
import {
  inspectProviderCredentials, findDisallowedSetupApiKeyEnvTargetReason, validateHttpUrlFlag,
} from './providers.ts';
import { buildApiCredentialsCheck } from './diagnostics-tools.ts';
import { checkFeishuEnv, localModelFix } from './local-models.ts';

import {
  probeGatewayHealth, probeGatewayPerf, resolveDoctorGatewayTarget, resolveDoctorSetupEnv,
} from './gateway.ts';
import {
  resolveDoctorSetupPaths, probeSystemToolsCheck, scanSetupClis, AUTH_RETRY_HINT,
  type StagedReadinessOverrides, type ReadinessProbeCache,
} from './diagnostics-tools.ts';
import {
  identifyConfiguredLocalModelEndpoint, probeConfiguredLocalModels, identifyLoopbackApiProbeTargets,
  probeConfiguredLoopbackApiEndpoints, evaluateBoundLocalModelFailure, resolveConfiguredApiBaseUrl,
} from './local-models.ts';

export async function inspectReadiness(
  opts: RunLeafDoctorOptions,
  proposedDefault?: string | null,
  localRuntime?: LocalRuntime,
  previouslyBoundCli?: string | null,
  onClisScanned?: (clis: readonly LeafDoctorCliInfo[]) => void,
  staged?: StagedReadinessOverrides,
  probeCache?: ReadinessProbeCache,
): Promise<LeafDoctorReport> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? Date.now;
  const nodeVersion = opts.nodeVersion ?? process.versions.node;
  const {
    effectiveHomeDir,
    explicitDataDir,
    dataDir,
    settingsPath,
    policyPath,
    providerKeysPath,
  } = resolveDoctorSetupPaths(opts, env, platform);

  const explicitTimeoutMs =
    opts.timeoutMs !== undefined ? Math.max(50, Math.min(opts.timeoutMs, MAX_PROBE_TIMEOUT_MS)) : undefined;
  const gatewayTimeoutMs = explicitTimeoutMs ?? GATEWAY_HEALTH_TIMEOUT_MS;
  const dirCheck = checkDataDirWritable(dataDir);
  const gatewayTarget = await resolveDoctorGatewayTarget({
    explicitGatewayUrl: opts.gatewayUrl,
    explicitDataDir,
    dataDir,
    dataDirExists: dirCheck.exists,
    dataDirOk: dirCheck.ok,
    localRuntime,
    env,
    platform,
    timeoutMs: gatewayTimeoutMs,
  });
  const fetchFn: FetchLike = opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  const localModelTimeoutMs = explicitTimeoutMs ?? 350;

  const checks: LeafDoctorCheck[] = [];

  // 1. Node.js version >= 24.15.0
  const nodeOk = meetsMinNodeVersion(nodeVersion);
  checks.push({
    id: 'node_version',
    label: 'Node.js runtime',
    status: nodeOk ? 'ok' : 'fail',
    detail: `Node.js v${nodeVersion.replace(/^v/i, '')} (requires >= ${MIN_NODE_VERSION})`,
    ...(!nodeOk ? { fix: `Upgrade Node.js to >= ${MIN_NODE_VERSION} (https://nodejs.org)` } : {}),
  });

  // 2. Data directory writability
  checks.push({
    id: 'data_dir',
    label: 'Data directory',
    status: dirCheck.ok ? 'ok' : 'fail',
    detail: dirCheck.detail,
    ...(!dirCheck.ok ? { fix: `Ensure "${dataDir}" is writable or pass --data-dir <writable-dir>` } : {}),
  });

  // 3. Credential inspection -> local endpoint identification -> passive probing (no API credentials sent)
  const creds = inspectProviderCredentials(staged?.providerKeysReadPath ?? providerKeysPath, env, platform);
  const binding = opts.skipLocalModels ? undefined
    : identifyConfiguredLocalModelEndpoint(creds.fileData, env, platform, effectiveHomeDir, explicitDataDir ? dataDir : undefined);
  const [clis, localModels, gateway, systemToolsCheck] = await Promise.all([
    probeCache?.clis
      ? Promise.resolve(probeCache.clis)
      : scanSetupClis(opts, effectiveHomeDir, explicitDataDir ? dataDir : undefined),
    probeCache?.localModels
      ? Promise.resolve(probeCache.localModels)
      : probeConfiguredLocalModels({
          binding,
          env,
          platform,
          skipLocalModels: Boolean(opts.skipLocalModels),
          timeoutMs: localModelTimeoutMs,
          fetchFn,
          now,
        }),
    gatewayTarget.probe
      ? probeGatewayHealth(gatewayTarget.url, gatewayTimeoutMs, fetchFn, now)
      : Promise.resolve<LeafDoctorReport['gateway']>({
          url: gatewayTarget.url,
          running: false,
          detail: gatewayTarget.skipDetail ?? `Not running at ${gatewayTarget.url}`,
        }),
    probeCache?.systemToolsCheck
      ? Promise.resolve(probeCache.systemToolsCheck)
      : probeSystemToolsCheck(env, effectiveHomeDir, platform, explicitTimeoutMs ?? SYSTEM_TOOL_PROBE_TIMEOUT_MS),
  ]);
  if (probeCache) {
    probeCache.clis = clis;
    probeCache.localModels = localModels;
    probeCache.systemToolsCheck = systemToolsCheck;
  }
  checks.push(systemToolsCheck);
  onClisScanned?.(clis);
  const foundClis = clis.filter((c) => c.found);
  const authenticatedClis = foundClis.filter((c) => c.authStatus === 'authenticated');
  const unauthenticatedClis = foundClis.filter((c) => c.authStatus === 'unauthenticated');
  const unknownClis = foundClis.filter((c) => c.authStatus === 'unknown');
  const crashedClis = unknownClis.filter((c) => isCliProbeCrashNote(c.detectionNote));
  const unconfirmedClis = unknownClis.filter((c) => !isCliProbeCrashNote(c.detectionNote));
  const unconfirmed = `CLI login unconfirmed (offline, timed out or probe unavailable): ${unconfirmedClis.map((c) => c.id).join(', ')}`;
  const ideOnlyClis = clis.filter((c) => !c.found && c.ideDetected);
  const reachableLocalModels = localModels.filter((m) => m.reachable);
  const readyLocalModels = reachableLocalModels.filter((m) => m.models.length > 0);
  const emptyLocalModels = reachableLocalModels.filter((m) => m.models.length === 0);
  const hasReadyCliOrLocalModel = authenticatedClis.length > 0 || readyLocalModels.length > 0;

  const cliSummaryParts: string[] = [];
  if (authenticatedClis.length > 0) {
    cliSummaryParts.push(`CLIs: ${authenticatedClis.map((c) => c.id).join(', ')}`);
  }
  if (unauthenticatedClis.length > 0) {
    cliSummaryParts.push(
      `Unauthenticated CLIs: ${unauthenticatedClis.map((c) => `${c.id} (not logged in)`).join(', ')}`,
    );
  }
  if (crashedClis.length > 0) {
    cliSummaryParts.push(
      `CLI probe crashed: ${crashedClis.map((c) => `${c.id} (${c.detectionNote!.trim()})`).join('; ')}`,
    );
  }
  if (unconfirmedClis.length > 0) cliSummaryParts.push(unconfirmed);
  if (ideOnlyClis.length > 0) {
    cliSummaryParts.push(
      `IDE detected without CLI: ${ideOnlyClis.map((c) => `${c.name} (${c.binaryName} CLI missing)`).join(', ')}`,
    );
  }
  for (const lm of readyLocalModels) {
    cliSummaryParts.push(`${lm.provider}: online (${lm.models.length} models)`);
  }
  for (const lm of emptyLocalModels) {
    cliSummaryParts.push(`${lm.provider}: online (0 models loaded)`);
  }

  const localFixHints: string[] = [];
  if (unauthenticatedClis.length > 0) {
    const loginCmds = unauthenticatedClis
      .map((c) => SUPPORTED_CLI_META.find((m) => m.id === c.id)?.loginHint ?? `${c.id} login`)
      .map((cmd) => `\`${cmd}\``)
      .join(' or ');
    localFixHints.push(`Log in to detected CLI (${loginCmds})`);
  }
  if (crashedClis.length > 0) {
    const hasNodePathCrash = crashedClis.some((c) => /Node\.js runtime error on PATH/i.test(c.detectionNote ?? ''));
    if (hasNodePathCrash) {
      localFixHints.push(
        `Ensure Node.js >= ${MIN_NODE_VERSION} precedes older Node versions on PATH (\`which -a node\` / \`node -v\`), then re-run \`leaf doctor\``,
      );
    } else {
      localFixHints.push(
        `Inspect crashed CLI binary (${crashedClis.map((c) => `\`${c.binaryName}\``).join(', ')}) and re-run \`leaf doctor\``,
      );
    }
  }
  if (unconfirmedClis.length > 0) localFixHints.push(AUTH_RETRY_HINT);
  localFixHints.push(...emptyLocalModels.map(localModelFix));
  if (!hasReadyCliOrLocalModel && ideOnlyClis.length > 0) {
    for (const ide of ideOnlyClis) {
      const meta = SUPPORTED_CLI_META.find((m) => m.id === ide.id);
      const loginHint = meta?.loginHint ?? `${ide.binaryName} login`;
      localFixHints.push(
        `${ide.name} IDE detected without standalone \`${ide.binaryName}\` CLI (IDE login is not shared); install \`${ide.binaryName}\` CLI and run \`${loginHint}\``,
      );
    }
  }

  const uniqueLocalFixHints = dedupeDoctorFixes(localFixHints);
  checks.push({
    id: 'local_runtimes',
    label: 'Local CLI & local model runtimes',
    status:
      unauthenticatedClis.length > 0 || unknownClis.length > 0 || emptyLocalModels.length > 0
        ? 'warn'
        : hasReadyCliOrLocalModel
          ? 'ok'
          : 'info',
    detail:
      cliSummaryParts.length > 0
        ? cliSummaryParts.join('; ')
        : `No supported coding CLI or local ${LOCAL_MODEL_LABELS_SLASH} server detected`,
    ...(uniqueLocalFixHints.length > 0 ? { fix: uniqueLocalFixHints.join('; ') } : {}),
  });

  // 4. API key file & environment credentials
  const configuredApiProviders = creds.providers.filter((p) => p.configured);
  const unsetEnvApiProviders = creds.providers.filter(
    (p) => !p.configured && p.apiKeyEnv && !creds.rejectedEnvByKind.has(p.provider),
  );
  const apiCredsResult = buildApiCredentialsCheck(creds, providerKeysPath);
  const hasMissingEnvWarning = apiCredsResult.hasMissingEnvWarning;
  checks.push(apiCredsResult.check);

  // 5. Settings & Policy config integrity
  const settingsRes = staged
    ? { exists: true, ok: true, data: staged.getSettingsData() }
    : readJsonObjectSafe(settingsPath);
  const policyStore = new PolicyStore({
    policyFilePath: staged?.policyReadPath ?? policyPath,
    env,
    warnStream: { write: () => true },
  });
  const policySnap = policyStore.getSnapshot();
  const invalidFiles = [...(!settingsRes.ok ? [settingsPath] : []), ...(policySnap.lastError ? [policyPath] : [])];
  const configOk = invalidFiles.length === 0;
  const policyModel = proposedDefault === undefined ? policySnap.policy.defaultModel : proposedDefault;
  const configured = {
    rootRuntime: nonEmpty(settingsRes.data.rootRuntime) ?? nonEmpty(settingsRes.data['runtime.root']) ?? null,
    defaultModel: nonEmpty(policyModel) ?? nonEmpty(settingsRes.data['model.root']) ?? null,
    providerBaseUrl: nonEmpty(settingsRes.data.providerBaseUrl) ?? configuredApiProviders.find((p) => p.baseUrl)?.baseUrl ?? null,
    workspaceDir: nonEmpty(settingsRes.data.workspaceDir) ?? null,
    onboardingCompleted: settingsRes.data.onboardingCompleted === true,
  };

  checks.push({
    id: 'config',
    label: 'Leaf configuration',
    status: configOk ? 'ok' : 'fail',
    detail: configOk
      ? configured.rootRuntime || configured.defaultModel
        ? `rootRuntime=${configured.rootRuntime ?? 'unset'}${configured.defaultModel ? `, defaultModel=${configured.defaultModel}` : ''}`
        : 'Not initialized yet (defaults active)'
      : `Config error: ${settingsRes.error ?? policySnap.lastError}`,
    ...(!configOk
      ? {
          fix: `Back up ${invalidFiles.join(', ')} and run \`leaf setup --force\` to rebuild clean config (or repair the JSON manually).`,
        }
      : {}),
  });

  if (configured.workspaceDir && !isWorkspaceDirectory(configured.workspaceDir)) {
    checks.push({
      id: 'workspace', label: 'Workspace', status: 'warn',
      detail: `Missing or invalid workspace directory: ${configured.workspaceDir}`,
      fix: `Restore the workspace directory or update workspaceDir in ${settingsPath}.`,
    });
  }

  const worktreeCowCheck = checkWorktreeVolumeCow({
    cwd: opts.cwd?.trim() ? path.resolve(opts.cwd.trim()) : process.cwd(),
    configuredWorkspaceDir: configured.workspaceDir,
    dataDir,
    homeDir: effectiveHomeDir,
    env,
    platform,
    readDeviceId: opts.readDeviceId,
  });
  if (worktreeCowCheck) {
    checks.push(worktreeCowCheck);
  }

  // 6. Runtime readiness (verify configured rootRuntime when explicitly set; otherwise require any ready backend)
  const isUsableConfiguredModel = (rawModel: string | null | undefined): boolean => {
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
  };
  const hasUsableConfiguredModel = isUsableConfiguredModel(configured.defaultModel);
  const boundLocal = localModels.find((m) => m.provider === binding?.provider);
  const customResolved = readProviderEnvForKind('custom', env, creds.fileData);
  const { authGated: authGatedBoundLocal, failure: localFailure } = evaluateBoundLocalModelFailure(
    boundLocal,
    customResolved.apiKey,
    customResolved.hasCreds,
  );
  let loopbackFailuresByProvider = new Map<RealApiProviderKind, { detail: string; fix: string }>(
    probeCache?.loopbackFailuresByProvider ?? [],
  );
  if (!opts.skipLocalModels && !probeCache?.loopbackFailuresByProvider) {
    const loopbackTargets = identifyLoopbackApiProbeTargets(configuredApiProviders, creds.fileData, env, boundLocal);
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
    const resolvedBaseUrl = resolveConfiguredApiBaseUrl(p.provider, p.baseUrl, creds.fileData, env);
    const missingBaseUrl = p.provider === 'custom' && !resolvedBaseUrl;
    const defaultModel = defaultModelForApiProviderKind(p.provider, resolvedBaseUrl);
    const fileModel = nonEmpty(creds.fileData.byKind.get(p.provider)?.model);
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
  const piAiAvailable = probePiAiAvailable(env);
  const hasReadyCli = authenticatedClis.length > 0;
  const hasAnyApiOrLocalModel = readyLocalModels.length > 0 || readyApiProviders.length > 0;
  const hasAnyExecutionBackend = hasReadyCli || (hasAnyApiOrLocalModel && piAiAvailable);
  const firstIncompleteApi = incompleteApiProviders[0];
  let executionBackendReady = hasAnyExecutionBackend;
  let executionBackendDetail = hasAnyExecutionBackend
    ? `Ready (${authenticatedClis.length} authenticated CLI(s), ${readyLocalModels.length} local model server(s), ${readyApiProviders.length} API provider(s))`
    : !hasReadyCli && hasAnyApiOrLocalModel && !piAiAvailable
      ? 'API / local model backend detected, but optional package "@earendil-works/pi-ai" is not installed'
      : firstIncompleteApi
        ? firstIncompleteApi.missingBaseUrl && firstIncompleteApi.missingModel
          ? `Configured API provider "${firstIncompleteApi.provider}" requires an explicit base URL (--base-url) and model name (--model); no other ready backend configured`
          : firstIncompleteApi.missingBaseUrl
            ? `Configured API provider "${firstIncompleteApi.provider}" requires an explicit base URL (--base-url); no other ready backend configured`
            : `Configured API provider "${firstIncompleteApi.provider}" requires an explicit model name (--model); no other ready backend configured`
        : unauthenticatedClis.length > 0
          ? `Detected CLI(s) are not logged in (${unauthenticatedClis.map((c) => c.id).join(', ')}); no usable authenticated CLI, loaded local model server, or API key configured`
          : 'No usable authenticated CLI, loaded local model server, or API key configured';
  let executionBackendFix: string | undefined = !hasAnyExecutionBackend
    ? !hasReadyCli && hasAnyApiOrLocalModel && !piAiAvailable
      ? 'Install @earendil-works/pi-ai (`npm install @earendil-works/pi-ai`) or set LEAF_PI_AI_PATH, or install and log in to a local coding CLI'
      : firstIncompleteApi
        ? firstIncompleteApi.missingBaseUrl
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
  if (!configured.rootRuntime && !hasAnyExecutionBackend && unknownClis.length > 0 && !firstLoopbackFailure && !firstIncompleteApi && !hasAnyApiOrLocalModel) {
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
      const rawProviderKind = (
        nonEmpty(settingsRes.data.activeProviderKind) ?? nonEmpty(settingsRes.data.providerKind)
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
          const rejectedMatch = creds.rejectedEnvByKind.get(configuredProvider);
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
          effectiveApiBaseUrl = activeMatch.baseUrl ?? creds.fileData.byKind.get(configuredProvider)?.baseUrl;
        }
      } else if (configuredApiProviders.length === 0) {
        // @leaf/runner does not auto-probe Ollama/LM Studio at turn time without a configured custom endpoint.
        apiIssues.push(
          readyLocalModels.length > 0
            ? 'Configured rootRuntime "api" has no bound provider credentials (local model server detected but not yet bound)'
            : 'Configured rootRuntime "api" has no active API credentials',
        );
        apiFixes.push(
          readyLocalModels.length > 0
            ? `Run \`leaf setup --runtime auto\` to bind the detected local model server, or \`${apiKeyPipe(platform)} leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin\``
            : `Run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin\` or \`leaf setup --runtime auto\``,
        );
      } else {
        const preferred = pickPreferredApiProvider(configuredApiProviders, env, creds.fileData)!;
        effectiveApiProvider = preferred.provider;
        effectiveApiBaseUrl =
          preferred.baseUrl ?? creds.fileData.byKind.get(effectiveApiProvider)?.baseUrl;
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
          creds.fileData,
          env,
        );
        if (effectiveApiProvider === 'custom' && !resolvedCustomBaseUrl) {
          apiIssues.push(
            'Configured rootRuntime "api" (provider "custom") requires an explicit base URL (--base-url)',
          );
          apiFixes.push(
            `Re-run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider custom --base-url <url> --model <model-id> --api-key-stdin\` (or pass \`--api-key-env <ENV_VAR>\`)`,
          );
        }
        const defaultModel = defaultModelForApiProviderKind(effectiveApiProvider, resolvedCustomBaseUrl);
        const fileModel = nonEmpty(creds.fileData.byKind.get(effectiveApiProvider)?.model);
        if (!defaultModel && !fileModel && !hasUsableConfiguredModel) {
          apiIssues.push(
            `Configured rootRuntime "api" (provider "${effectiveApiProvider}") requires an explicit model name (--model)`,
          );
          apiFixes.push(
            `Re-run \`leaf setup --runtime api --provider ${effectiveApiProvider} --model <model-id>\` (or set a default model in Console Settings)`,
          );
        }
      }

      if (!piAiAvailable) {
        apiIssues.push(
          'Configured rootRuntime "api" requires optional package "@earendil-works/pi-ai", which is not installed',
        );
        apiFixes.push(
          'Install @earendil-works/pi-ai (`npm install @earendil-works/pi-ai`) or set LEAF_PI_AI_PATH, or switch to a local coding CLI via `leaf setup --runtime auto`',
        );
      }

      if (apiIssues.length > 0) {
        executionBackendReady = false;
        executionBackendDetail = apiIssues.join('; ');
        executionBackendFix = [...new Set(apiFixes)].join('; ') || undefined;
      }
    } else if (normalizedMode !== 'harness') {
      const cliFamily = parseCanonicalCliDriverName(normalizedMode);
      const matchedCliMeta = cliFamily ? SUPPORTED_CLI_META.find((m) => m.id === cliFamily) : undefined;
      if (!matchedCliMeta) {
        executionBackendReady = false;
        executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is unsupported`;
        executionBackendFix = 'Re-run `leaf setup --runtime auto`';
      } else {
        const cliInfo = clis.find((c) => c.id === matchedCliMeta.id);
        const dispatchBlocked = Boolean(cliDispatchBlockReason(settingsRes.data, matchedCliMeta.id));
        if (!cliInfo?.found) {
          executionBackendReady = false;
          executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is unavailable: "${matchedCliMeta.id}" binary not found on PATH`;
          executionBackendFix = `Install ${matchedCliMeta.name}, ensure ${matchedCliMeta.id} is on PATH and run \`${matchedCliMeta.loginHint}\`, or re-run \`leaf setup --runtime auto\``;
        } else if (cliInfo.authStatus === 'unknown') {
          const fromSetup = previouslyBoundCli !== undefined;
          const runtimeConfirmed =
            configured.onboardingCompleted ||
            isCliRuntimeConfirmedInPolicy(policySnap.policy.defaultModel, matchedCliMeta.id);
          if (dispatchBlocked && runtimeConfirmed && !fromSetup) {
            executionBackendReady = false;
            executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is not authorized in desktop.imports.codingCliIds`;
            executionBackendFix = `Re-run \`leaf setup --runtime ${matchedCliMeta.id}\` or \`leaf setup --runtime auto\` (or authorize it in Settings -> Local Coding CLIs)`;
          } else {
            authUnconfirmed = true;
            // A transient failure shouldn't invalidate an established binding or complete first-run setup.
            executionBackendReady = (fromSetup ? previouslyBoundCli === cliInfo.id : runtimeConfirmed)
              && !dispatchBlocked;
            executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" login unconfirmed (offline, timed out or probe unavailable)`;
            executionBackendFix = AUTH_RETRY_HINT;
          }
        } else if (cliInfo.authStatus === 'unauthenticated') {
          executionBackendReady = false;
          executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is installed (${cliInfo.binaryPath}) but not logged in`;
          executionBackendFix = `Run \`${matchedCliMeta.loginHint}\` or re-run \`leaf setup --runtime auto\``;
        } else if (dispatchBlocked) {
          executionBackendReady = false;
          executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is logged in (${cliInfo.binaryPath}) but not authorized in desktop.imports.codingCliIds`;
          executionBackendFix = `Re-run \`leaf setup --runtime ${matchedCliMeta.id}\` or \`leaf setup --runtime auto\` (or authorize it in Settings -> Local Coding CLIs)`;
        }
      }
    }
  }

  if (!configOk || !creds.fileValid) executionBackendFix = undefined;
  if (executionBackendReady && !authUnconfirmed) {
    const localIdx = checks.findIndex((c) => c.id === 'local_runtimes');
    if (localIdx >= 0 && checks[localIdx]!.status === 'warn') {
      const prev = checks[localIdx]!;
      checks[localIdx] = {
        id: prev.id,
        label: prev.label,
        status: hasReadyCliOrLocalModel ? 'ok' : 'info',
        detail: prev.detail,
      };
    }
  }
  checks.push({
    id: 'execution_backend',
    label: 'Execution backend',
    status: authUnconfirmed ? 'warn' : executionBackendReady ? 'ok' : 'fail',
    detail: executionBackendDetail,
    ...(executionBackendFix ? { fix: executionBackendFix } : {}),
  });

  // 7. Local Gateway /healthz (informational — does not block pre-start readiness)
  const gatewayPerf = gateway.running
    ? await probeGatewayPerf(gateway.url, gatewayTimeoutMs, fetchFn, env)
    : undefined;
  const gatewayWithPerf: LeafDoctorReport['gateway'] = gatewayPerf ? { ...gateway, perf: gatewayPerf } : gateway;
  checks.push({
    id: 'gateway',
    label: 'Local Gateway',
    status: gatewayWithPerf.running ? (gatewayWithPerf.degraded ? 'warn' : 'ok') : 'info',
    detail: gatewayWithPerf.detail,
    ...(!gatewayWithPerf.running
      ? { fix: 'Run `leaf up` to start the local Leaf Agent stack' }
      : gatewayWithPerf.degraded
        ? { fix: 'Inspect `leaf status` or runner logs; wait for cooldown auto-recovery or restart with `leaf stop && leaf up`' }
        : {}),
  });
  if (gatewayPerf && (gatewayPerf.global.count > 0 || gatewayPerf.ux)) {
    const parts: string[] = [];
    if (gatewayPerf.global.count > 0) {
      parts.push(`api(n=${gatewayPerf.global.count} p50=${gatewayPerf.global.p50}ms p95=${gatewayPerf.global.p95}ms p99=${gatewayPerf.global.p99}ms slow=${gatewayPerf.slowRequestCount})`);
    }
    if (gatewayPerf.ux?.artifactOpenMs && gatewayPerf.ux.artifactOpenMs.count > 0) {
      const a = gatewayPerf.ux.artifactOpenMs;
      parts.push(`artifact.open(n=${a.count} p50=${a.p50}ms p95=${a.p95}ms)`);
    }
    if (gatewayPerf.ux?.issueSwitchMs && gatewayPerf.ux.issueSwitchMs.count > 0) {
      const s = gatewayPerf.ux.issueSwitchMs;
      parts.push(`issue.switch(n=${s.count} p50=${s.p50}ms p95=${s.p95}ms)`);
    }
    if (gatewayPerf.ux?.bootstrapMs && gatewayPerf.ux.bootstrapMs.count > 0) {
      const b = gatewayPerf.ux.bootstrapMs;
      parts.push(`bootstrap(n=${b.count} p50=${b.p50}ms p95=${b.p95}ms)`);
    }
    if (parts.length > 0) {
      checks.push({
        id: 'gateway_perf',
        label: 'Local performance',
        status: 'info',
        detail: parts.join('; '),
      });
    }
  }

  const proxyCfg = readProxyEnvConfig(env, platform);
  if (proxyCfg.warnings && proxyCfg.warnings.length > 0) {
    checks.push({
      id: 'proxy_env',
      label: 'Network proxy environment',
      status: 'warn',
      detail: proxyCfg.warnings.join('; '),
      fix: 'Use supported proxy URL schemes (`http://`, `https://`, or `socks5://` instead of `socks5h://`) in HTTP_PROXY / HTTPS_PROXY / ALL_PROXY.',
    });
  }

  const feishu = checkFeishuEnv(env, platform);
  if (feishu) checks.push(feishu);

  const ready = nodeOk && dirCheck.ok && configOk && creds.fileValid && executionBackendReady;
  const fixes = dedupeDoctorFixes(
    checks
      .filter((c) => c.fix && (c.status === 'fail' || c.status === 'warn' || (!ready && c.id === 'execution_backend')))
      .filter((c) => !(c.id === 'local_runtimes' && executionBackendFix?.includes(c.fix!)))
      .map((c) => c.fix!),
  );

  const sanitizedLocalModels: LeafDoctorLocalModelInfo[] = localModels.map(
    ({ tier: _retiredTier, ...rest }) => rest,
  );

  return {
    schemaVersion: 1,
    ready,
    checkedAt: new Date(now()).toISOString(),
    nodeVersion,
    dataDir,
    policyPath,
    settingsPath,
    providerKeysPath,
    gateway: gatewayWithPerf,
    runtimes: {
      clis,
      localModels: sanitizedLocalModels,
      apiProviders: creds.providers,
      configured,
    },
    checks,
    fixes,
  };
}

export function dedupeDoctorFixes(rawFixes: readonly string[]): string[] {
  const seenLines = new Set<string>();
  const seenParts = new Set<string>();
  const out: string[] = [];
  for (const raw of rawFixes) {
    const trimmed = raw.trim();
    if (!trimmed || seenLines.has(trimmed)) continue;
    const parts = trimmed
      .split(/\s*;\s*/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0 && parts.every((part) => seenParts.has(part))) {
      continue;
    }
    const remainingParts = parts.filter((part) => !seenParts.has(part));
    const useRebuilt =
      remainingParts.length > 0 &&
      remainingParts.length < parts.length &&
      !/^or\b/i.test(remainingParts[0]!);
    const finalLine = useRebuilt ? remainingParts.join('; ') : trimmed;
    if (!finalLine || seenLines.has(finalLine)) continue;
    seenLines.add(finalLine);
    for (const part of parts) seenParts.add(part);
    out.push(finalLine);
  }
  return out;
}


export async function runLeafDoctor(opts: RunLeafDoctorOptions = {}): Promise<LeafDoctorReport> {
  const env = await resolveDoctorSetupEnv(opts);
  return inspectReadiness(env === opts.env ? opts : { ...opts, env });
}


export function formatLeafDoctorHuman(report: LeafDoctorReport): string {
  const lines: string[] = [];
  lines.push(`Leaf Agent Doctor — ${report.ready ? 'READY' : 'NOT READY'}`);
  lines.push(`  Data dir: ${report.dataDir}`);
  lines.push('');
  for (const check of report.checks) {
    const tag =
      check.status === 'ok'
        ? '[OK]  '
        : check.status === 'warn'
          ? '[WARN]'
          : check.status === 'fail'
            ? '[FAIL]'
            : '[INFO]';
    lines.push(`  ${tag} ${check.label}: ${check.detail}`);
    if (check.id === 'local_runtimes') {
      for (const cli of report.runtimes.clis) {
        if (cli.detectionNote?.trim()) lines.push(`         ${cli.name}: ${cli.detectionNote.trim()}`);
      }
    }
  }
  const uniqueFixes = dedupeDoctorFixes(report.fixes);
  if (uniqueFixes.length > 0) {
    lines.push('');
    lines.push('Recommended actions:');
    uniqueFixes.forEach((fix, idx) => {
      lines.push(`  ${idx + 1}. ${fix}`);
    });
  } else if (!report.gateway.running) {
    lines.push('');
    lines.push('Next step: run `leaf up` to launch Leaf Agent.');
  }
  return `${lines.join('\n')}\n`;
}
