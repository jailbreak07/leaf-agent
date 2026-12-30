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

import type { ParsedProviderKeysFile, RealApiProviderKind } from '../../../runner/src/index.ts';
import type { FetchLike } from '../../../node/src/index.ts';
import {
  NODE_SETUP_POLICY_FILENAME, loadNodeSetupPolicy,
  type LocalModelEndpointDiscovery,
} from '../../../node/src/index.ts';
import {
  storageProviderEnvSpecs, localModelById, localModelByPlaceholder, localModelByPort, localModels,
} from '../../../platform/src/provider-descriptors.ts';
import {
  isLocalModelPlaceholderKey, type LocalModelDescriptor, type LocalModelId,
} from '../../../platform/src/provider-descriptors.ts';

export function checkFeishuEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): LeafDoctorCheck | undefined {
  const read = (key: string) => nonEmpty(readEnvVar(env, key, platform));
  const appId = read('LEAF_FEISHU_APP_ID') ?? read('LARKSUITE_CLI_APP_ID');
  const appSecret = read('LEAF_FEISHU_APP_SECRET') ?? read('LARKSUITE_CLI_APP_SECRET');
  const webhookAuth = read('LEAF_FEISHU_VERIFICATION_TOKEN') ?? read('LEAF_FEISHU_ENCRYPT_KEY');
  const owner = read('LEAF_FEISHU_OWNER_OPEN_ID') ?? read('LEAF_FEISHU_OWNER_USER_ID');
  const chatId = read('LEAF_FEISHU_DEFAULT_CHAT_ID') ?? read('LEAF_FEISHU_CHAT_ID');
  const inboundMode = read('LEAF_FEISHU_INBOUND_MODE')?.toLowerCase();
  // An independent alert webhook does not require a chat bot.
  if (!appId && !appSecret && !webhookAuth && !owner && !chatId && !inboundMode) return;

  const mode = inboundMode === 'websocket' ? 'ws' : inboundMode ?? 'webhook';
  const fixes: string[] = [];
  if (!appId) fixes.push('填写 LEAF_FEISHU_APP_ID');
  if (!appSecret) fixes.push('填写 LEAF_FEISHU_APP_SECRET');
  if (!owner && mode !== 'ws') {
    fixes.push('填写 LEAF_FEISHU_OWNER_OPEN_ID 或 LEAF_FEISHU_OWNER_USER_ID，否则无法识别消息发送者');
  }
  if (mode !== 'webhook' && mode !== 'poll' && mode !== 'both' && mode !== 'ws') {
    fixes.push('将 LEAF_FEISHU_INBOUND_MODE 设为 webhook、poll、both 或 ws（websocket）');
  }
  if ((mode === 'poll' || mode === 'both') && !/^oc_\S+$/.test(chatId ?? '')) {
    fixes.push('轮询需要 oc_* 会话 ID，请设置 LEAF_FEISHU_DEFAULT_CHAT_ID 或 LEAF_FEISHU_CHAT_ID');
  }
  if ((mode === 'webhook' || mode === 'both') && !webhookAuth) {
    fixes.push('接收回调需要 LEAF_FEISHU_VERIFICATION_TOKEN 或 LEAF_FEISHU_ENCRYPT_KEY。免公网接入可改用 LEAF_FEISHU_INBOUND_MODE=ws');
  }

  const check = { id: 'feishu', label: '飞书通道' };
  if (fixes.length) {
    return { ...check, status: 'warn', detail: '飞书收发配置有误', fix: fixes.join('。') };
  }
  const pairing = mode === 'ws' && !owner ? '。首次绑定请私聊机器人，按提示使用本机配对码' : '';
  return { ...check, status: 'ok', detail: `${mode} 模式所需环境变量已填写，未验证网络连接或权限${pairing}` };
}

// --- Endpoint identification (pure descriptor classification; zero network probing) ---

export interface ConfiguredLocalModelBinding {
  readonly provider: LocalModelId;
  readonly baseUrl: string;
}

export interface LoopbackApiProbeTarget {
  readonly provider: RealApiProviderKind;
  readonly baseUrl: string;
}

export function placeholderKeyForLocalModel(provider?: LocalModelId): string {
  const descriptor = localModelById(provider) ?? DEFAULT_LOOPBACK_PLACEHOLDER_MODEL;
  return descriptor.aliasesByInput.placeholder[0] ?? DEFAULT_LOOPBACK_PLACEHOLDER_MODEL.aliasesByInput.placeholder[0]!;
}

