// Target selection shared by ctx delegate and the root's read-only world projection.
// Callers supply settings, actor state and provider information and enforce authorization.
import fs from 'node:fs';
import path from 'node:path';
import {
  defaultOfficialApiModel,
  extractApiModelFromDelegatePrefix,
  formatApiWorkerModel,
  inferHarnessCli,
  isCanonicalCliFamily,
  isDefaultWorkerModel,
  parseApiTargetSpec,
  parseCanonicalCliDriverName,
  resolveDelegateModelFromRolePolicy,
  type CanonicalApiProviderKind,
  type CanonicalCliFamily,
} from './turn-target.ts';
import type { LeafRuntimePolicy, PolicyRoleName, ResolvedActorRoleModelPolicy } from './policy-schema.ts';

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export interface ResolvedDelegateTarget {
  readonly transport: 'cli' | 'api';
  readonly effectiveCli: string;
  readonly actorModel: string;
  readonly cliLabel: string;
}

const CANONICAL_CLI_DETECT_ORDER: readonly CanonicalCliFamily[] = [
  'claude',
  'codex',
  'agy',
  'opencode',
  'devin',
  'kimi',
  'pi',
];

const CLI_AUTH_ENV_HINTS: Readonly<Record<CanonicalCliFamily, readonly string[]>> = {
  claude: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  agy: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  opencode: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'],
  devin: ['DEVIN_API_KEY'],
  kimi: ['KIMI_MODEL_API_KEY', 'KIMI_API_KEY'],
  pi: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
};

export function isSentinelMockModel(raw: string | null | undefined): boolean {
  const lower = nonEmpty(raw)?.toLowerCase();
  return Boolean(lower && (lower === 'mock' || lower.startsWith('mock/')));
}

function isLoopbackUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

const LEAF_API_PROVIDER_SUMMARY_ENV = 'LEAF_API_PROVIDER_SUMMARY';
const MAX_SUMMARY_MODEL_LEN = 256;

interface ConfiguredApiProviderEntry {
  model?: string;
  baseUrl?: string;
  hasCustomBaseUrl?: boolean;
}

interface ConfiguredApiInfo {
  readonly defaultProvider?: CanonicalApiProviderKind;
  readonly configured: Map<CanonicalApiProviderKind, ConfiguredApiProviderEntry>;
}

function normalizeCanonicalApiProvider(raw: unknown): CanonicalApiProviderKind | undefined {
  const trimmed = nonEmpty(raw);
  if (!trimmed) return undefined;
  return parseApiTargetSpec(trimmed)?.provider;
}

function sanitizeSummaryModel(raw: unknown): string | undefined {
  const trimmed = nonEmpty(raw);
  if (!trimmed || trimmed.length > MAX_SUMMARY_MODEL_LEN || /[\r\n\0]/.test(trimmed)) return undefined;
  return trimmed;
}

