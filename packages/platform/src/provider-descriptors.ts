/**
 * Browser-safe catalog. Entries describe how to identify a provider at each
 * boundary. Discovery, credential access, URL policy and execution stay with
 * their callers. In particular, a scan result grants no execution capability.
 */
import {
  OFFICIAL_PROVIDER_DEFAULT_MODELS,
  OFFICIAL_PROVIDER_HOSTS,
  type OfficialProviderProtocol,
} from './desktop-contracts/official-provider-defaults.ts';
import { freezeCatalog, type Preset, type ProviderAliases, type VendorEnv } from './provider-descriptors/shared.ts';
import { localModels, type LocalModelDescriptor } from './provider-descriptors/local-models.ts';
export * from './provider-descriptors/local-models.ts';

// Preserve the public family tuple (including literal types at each index).
function ids<const T extends readonly { id: string }[]>(rows: T) {
  return Object.freeze(rows.map(row => row.id)) as { readonly [K in keyof T]: T[K]['id'] };
}

interface CliDriver {
  readonly driverOrder: number;
  readonly driverLabel: string;
  readonly executeAdapter: 'claude' | 'codex' | 'gemini' | 'agy';
  readonly sandboxModes: readonly ('read_only' | 'workspace_write' | 'full_access')[];
  readonly supportsSessionResume: boolean;
}

interface CodingCli {
  readonly kind: 'cli';
  readonly id: string;
  readonly label: string;
  readonly binaryName: string;
  readonly fallbackBinaryNames?: readonly string[];
  readonly binEnvKeys: readonly string[];
  readonly companionIde?: 'antigravity';
  readonly scanOrder: number;
  readonly authStrategy: string;
  readonly loginArgs: readonly string[];
  readonly runtimeMode: string;
  readonly catalogId: string;
  readonly aliasesByInput: {
    readonly codingCli: readonly string[];
    readonly turnRuntime: readonly string[];
    readonly billing: readonly string[];
  };
  /** Exact model prefixes, in engine alias order. Null leaves driver selection to the caller. */
  readonly modelPrefixes: Readonly<Record<string, string | null>>;
}

