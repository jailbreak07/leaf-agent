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
  isCliVersionUnsupportedNote,
} = shared;

import type {
  SetupRuntimeChoice, SetupApiProvider, SetupApiMode, LeafDoctorCheck, LeafDoctorApiProviderInfo, LeafDoctorCliInfo,
  LeafDoctorLocalModelInfo, LeafDoctorPerfHistogram, LeafDoctorGatewayPerf, LeafDoctorReport, RunLeafDoctorOptions,
  RunLeafSetupOptions, LeafSetupResult, DoctorSetupCliIoOptions, LocalRuntime,
} from './shared.ts';

import { inspectProviderCredentials } from './providers.ts';
import { buildApiCredentialsCheck } from './diagnostics-tools.ts';
import { dedupeDoctorFixes } from './diagnostics-readiness.ts';
import { SUPPORTED_CLI_META } from '../node-setup-sync.ts';

export function reconcileRolledBackDoctorReport(
  doctor: LeafDoctorReport,
  opts: {
    readonly settingsPath: string;
    readonly policyPath: string;
    readonly providerKeysPath: string;
    readonly dataDir: string;
    readonly effectiveHomeDir: string;
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly readDeviceId?: (targetPath: string) => number | null;
    readonly hadStagedKeys: boolean;
    readonly stagedRootRuntime: string;
  },
): LeafDoctorReport {
  const actualCreds = inspectProviderCredentials(opts.providerKeysPath, opts.env, opts.platform);
  const actualSettingsRes = readJsonObjectSafe(opts.settingsPath);
  const actualPolicySnap = new PolicyStore({
    policyFilePath: opts.policyPath,
    env: opts.env,
    warnStream: { write: () => true },
  }).getSnapshot();
  const actualConfiguredApiProviders = actualCreds.providers.filter((p) => p.configured);
  const persistedSettings = actualSettingsRes.ok ? actualSettingsRes.data : {};
  const persistedConfigured: LeafDoctorReport['runtimes']['configured'] = {
    rootRuntime:
      nonEmpty(persistedSettings.rootRuntime) ??
      nonEmpty(persistedSettings['runtime.root']) ??
      null,
    defaultModel:
      nonEmpty(actualPolicySnap.policy.defaultModel) ??
      nonEmpty(persistedSettings['model.root']) ??
      nonEmpty(persistedSettings.defaultModel) ??
      null,
    providerBaseUrl:
      nonEmpty(persistedSettings.providerBaseUrl) ??
      actualConfiguredApiProviders.find((p) => p.baseUrl)?.baseUrl ??
      null,
    workspaceDir: nonEmpty(persistedSettings.workspaceDir) ?? null,
    onboardingCompleted: persistedSettings.onboardingCompleted === true,
  };

  const actualInvalidFiles = [
    ...(!actualSettingsRes.ok ? [opts.settingsPath] : []),
    ...(actualPolicySnap.lastError ? [opts.policyPath] : []),
  ];
  const actualConfigOk = actualInvalidFiles.length === 0;
  const persistedConfigCheck: LeafDoctorCheck = !actualConfigOk
    ? {
        id: 'config',
        label: 'Leaf configuration',
        status: 'fail',
        detail: `Config error: ${actualSettingsRes.error ?? actualPolicySnap.lastError}`,
        fix: `Back up ${actualInvalidFiles.join(', ')} and run \`leaf setup --force\` to rebuild clean config (or repair the JSON manually).`,
      }
    : persistedConfigured.rootRuntime || persistedConfigured.defaultModel
      ? {
          id: 'config',
          label: 'Leaf configuration',
          status: 'ok',
          detail: `rootRuntime=${persistedConfigured.rootRuntime ?? 'unset'}${persistedConfigured.defaultModel ? `, defaultModel=${persistedConfigured.defaultModel}` : ''} (existing config preserved; staged setup not saved)`,
        }
      : {
          id: 'config',
          label: 'Leaf configuration',
          status: 'info',
          detail: 'Not initialized yet (no changes saved)',
        };

  const actualApiCheck = buildApiCredentialsCheck(actualCreds, opts.providerKeysPath).check;
  const persistedWorkspaceCheck: LeafDoctorCheck | undefined =
    persistedConfigured.workspaceDir && !isWorkspaceDirectory(persistedConfigured.workspaceDir)
      ? {
          id: 'workspace',
          label: 'Workspace',
          status: 'warn',
          detail: `Missing or invalid workspace directory: ${persistedConfigured.workspaceDir}`,
          fix: `Restore the workspace directory or update workspaceDir in ${opts.settingsPath}.`,
        }
      : undefined;
  const persistedWorktreeCowCheck = checkWorktreeVolumeCow({
    cwd: opts.cwd?.trim() ? path.resolve(opts.cwd.trim()) : process.cwd(),
    configuredWorkspaceDir: persistedConfigured.workspaceDir,
    dataDir: opts.dataDir,
    homeDir: opts.effectiveHomeDir,
    env: opts.env,
    platform: opts.platform,
    readDeviceId: opts.readDeviceId,
  });

  const checks: LeafDoctorCheck[] = [];
  for (const check of doctor.checks) {
    if (check.id === 'workspace' || check.id === 'worktree_cow') {
      continue;
    }
    if (check.id === 'api_credentials' && opts.hadStagedKeys) {
      if (!actualCreds.fileValid) {
        checks.push(actualApiCheck);
      } else if (check.status === 'warn') {
        if (actualApiCheck.status === 'warn' && actualApiCheck.detail === check.detail) {
          checks.push(actualApiCheck);
        } else {
          const unsetPrefix = `Provider key env var(s) referenced in ${opts.providerKeysPath} are unset:`;
          const disallowedPrefix = `Disallowed apiKeyEnv referenced in ${opts.providerKeysPath}:`;
          const detail = check.detail.startsWith(unsetPrefix)
            ? `Requested provider key env var(s) are unset (not saved):${check.detail.slice(unsetPrefix.length)}`
            : check.detail.startsWith(disallowedPrefix)
              ? `Requested disallowed apiKeyEnv (not saved):${check.detail.slice(disallowedPrefix.length)}`
              : check.detail;
          checks.push({ ...check, detail });
        }
      } else {
        checks.push(actualApiCheck);
      }
      continue;
    }
    if (check.id === 'config') {
      checks.push(persistedConfigCheck);
      if (persistedWorkspaceCheck) checks.push(persistedWorkspaceCheck);
      if (persistedWorktreeCowCheck) checks.push(persistedWorktreeCowCheck);
      continue;
    }
    if (
      check.id === 'execution_backend' &&
      persistedConfigured.rootRuntime !== opts.stagedRootRuntime &&
      check.detail.startsWith('Configured rootRuntime ')
    ) {
      checks.push({
        ...check,
        detail: `Selected rootRuntime ${check.detail.slice('Configured rootRuntime '.length)}`,
      });
      continue;
    }
    checks.push(check);
  }

  const executionBackendFix = checks.find((c) => c.id === 'execution_backend')?.fix;
  const fixes = dedupeDoctorFixes(
    checks
      .filter((c) => c.fix && (c.status === 'fail' || c.status === 'warn' || (!doctor.ready && c.id === 'execution_backend')))
      .filter((c) => !(c.id === 'local_runtimes' && executionBackendFix?.includes(c.fix!)))
      .map((c) => c.fix!),
  );

  return {
    ...doctor,
    runtimes: {
      ...doctor.runtimes,
      apiProviders: actualCreds.providers,
      configured: persistedConfigured,
    },
    checks,
    fixes,
  };
}