function parseConfiguredApiProviderSummary(raw: string | undefined): ConfiguredApiInfo | null {
  const trimmed = nonEmpty(raw);
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const defaultProvider = normalizeCanonicalApiProvider(obj.defaultProvider);
  const rawProviders =
    obj.providers && typeof obj.providers === 'object' && !Array.isArray(obj.providers)
      ? (obj.providers as Record<string, unknown>)
      : {};
  const configured = new Map<CanonicalApiProviderKind, ConfiguredApiProviderEntry>();
  for (const [rawKey, rawBlock] of Object.entries(rawProviders)) {
    const provider = normalizeCanonicalApiProvider(rawKey);
    if (!provider || !rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
    const block = rawBlock as Record<string, unknown>;
    const model = sanitizeSummaryModel(block.model);
    const hasCustomBaseUrl = block.customBaseUrl === true;
    configured.set(provider, {
      ...(model ? { model } : {}),
      ...(hasCustomBaseUrl ? { hasCustomBaseUrl: true } : {}),
    });
  }
  if (configured.size === 0 && !defaultProvider) return null;
  return { defaultProvider, configured };
}

export function inspectConfiguredApiProviders(keyDoc: Record<string, unknown>, env: NodeJS.ProcessEnv): ConfiguredApiInfo {
  const configured = new Map<CanonicalApiProviderKind, ConfiguredApiProviderEntry>();
  let defaultProvider = normalizeCanonicalApiProvider(keyDoc.defaultProvider);
  const rawProviders =
    keyDoc.providers && typeof keyDoc.providers === 'object' && !Array.isArray(keyDoc.providers)
      ? (keyDoc.providers as Record<string, unknown>)
      : {};

  for (const [rawKey, rawBlock] of Object.entries(rawProviders)) {
    const provider = normalizeCanonicalApiProvider(rawKey);
    if (!provider || !rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
    const block = rawBlock as Record<string, unknown>;
    const blockBaseUrl = nonEmpty(block.baseUrl);
    const blockModel = nonEmpty(block.model);
    const blockKey = nonEmpty(block.apiKey);
    const blockEnv = nonEmpty(block.apiKeyEnv);
    const slots = Array.isArray(block.slots)
      ? (block.slots.filter((s) => s && typeof s === 'object' && !Array.isArray(s)) as Record<string, unknown>[])
      : [];
    let hasCreds = Boolean(blockKey || (blockEnv && nonEmpty(env[blockEnv])) || isLoopbackUrl(blockBaseUrl));
    let slotBaseUrl: string | undefined;
    for (const slot of slots) {
      const sKey = nonEmpty(slot.apiKey);
      const sEnv = nonEmpty(slot.apiKeyEnv);
      const sBase = nonEmpty(slot.baseUrl);
      if (!slotBaseUrl && sBase) slotBaseUrl = sBase;
      if (sKey || (sEnv && nonEmpty(env[sEnv])) || isLoopbackUrl(sBase)) {
        hasCreds = true;
      }
    }
    if (hasCreds) {
      configured.set(provider, {
        ...(blockModel ? { model: blockModel } : {}),
        ...(blockBaseUrl ?? slotBaseUrl ? { baseUrl: blockBaseUrl ?? slotBaseUrl } : {}),
      });
    }
  }

  const envProviders: Array<{ kind: CanonicalApiProviderKind; hasEnv: boolean; baseUrl?: string }> = [
    { kind: 'openai', hasEnv: Boolean(nonEmpty(env.OPENAI_API_KEY) || nonEmpty(env.LEAF_OPENAI_KEYS)), baseUrl: nonEmpty(env.OPENAI_BASE_URL) },
    { kind: 'anthropic', hasEnv: Boolean(nonEmpty(env.ANTHROPIC_API_KEY) || nonEmpty(env.LEAF_ANTHROPIC_KEYS)), baseUrl: nonEmpty(env.ANTHROPIC_BASE_URL) },
    { kind: 'gemini', hasEnv: Boolean(nonEmpty(env.GEMINI_API_KEY) || nonEmpty(env.GOOGLE_API_KEY) || nonEmpty(env.LEAF_GEMINI_KEYS)) },
    {
      kind: 'custom',
      hasEnv: Boolean(
        nonEmpty(env.LEAF_CUSTOM_GATEWAY_API_KEY) ||
          nonEmpty(env.LEAF_CUSTOM_KEYS) ||
          isLoopbackUrl(nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL)),
      ),
      baseUrl: nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL),
    },
  ];
  for (const ep of envProviders) {
    if (ep.hasEnv && !configured.has(ep.kind)) {
      configured.set(ep.kind, { ...(ep.baseUrl ? { baseUrl: ep.baseUrl } : {}) });
    }
  }

  // Honor host-injected non-secret provider availability summary when credentials
  // (LEAF_PROVIDER_KEYS_FILE / LEAF_*_KEYS / provider-keys.json) were stripped or masked.
  const summary = parseConfiguredApiProviderSummary(env[LEAF_API_PROVIDER_SUMMARY_ENV]);
  if (summary) {
    if (!defaultProvider && summary.defaultProvider) {
      defaultProvider = summary.defaultProvider;
    }
    for (const [provider, entry] of summary.configured.entries()) {
      if (!configured.has(provider)) {
        configured.set(provider, { ...entry });
      }
    }
  }

  return { defaultProvider, configured };
}