// Declaration order is the canonical family order. Scan and setup use their
// own priorities, including when a saved import has no explicit primary.
const families = freezeCatalog([
  {
    kind: 'cli', id: 'agy', label: 'Antigravity', binaryName: 'agy', binEnvKeys: ['LEAF_AGY_BIN', 'LEAF_DELEGATE_AGY_BIN'], companionIde: 'antigravity',
    scanOrder: 3, authStrategy: 'agy', loginArgs: ['acp', '--login'], runtimeMode: 'agy-cli', catalogId: 'cli-antigravity',
    driverOrder: 4, driverLabel: 'Antigravity CLI', executeAdapter: 'agy',
    sandboxModes: ['full_access'], supportsSessionResume: true,
    aliasesByInput: {
      codingCli: ['cli-antigravity', 'cli-agy', 'agy', 'antigravity'],
      turnRuntime: ['agy-cli', 'agy'],
      billing: ['agy', 'agy-cli', 'agy-stream-json', 'oar-agy'],
    },
    modelPrefixes: {
      agy: 'oar-agy', 'agy-cli': 'oar-agy', 'agy-stream-json': 'agy-stream-json', 'oar-agy': 'oar-agy',
    },
  },
  {
    kind: 'cli', id: 'codex', label: 'Codex', binaryName: 'codex', binEnvKeys: ['LEAF_CODEX_BIN', 'LEAF_DELEGATE_CODEX_BIN'],
    scanOrder: 2, authStrategy: 'codex', loginArgs: ['login'], runtimeMode: 'codex-cli', catalogId: 'cli-codex',
    driverOrder: 2, driverLabel: 'Codex CLI', executeAdapter: 'codex',
    sandboxModes: ['read_only', 'workspace_write', 'full_access'], supportsSessionResume: true,
    aliasesByInput: {
      codingCli: ['cli-codex', 'codex'],
      turnRuntime: ['codex-cli', 'codex'],
      billing: ['codex', 'codex-cli', 'codex-exec', 'codex-exec-oneshot', 'oar-codex', 'codex-oar', 'codex-app-server', 'codex-persistent'],
    },
    modelPrefixes: {
      codex: null, 'codex-cli': null, 'codex-exec': 'codex-exec', 'codex-exec-oneshot': 'codex-exec',
      'oar-codex': 'oar-codex', 'codex-oar': 'oar-codex', 'codex-app-server': 'oar-codex', 'codex-persistent': 'oar-codex',
    },
  },
  {
    kind: 'cli', id: 'claude', label: 'Claude Code', binaryName: 'claude', binEnvKeys: ['LEAF_CLAUDE_BIN', 'LEAF_DELEGATE_CLAUDE_BIN'],
    scanOrder: 1, authStrategy: 'claude', loginArgs: ['auth', 'login'], runtimeMode: 'claude-cli', catalogId: 'cli-claude-code',
    driverOrder: 1, driverLabel: 'Claude Code', executeAdapter: 'claude',
    sandboxModes: ['full_access'], supportsSessionResume: true,
    aliasesByInput: {
      codingCli: ['cli-claude-code', 'cli-claude', 'claude'],
      turnRuntime: ['claude-cli', 'claude', 'claude-code'],
      billing: ['claude', 'claude-stream-json', 'claude-code', 'claude-cli', 'oar-claude'],
    },
    modelPrefixes: { claude: null, 'claude-cli': null, 'claude-code': null, 'oar-claude': 'oar-claude' },
  },
  {
    kind: 'cli', id: 'opencode', label: 'OpenCode', binaryName: 'opencode', binEnvKeys: ['LEAF_OPENCODE_BIN', 'LEAF_DELEGATE_OPENCODE_BIN'],
    scanOrder: 4, authStrategy: 'opencode', loginArgs: ['auth', 'login'], runtimeMode: 'opencode', catalogId: 'cli-opencode',
    aliasesByInput: {
      codingCli: ['cli-opencode', 'opencode'],
      turnRuntime: ['opencode', 'opencode-acp', 'oar-opencode'],
      billing: ['opencode', 'opencode-cli', 'opencode-acp', 'oar-opencode'],
    },
    modelPrefixes: { opencode: null, 'opencode-acp': null, 'oar-opencode': 'oar-opencode' },
  },
  {
    kind: 'cli', id: 'devin', label: 'Devin', binaryName: 'devin', binEnvKeys: ['LEAF_DEVIN_BIN', 'LEAF_DELEGATE_DEVIN_BIN', 'OAR_DEVIN_BIN'],
    scanOrder: 5, authStrategy: 'devin', loginArgs: ['auth', 'login'], runtimeMode: 'devin', catalogId: 'cli-devin',
    aliasesByInput: {
      codingCli: ['cli-devin', 'devin'],
      turnRuntime: ['devin', 'devin-cli', 'devin-acp', 'oar-devin'],
      billing: ['devin', 'devin-cli', 'devin-acp', 'devin-oar', 'oar-devin'],
    },
    modelPrefixes: {
      devin: null, 'devin-cli': null, 'devin-acp': null, 'devin-oar': 'oar-devin', 'oar-devin': 'oar-devin',
    },
  },
  {
    kind: 'cli', id: 'kimi', label: 'Kimi Code', binaryName: 'kimi', fallbackBinaryNames: ['kimi-code'], binEnvKeys: ['LEAF_KIMI_BIN', 'LEAF_DELEGATE_KIMI_BIN', 'OAR_KIMI_BIN'],
    scanOrder: 6, authStrategy: 'kimi', loginArgs: ['login'], runtimeMode: 'kimi', catalogId: 'cli-kimi',
    aliasesByInput: {
      codingCli: ['cli-kimi', 'kimi', 'kimi-cli', 'kimi-code'],
      turnRuntime: ['kimi', 'kimi-cli', 'kimi-acp', 'oar-kimi'],
      billing: ['kimi', 'kimi-cli', 'kimi-acp', 'kimi-oar', 'oar-kimi'],
    },
    modelPrefixes: { kimi: null, 'kimi-cli': null, 'kimi-acp': null, 'kimi-oar': 'oar-kimi', 'oar-kimi': 'oar-kimi' },
  },
  {
    kind: 'cli', id: 'pi', label: 'Pi CLI', binaryName: 'pi', binEnvKeys: ['LEAF_PI_BIN', 'LEAF_DELEGATE_PI_BIN', 'OAR_PI_BIN'],
    scanOrder: 7, authStrategy: 'pi', loginArgs: ['auth', 'login'], runtimeMode: 'pi', catalogId: 'cli-pi',
    aliasesByInput: {
      codingCli: ['cli-pi', 'pi', 'pi-cli'],
      turnRuntime: ['pi', 'pi-cli', 'pi-rpc', 'oar-pi'],
      billing: ['pi', 'pi-cli', 'pi-rpc', 'pi-oar', 'oar-pi'],
    },
    modelPrefixes: { pi: null, 'pi-cli': null, 'pi-rpc': null, 'pi-oar': 'oar-pi', 'oar-pi': 'oar-pi' },
  },
] as const satisfies readonly (CodingCli & Partial<CliDriver>)[]);

