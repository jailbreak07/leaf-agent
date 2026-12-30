import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectLocalRuntime } from '../local-lifecycle.ts';
import type { CodingCliDiscovery } from '../../../node/src/index.ts';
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

import {
  SUPPORTED_CLI_META, formatCliPolicyModel, resolveNodeRuntimeFromLeafSetup, syncNodeSetupPolicyFromLeafSetup,
} from '../node-setup-sync.ts';
import {
  inspectProviderCredentials, inferApiProvider, findDisallowedSetupApiKeyEnvTargetReason,
  upsertSetupProviderKeyFile, setSetupDefaultProviderInKeyFile,
  assertSafeParentDirForWriteSync, assertRegularOrMissingConfigTargetSync, inspectCorruptSetupConfigFiles,
  applySettingsPatchInMemory, writeSettingsPatchAtomic, syncRunningRoots, assertNotSilentProductionOverwrite,
  detectImplicitSetupProjectWorkspaceDir,
} from './providers.ts';
import { inspectReadiness } from './diagnostics-readiness.ts';
import { resolveDoctorSetupEnv } from './gateway.ts';
import { validateHttpUrlFlag, classifyApiKeyPrefix } from './providers.ts';
import { setupRecoveryGuidance, reconcileRolledBackDoctorReport } from './setup-recovery.ts';
import { scanSetupClis, collectAutoAuthorizedCliIds, buildDesktopImports, resolveDoctorSetupPaths, AUTH_RETRY_HINT, type ReadinessProbeCache } from './diagnostics-tools.ts';
import { localModels, type LocalModelId } from '../../../platform/src/provider-descriptors.ts';
import type { LocalModelEndpointDiscovery } from '../../../node/src/index.ts';
import { shortIdToCliCatalogId } from '../../../node/src/index.ts';
import { placeholderKeyForLocalModel } from './local-models.ts';