export function detectInstalledCliOnPath(env: NodeJS.ProcessEnv): CanonicalCliFamily | null {
  const pathVal =
    process.platform === 'win32'
      ? (nonEmpty(env.Path) ?? nonEmpty(env.PATH))
      : nonEmpty(env.PATH);
  if (!pathVal) return null;
  const dirs = pathVal.split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  if (dirs.length === 0) return null;

  const isExecutableFile = (candidate: string): boolean => {
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) return false;
      if (process.platform === 'win32') return true;
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  const hasBinary = (bin: string): boolean => {
    const names =
      process.platform === 'win32'
        ? [`${bin}.exe`, `${bin}.cmd`, `${bin}.bat`, bin]
        : [bin];
    for (const dir of dirs) {
      for (const name of names) {
        if (isExecutableFile(path.join(dir, name))) return true;
      }
    }
    return false;
  };

  const found: CanonicalCliFamily[] = [];
  for (const cli of CANONICAL_CLI_DETECT_ORDER) {
    if (hasBinary(cli)) found.push(cli);
  }
  if (found.length === 0) return null;
  const withAuthEnv = found.find((cli) =>
    CLI_AUTH_ENV_HINTS[cli].some((envKey) => Boolean(nonEmpty(env[envKey]))),
  );
  return withAuthEnv ?? found[0]!;
}

function isBareModelCompatibleWithApiProvider(
  rawModel: string,
  provider: CanonicalApiProviderKind | undefined,
): boolean {
  const lower = rawModel.trim().toLowerCase();
  if (!lower) return false;
  if (lower === 'sonnet' || lower === 'opus' || lower === 'haiku' || /^(?:sonnet|opus|haiku)[-._\d]/.test(lower)) {
    return false;
  }
  if (!provider || provider === 'custom') return true;
  if (lower.startsWith('claude')) return provider === 'anthropic';
  if (lower.startsWith('gpt-') || lower.startsWith('gpt5') || lower.startsWith('codex') || /^o[1-9](?:$|[-._])/.test(lower)) {
    return provider === 'openai';
  }
  if (lower.startsWith('gemini')) return provider === 'gemini';
  return true;
}

function makeCliTarget(effectiveCli: string): ResolvedDelegateTarget {
  const cliLabel = effectiveCli.split('/')[0] || effectiveCli;
  return {
    transport: 'cli',
    effectiveCli,
    actorModel: `delegate:${effectiveCli}`,
    cliLabel,
  };
}

function makeApiTarget(actorModel: string): ResolvedDelegateTarget {
  return {
    transport: 'api',
    effectiveCli: actorModel,
    actorModel,
    cliLabel: 'api',
  };
}