const geminiCli = freezeCatalog({
  kind: 'cli', id: 'gemini', label: 'Gemini CLI', binaryName: 'gemini',
  driverOrder: 3, driverLabel: 'Gemini CLI', executeAdapter: 'gemini',
  sandboxModes: ['full_access'], supportsSessionResume: false,
  aliasesByInput: {
    remoteDriver: ['gemini-cli', 'oar-gemini'],
    billing: ['gemini-cli', 'oar-gemini', 'google-gemini-cli'],
  },
} as const satisfies CliDriver & {
  kind: 'cli'; id: string; label: string; binaryName: string;
  aliasesByInput: { remoteDriver: readonly string[]; billing: readonly string[] };
});

// Cursor participates in setup discovery only. It is never a coding CLI.
const cursor = freezeCatalog({ kind: 'desktop_app', id: 'cursor', label: 'Cursor', binaryName: 'cursor', driverOrder: 7 });

export type CliFamilyDescriptor = (typeof families)[number];
export type CliRuntimeMode = CliFamilyDescriptor['runtimeMode'];
export type CliTurnRuntime = CliFamilyDescriptor['aliasesByInput']['turnRuntime'][number];
export type CliCatalogId = CliFamilyDescriptor['catalogId'];
const scannedClis = Object.freeze([...families].sort((a, b) => a.scanOrder - b.scanOrder));
const cliDrivers = Object.freeze([...families.filter(row => 'executeAdapter' in row), geminiCli]
  .sort((a, b) => a.driverOrder - b.driverOrder));
const cliLists = { family: families, scan: scannedClis, doctor: scannedClis, driver: cliDrivers };

export function listCliDescriptors<S extends keyof typeof cliLists>(surface: S): (typeof cliLists)[S] {
  return cliLists[surface];
}

export const familyOrder = ids(families);
export const scanOrder = ids(scannedClis);

export const cliModelPrefixes: Readonly<Record<string, {
  readonly cli: CliFamilyDescriptor['id'];
  readonly preferredDriverId?: string;
}>> = freezeCatalog(Object.fromEntries(families.flatMap(row =>
  Object.entries(row.modelPrefixes).map(([prefix, preferredDriverId]) =>
    [prefix, { cli: row.id, ...(preferredDriverId ? { preferredDriverId } : {}) }]),
)));

export function codingCliByImportId(id: string): CliFamilyDescriptor | undefined {
  return families.find(row => row.aliasesByInput.codingCli.some(alias => alias === id));
}

export function cliLoginCommand(descriptor: Pick<CliFamilyDescriptor, 'binaryName' | 'loginArgs'>): string {
  return descriptor.loginArgs.length > 0
    ? `${descriptor.binaryName} ${descriptor.loginArgs.join(' ')}`
    : descriptor.binaryName;
}

export type ProviderStorageKind = OfficialProviderProtocol | 'custom';
export interface StorageProviderEnvSpec {
  readonly primaryKeyVars: readonly string[];
  readonly fallbackKeyVars?: readonly string[];
  readonly poolKeyVar: string;
  readonly baseUrlVar: string;
  readonly fallbackBaseUrlVars?: readonly string[];
}
export type VendorEnvSurface = 'gateway' | 'cli' | 'runner';
export interface VendorEnvRule {
  readonly envPrefix: string;
  readonly officialKind?: OfficialProviderProtocol;
  readonly allowedHostSuffixes: readonly string[];
  readonly baseUrlEnvs?: readonly string[];
  readonly allowLoopback?: boolean;
}

export interface CompatibleApiProfile extends Preset {
  readonly kind: 'api_profile';
  readonly storageKind: 'custom';
  readonly verifyKind: 'openai' | 'anthropic';
}