function formatShellArg(value: string, platform: NodeJS.Platform): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  if (platform === 'win32') return `'${value.replace(/'/g, "''")}'`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildApiRecoveryFlags(params: {
  readonly provider: string | null;
  readonly baseUrl?: string | null;
  readonly model?: string | null;
  readonly apiMode?: string | null;
  readonly platform: NodeJS.Platform;
  readonly includeCustomPlaceholders: boolean;
}): string {
  const parts: string[] = [];
  if (params.provider) parts.push(`--provider ${params.provider}`);
  const cleanBaseUrl = nonEmpty(params.baseUrl);
  if (cleanBaseUrl) {
    parts.push(`--base-url ${formatShellArg(redactSecrets(cleanBaseUrl), params.platform)}`);
  } else if (params.includeCustomPlaceholders && params.provider === 'custom') {
    parts.push('--base-url <url>');
  }
  const cleanModel = nonEmpty(params.model);
  if (cleanModel) {
    parts.push(`--model ${formatShellArg(cleanModel, params.platform)}`);
  } else if (params.includeCustomPlaceholders && params.provider === 'custom') {
    parts.push('--model <model-id>');
  }
  const cleanApiMode = nonEmpty(params.apiMode);
  if (cleanApiMode) {
    parts.push(`--api-mode ${cleanApiMode}`);
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

export function setupRecoveryGuidance(
  doctor: LeafDoctorReport,
  context: {
    readonly runtimeChoice: SetupRuntimeChoice;
    readonly effectiveRuntime: string | null;
    readonly provider: string | null;
    readonly apiKeyEnv?: string;
    readonly baseUrl?: string | null;
    readonly model?: string | null;
    readonly apiMode?: string | null;
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
  },
): Pick<LeafSetupResult, 'hint' | 'remediation'> | undefined {
  const { runtimeChoice, effectiveRuntime, provider, apiKeyEnv, baseUrl, model, apiMode, env, platform } = context;
  if (effectiveRuntime === 'api' || runtimeChoice === 'api') {
    const apiFlags = buildApiRecoveryFlags({
      provider,
      baseUrl,
      model,
      apiMode,
      platform,
      includeCustomPlaceholders: true,
    });
    if (apiKeyEnv && !nonEmpty(env[apiKeyEnv])) {
      const exportCmd =
        platform === 'win32'
          ? `$env:${apiKeyEnv}="<your-api-key>"`
          : `export ${apiKeyEnv}="<your-api-key>"`;
      return {
        hint: `Environment variable ${apiKeyEnv} is not set; API configuration was not saved. Set it and retry, or store a key with --api-key-stdin or the web setup wizard.`,
        remediation: [
          `Set \`${exportCmd}\`, then re-run \`leaf setup --runtime api${apiFlags} --api-key-env ${apiKeyEnv}\``,
          `Save the key via stdin (\`${apiKeyPipe(platform)} leaf setup --runtime api${apiFlags} --api-key-stdin\`), or run \`leaf up\` to configure it in the web setup wizard`,
        ],
      };
    }
    const envFlag = apiKeyEnv ? ` --api-key-env ${apiKeyEnv}` : '';
    return {
      hint: 'API runtime configuration is not ready; no configuration files were written. Fix the missing options or credentials shown above and retry, or run `leaf up` to configure it in the web setup wizard.',
      remediation: [
        `Supply the required API options or credentials and re-run \`leaf setup --runtime api${apiFlags}${envFlag}\``,
        'Or run `leaf up` to save your API key and finish setup in the web setup wizard',
      ],
    };
  }

  const apiPath = `Initialize an API key directly, e.g. \`${apiKeyPipe(platform)} leaf setup --runtime api --provider openai --api-key-stdin\`, or run \`leaf up\` to configure it in the web setup wizard`;
  if (runtimeChoice !== 'auto' && effectiveRuntime) {
    const selectedCli = doctor.runtimes.clis.find((cli) => cli.id === effectiveRuntime);
    const meta = SUPPORTED_CLI_META.find((m) => m.id === effectiveRuntime);
    if (selectedCli?.found && isCliVersionUnsupportedNote(selectedCli.detectionNote)) {
      return {
        hint: `Detected ${effectiveRuntime} CLI, but its installed version is not supported (${selectedCli.detectionNote!.trim()}); configuration was not saved. Upgrade it and retry, or use an API key / web setup wizard.`,
        remediation: [
          `Upgrade ${meta?.name ?? effectiveRuntime} (\`${selectedCli.binaryName}\`) to a supported version, then re-run \`leaf setup --runtime ${effectiveRuntime}\``,
          apiPath,
        ],
      };
    }
    if (selectedCli?.found && selectedCli.authStatus === 'unauthenticated') {
      const loginHint = meta?.loginHint ?? `${effectiveRuntime} login`;
      return {
        hint: `Detected ${effectiveRuntime} CLI, but local login credentials are unavailable; configuration was not saved. Log in and retry, or use an API key / web setup wizard.`,
        remediation: [
          `Run \`${loginHint}\`, then re-run \`leaf setup --runtime ${effectiveRuntime}\``,
          apiPath,
        ],
      };
    }
    if (!selectedCli?.found) {
      return {
        hint: `${effectiveRuntime} CLI was not found on PATH; configuration was not saved. Install it first, or use an API key / web setup wizard.`,
        remediation: [
          `Install ${meta?.name ?? effectiveRuntime}, then re-run \`leaf setup --runtime ${effectiveRuntime}\``,
          apiPath,
        ],
      };
    }
    return undefined;
  }

  const unauthenticated = doctor.runtimes.clis.filter((cli) => cli.found && cli.authStatus === 'unauthenticated');
  if (unauthenticated.length === 0) {
    const unsupportedVersion = doctor.runtimes.clis.filter(
      (cli) => cli.found && isCliVersionUnsupportedNote(cli.detectionNote),
    );
    if (unsupportedVersion.length === 0) return undefined;
    const upgradeTargets = unsupportedVersion.map((cli) => `\`${cli.binaryName}\``).join(' or ');
    return {
      hint: `Detected local CLI(s) with unsupported versions (${unsupportedVersion.map((cli) => cli.id).join(', ')}); configuration was not saved. Upgrade and retry, or use an API key / web setup wizard.`,
      remediation: [
        `Upgrade ${upgradeTargets} to a supported version, then re-run \`leaf setup --runtime auto\``,
        apiPath,
      ],
    };
  }
  const loginCommands = [...new Set(unauthenticated.map((cli) =>
    SUPPORTED_CLI_META.find((meta) => meta.id === cli.id)?.loginHint ?? `${cli.id} login`))];
  const loginPath = `Run ${loginCommands.map((cmd) => `\`${cmd}\``).join(' or ')}, then re-run \`leaf setup --runtime auto\``;
  return {
    hint: 'Detected local CLI(s), but local login credentials are unavailable; configuration was not saved. Log in and retry, or use an API key / web setup wizard.',
    remediation: [loginPath, apiPath],
  };
}