export function localModelLabel(provider: LocalModelId): string {
  return localModelById(provider)?.label ?? provider;
}

// Auto setup stores a local server as a custom /v1 API with a placeholder key.
// Identify the saved origin so probing targets that exact port even when the discovery environment changed.
export function identifyConfiguredLocalModelEndpoint(
  fileData: ParsedProviderKeysFile,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
  explicitDataDir?: string,
): ConfiguredLocalModelBinding | undefined {
  const custom = readProviderEnvForKind('custom', env, fileData);
  if (!custom.hasCreds || !custom.baseUrl) return;
  const url = URL.parse(custom.baseUrl);
  const baseUrl = parseStrictLoopbackBaseUrl(custom.baseUrl);
  if (!url || !baseUrl || !/^\/(v1\/?)?$/.test(url.pathname)) return;

  // Non-default placeholder keys (e.g. `lm-studio`) uniquely identify their local model server even on custom ports.
  const byPlaceholder = localModelByPlaceholder(custom.apiKey);
  if (byPlaceholder && byPlaceholder.id !== DEFAULT_LOOPBACK_PLACEHOLDER_MODEL.id) {
    return { provider: byPlaceholder.id, baseUrl };
  }

  // Explicit loopback APIs targeting configured host env vars or default ports (even with a dummy --api-key-stdin)
  // must still probe reachability; unrelated loopback ports stay out of local-model classification.
  for (const descriptor of localModels) {
    if (baseUrl === parseStrictLoopbackBaseUrl(readEnvVar(env, descriptor.hostEnv, platform))) {
      return { provider: descriptor.id, baseUrl };
    }
  }
  const byDefaultPort = localModelByPort(url.port);
  if (byDefaultPort) return { provider: byDefaultPort.id, baseUrl };

  // A custom port can outlive its discovery host env var. Only infer a local model server there when
  // the node setup policy corroborates the saved automatic selection.
  if (
    !isLocalModelPlaceholderKey(custom.apiKey) ||
    custom.apiMode !== 'chat' ||
    !custom.fileEntry?.model ||
    custom.baseUrl !== custom.fileEntry.baseUrl
  ) {
    return;
  }
  try {
    const policy = loadNodeSetupPolicy({
      env, platform, homeDir,
      ...(explicitDataDir ? { policyPath: path.join(explicitDataDir, NODE_SETUP_POLICY_FILENAME) } : {}),
    });
    const policyModel = localModelById(policy?.defaultRuntimeId);
    if (
      policyModel &&
      policyModel.aliasesByInput.placeholder.some((alias) => alias === custom.apiKey) &&
      policy?.defaultModel === custom.fileEntry.model
    ) {
      return { provider: policyModel.id, baseUrl };
    }
  } catch {
    // An unreadable node policy cannot identify an arbitrary loopback API.
    return;
  }
}

export function resolveConfiguredApiBaseUrl(
  provider: RealApiProviderKind,
  explicitBaseUrl: string | undefined,
  fileData: ParsedProviderKeysFile,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const customSpec = storageProviderEnvSpecs.custom;
  return (
    explicitBaseUrl ??
    fileData.byKind.get(provider)?.baseUrl ??
    (provider === 'custom'
      ? nonEmpty(env[customSpec.baseUrlVar]) ??
        customSpec.fallbackBaseUrlVars?.map((name) => nonEmpty(env[name])).find(Boolean)
      : undefined)
  );
}

export function identifyLoopbackApiProbeTargets(
  configuredApiProviders: readonly LeafDoctorApiProviderInfo[],
  fileData: ParsedProviderKeysFile,
  env: NodeJS.ProcessEnv,
  boundLocal: LocalModelEndpointDiscovery | undefined,
): LoopbackApiProbeTarget[] {
  const targets: LoopbackApiProbeTarget[] = [];
  for (const p of configuredApiProviders) {
    if (p.provider === 'custom' && boundLocal) continue;
    const resolvedBaseUrl = resolveConfiguredApiBaseUrl(p.provider, p.baseUrl, fileData, env);
    if (!resolvedBaseUrl || !parseStrictLoopbackBaseUrl(resolvedBaseUrl)) continue;
    targets.push({ provider: p.provider, baseUrl: resolvedBaseUrl });
  }
  return targets;
}

// --- Endpoint probing (network I/O isolated from credential check & endpoint identification) ---