interface OfficialProfile extends Preset {
  readonly kind: 'api_profile';
  readonly id: OfficialProviderProtocol;
  readonly storageKind: OfficialProviderProtocol;
  readonly verifyKind: OfficialProviderProtocol;
  readonly aliasesByInput: ProviderAliases;
  readonly defaultModel: string;
  readonly preferredModels: readonly string[];
}

const defaults = OFFICIAL_PROVIDER_DEFAULT_MODELS;
const officialProfiles = freezeCatalog([
  {
    kind: 'api_profile', id: 'openai', label: 'OpenAI', storageKind: 'openai', verifyKind: 'openai',
    aliasesByInput: {
      providerKeys: ['openai'], settingsSlot: ['openai'], apiTarget: ['openai'], modelPrefix: ['openai'], apiEngine: ['openai'], gatewayVerify: ['openai'],
    },
    presetOrder: 1, protocol: 'openai', baseUrl: `https://${OFFICIAL_PROVIDER_HOSTS.openai}/v1`,
    defaultModel: defaults.openai,
    recommendedModels: [defaults.openai, 'gpt-6.3-astra', 'gpt-6-luna'],
    preferredModels: [
      defaults.openai, 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.4', 'gpt-5.4-mini',
      'gpt-5', 'gpt-4.1', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4o-mini',
    ],
    env: { allowNamedVariants: true, names: ['OPENAI_API_KEY'], allowedHostSuffixes: ['openai.com'], baseUrlEnvs: ['OPENAI_BASE_URL'] },
  },
  {
    kind: 'api_profile', id: 'anthropic', label: 'Anthropic', storageKind: 'anthropic', verifyKind: 'anthropic',
    aliasesByInput: {
      providerKeys: ['anthropic'], settingsSlot: ['anthropic'], apiTarget: ['anthropic'], modelPrefix: ['anthropic'], apiEngine: ['anthropic'], gatewayVerify: ['anthropic'],
    },
    presetOrder: 2, protocol: 'anthropic', baseUrl: `https://${OFFICIAL_PROVIDER_HOSTS.anthropic}`,
    defaultModel: defaults.anthropic,
    recommendedModels: [defaults.anthropic, 'claude-opus-5-6', 'claude-haiku-5-5'],
    preferredModels: [
      defaults.anthropic, 'claude-opus-5-6', 'claude-haiku-5-5', 'claude-sonnet-4-6',
      'claude-opus-4-6', 'claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5',
    ],
    env: { allowNamedVariants: true, names: ['ANTHROPIC_API_KEY'], allowedHostSuffixes: ['anthropic.com'], baseUrlEnvs: ['ANTHROPIC_BASE_URL'] },
  },
  {
    kind: 'api_profile', id: 'gemini', label: 'Google Gemini', storageKind: 'gemini', verifyKind: 'gemini',
    aliasesByInput: {
      providerKeys: ['gemini', 'google', 'aistudio'], settingsSlot: ['gemini', 'google'], apiTarget: ['gemini', 'google'],
      modelPrefix: ['gemini', 'google', 'aistudio'], apiEngine: ['google', 'aistudio', 'gemini'], gatewayVerify: ['gemini', 'google'],
    },
    // The desktop preset uses Gemini's OpenAI-compatible endpoint. The official slot uses native Gemini.
    presetOrder: 3, protocol: 'openai', baseUrl: `https://${OFFICIAL_PROVIDER_HOSTS.gemini}/v1beta/openai`,
    defaultModel: defaults.gemini,
    recommendedModels: [defaults.gemini, 'gemini-4-neon', 'gemini-4-carbon'],
    preferredModels: [
      defaults.gemini, 'gemini-4-neon', 'gemini-4-carbon', 'gemini-helium',
      'gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.5-pro',
    ],
    env: {
      allowNamedVariants: true,
      names: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'], baseUrlEnvs: ['GEMINI_BASE_URL'],
      // CLI and Runner use their own exact official-origin checks.
      allowedHostSuffixes: [], gatewayHostSuffixes: [OFFICIAL_PROVIDER_HOSTS.gemini],
    },
  },
] as const satisfies readonly OfficialProfile[]);