function resolveConcreteApiModel(opts: {
  requestedProvider?: CanonicalApiProviderKind;
  roleModel?: string;
  defaultPolicyModel?: string;
  settings: Record<string, unknown>;
  apiInfo: ConfiguredApiInfo;
  actorModelFromDb: string | null;
}): string {
  const { requestedProvider, roleModel, defaultPolicyModel, settings, apiInfo, actorModelFromDb } = opts;
  const settingsProvider =
    normalizeCanonicalApiProvider(settings.activeProviderKind) ??
    normalizeCanonicalApiProvider(settings.providerKind);
  const settingsModel = nonEmpty(settings['model.root']) ?? nonEmpty(settings.defaultModel);
  const settingsBaseUrl = nonEmpty(settings.providerBaseUrl);
  // `model.root` belongs to the selected root runtime. A bare model copied from
  // a native CLI runtime (for example `gemini-4-carbon-high` under `agy-cli`)
  // is not an API model and must not be re-qualified as `api:<provider>/...`
  // when a caller explicitly asks for the API transport. API-qualified values
  // still pass through `pickModelFromSpec` below.
  const settingsRuntime =
    nonEmpty(settings.rootRuntime) ?? nonEmpty(settings['runtime.root']) ?? nonEmpty(settings.runtimeMode);
  const settingsCliRuntime = parseCanonicalCliDriverName(settingsRuntime);

  const pickModelFromSpec = (raw: string | null | undefined): string | undefined => {
    if (!raw || isSentinelMockModel(raw)) return undefined;
    const unwrapped = extractApiModelFromDelegatePrefix(raw) ?? raw;
    const spec = parseApiTargetSpec(unwrapped);
    if (!spec || !spec.model) return undefined;
    if (requestedProvider && spec.provider && spec.provider !== requestedProvider) return undefined;
    return spec.provider
      ? formatApiWorkerModel(spec.provider, spec.model)
      : requestedProvider
        ? formatApiWorkerModel(requestedProvider, spec.model)
        : spec.actorModel;
  };

  const fromRole = pickModelFromSpec(roleModel);
  if (fromRole) return fromRole;

  const fromPolicy = pickModelFromSpec(defaultPolicyModel);
  if (fromPolicy) return fromPolicy;

  const effectiveProvider =
    requestedProvider ??
    settingsProvider ??
    (apiInfo.defaultProvider && apiInfo.configured.has(apiInfo.defaultProvider)
      ? apiInfo.defaultProvider
      : undefined) ??
    apiInfo.configured.keys().next().value;

  if (settingsModel && !isSentinelMockModel(settingsModel)) {
    const parsedSettingsModel = pickModelFromSpec(settingsModel);
    if (parsedSettingsModel) return parsedSettingsModel;
    if (
      !isCanonicalCliFamily(settingsCliRuntime) &&
      effectiveProvider &&
      !resolveDelegateModelFromRolePolicy(settingsModel, 'auto') &&
      (!requestedProvider || !settingsProvider || requestedProvider === settingsProvider) &&
      isBareModelCompatibleWithApiProvider(settingsModel, effectiveProvider)
    ) {
      return formatApiWorkerModel(effectiveProvider, settingsModel);
    }
  }

  if (effectiveProvider) {
    const entry = apiInfo.configured.get(effectiveProvider);
    if (entry?.model && !isSentinelMockModel(entry.model)) {
      return formatApiWorkerModel(effectiveProvider, entry.model);
    }
  }

  const fromDb = pickModelFromSpec(actorModelFromDb);
  if (fromDb) return fromDb;

  if (effectiveProvider) {
    const entry = apiInfo.configured.get(effectiveProvider);
    const official = defaultOfficialApiModel(
      effectiveProvider,
      entry?.baseUrl ?? (entry?.hasCustomBaseUrl ? 'custom' : undefined) ?? settingsBaseUrl,
    );
    return formatApiWorkerModel(effectiveProvider, official);
  }

  return 'api';
}