export async function probeConfiguredLocalModels(opts: {
  readonly binding?: ConfiguredLocalModelBinding;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly skipLocalModels: boolean;
  readonly timeoutMs: number;
  readonly fetchFn: FetchLike;
  readonly now: () => number;
}): Promise<LocalModelEndpointDiscovery[]> {
  return scanLocalModels({
    env: opts.env,
    platform: opts.platform,
    ollamaBaseUrl: opts.binding?.provider === 'ollama' ? opts.binding.baseUrl : undefined,
    lmStudioBaseUrl: opts.binding?.provider === 'lmstudio' ? opts.binding.baseUrl : undefined,
    skipLocalModels: opts.skipLocalModels,
    localModelTimeoutMs: opts.timeoutMs,
    fetchFn: opts.fetchFn,
    now: opts.now,
  });
}

export async function probeLoopbackApiEndpoint(
  baseUrl: string,
  timeoutMs: number,
  fetchFn: FetchLike,
): Promise<{ reachable: boolean; error?: string }> {
  const trimmed = baseUrl.replace(/\/+$/, '');
  let probeUrl = `${trimmed}/models`;
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      probeUrl = `${parsed.origin}/v1/models`;
    } else if (/\/models$/i.test(parsed.pathname)) {
      probeUrl = trimmed;
    }
  } catch {
    return { reachable: false, error: 'invalid URL' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    await fetchFn(probeUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    return { reachable: true };
  } catch (err: unknown) {
    if (controller.signal.aborted) {
      return { reachable: false, error: `timeout (${timeoutMs}ms)` };
    }
    const cause = err && typeof err === 'object' && 'cause' in err ? (err as { cause?: unknown }).cause : undefined;
    const code =
      (cause && typeof cause === 'object' && 'code' in cause && typeof (cause as { code?: unknown }).code === 'string'
        ? (cause as { code: string }).code
        : undefined) ??
      (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : undefined);
    return { reachable: false, error: code || 'connect failed' };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeConfiguredLoopbackApiEndpoints(
  targets: readonly LoopbackApiProbeTarget[],
  timeoutMs: number,
  fetchFn: FetchLike,
): Promise<Map<RealApiProviderKind, { detail: string; fix: string }>> {
  const failures = new Map<RealApiProviderKind, { detail: string; fix: string }>();
  await Promise.all(
    targets.map(async (target) => {
      const probed = await probeLoopbackApiEndpoint(target.baseUrl, timeoutMs, fetchFn);
      if (!probed.reachable) {
        const safeUrl = redactSecrets(target.baseUrl);
        failures.set(target.provider, {
          detail: `Configured local API endpoint at ${safeUrl} is unreachable${probed.error ? ` (${probed.error})` : ''}`,
          fix: `Start the local API server at ${safeUrl} and retry \`leaf doctor\``,
        });
      }
    }),
  );
  return failures;
}

export function localModelFix(lm: LocalModelEndpointDiscovery): string {
  if (lm.provider === 'lmstudio') return 'Load a model in LM Studio and enable its local server';
  return lm.reachable
    ? 'Pull a model in Ollama (e.g. `ollama pull llama3.2`)'
    : 'Start Ollama (`ollama serve`) and retry `leaf doctor`';
}

export function evaluateBoundLocalModelFailure(
  boundLocal: LocalModelEndpointDiscovery | undefined,
  customApiKey: string | undefined,
  customHasCreds: boolean,
): {
  readonly authGated: boolean;
  readonly failure?: { readonly detail: string; readonly fix: string };
} {
  const hasRealCustomKey = Boolean(customHasCreds && customApiKey && !isLocalModelPlaceholderKey(customApiKey));
  const authGated = Boolean(
    boundLocal &&
      !boundLocal.reachable &&
      hasRealCustomKey &&
      (boundLocal.error === 'HTTP 401' || boundLocal.error === 'HTTP 403'),
  );
  if (!boundLocal || authGated || (boundLocal.reachable && boundLocal.models.length > 0)) {
    return { authGated };
  }
  return {
    authGated,
    failure: {
      detail: `Configured ${localModelLabel(boundLocal.provider)} server at ${boundLocal.baseUrl} ${
        boundLocal.reachable
          ? 'has no chat models'
          : boundLocal.error && boundLocal.error !== 'unreachable'
            ? `is unreachable (${boundLocal.error})`
            : 'is unreachable'
      }`,
      fix: localModelFix(boundLocal),
    },
  };
}

// Setup can validate a proposed default (including an explicit removal) before committing policy.