const customSlot = freezeCatalog({
  kind: 'api_profile', id: 'custom', label: 'Custom', storageKind: 'custom', verifyKind: 'custom',
  aliasesByInput: {
    providerKeys: ['custom', 'openai-compatible'], settingsSlot: ['custom', 'openai-compatible'], apiTarget: ['custom', 'openai-compatible'],
    modelPrefix: ['custom', 'openai-compatible'], apiEngine: [], gatewayVerify: ['custom', 'openai-compatible'],
  },
});

export const storageProfiles = Object.freeze([...officialProfiles, customSlot] as const);
export const storageKinds = ids(storageProfiles);

export const storageProviderEnvSpecs: Readonly<Record<ProviderStorageKind, StorageProviderEnvSpec>> = freezeCatalog({
  openai: {
    primaryKeyVars: officialProfiles[0].env.names,
    poolKeyVar: 'LEAF_OPENAI_KEYS',
    baseUrlVar: officialProfiles[0].env.baseUrlEnvs[0],
  },
  anthropic: {
    primaryKeyVars: officialProfiles[1].env.names,
    poolKeyVar: 'LEAF_ANTHROPIC_KEYS',
    baseUrlVar: officialProfiles[1].env.baseUrlEnvs[0],
  },
  gemini: {
    // Primary runtime/gateway env vars exclude the legacy GOOGLE_GENERATIVE_AI_API_KEY alias,
    // which stays in `vendorEnvRules` for origin-binding validation.
    primaryKeyVars: officialProfiles[2].env.names.slice(0, 2),
    poolKeyVar: 'LEAF_GEMINI_KEYS',
    baseUrlVar: officialProfiles[2].env.baseUrlEnvs[0],
  },
  custom: {
    primaryKeyVars: ['LEAF_CUSTOM_GATEWAY_API_KEY'],
    fallbackKeyVars: officialProfiles[0].env.names,
    poolKeyVar: 'LEAF_CUSTOM_KEYS',
    baseUrlVar: 'LEAF_CUSTOM_GATEWAY_BASE_URL',
    fallbackBaseUrlVars: officialProfiles[0].env.baseUrlEnvs,
  },
});

export function isProviderStorageKind(value: unknown): value is ProviderStorageKind {
  return storageKinds.some(kind => kind === value);
}

export function preferredOfficialModels(primary: string): readonly string[] {
  return officialProfiles.find(profile => profile.defaultModel === primary)?.preferredModels ?? [primary];
}

export type VerifyProviderKind = (typeof storageProfiles)[number]['verifyKind'] | LocalModelDescriptor['verifyKind'];

export const defaultDrivers = Object.freeze([...cliDrivers, ...localModels, cursor]
  .sort((a, b) => a.driverOrder - b.driverOrder));
export const driverOrder = ids(defaultDrivers);
export const doctorOrder = ids([...scannedClis, ...localModels] as const);

const providersWithAliases = [...storageProfiles, ...localModels];
function providerAliasMap(input: keyof ProviderAliases) {
  return Object.freeze(Object.fromEntries(providersWithAliases.flatMap(row =>
    row.aliasesByInput[input].map(alias => [alias, row.storageKind] as const),
  )));
}

export const providerAliases = Object.freeze({
  providerKeys: providerAliasMap('providerKeys'),
  settingsSlot: providerAliasMap('settingsSlot'),
  apiTarget: providerAliasMap('apiTarget'),
  modelPrefix: providerAliasMap('modelPrefix'),
  apiEngine: providerAliasMap('apiEngine'),
  gatewayVerify: Object.freeze(Object.fromEntries(providersWithAliases.flatMap(row =>
    row.aliasesByInput.gatewayVerify.map(alias => [alias, row.verifyKind] as const),
  ))),
});

/** Exact aliases only. Each boundary retains its own casing and whitespace rules. */
export function resolveProviderAlias(input: Exclude<keyof ProviderAliases, 'gatewayVerify'>, raw: string): ProviderStorageKind | undefined;
export function resolveProviderAlias(input: keyof ProviderAliases, raw: string): VerifyProviderKind | undefined;
export function resolveProviderAlias(input: keyof ProviderAliases, raw: string): VerifyProviderKind | undefined {
  const aliases = providerAliases[input];
  return Object.hasOwn(aliases, raw) ? aliases[raw] : undefined;
}