function classifyConfiguredModelForAuto(opts: {
  rawModel: string | null | undefined;
  settings: Record<string, unknown>;
  apiInfo: ConfiguredApiInfo;
  actorModelFromDb: string | null;
}): ResolvedDelegateTarget | null {
  const trimmed = nonEmpty(opts.rawModel);
  if (!trimmed || isSentinelMockModel(trimmed)) return null;

  const cliFromRole = resolveDelegateModelFromRolePolicy(trimmed, 'auto');
  if (cliFromRole) {
    return makeCliTarget(cliFromRole);
  }

  const unwrappedApi = extractApiModelFromDelegatePrefix(trimmed) ?? trimmed;
  const apiSpec = parseApiTargetSpec(unwrappedApi);
  if (apiSpec) {
    if (apiSpec.model) {
      return makeApiTarget(apiSpec.actorModel);
    }
    return makeApiTarget(
      resolveConcreteApiModel({
        requestedProvider: apiSpec.provider,
        settings: opts.settings,
        apiInfo: opts.apiInfo,
        actorModelFromDb: opts.actorModelFromDb,
      }),
    );
  }

  // Bare model ID (e.g. `qwen3:8b`, `gpt-4o`, `deepseek-chat`) without CLI/provider prefix:
  // pair with settings runtime (CLI vs API) or configured API provider.
  if (!trimmed.includes('/') && !trimmed.includes(':') && trimmed.toLowerCase() !== 'default') {
    const settingsRt =
      nonEmpty(opts.settings.rootRuntime) ??
      nonEmpty(opts.settings['runtime.root']) ??
      nonEmpty(opts.settings.projectRuntime) ??
      nonEmpty(opts.settings['runtime.project']) ??
      nonEmpty(opts.settings.runtimeMode);
    const settingsCli = settingsRt?.toLowerCase() === 'harness' ? inferHarnessCli(trimmed) : parseCanonicalCliDriverName(settingsRt);
    if (isCanonicalCliFamily(settingsCli)) {
      const suffix = resolveDelegateModelFromRolePolicy(trimmed, settingsCli);
      return makeCliTarget(suffix ? `${settingsCli}/${suffix}` : settingsCli);
    }
    const apiProvider =
      normalizeCanonicalApiProvider(opts.settings.activeProviderKind) ??
      normalizeCanonicalApiProvider(opts.settings.providerKind) ??
      (opts.apiInfo.defaultProvider && opts.apiInfo.configured.has(opts.apiInfo.defaultProvider)
        ? opts.apiInfo.defaultProvider
        : opts.apiInfo.configured.keys().next().value);
    if (apiProvider) {
      if (!isBareModelCompatibleWithApiProvider(trimmed, apiProvider)) return null;
      return makeApiTarget(formatApiWorkerModel(apiProvider, trimmed));
    }
    if (settingsRt?.toLowerCase() === 'api') {
      if (!isBareModelCompatibleWithApiProvider(trimmed, undefined)) return null;
      return makeApiTarget(`api:${trimmed}`);
    }
  }

  // Bare model with colon tag (e.g. Ollama `qwen3:8b`, `llama3.2:latest`) when API/local mode is active
  if (!trimmed.includes('/') && trimmed.includes(':') && !trimmed.toLowerCase().startsWith('delegate:')) {
    const settingsRt =
      nonEmpty(opts.settings.rootRuntime) ??
      nonEmpty(opts.settings['runtime.root']) ??
      nonEmpty(opts.settings.runtimeMode);
    const apiProvider =
      normalizeCanonicalApiProvider(opts.settings.activeProviderKind) ??
      normalizeCanonicalApiProvider(opts.settings.providerKind) ??
      (opts.apiInfo.defaultProvider && opts.apiInfo.configured.has(opts.apiInfo.defaultProvider)
        ? opts.apiInfo.defaultProvider
        : opts.apiInfo.configured.keys().next().value);
    if (apiProvider || settingsRt?.toLowerCase() === 'api') {
      return makeApiTarget(apiProvider ? formatApiWorkerModel(apiProvider, trimmed) : `api:${trimmed}`);
    }
  }

  return null;
}

/**
 * Resolves the flat `worker`-tier model override from settings.
 * `worker` (or `model.worker`) is the single canonical key; legacy `model.project`
 * is honored strictly as a read-only fallback alias when `worker` is not configured.
 */
export function resolveConfiguredWorkerModel(settings: Record<string, unknown>): string | undefined {
  return (
    nonEmpty(settings.worker) ??
    nonEmpty(settings['model.worker']) ??
    nonEmpty(settings['model.project'])
  );
}

// Flat root + worker architecture: delegated workers use the background/worker runtime
// (`projectRuntime` / `runtime.project`) and inherit the root model only when both runtimes agree.
function delegateSettings(opts: DelegateTargetOptions) {
  const { settings, runtimePolicy: policy } = opts;
  const roleModel = opts.rolePolicy?.model;
  const root = nonEmpty(settings.rootRuntime) ?? nonEmpty(settings['runtime.root']) ?? nonEmpty(settings.runtimeMode);
  const runtime = (nonEmpty(settings.projectRuntime) ?? nonEmpty(settings['runtime.project']) ?? root)?.toLowerCase();
  const family = (rt?: string) => parseCanonicalCliDriverName(rt) ?? rt?.toLowerCase();
  const mirrored = roleModel === policy.roleModels?.worker?.model &&
    isDefaultWorkerModel(roleModel, settings, policy.defaultModel);
  const pin = !mirrored && roleModel !== 'auto' ? roleModel : undefined;
  const override = resolveConfiguredWorkerModel(settings);
  const inherited = !root || family(root) === family(runtime)
    ? nonEmpty(settings['model.root']) ?? nonEmpty(settings.defaultModel)
    : undefined;
  const configured = override ?? inherited;
  const relay = runtime === 'api' && configured && !isSentinelMockModel(configured) &&
    !resolveDelegateModelFromRolePolicy(configured, 'auto') ? relayModel(configured, opts) : undefined;
  const model = relay ?? configured;
  const effective: Record<string, unknown> = {
    ...settings, rootRuntime: runtime, 'model.root': model, defaultModel: undefined,
  };
  return { settings: effective, runtime, override: override ? model : undefined, pin };
}