export async function runLeafSetup(opts: RunLeafSetupOptions = {}): Promise<LeafSetupResult> {
  const env = await resolveDoctorSetupEnv(opts);
  const platform = opts.platform ?? process.platform;
  const {
    normalizedHomeDir,
    effectiveHomeDir,
    explicitDataDir,
    dataDir,
    settingsPath,
    policyPath,
    providerKeysPath,
  } = resolveDoctorSetupPaths(opts, env, platform);

  assertNotSilentProductionOverwrite({
    explicitDataDir,
    force: Boolean(opts.force),
    dataDir,
    policyPath,
    env,
    platform,
  });
  const doctorOpts: RunLeafDoctorOptions = {
    ...(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    homeDir: opts.homeDir,
    gatewayUrl: opts.gatewayUrl,
    skipLocalModels: opts.skipLocalModels,
    timeoutMs: opts.timeoutMs,
    env,
    platform,
    nodeVersion: opts.nodeVersion,
    fetchFn: opts.fetchFn,
    now: opts.now,
  };
  const runtimeChoice: SetupRuntimeChoice = opts.runtime ?? 'auto';
  const filesWritten: string[] = [];
  const warnings: string[] = [];

  if (
    runtimeChoice !== 'auto' &&
    runtimeChoice !== 'api' &&
    (opts.provider !== undefined ||
      opts.apiMode !== undefined ||
      opts.baseUrl !== undefined ||
      opts.apiKeyEnv !== undefined ||
      opts.apiKeyFromStdin !== undefined)
  ) {
    throw new Error(
      `API options (--provider/--api-mode/--base-url/--api-key-env/--api-key-stdin) are only valid with --runtime api or --runtime auto (got --runtime ${runtimeChoice})`,
    );
  }

  let workspace: string | null = null;
  if (opts.workspace !== undefined) {
    const rawWorkspace = opts.workspace.trim();
    if (!rawWorkspace) {
      throw new Error('Invalid --workspace: path must be non-empty');
    }
    const isTildeWorkspace =
      rawWorkspace === '~' ||
      rawWorkspace === '~/' ||
      rawWorkspace === '~\\' ||
      rawWorkspace.startsWith('~/') ||
      rawWorkspace.startsWith('~\\');
    const wsCandidate = isTildeWorkspace
      ? rawWorkspace
      : path.isAbsolute(rawWorkspace)
        ? rawWorkspace
        : path.resolve(rawWorkspace);
    const checkedWs = validateWorkspaceDirCandidate(wsCandidate, {
      home: effectiveHomeDir,
      protectedDirs: [
        ...new Set([
          dataDir,
          path.dirname(settingsPath),
          path.dirname(policyPath),
          path.dirname(providerKeysPath),
        ]),
      ],
      exemptSubdirs: [path.join(dataDir, 'workspace')],
    });
    if (!checkedWs.ok) {
      throw new Error(`Invalid --workspace "${opts.workspace}": ${checkedWs.reason}`);
    }
    if (!isWorkspaceDirectory(checkedWs.resolved)) {
      throw new Error(`Invalid --workspace "${opts.workspace}": expected an existing directory`);
    }
    workspace = checkedWs.resolved;
  }
  let normalizedBaseUrl: string | undefined;
  let isLoopbackBaseUrl = false;
  if (opts.baseUrl !== undefined) {
    const checked = validateHttpUrlFlag(opts.baseUrl, '--base-url');
    if (!checked.ok) throw new Error(checked.error);
    normalizedBaseUrl = checked.normalized;
    isLoopbackBaseUrl = checked.isLoopback;
  }
  if (opts.gatewayUrl !== undefined) {
    const checkedGw = validateHttpUrlFlag(opts.gatewayUrl, '--gateway-url');
    if (!checkedGw.ok) throw new Error(checkedGw.error);
  }
  if (opts.apiKeyFromStdin !== undefined) {
    if (Buffer.byteLength(opts.apiKeyFromStdin, 'utf8') > MAX_STDIN_KEY_BYTES) {
      throw new Error(`--api-key-stdin input exceeds ${MAX_STDIN_KEY_BYTES} bytes`);
    }
    const stripped = opts.apiKeyFromStdin.replace(/[\r\n]+$/, '').trim();
    if (stripped && CONTROL_CHAR_RE.test(stripped)) {
      throw new Error('--api-key-stdin must not contain embedded newlines or control characters');
    }
    if (stripped && !opts.provider && !normalizedBaseUrl) {
      const classified = classifyApiKeyPrefix(stripped);
      if (classified.kind === 'unrecognized') {
        throw new Error(
          classified.hint
            ? `Cannot infer API provider from --api-key-stdin (${classified.hint}, or pass --provider <${SETUP_PROVIDER_OPTIONS_HELP}> explicitly)`
            : `Cannot infer API provider from --api-key-stdin (unrecognized key prefix; pass --provider <${SETUP_PROVIDER_OPTIONS_HELP}> explicitly, plus --base-url <url> --model <id> for custom OpenAI-compatible providers)`,
        );
      }
    }
  }
  if (opts.apiKeyEnv !== undefined) {
    const envCheck = validateProviderApiKeyEnv(opts.apiKeyEnv);
    if (!envCheck.ok) {
      throw new Error(`Invalid --api-key-env "${opts.apiKeyEnv}": ${envCheck.error}`);
    }
  }

  // Preflight all target config files before any disk mutation so corrupt settings.json or policy.json
  // can never leave provider-keys.json or settings.json half-written. Symlinks and non-regular files
  // are always rejected even with --force.
  assertSafeParentDirForWriteSync(dataDir);
  assertRegularOrMissingConfigTargetSync(providerKeysPath);
  assertRegularOrMissingConfigTargetSync(settingsPath);
  assertRegularOrMissingConfigTargetSync(policyPath);

  const corruptConfigs = inspectCorruptSetupConfigFiles({
    providerKeysPath,
    settingsPath,
    policyPath,
    env,
  });
  if (corruptConfigs.length > 0 && !opts.force) {
    const summary = corruptConfigs.map((c) => `invalid ${c.basename} (${c.error})`).join('; ');
    throw new Error(
      `Refusing to overwrite ${summary}. Pass --force (e.g. \`leaf setup --force\`) to back up corrupted file(s) to *.corrupt.<timestamp>.bak and rebuild clean configuration.`,
    );
  }

  const previousSettings = readJsonObjectSafe(settingsPath).data;
  const wasOnboardingCompleted = previousSettings.onboardingCompleted === true;
  const previousCli = parseCanonicalCliDriverName(
    nonEmpty(previousSettings.rootRuntime) ?? nonEmpty(previousSettings['runtime.root']),
  );
  const previousPolicyDefault = new PolicyStore({
    policyFilePath: policyPath,
    env,
    warnStream: { write: () => true },
  }).getSnapshot().policy.defaultModel;
  const wasCliRuntimeConfirmed =
    wasOnboardingCompleted || isCliRuntimeConfirmedInPolicy(previousPolicyDefault, previousCli);
  const previouslyBoundCli = wasCliRuntimeConfirmed && !cliDispatchBlockReason(previousSettings, previousCli)
    ? previousCli : null;
  let effectiveRuntime: Exclude<SetupRuntimeChoice, 'auto'> | null = null;
  let autoCodingCliIds: string[] = [];
  let round1AuthenticatedCliIds: ReadonlySet<CodingCliDiscovery['id']> = new Set();
  let detectedLocalModelBaseUrl: string | undefined;
  let detectedLocalModel: string | undefined;
  let detectedLocalModelProvider: LocalModelId | undefined;
  let autoDetectedApiProvider: SetupApiProvider | undefined;

  const formatOpenAiCompatBaseUrl = (baseUrl: string): string => {
    const trimmed = baseUrl.replace(/\/+$/, '');
    return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
  };

  if (runtimeChoice !== 'auto') {
    effectiveRuntime = runtimeChoice;
  } else if (opts.apiKeyFromStdin || opts.apiKeyEnv || normalizedBaseUrl || opts.provider || opts.apiMode) {
    effectiveRuntime = 'api';
  } else {
    // Passive read-only CLI & local model discovery (never reads third-party OAuth tokens)
    const scannedClis = await scanSetupClis(opts, effectiveHomeDir, explicitDataDir ? dataDir : undefined);
    const foundSupported = scannedClis.filter((c) => c.found);
    const authenticatedClis = foundSupported.filter((c) => c.authStatus === 'authenticated');
    const unconfirmed = foundSupported.filter((c) => c.authStatus === 'unknown');
    round1AuthenticatedCliIds = new Set(authenticatedClis.map((c) => c.id));
    // A timeout neither authorizes a new CLI nor revokes one the user already selected.
    const previousImports = previousSettings['desktop.imports'];
    const hasSelection = previousImports && typeof previousImports === 'object' && Object.hasOwn(previousImports, 'codingCliIds');
    const retained = unconfirmed.filter((c) =>
      c.id === previouslyBoundCli || (hasSelection && !cliDispatchBlockReason(previousSettings, c.id)),
    );
    if (authenticatedClis[0]) {
      effectiveRuntime = authenticatedClis[0].id;
      autoCodingCliIds = collectAutoAuthorizedCliIds(scannedClis, previousSettings, previouslyBoundCli);
    } else {
      const localModelTimeoutMs =
        opts.timeoutMs !== undefined
          ? Math.max(50, Math.min(opts.timeoutMs, MAX_PROBE_TIMEOUT_MS))
          : 350;
      const scannedLocalModels = await scanLocalModels({
        env,
        platform,
        skipLocalModels: Boolean(opts.skipLocalModels),
        localModelTimeoutMs,
        fetchFn: opts.fetchFn,
        now: opts.now,
      });
      const readyLocal = localModels
        .map((descriptor) =>
          scannedLocalModels.find((m) => m.provider === descriptor.id && m.reachable && m.models.length > 0),
        )
        .find((m): m is LocalModelEndpointDiscovery => m !== undefined);
      const existingCreds = inspectProviderCredentials(providerKeysPath, env, platform);
      // Local models share the custom provider. Even an unset apiKeyEnv reserves it.
      const custom = existingCreds.providers.find((p) => p.provider === 'custom');
      if (readyLocal && !custom) {
        effectiveRuntime = 'api';
        detectedLocalModelProvider = readyLocal.provider;
        detectedLocalModelBaseUrl = formatOpenAiCompatBaseUrl(readyLocal.baseUrl);
        detectedLocalModel = readyLocal.models[0];
      } else {
        for (const lm of scannedLocalModels) {
          if (lm.reachable && lm.models.length === 0) {
            warnings.push(
              lm.provider === 'ollama'
                ? 'Ollama server is running but has 0 models pulled; run `ollama pull llama3.2` to use it'
                : 'LM Studio server is running but has 0 models loaded; load a model in LM Studio to use it',
            );
          }
        }
        if (readyLocal && custom && !custom.configured) {
          warnings.push('Kept the existing custom API. Restore its credentials or explicitly select a new --base-url.');
        }
        const firstConfigured = pickPreferredApiProvider(
          existingCreds.providers.filter((p) => p.configured),
          env,
          existingCreds.fileData,
        );
        if (firstConfigured) {
          effectiveRuntime = 'api';
          autoDetectedApiProvider = firstConfigured.provider;
        } else if (foundSupported[0]) {
          const bound = retained.find((c) => c.id === previouslyBoundCli);
          const fallback = bound ?? retained[0] ?? unconfirmed[0] ?? foundSupported[0];
          effectiveRuntime = fallback.id;
          autoCodingCliIds = collectAutoAuthorizedCliIds(scannedClis, previousSettings, previouslyBoundCli);
        }
      }
    }
  }

  if (!effectiveRuntime) {
    const doctor = await inspectReadiness(doctorOpts);
    const guidance = setupRecoveryGuidance(doctor, {
      runtimeChoice,
      effectiveRuntime: null,
      provider: null,
      env,
      platform,
    });
    return {
      schemaVersion: 1,
      ok: false,
      configured: false,
      selectedRuntime: null,
      rootRuntime: null,
      projectRuntime: null,
      provider: null,
      model: null,
      baseUrl: null,
      workspace,
      filesWritten,
      warnings: [
        ...warnings,
        'No runtime could be configured automatically. Install/login to a CLI or configure an API key / web wizard.',
      ],
      ...(guidance ?? {}),
      doctor,
    };
  }

  if (workspace === null && !nonEmpty(previousSettings.workspaceDir)) {
    workspace = detectImplicitSetupProjectWorkspaceDir({
      env,
      platform,
      effectiveHomeDir,
      dataDir,
      settingsPath,
      policyPath,
      providerKeysPath,
    });
  }

  assertSafeParentDirForWriteSync(dataDir);
  const providerKeysCorrupt = corruptConfigs.some((c) => c.filePath === providerKeysPath);
  const settingsCorrupt = corruptConfigs.some((c) => c.filePath === settingsPath);
  const policyCorrupt = corruptConfigs.some((c) => c.filePath === policyPath);
  let backedUpPolicy = false;
  let backupsCommitted = false;
  const commitCorruptConfigBackupsOnce = (): void => {
    if (backupsCommitted || corruptConfigs.length === 0) return;
    backupsCommitted = true;
    const ts = (opts.now ?? Date.now)();
    for (const item of corruptConfigs) {
      assertRegularOrMissingConfigTargetSync(item.filePath);
      if (!fs.existsSync(item.filePath)) continue;
      let backupPath = `${item.filePath}.corrupt.${ts}.bak`;
      let suffix = 1;
      while (fs.existsSync(backupPath)) {
        backupPath = `${item.filePath}.corrupt.${ts}.${suffix}.bak`;
        suffix += 1;
      }
      fs.renameSync(item.filePath, backupPath);
      if (platform !== 'win32') {
        try {
          fs.chmodSync(backupPath, 0o600);
        } catch {
          // best-effort permission tightening on backup
        }
      }
      if (item.filePath === policyPath) {
        backedUpPolicy = true;
      }
      warnings.push(`Backed up corrupted ${item.filePath} to ${backupPath}`);
    }
  };
  let policyStore = new PolicyStore({ policyFilePath: policyPath, env, warnStream: { write: () => true } });
  const prevPolicy = policyStore.getSnapshot().policy;

  let rootRuntime: string;
  let projectRuntime: string;
  let providerLabel: string;
  let persistedModel: string | null = null;
  let nodeModel = nonEmpty(opts.model);
  let defaultWorkerModel: string | null = null;
  let persistedBaseUrl: string | null = null;
  let keyFingerprint: string | undefined;
  let apiKeyEnvWritten: string | undefined;
  let stagedProviderKeyUpsert: Parameters<typeof upsertSetupProviderKeyFile>[1] | undefined;
  let stagedDefaultProviderSync: SetupApiProvider | undefined;
  let initialSettingsPatch: Record<string, unknown>;
  let stagedSettings: Record<string, unknown>;
  let stagingDir: string | undefined;
  const ensureStagingDir = (): string => {
    if (!stagingDir) {
      stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-stage-'));
      if (platform !== 'win32') {
        try {
          fs.chmodSync(stagingDir, 0o700);
        } catch {
          // best-effort private temp dir permissions
        }
      }
    }
    return stagingDir;
  };
  let stagedKeysPath: string | undefined;

  try {
    if (effectiveRuntime === 'api') {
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
          (primaryFileHasCreds &&
            (existingCreds.defaultProvider !== provider || rawModel !== undefined)),
      );
      const needsDefaultProviderSyncOnly =
        !needsKeyFileWrite &&
        existingCreds.fileExists &&
        Boolean(existingForProvider) &&
        (existingCreds.defaultProvider !== provider ||
          existingCreds.fileData.kinds.some((k) => k !== provider));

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
        stagedKeysPath = path.join(ensureStagingDir(), 'provider-keys.json');
        if (!providerKeysCorrupt && fs.existsSync(providerKeysPath)) {
          fs.copyFileSync(providerKeysPath, stagedKeysPath);
          if (platform !== 'win32') {
            try {
              fs.chmodSync(stagedKeysPath, 0o600);
            } catch {
              // best-effort staging file permissions
            }
          }
        }
        upsertSetupProviderKeyFile(stagedKeysPath, stagedProviderKeyUpsert);
      } else if (needsDefaultProviderSyncOnly) {
        stagedDefaultProviderSync = provider;
        stagedKeysPath = path.join(ensureStagingDir(), 'provider-keys.json');
        if (!providerKeysCorrupt && fs.existsSync(providerKeysPath)) {
          fs.copyFileSync(providerKeysPath, stagedKeysPath);
          if (platform !== 'win32') {
            try {
              fs.chmodSync(stagedKeysPath, 0o600);
            } catch {
              // best-effort staging file permissions
            }
          }
        }
        setSetupDefaultProviderInKeyFile(stagedKeysPath, provider);
      } else if (providerKeysCorrupt) {
        stagedKeysPath = path.join(ensureStagingDir(), 'provider-keys.json');
      }

      if (effectiveApiKey) keyFingerprint = maskApiKey(effectiveApiKey);
      else if (effectiveApiKeyEnv && nonEmpty(env[effectiveApiKeyEnv])) keyFingerprint = maskApiKey(env[effectiveApiKeyEnv]!);
      else if (canReuseExistingCreds && primaryExistingCred.apiKey && existingForProvider?.source === 'provider-keys.json') {
        keyFingerprint = maskApiKey(primaryExistingCred.apiKey);
      } else if (canReuseExistingCreds && existingForProvider?.keyFingerprint) keyFingerprint = existingForProvider.keyFingerprint;
      if (effectiveApiKeyEnv) apiKeyEnvWritten = effectiveApiKeyEnv;

      const effectiveTargetBaseUrl = finalBaseUrl ?? (sameOriginForTarget ? existingOriginBaseUrl : undefined);
      const officialDefault = defaultModelForApiProviderKind(provider, effectiveTargetBaseUrl);
      // A key-only setup must not replace a model pinned in policy for the same official provider.
      const previousTarget = parseApiTargetSpec(prevPolicy.defaultModel);
      const existingSavedModel = nonEmpty(rawExistingBlock?.model) ?? existingFileEntry?.model;
      const effectiveModel = rawModel
        ?? (sameOriginForTarget ? existingSavedModel : undefined)
        ?? (officialDefault && sameOriginForTarget && previousTarget?.provider === provider ? previousTarget.model : undefined)
        ?? officialDefault;
      nodeModel = effectiveModel;
      if (provider === 'custom' && !effectiveTargetBaseUrl) {
        warnings.push(
          'Custom API provider "custom" requires an explicit --base-url <url>; re-run with --base-url <url> and --api-key-stdin (or --api-key-env <ENV_VAR>) before starting Leaf',
        );
      }
      if (!effectiveModel) {
        warnings.push(
          `Custom API provider "${provider}" requires an explicit --model <model-id>; re-run with --model <id> before starting Leaf`,
        );
      }
      if (!probePiAiAvailable(env)) {
        warnings.push(
          'Optional package @earendil-works/pi-ai is not installed; run `npm install @earendil-works/pi-ai` (or set LEAF_PI_AI_PATH) before starting Leaf',
        );
      }

      persistedModel = effectiveModel ? formatApiWorkerModel(provider, effectiveModel) : null;
      defaultWorkerModel = persistedModel ?? formatApiWorkerModel(provider);
      persistedBaseUrl = finalBaseUrl ?? (canReuseExistingCreds ? existingForProvider?.baseUrl ?? null : null);
      rootRuntime = 'api';
      projectRuntime = 'api';
      providerLabel = provider;

      initialSettingsPatch = {
        ...(wasOnboardingCompleted ? {} : { onboardingCompleted: false }),
        rootRuntime,
        projectRuntime,
        providerKind: provider,
        activeProviderKind: provider,
        providerBaseUrl: persistedBaseUrl ?? undefined,
        'model.root': effectiveModel,
        defaultModel: effectiveModel,
        ...(workspace ? { workspaceDir: workspace } : {}),
      };
      stagedSettings = applySettingsPatchInMemory(settingsCorrupt ? {} : previousSettings, initialSettingsPatch);
    } else {
      const cliMeta = SUPPORTED_CLI_META.find((m) => m.id === effectiveRuntime)!;
      const primaryCliCatalogId = shortIdToCliCatalogId(cliMeta.id);
      const codingCliIds = runtimeChoice === 'auto' ? autoCodingCliIds : [primaryCliCatalogId];
      rootRuntime = canonicalCliToRuntimeMode(cliMeta.id);
      projectRuntime = rootRuntime;
      providerLabel = 'local_cli';
      const rawModel = nonEmpty(opts.model);
      persistedModel = formatCliPolicyModel(rootRuntime, rawModel);
      defaultWorkerModel =
        rawModel && rawModel.toLowerCase() !== 'default'
          ? (parseCliPrefixFromModel(rawModel) ? rawModel : `${cliMeta.id}/${rawModel}`)
          : cliMeta.id;

      if (providerKeysCorrupt) {
        stagedKeysPath = path.join(ensureStagingDir(), 'provider-keys.json');
      }
      const baseSettings = settingsCorrupt ? {} : previousSettings;
      initialSettingsPatch = {
        ...(wasOnboardingCompleted ? {} : { onboardingCompleted: false }),
        rootRuntime,
        projectRuntime,
        providerKind: 'local_cli',
        activeProviderKind: 'local_cli',
        providerBaseUrl: undefined,
        'model.root': rawModel ?? undefined,
        defaultModel: undefined,
        'desktop.imports': buildDesktopImports(
          baseSettings,
          codingCliIds,
          primaryCliCatalogId,
        ),
        ...(workspace ? { workspaceDir: workspace } : {}),
      };
      stagedSettings = applySettingsPatchInMemory(baseSettings, initialSettingsPatch);
    }

    // Persist schema-valid runtime policy (`defaultModel` + `workFileRoots`) to policy.json
    const policyPatch: Record<string, unknown> = {};
    const unsetPaths: string[] = [];
    if (persistedModel) {
      policyPatch.defaultModel = persistedModel;
    } else if (prevPolicy.defaultModel) {
      // Switching to `--runtime api` (or another API provider) without `--model`:
      // clear stale defaultModel if it belongs to a CLI runtime or a different API provider.
      const prevModelLower = prevPolicy.defaultModel.trim().toLowerCase();
      const expectedPrefix = `api:${providerLabel.toLowerCase()}/`;
      if (!prevModelLower.startsWith(expectedPrefix)) {
        unsetPaths.push('defaultModel');
      }
    }
    if (workspace) {
      const currentRoots = prevPolicy.workFileRoots ?? [];
      policyPatch.workFileRoots = [...new Set([...currentRoots, workspace])];
    }
    const proposedDefault = persistedModel ?? (unsetPaths.includes('defaultModel') ? null : undefined);
    const syncTimeoutMs = Math.max(50, Math.min(opts.timeoutMs ?? GATEWAY_HEALTH_TIMEOUT_MS, GATEWAY_HEALTH_TIMEOUT_MS));
    const localRuntime = await inspectLocalRuntime({
      dataDir, hasExplicitDataDir: explicitDataDir, env, timeoutMs: syncTimeoutMs,
    });
    const syncAutoDesktopImports = (scannedInReadiness: readonly LeafDoctorCliInfo[]): void => {
      if (runtimeChoice !== 'auto' || effectiveRuntime === 'api') return;
      const cliMeta = SUPPORTED_CLI_META.find((m) => m.id === effectiveRuntime);
      if (!cliMeta) return;
      const reconciledCodingCliIds = collectAutoAuthorizedCliIds(
        scannedInReadiness,
        previousSettings,
        previouslyBoundCli,
        round1AuthenticatedCliIds,
      );
      const primaryCliCatalogId = shortIdToCliCatalogId(cliMeta.id);
      const nextImports = buildDesktopImports(stagedSettings, reconciledCodingCliIds, primaryCliCatalogId);
      const currentImports =
        stagedSettings['desktop.imports'] &&
        typeof stagedSettings['desktop.imports'] === 'object' &&
        !Array.isArray(stagedSettings['desktop.imports'])
          ? (stagedSettings['desktop.imports'] as Record<string, unknown>)
          : {};
      const currentIds = Array.isArray(currentImports.codingCliIds) ? currentImports.codingCliIds : [];
      const sameIds =
        currentIds.length === reconciledCodingCliIds.length &&
        currentIds.every((id, idx) => id === reconciledCodingCliIds[idx]);
      const samePrimary = currentImports.primaryCodingCliId === nextImports.primaryCodingCliId;
      if (!sameIds || !samePrimary) {
        initialSettingsPatch = { ...initialSettingsPatch, 'desktop.imports': nextImports };
        stagedSettings = applySettingsPatchInMemory(stagedSettings, { 'desktop.imports': nextImports });
      }
    };
    const stagedPolicyReadPath = policyCorrupt ? path.join(ensureStagingDir(), 'policy.json') : undefined;
    const readinessProbeCache: ReadinessProbeCache = {};
    let doctor = await inspectReadiness(
      doctorOpts,
      proposedDefault,
      localRuntime,
      previouslyBoundCli,
      syncAutoDesktopImports,
      {
        getSettingsData: () => stagedSettings,
        ...(stagedKeysPath ? { providerKeysReadPath: stagedKeysPath } : {}),
        ...(stagedPolicyReadPath ? { policyReadPath: stagedPolicyReadPath } : {}),
      },
      readinessProbeCache,
    );
    if (effectiveRuntime !== 'api') {
      const cliMeta = SUPPORTED_CLI_META.find((m) => m.id === effectiveRuntime);
      const finalCli = cliMeta ? doctor.runtimes.clis.find((c) => c.id === cliMeta.id) : undefined;
      if (cliMeta) {
        if (!finalCli?.found) {
          warnings.push(
            `Selected ${cliMeta.id} CLI was not found on PATH; install ${cliMeta.name} before starting Leaf`,
          );
        } else if (finalCli.authStatus === 'unknown') {
          if (isCliProbeCrashNote(finalCli.detectionNote)) {
            warnings.push(`${cliMeta.id}: ${finalCli.detectionNote!.trim()}`);
          } else {
            warnings.push(`${cliMeta.id} CLI login unconfirmed (offline, timed out or probe unavailable). ${AUTH_RETRY_HINT}`);
          }
        } else if (finalCli.authStatus === 'unauthenticated') {
          warnings.push(
            runtimeChoice === 'auto'
              ? `Detected ${cliMeta.id} CLI without valid local credentials (not logged in); run \`${cliMeta.loginHint}\` then re-run \`leaf setup --runtime auto\``
              : `Detected ${cliMeta.id} CLI without valid local credentials (not logged in); run \`${cliMeta.loginHint}\` before starting Leaf`,
          );
        }
      }
    }

    // Do not persist half-baked settings.json / provider-keys.json without policy.json when readiness fails.
    if (!doctor.ready) {
      const guidance = setupRecoveryGuidance(doctor, {
        runtimeChoice,
        effectiveRuntime,
        provider: effectiveRuntime === 'api' ? providerLabel : null,
        apiKeyEnv: opts.apiKeyEnv ?? apiKeyEnvWritten,
        env,
        platform,
      });
      const reportedDoctor: LeafDoctorReport =
        filesWritten.length === 0
          ? reconcileRolledBackDoctorReport(doctor, {
              settingsPath,
              policyPath,
              providerKeysPath,
              dataDir,
              effectiveHomeDir,
              cwd: opts.cwd,
              env,
              platform,
              readDeviceId: opts.readDeviceId,
              hadStagedKeys: Boolean(stagedKeysPath),
              stagedRootRuntime: rootRuntime,
            })
          : doctor;
      return {
        schemaVersion: 1,
        ok: false,
        configured: false,
        selectedRuntime: effectiveRuntime,
        rootRuntime: null,
        projectRuntime: null,
        provider: effectiveRuntime === 'api' ? providerLabel : null,
        model: null,
        baseUrl: persistedBaseUrl ? redactSecrets(persistedBaseUrl) : null,
        ...(keyFingerprint ? { keyFingerprint } : {}),
        ...(apiKeyEnvWritten ? { apiKeyEnv: apiKeyEnvWritten } : {}),
        workspace,
        filesWritten,
        warnings,
        ...(guidance ?? {}),
        doctor: reportedDoctor,
      };
    }

    // Commit phase: readiness succeeded — persist provider-keys.json, policy.json, settings.json, and node-setup-policy.json together.
    assertSafeParentDirForWriteSync(dataDir);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    assertSafeParentDirForWriteSync(dataDir);
    commitCorruptConfigBackupsOnce();
    if (backedUpPolicy) {
      policyStore = new PolicyStore({ policyFilePath: policyPath, env, warnStream: { write: () => true } });
    }
    if (stagedProviderKeyUpsert) {
      upsertSetupProviderKeyFile(providerKeysPath, stagedProviderKeyUpsert);
      filesWritten.push(providerKeysPath);
    } else if (stagedDefaultProviderSync) {
      if (setSetupDefaultProviderInKeyFile(providerKeysPath, stagedDefaultProviderSync)) {
        filesWritten.push(providerKeysPath);
      }
    }

    // Earlier setup versions saved the worker even when its CLI was missing or logged out.
    const workerModel = prevPolicy.roleModels?.worker?.model?.trim();
    const workerCli = parseCliPrefixFromModel(resolveDelegateModelFromRolePolicy(workerModel, 'auto'))?.cli;
    const detected = doctor.runtimes.clis.find((cli) => cli.id === workerCli);
    const repairWorker = opts.runtime !== undefined && detected && (!detected.found || detected.authStatus === 'unauthenticated');
    if (defaultWorkerModel && (repairWorker || isDefaultWorkerModel(workerModel, previousSettings, prevPolicy.defaultModel))) {
      policyPatch.roleModels = { worker: { model: defaultWorkerModel } };
    }
    // Use the same first-run default as Console. Recheck after the readiness probes
    // so a concurrent settings change wins over an automatic recommendation.
    const snapshot = policyStore.getSnapshot({ force: true });
    const maxConcurrent = initialMaxConcurrent(
      { rootRuntime, providerBaseUrl: persistedBaseUrl }, previousSettings, snapshot.policy.runnerMaxConcurrency,
    );
    if (maxConcurrent !== undefined) policyPatch.runnerMaxConcurrency = maxConcurrent;
    if (backedUpPolicy || !fs.existsSync(policyPath) || Object.keys(policyPatch).length > 0 || unsetPaths.length > 0) {
      try {
        policyStore.update(policyPatch, {
          actorId: 'leaf-setup', expectedRevision: snapshot.revision,
          ...(unsetPaths.length > 0 ? { unsetPaths } : {}),
        });
        filesWritten.push(policyPath);
      } catch (err: unknown) {
        warnings.push(`Skipped policy.json update: ${redactSecrets(errorMessage(err))}`);
      }
    }

    const hasBoundWorkspace = Boolean(workspace ?? nonEmpty(previousSettings.workspaceDir));
    const markOnboardingDone = hasBoundWorkspace || wasOnboardingCompleted;
    const finalSettingsPatch: Record<string, unknown> = {
      ...initialSettingsPatch,
      ...(markOnboardingDone ? { onboardingCompleted: true } : {}),
      ...(maxConcurrent !== undefined && filesWritten.includes(policyPath) ? { maxConcurrent } : {}),
    };
    writeSettingsPatchAtomic(settingsPath, finalSettingsPatch);
    filesWritten.push(settingsPath);

    // Keep `node-setup-policy.json` in sync for runtimes supported by `@leaf/node` so `leaf node doctor`
    // and `leaf node setup` reflect top-level `leaf setup` selections instead of reporting NO_RUNTIME_SELECTED.
    const syncedNodeRuntime = resolveNodeRuntimeFromLeafSetup({
      effectiveRuntime,
      model: nodeModel ?? null,
      detectedLocalModelProvider,
      detectedLocalModel,
      baseUrl: persistedBaseUrl,
    });
    if (syncedNodeRuntime) {
      try {
        const synced = syncNodeSetupPolicyFromLeafSetup({
          dataDir,
          explicitDataDir,
          runtimeId: syncedNodeRuntime.runtimeId,
          model: syncedNodeRuntime.model,
          selectionOrigin: runtimeChoice === 'auto' ? 'confirmed_plan' : 'explicit_user',
          env,
          platform,
          ...(normalizedHomeDir !== undefined ? { homeDir: normalizedHomeDir } : {}),
          now: opts.now ?? Date.now,
        });
        if (synced.changed) {
          filesWritten.push(synced.configPath);
        }
      } catch (err: unknown) {
        warnings.push(
          `Skipped node-setup-policy.json update: ${redactSecrets(errorMessage(err))}`,
        );
      }
    }

    // Re-evaluate readiness against the committed data directory and written config files
    // so `leaf setup` reports the actual post-write state (never stale "not created yet" lines).
    doctor = await inspectReadiness(
      doctorOpts,
      undefined,
      localRuntime,
      previouslyBoundCli,
      undefined,
      undefined,
      readinessProbeCache,
    );
    if (!markOnboardingDone) {
      warnings.push(
        'No workspace directory configured yet. Open the Web Console on `leaf up` to pick your project directory, or pass `--workspace <dir>` for fully non-interactive setup.',
      );
    }

    let liveSync: LeafSetupResult['liveSync'];
    const gateway = validateHttpUrlFlag(doctor.gateway.url, '--gateway-url');
    const localGateway = gateway.ok && gateway.isLoopback && (doctor.gateway.running || doctor.gateway.authRequired);
    if (localRuntime.kernelReachable || localRuntime.pidAlive || localGateway) {
      // Only mutate the Kernel associated with this data directory. A health URL is never a write target.
      const policySaved = filesWritten.includes(policyPath) ||
        (Object.keys(policyPatch).length === 0 && unsetPaths.length === 0);
      const applied = localRuntime.kernelReachable && doctor.ready && policySaved && await syncRunningRoots({
        socketPath: localRuntime.socketPath,
        timeoutMs: syncTimeoutMs,
        callerActorId: env.LEAF_ACTOR_ID?.trim() || undefined,
        authToken: env.LEAF_KERNEL_AUTH_TOKEN?.trim() || null,
        settings: readJsonObjectSafe(settingsPath).data,
        rootRuntime,
        model: persistedModel,
        workspace,
      });
      // Actor read-back cannot confirm that a running provider loaded new API credentials.
      liveSync = applied && rootRuntime !== 'api' ? 'applied' : 'restart-required';
      if (liveSync === 'restart-required') {
        warnings.push('Settings saved to disk. Check any root runtime override and restart `leaf up` or Leaf Desktop for all changes to take effect.');
      }
    }

    return {
      schemaVersion: 1,
      ...(liveSync ? { liveSync } : {}),
      ok: true,
      configured: true,
      selectedRuntime: effectiveRuntime,
      rootRuntime,
      projectRuntime,
      provider: providerLabel,
      model: persistedModel,
      baseUrl: persistedBaseUrl ? redactSecrets(persistedBaseUrl) : null,
      ...(keyFingerprint ? { keyFingerprint } : {}),
      ...(apiKeyEnvWritten ? { apiKeyEnv: apiKeyEnvWritten } : {}),
      workspace,
      filesWritten,
      warnings,
      doctor,
    };
  } finally {
    if (stagingDir) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // best-effort staging cleanup
      }
    }
  }
}