const billingIds = Object.fromEntries([...families, geminiCli, ...localModels].flatMap(row =>
  row.aliasesByInput.billing.map(alias => [alias, row.id] as const),
));

export function billingProviderId(raw: string) {
  return Object.hasOwn(billingIds, raw) ? billingIds[raw] : undefined;
}

// Only entries with a preset order appear in the UI. The declaration sequence
// below preserves the environment rule order, independent of preset order.
function envOnly(id: string, names: readonly string[], allowedHostSuffixes: readonly string[], allowLoopback = false) {
  return {
    kind: 'api_profile', id, storageKind: 'custom',
    env: { allowNamedVariants: true, names, allowedHostSuffixes, ...(allowLoopback ? { allowLoopback: true } : {}) },
  } as const;
}

const vendorProfiles = freezeCatalog([
  envOnly('openrouter', ['OPENROUTER_API_KEY'], ['openrouter.ai']),
  {
    kind: 'api_profile', id: 'deepseek', label: 'DeepSeek', storageKind: 'custom',
    verifyKind: 'openai', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1',
    presetOrder: 4, recommendedModels: ['deepseek-flash', 'deepseek-v4-pro'],
    env: { allowNamedVariants: true, names: ['DEEPSEEK_API_KEY'], allowedHostSuffixes: ['deepseek.com'] },
  },
  {
    kind: 'api_profile', id: 'moonshot', label: 'Moonshot', storageKind: 'custom',
    verifyKind: 'openai', protocol: 'openai', baseUrl: 'https://api.moonshot.cn/v1',
    presetOrder: 7, recommendedModels: ['kimi-k3.1-pro', 'kimi-k3.2-flash'],
    env: { allowNamedVariants: true, names: ['MOONSHOT_API_KEY'], allowedHostSuffixes: ['moonshot.cn', 'moonshot.ai'] },
  },
  {
    kind: 'api_profile', id: 'zhipu', label: 'Zhipu', storageKind: 'custom',
    verifyKind: 'openai', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    presetOrder: 6, recommendedModels: ['glm-5.4', 'glm-5.3-flash'],
    env: { allowNamedVariants: true, names: ['ZHIPU_API_KEY', 'ZHIPUAI_API_KEY'], allowedHostSuffixes: ['bigmodel.cn', 'zhipuai.cn'] },
  },
  {
    kind: 'api_profile', id: 'dashscope', label: 'DashScope', storageKind: 'custom',
    verifyKind: 'openai', protocol: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    presetOrder: 5, recommendedModels: ['qwen-plus', 'qwen3.8-max', 'qwen3-coder-plus'],
    env: { allowNamedVariants: true, names: ['DASHSCOPE_API_KEY'], allowedHostSuffixes: ['aliyuncs.com'] },
  },
  envOnly('minimax', ['MINIMAX_API_KEY'], ['minimax.chat', 'minimaxi.com', 'minimax.io']),
  envOnly('xai', ['XAI_API_KEY'], ['x.ai']),
  envOnly('mistral', ['MISTRAL_API_KEY'], ['mistral.ai']),
  envOnly('groq', ['GROQ_API_KEY'], ['groq.com']),
  envOnly('together', ['TOGETHER_API_KEY'], ['together.xyz']),
  envOnly('fireworks', ['FIREWORKS_API_KEY'], ['fireworks.ai']),
  envOnly('cohere', ['COHERE_API_KEY'], ['cohere.com', 'cohere.ai']),
  envOnly('perplexity', ['PERPLEXITY_API_KEY'], ['perplexity.ai']),
  envOnly('siliconflow', ['SILICONFLOW_API_KEY'], ['siliconflow.cn', 'siliconflow.com']),
  {
    kind: 'api_profile', id: 'volcengine', label: 'Volcengine', storageKind: 'custom',
    verifyKind: 'openai', protocol: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    presetOrder: 8, recommendedModels: ['doubao-seed-2.1-pro', 'doubao-seed-2.1-turbo'],
    env: { allowNamedVariants: true, names: ['VOLCENGINE_API_KEY', 'ARK_API_KEY'], allowedHostSuffixes: ['volces.com', 'volcengine.com'] },
  },
  envOnly('baidu', ['BAIDU_API_KEY', 'QIANFAN_API_KEY'], ['baidubce.com']),
  envOnly('hunyuan', ['HUNYUAN_API_KEY'], ['tencentcloudapi.com', 'hunyuan.cloud.tencent.com']),
  envOnly('cerebras', ['CEREBRAS_API_KEY'], ['cerebras.ai']),
  envOnly('sambanova', ['SAMBANOVA_API_KEY'], ['sambanova.ai']),
  envOnly('novita', ['NOVITA_API_KEY'], ['novita.ai']),
  envOnly('huggingface', ['HUGGINGFACE_API_KEY', 'HF_INFERENCE_API_KEY'], ['huggingface.co']),
  ...localModels,
  envOnly('vllm', ['VLLM_API_KEY'], [], true),
] as const satisfies readonly (CompatibleApiProfile | ReturnType<typeof envOnly> | LocalModelDescriptor)[]);