export interface DelegateTargetOptions {
  explicitModel?: string;
  requestedCli: string;
  rolePolicy?: ResolvedActorRoleModelPolicy;
  explicitRole?: PolicyRoleName;
  runtimePolicy: LeafRuntimePolicy;
  settings: Record<string, unknown>;
  getApiInfo: () => ConfiguredApiInfo;
  getActorModel: () => string | null;
  detectCli: () => CanonicalCliFamily | null;
}

// On a custom route the vendor is part of the model ID. Qualify it before
// parsing provider aliases so google/... survives as api:custom/google/....
function relayModel(model: string, opts: DelegateTargetOptions): string | undefined {
  if (!model.includes('/') || /^(?:api[:/]|delegate:)/i.test(model)) return undefined;
  const provider = normalizeCanonicalApiProvider(opts.settings.activeProviderKind) ??
    normalizeCanonicalApiProvider(opts.settings.providerKind);
  const info = provider ? undefined : opts.getApiInfo();
  const active = provider ?? info?.defaultProvider ?? (info?.configured.size === 1 ? info.configured.keys().next().value : undefined);
  if (active !== 'custom' || parseApiTargetSpec(model)?.provider === 'custom') return undefined;
  return formatApiWorkerModel('custom', model);
}

export function selectDelegateTarget(opts: DelegateTargetOptions): ResolvedDelegateTarget {
  const { requestedCli, rolePolicy, explicitRole, runtimePolicy } = opts;
  const model = nonEmpty(opts.explicitModel);
  const trimmedReq = requestedCli.trim();
  const reqLower = trimmedReq.toLowerCase();
  if (model && reqLower === 'auto') {
    // A qualified target selects its own transport. A bare --model replaces
    // just the model, even when the runtime comes from policy, SQLite or PATH.
    const cli = resolveDelegateModelFromRolePolicy(model, 'auto');
    if (cli) return makeCliTarget(cli);
    const relay = relayModel(model, opts);
    if (relay) return makeApiTarget(relay);
    const api = parseApiTargetSpec(extractApiModelFromDelegatePrefix(model) ?? model);
    if (api?.model) return makeApiTarget(api.actorModel);
    const base = selectDelegateTarget({ ...opts, explicitModel: undefined });
    if (base.transport === 'cli') return makeCliTarget(`${base.cliLabel}/${model}`);
    const provider = parseApiTargetSpec(base.actorModel)?.provider;
    return makeApiTarget(provider ? formatApiWorkerModel(provider, model) : `api:${model}`);
  }
  if (model) {
    const api = parseApiTargetSpec(trimmedReq);
    if (api?.model || trimmedReq.includes('/')) throw new Error('Specify the model only once');
    if (!api) return makeCliTarget(`${trimmedReq}/${resolveDelegateModelFromRolePolicy(model, trimmedReq) ?? model}`);
    if (api.provider) return makeApiTarget(formatApiWorkerModel(api.provider, model));
    return makeApiTarget(relayModel(model, opts) ?? parseApiTargetSpec(model)?.actorModel ?? `api:${model}`);
  }

  // 1. Explicit API / local-model target (`api`, `api:openai/gpt-4o`, `openai/gpt-4o`, `ollama/qwen3:8b`, `custom/...`)
  const explicitApiSpec = reqLower !== 'auto' ? parseApiTargetSpec(trimmedReq) : null;
  if (explicitApiSpec) {
    if (explicitApiSpec.model) {
      return makeApiTarget(explicitApiSpec.actorModel);
    }
    const { settings, runtime, pin, override } = delegateSettings(opts);
    const apiInfo = opts.getApiInfo();
    const actorModelFromDb = opts.getActorModel();
    const concrete = resolveConcreteApiModel({
      requestedProvider: explicitApiSpec.provider,
      roleModel: pin ?? override,
      defaultPolicyModel: runtime || override ? undefined : runtimePolicy.defaultModel,
      settings,
      apiInfo,
      actorModelFromDb,
    });
    return makeApiTarget(concrete);
  }

  // 2. Auto resolution (`ctx delegate auto`)
  if (reqLower === 'auto') {
    const { settings, runtime, override, pin } = delegateSettings(opts);
    const apiInfo = opts.getApiInfo();
    const actorModelFromDb = opts.getActorModel();
    const sharedCtx = { settings, apiInfo, actorModelFromDb };
    const classify = (rawModel?: string) => classifyConfiguredModelForAuto({ rawModel, ...sharedCtx });
    const selected = pin ?? override;
    const fromRole = classify(selected);
    if (fromRole) return fromRole;

    const configured = selected ?? nonEmpty(settings['model.root']);
    const cli = runtime === 'harness' ? inferHarnessCli(configured) : parseCanonicalCliDriverName(runtime);
    if (isCanonicalCliFamily(cli)) {
      const suffix = configured && !isSentinelMockModel(configured) && configured !== 'default'
        ? resolveDelegateModelFromRolePolicy(configured, cli)
        : undefined;
      return makeCliTarget(suffix ? `${cli}/${suffix}` : cli);
    }
    const provider = normalizeCanonicalApiProvider(settings.activeProviderKind) ??
      normalizeCanonicalApiProvider(settings.providerKind);
    if (runtime === 'api' || provider) {
      return makeApiTarget(resolveConcreteApiModel({
        ...sharedCtx,
        requestedProvider: provider,
        settings: { ...settings, 'model.root': configured },
      }));
    }
    const fallback = classify(configured) ?? classify(rolePolicy?.model) ?? classify(runtimePolicy.defaultModel);
    if (fallback) return fallback;

    // 2d. Calling / root actor's model in SQLite
    const fromDbActor = classifyConfiguredModelForAuto({ rawModel: actorModelFromDb, ...sharedCtx });
    if (fromDbActor) return fromDbActor;

    // 2e. Configured provider-keys.json / API env credentials
    if (apiInfo.configured.size > 0) {
      return makeApiTarget(
        resolveConcreteApiModel({
          roleModel: rolePolicy?.model,
          defaultPolicyModel: runtimePolicy.defaultModel,
          settings,
          apiInfo,
          actorModelFromDb,
        }),
      );
    }

    // 2f. Passive PATH lookup for installed native coding CLIs
    const detectedCli = opts.detectCli();
    if (detectedCli) {
      return makeCliTarget(detectedCli);
    }

    throw new Error(
      `Cannot resolve runtime for "ctx delegate auto": configure roleModels.${explicitRole ?? 'worker'}.model (or defaultModel) in policy.json, run "leaf setup", or specify an explicit <cli|api> (e.g. codex, agy, claude, api).`,
    );
  }

  // 3. Explicit native CLI (`codex`, `codex/o3-mini`, `claude`, `agy`, `opencode`, `devin`, etc.)
  let effectiveCli = trimmedReq;
  if (!trimmedReq.includes('/')) {
    const { settings, runtime, pin } = delegateSettings(opts);
    const sameRuntime = parseCanonicalCliDriverName(runtime) === parseCanonicalCliDriverName(trimmedReq);
    const configuredRoleModel = pin ?? rolePolicy?.model;
    const inheritedRootModel = sameRuntime ? nonEmpty(settings['model.root']) : undefined;
    // A same-runtime AGY worker must not silently inherit the root flagship tier.
    // Keep the inexpensive worker default when the root is a Carbon model and no
    // explicit worker role model was configured.
    const fallbackModel = configuredRoleModel ?? (
      sameRuntime && parseCanonicalCliDriverName(trimmedReq) === 'agy' &&
      /^gemini-4-carbon(?:[-/]|$)/i.test(inheritedRootModel ?? '')
        ? 'gemini-4-neon'
        : inheritedRootModel
    );
    const roleModelSuffix = resolveDelegateModelFromRolePolicy(
      fallbackModel, trimmedReq,
    );
    if (roleModelSuffix && roleModelSuffix !== 'default') {
      effectiveCli = `${trimmedReq}/${roleModelSuffix}`;
    }
  }
  return makeCliTarget(effectiveCli);
}