export const providerDescriptors = Object.freeze([
  ...families, geminiCli, cursor, ...storageProfiles, ...vendorProfiles,
] as const);

export const namedProviderEnvPrefixes = Object.freeze(providerDescriptors.flatMap(row => {
  if (!('env' in row)) return [];
  const env: VendorEnv = row.env;
  return env.allowNamedVariants ? env.names : [];
}));

type ProviderDescriptor = (typeof providerDescriptors)[number] | CompatibleApiProfile;
export type ApiPreset = Extract<(typeof providerDescriptors)[number], { presetOrder: number }>;

export function listApiPresets(surface: 'onboarding' | 'settings'): readonly ApiPreset[];
export function listApiPresets(surface: 'onboarding' | 'settings', rows: readonly ProviderDescriptor[]): readonly (ApiPreset | CompatibleApiProfile)[];
export function listApiPresets(surface: 'onboarding' | 'settings', rows: readonly ProviderDescriptor[] = providerDescriptors) {
  const presets = rows.filter(row => 'presetOrder' in row);
  return Object.freeze(presets.filter(row => surface === 'onboarding' || row.storageKind === 'custom')
    .sort((a, b) => a.presetOrder - b.presetOrder));
}

export function matchesHostSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

export function matchVendorEnvRule(
  envName: string,
  rules: readonly VendorEnvRule[],
): VendorEnvRule | undefined {
  return rules.find(
    (rule) => envName === rule.envPrefix || envName.startsWith(`${rule.envPrefix}_`),
  );
}

/**
 * Classifies a hostname against official API providers without merging the
 * intentional per-surface Gemini subdomain policy (`gateway` allows subdomains
 * of `OFFICIAL_PROVIDER_HOSTS.gemini`; `runner`, `cli`, and `platform` match
 * the exact official host).
 */
export function matchOfficialProviderHost(
  rawHost: string,
  opts: { readonly geminiSubdomains?: boolean } = {},
): OfficialProviderProtocol | undefined {
  const host = rawHost.trim().toLowerCase();
  if (!host) return undefined;
  for (const profile of officialProfiles) {
    const suffixes = opts.geminiSubdomains && 'gatewayHostSuffixes' in profile.env
      ? profile.env.gatewayHostSuffixes
      : profile.env.allowedHostSuffixes;
    if (suffixes.some((suffix) => matchesHostSuffix(host, suffix))) {
      return profile.id;
    }
    if (profile.id === 'gemini' && host === OFFICIAL_PROVIDER_HOSTS.gemini) {
      return 'gemini';
    }
  }
  return undefined;
}

export function vendorEnvRules(
  surface: VendorEnvSurface,
  rows: readonly ProviderDescriptor[] = providerDescriptors,
): readonly VendorEnvRule[] {
  const rules: VendorEnvRule[] = [];
  for (const row of rows) {
    if (!('env' in row)) continue;
    const env: VendorEnv = row.env;
    const allowedHostSuffixes = surface === 'gateway' && env.gatewayHostSuffixes
      ? env.gatewayHostSuffixes : env.allowedHostSuffixes;
    for (const envPrefix of env.names) {
      rules.push({
        envPrefix,
        ...(row.storageKind !== 'custom' ? { officialKind: row.storageKind } : {}),
        allowedHostSuffixes: [...allowedHostSuffixes],
        ...(env.baseUrlEnvs ? { baseUrlEnvs: [...env.baseUrlEnvs] } : {}),
        ...(env.allowLoopback ? { allowLoopback: true } : {}),
      });
    }
  }
  return freezeCatalog(rules);
}
