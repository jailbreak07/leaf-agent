// Canonical provider-keys.json & environment credential resolver shared by
// `ApiHarnessDriver`, `host-turn-env.ts`, and `HostTurnExecutor`.

import fs from 'node:fs';
import path from 'node:path';
import { OFFICIAL_PROVIDER_DEFAULT_MODELS } from '../../platform/src/desktop-contracts/official-provider-defaults.ts';
import { readRegularFileStrictSync } from '../../platform/src/fs-atomic-private.ts';
import { resolveDefaultLocalDataDir } from '../../platform/src/paths.ts';
import { validateProviderApiKeyEnv } from '../../platform/src/provider-url.ts';
export { validateProviderApiKeyEnv };
import { readRuntimeSettings } from './runtime-settings.ts';
import type { KeySlotConfig } from './pi-core/key-pool.ts';
import type {
  CommonProviderOptions,
  ModelProviderConfig,
  PiAiRuntime,
} from './pi-core/provider.ts';

export type RealApiProviderKind = 'openai' | 'anthropic' | 'gemini' | 'custom';
export type ProviderApiMode = 'chat' | 'responses' | 'anthropic';

export interface ProviderKeysFileEntry {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly apiMode?: ProviderApiMode;
  readonly model?: string;
  readonly headers?: Record<string, string>;
  readonly hasSlots: boolean;
  readonly hasCreds: boolean;
  readonly validSlots?: readonly KeySlotConfig[];
  readonly hasRejectedEnvSlot?: boolean;
}

export interface ParsedProviderKeysFile {
  readonly kinds: RealApiProviderKind[];
  readonly byKind: Map<RealApiProviderKind, ProviderKeysFileEntry>;
  readonly defaultProvider?: RealApiProviderKind;
}

export interface ResolvedProviderEnvInfo {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly apiMode?: ProviderApiMode;
  readonly fileEntry?: ProviderKeysFileEntry;
  readonly hasEnvCreds: boolean;
  readonly hasCreds: boolean;
}

export const PROVIDER_KIND_ALIASES: Readonly<Record<string, RealApiProviderKind>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  gemini: 'gemini',
  google: 'gemini',
  aistudio: 'gemini',
  custom: 'custom',
  'openai-compatible': 'custom',
  ollama: 'custom',
  lmstudio: 'custom',
  lm_studio: 'custom',
};

export const EMPTY_KEYS_FILE: ParsedProviderKeysFile = {
  kinds: [],
  byKind: new Map(),
};

const MAX_KEYS_FILE_BYTES = 1_048_576;
const KEYS_FILE_FORBIDDEN_MODE_MASK = 0o077;

interface VendorEnvOriginRule {
  readonly envPrefix: string;
  readonly officialKind?: RealApiProviderKind;
  readonly allowedHostSuffixes: readonly string[];
  readonly baseUrlEnvs?: readonly string[];
  readonly allowLoopback?: boolean;
}

const VENDOR_ENV_ORIGIN_RULES: readonly VendorEnvOriginRule[] = [
  { envPrefix: 'OPENAI_API_KEY', officialKind: 'openai', allowedHostSuffixes: ['openai.com'], baseUrlEnvs: ['OPENAI_BASE_URL'] },
  { envPrefix: 'ANTHROPIC_API_KEY', officialKind: 'anthropic', allowedHostSuffixes: ['anthropic.com'], baseUrlEnvs: ['ANTHROPIC_BASE_URL'] },
  { envPrefix: 'GEMINI_API_KEY', officialKind: 'gemini', allowedHostSuffixes: [], baseUrlEnvs: ['GEMINI_BASE_URL'] },
  { envPrefix: 'GOOGLE_API_KEY', officialKind: 'gemini', allowedHostSuffixes: [], baseUrlEnvs: ['GEMINI_BASE_URL'] },
  { envPrefix: 'GOOGLE_GENERATIVE_AI_API_KEY', officialKind: 'gemini', allowedHostSuffixes: [], baseUrlEnvs: ['GEMINI_BASE_URL'] },
  { envPrefix: 'OPENROUTER_API_KEY', allowedHostSuffixes: ['openrouter.ai'] },
  { envPrefix: 'DEEPSEEK_API_KEY', allowedHostSuffixes: ['deepseek.com'] },
  { envPrefix: 'MOONSHOT_API_KEY', allowedHostSuffixes: ['moonshot.cn', 'moonshot.ai'] },
  { envPrefix: 'ZHIPU_API_KEY', allowedHostSuffixes: ['bigmodel.cn', 'zhipuai.cn'] },
  { envPrefix: 'ZHIPUAI_API_KEY', allowedHostSuffixes: ['bigmodel.cn', 'zhipuai.cn'] },
  { envPrefix: 'DASHSCOPE_API_KEY', allowedHostSuffixes: ['aliyuncs.com'] },
  { envPrefix: 'MINIMAX_API_KEY', allowedHostSuffixes: ['minimax.chat', 'minimaxi.com', 'minimax.io'] },
  { envPrefix: 'XAI_API_KEY', allowedHostSuffixes: ['x.ai'] },
  { envPrefix: 'MISTRAL_API_KEY', allowedHostSuffixes: ['mistral.ai'] },
  { envPrefix: 'GROQ_API_KEY', allowedHostSuffixes: ['groq.com'] },
  { envPrefix: 'TOGETHER_API_KEY', allowedHostSuffixes: ['together.xyz'] },
  { envPrefix: 'FIREWORKS_API_KEY', allowedHostSuffixes: ['fireworks.ai'] },
  { envPrefix: 'COHERE_API_KEY', allowedHostSuffixes: ['cohere.com', 'cohere.ai'] },
  { envPrefix: 'PERPLEXITY_API_KEY', allowedHostSuffixes: ['perplexity.ai'] },
  { envPrefix: 'SILICONFLOW_API_KEY', allowedHostSuffixes: ['siliconflow.cn', 'siliconflow.com'] },
  { envPrefix: 'VOLCENGINE_API_KEY', allowedHostSuffixes: ['volces.com', 'volcengine.com'] },
  { envPrefix: 'ARK_API_KEY', allowedHostSuffixes: ['volces.com', 'volcengine.com'] },
  { envPrefix: 'BAIDU_API_KEY', allowedHostSuffixes: ['baidubce.com'] },
  { envPrefix: 'QIANFAN_API_KEY', allowedHostSuffixes: ['baidubce.com'] },
  { envPrefix: 'HUNYUAN_API_KEY', allowedHostSuffixes: ['tencentcloudapi.com', 'hunyuan.cloud.tencent.com'] },
  { envPrefix: 'CEREBRAS_API_KEY', allowedHostSuffixes: ['cerebras.ai'] },
  { envPrefix: 'SAMBANOVA_API_KEY', allowedHostSuffixes: ['sambanova.ai'] },
  { envPrefix: 'NOVITA_API_KEY', allowedHostSuffixes: ['novita.ai'] },
  { envPrefix: 'HUGGINGFACE_API_KEY', allowedHostSuffixes: ['huggingface.co'] },
  { envPrefix: 'HF_INFERENCE_API_KEY', allowedHostSuffixes: ['huggingface.co'] },
  { envPrefix: 'OLLAMA_API_KEY', allowedHostSuffixes: ['ollama.com'], allowLoopback: true },
  { envPrefix: 'LMSTUDIO_API_KEY', allowedHostSuffixes: [], allowLoopback: true },
  { envPrefix: 'VLLM_API_KEY', allowedHostSuffixes: [], allowLoopback: true },
];

function isAllowedProviderApiKeyEnvForTarget(
  envName: string,
  kind: RealApiProviderKind,
  targetBaseUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  const check = validateProviderApiKeyEnv(envName);
  if (!check.ok) return false;
  const matchedRule = VENDOR_ENV_ORIGIN_RULES.find(
    (rule) => check.name === rule.envPrefix || check.name.startsWith(`${rule.envPrefix}_`),
  );
  if (!matchedRule) return true;
  if (!targetBaseUrl) {
    return matchedRule.officialKind === kind || (matchedRule.allowLoopback === true && kind === 'custom');
  }
  let parsed: URL;
  try {
    parsed = new URL(targetBaseUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (matchedRule.allowLoopback && isLoopback) return true;
  if (parsed.protocol === 'https:' && (!parsed.port || parsed.port === '443')) {
    if (
      (matchedRule.officialKind && inferOfficialProviderFromBaseUrl(targetBaseUrl) === matchedRule.officialKind) ||
      matchedRule.allowedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
    ) {
      return true;
    }
  }
  const configuredBaseUrlVars = [...(matchedRule.baseUrlEnvs ?? []), 'LEAF_CUSTOM_GATEWAY_BASE_URL'];
  for (const baseUrlVar of configuredBaseUrlVars) {
    const rawConfigured = nonEmpty(env[baseUrlVar]);
    if (!rawConfigured) continue;
    try {
      if (new URL(rawConfigured).origin.toLowerCase() === parsed.origin.toLowerCase()) {
        return true;
      }
    } catch {
      // ignore invalid env URL
    }
  }
  return false;
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

export function parseProviderApiMode(raw: unknown): ProviderApiMode | undefined {
  const mode = nonEmpty(raw)?.toLowerCase();
  return mode === 'chat' || mode === 'responses' || mode === 'anthropic' ? mode : undefined;
}

export function inferOfficialProviderFromBaseUrl(
  baseUrl: string | undefined,
): RealApiProviderKind | undefined {
  if (!baseUrl) return undefined;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'generativelanguage.googleapis.com') {
      return 'gemini';
    }
    if (host === 'openai.com' || host.endsWith('.openai.com')) return 'openai';
    if (host === 'anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic';
  } catch {
    // ignore invalid URLs
  }
  return undefined;
}

export function isOfficialProviderBaseUrl(baseUrl: string | undefined): boolean {
  return inferOfficialProviderFromBaseUrl(baseUrl) !== undefined;
}

export function isRegularKeysFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_KEYS_FILE_BYTES) return false;
    if (process.platform !== 'win32') {
      if (st.nlink > 1 || (st.mode & KEYS_FILE_FORBIDDEN_MODE_MASK) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveProviderKeysCandidatePaths(
  env: NodeJS.ProcessEnv = process.env,
  explicitEnvProvided = false,
): string[] {
  const explicit = nonEmpty(env.LEAF_PROVIDER_KEYS_FILE);
  if (explicit) return [explicit];

  // Strict LEAF_DATA_DIR isolation: when LEAF_DATA_DIR is set, NEVER fall through to host HOME/.leaf.
  const dataDir = nonEmpty(env.LEAF_DATA_DIR);
  if (dataDir) {
    return [path.join(path.resolve(dataDir), 'provider-keys.json')];
  }

  const hasHomeHint =
    !explicitEnvProvided ||
    Boolean(
      nonEmpty(env.HOME) ||
        nonEmpty(env.USERPROFILE) ||
        nonEmpty(env.XDG_DATA_HOME) ||
        nonEmpty(env.LOCALAPPDATA),
    );
  if (!hasHomeHint) return [];

  const primary = path.join(resolveDefaultLocalDataDir({ env }), 'provider-keys.json');
  const candidates = [primary];

  const home = nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE);
  if (home) {
    const dotLeaf = path.join(home, '.leaf', 'provider-keys.json');
    if (dotLeaf !== primary) candidates.push(dotLeaf);
  }
  return candidates;
}

export function resolveDefaultProviderKeysFilePath(
  env: NodeJS.ProcessEnv = process.env,
  explicitEnvProvided = false,
): string | undefined {
  const explicit = nonEmpty(env.LEAF_PROVIDER_KEYS_FILE);
  if (explicit) return explicit;

  const candidates = resolveProviderKeysCandidatePaths(env, explicitEnvProvided);
  for (const candidate of candidates) {
    if (isRegularKeysFile(candidate)) return candidate;
  }
  return undefined;
}

export function statProviderKeysSignature(
  env: NodeJS.ProcessEnv = process.env,
  explicitEnvProvided = false,
): string {
  const candidates = resolveProviderKeysCandidatePaths(env, explicitEnvProvided);
  if (candidates.length === 0) return '';
  return candidates
    .map((candidate) => {
      try {
        const st = fs.lstatSync(candidate);
        if (
          st.isSymbolicLink() ||
          !st.isFile() ||
          st.size > MAX_KEYS_FILE_BYTES ||
          (process.platform !== 'win32' && (st.nlink > 1 || (st.mode & KEYS_FILE_FORBIDDEN_MODE_MASK) !== 0))
        ) {
          return `${candidate}:invalid`;
        }
        return `${candidate}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}:${st.mode}:${st.nlink}`;
      } catch {
        return `${candidate}:missing`;
      }
    })
    .join('\n');
}

function extractSlotHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && k.trim()) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractKeySlotInfo(
  slot: unknown,
  idx: number,
  kind: RealApiProviderKind,
  fallbackBaseUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): {
  id: string;
  apiKey?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  rejectedEnv: boolean;
} {
  if (!slot || typeof slot !== 'object' || Array.isArray(slot)) {
    return { id: `${kind}-${idx + 1}`, rejectedEnv: false };
  }
  const rec = slot as Record<string, unknown>;
  const id = nonEmpty(rec.id) ?? `${kind}-${idx + 1}`;
  const baseUrl = nonEmpty(rec.baseUrl);
  const effectiveTargetBaseUrl = baseUrl ?? fallbackBaseUrl;
  const envVar = nonEmpty(rec.apiKeyEnv);
  const inlineApiKey = nonEmpty(rec.apiKey);
  let resolvedEnvKey: string | undefined;
  let rejectedEnv = false;
  if (!inlineApiKey && envVar) {
    if (isAllowedProviderApiKeyEnvForTarget(envVar, kind, effectiveTargetBaseUrl, env)) {
      resolvedEnvKey = nonEmpty(env[envVar]);
    } else {
      rejectedEnv = true;
    }
  }
  const apiKey = inlineApiKey ?? resolvedEnvKey;
  const headers = extractSlotHeaders(rec.headers);
  return {
    id,
    ...(apiKey ? { apiKey } : {}),
    ...(!inlineApiKey && envVar && !rejectedEnv ? { apiKeyEnv: envVar } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(headers ? { headers } : {}),
    rejectedEnv,
  };
}

export function readProviderKeysFile(
  filePath: string,
  env: NodeJS.ProcessEnv,
): ParsedProviderKeysFile {
  try {
    const rawText = readRegularFileStrictSync(filePath, {
      maxBytes: MAX_KEYS_FILE_BYTES,
      forbidHardlinks: true,
      forbiddenModeMask: KEYS_FILE_FORBIDDEN_MODE_MASK,
    });
    const parsed = JSON.parse(rawText) as {
      defaultProvider?: unknown;
      activeProvider?: unknown;
      providers?: Record<string, unknown>;
      slots?: unknown[];
      baseUrl?: unknown;
    };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY_KEYS_FILE;
    const rawDefaultProvider = nonEmpty(parsed.defaultProvider) ?? nonEmpty(parsed.activeProvider);
    const defaultProvider = rawDefaultProvider
      ? PROVIDER_KIND_ALIASES[rawDefaultProvider.toLowerCase()]
      : undefined;
    const kinds: RealApiProviderKind[] = [];
    const byKind = new Map<RealApiProviderKind, ProviderKeysFileEntry>();

    for (const [k, rawBlock] of Object.entries(parsed.providers ?? {})) {
      const kind = PROVIDER_KIND_ALIASES[k.trim().toLowerCase()];
      if (!kind || !rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
      const block = rawBlock as Record<string, unknown>;
      const blockBaseUrl = nonEmpty(block.baseUrl);
      const blockApiMode = parseProviderApiMode(block.apiMode);
      const blockModel = nonEmpty(block.model);
      const blockHeaders = extractSlotHeaders(block.headers);
      const blockApiKeyEnv = nonEmpty(block.apiKeyEnv);
      const inlineBlockApiKey = nonEmpty(block.apiKey);
      let blockEnvRejected = false;
      let resolvedBlockEnvKey: string | undefined;
      if (!inlineBlockApiKey && blockApiKeyEnv) {
        if (isAllowedProviderApiKeyEnvForTarget(blockApiKeyEnv, kind, blockBaseUrl, env)) {
          resolvedBlockEnvKey = nonEmpty(env[blockApiKeyEnv]);
        } else {
          blockEnvRejected = true;
        }
      }
      const blockApiKey = inlineBlockApiKey ?? resolvedBlockEnvKey;

      const rawSlots = Array.isArray(block.slots) ? block.slots : [];
      const slotInfos = rawSlots.map((s, idx) => extractKeySlotInfo(s, idx, kind, blockBaseUrl, env));
      const hasRejectedEnvSlot = blockEnvRejected || slotInfos.some((s) => s.rejectedEnv);
      const validSlots: KeySlotConfig[] = slotInfos
        .filter((s) => Boolean(s.apiKey))
        .map((s) => ({
          id: s.id,
          ...(s.apiKey ? { apiKey: s.apiKey } : {}),
          ...(s.baseUrl ?? blockBaseUrl ? { baseUrl: s.baseUrl ?? blockBaseUrl } : {}),
          ...(blockHeaders || s.headers
            ? { headers: { ...(blockHeaders ?? {}), ...(s.headers ?? {}) } }
            : {}),
        }));
      const firstValidSlot = slotInfos.find((s) => Boolean(s.apiKey));
      const firstSlotWithUrl = slotInfos.find((s) => !s.rejectedEnv && Boolean(s.baseUrl));

      const apiKey = firstValidSlot?.apiKey ?? blockApiKey;
      const baseUrl = firstValidSlot?.baseUrl ?? firstSlotWithUrl?.baseUrl ?? blockBaseUrl;
      const headers =
        blockHeaders || firstValidSlot?.headers
          ? { ...(blockHeaders ?? {}), ...(firstValidSlot?.headers ?? {}) }
          : undefined;
      const hasSlots = Boolean(firstValidSlot);
      const hasCreds = Boolean(apiKey);

      if (hasCreds || baseUrl || blockApiMode || headers) {
        const existing = byKind.get(kind);
        if (!existing || (!existing.hasCreds && hasCreds)) {
          byKind.set(kind, {
            ...(apiKey ? { apiKey } : {}),
            ...(baseUrl ? { baseUrl } : {}),
            ...(blockApiMode ? { apiMode: blockApiMode } : {}),
            ...(blockModel ? { model: blockModel } : {}),
            ...(headers ? { headers } : {}),
            hasSlots,
            hasCreds,
            ...(validSlots.length > 0 ? { validSlots } : {}),
            ...(hasRejectedEnvSlot ? { hasRejectedEnvSlot: true } : {}),
          });
        }
      }
      if (hasCreds && !kinds.includes(kind)) kinds.push(kind);
    }

    if (kinds.length === 0 && Array.isArray(parsed.slots) && parsed.slots.length > 0) {
      const topBaseUrl = nonEmpty(parsed.baseUrl);
      const slotInfos = parsed.slots.map((s, idx) => extractKeySlotInfo(s, idx, 'gemini', topBaseUrl, env));
      const hasRejectedEnvSlot = slotInfos.some((s) => s.rejectedEnv);
      const validSlots: KeySlotConfig[] = slotInfos
        .filter((s) => Boolean(s.apiKey))
        .map((s) => ({
          id: s.id,
          ...(s.apiKey ? { apiKey: s.apiKey } : {}),
          ...(s.baseUrl ?? topBaseUrl ? { baseUrl: s.baseUrl ?? topBaseUrl } : {}),
          ...(s.headers ? { headers: s.headers } : {}),
        }));
      const firstValidSlot = slotInfos.find((s) => Boolean(s.apiKey));
      if (firstValidSlot) {
        kinds.push('gemini');
        byKind.set('gemini', {
          apiKey: firstValidSlot.apiKey,
          baseUrl: firstValidSlot.baseUrl ?? topBaseUrl,
          ...(firstValidSlot.headers ? { headers: firstValidSlot.headers } : {}),
          hasSlots: true,
          hasCreds: true,
          ...(validSlots.length > 0 ? { validSlots } : {}),
          ...(hasRejectedEnvSlot ? { hasRejectedEnvSlot: true } : {}),
        });
      }
    }

    return {
      kinds,
      byKind,
      ...(defaultProvider ? { defaultProvider } : {}),
    };
  } catch {
    return EMPTY_KEYS_FILE;
  }
}

export function loadEffectiveProviderKeysEnv(
  env: NodeJS.ProcessEnv,
  explicitEnvProvided = false,
): {
  readonly keysFile: string | undefined;
  readonly fileData: ParsedProviderKeysFile;
  readonly effectiveEnv: NodeJS.ProcessEnv;
} {
  const keysFile = resolveDefaultProviderKeysFilePath(env, explicitEnvProvided);
  const fileData = keysFile ? readProviderKeysFile(keysFile, env) : EMPTY_KEYS_FILE;
  let effectiveEnv: NodeJS.ProcessEnv = env;
  if (keysFile && fileData.kinds.length > 0 && !nonEmpty(env.LEAF_PROVIDER_KEYS_FILE)) {
    effectiveEnv = { ...env, LEAF_PROVIDER_KEYS_FILE: keysFile };
  } else if (keysFile && fileData.kinds.length === 0 && nonEmpty(env.LEAF_PROVIDER_KEYS_FILE)) {
    const { LEAF_PROVIDER_KEYS_FILE: _dropped, ...rest } = env;
    effectiveEnv = rest;
  }
  return { keysFile, fileData, effectiveEnv };
}

export function readProviderEnvForKind(
  kind: RealApiProviderKind,
  env: NodeJS.ProcessEnv,
  fileData: ParsedProviderKeysFile,
): ResolvedProviderEnvInfo {
  const fileEntry = fileData.byKind.get(kind);
  if (kind === 'custom') {
    const customEnvApiKey = nonEmpty(env.LEAF_CUSTOM_GATEWAY_API_KEY);
    const openAiEnvApiKey = nonEmpty(env.OPENAI_API_KEY);
    const envBaseUrl =
      nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL) ?? nonEmpty(env.OPENAI_BASE_URL);
    const baseUrl = envBaseUrl ?? fileEntry?.baseUrl;
    const apiKey = customEnvApiKey ?? fileEntry?.apiKey ?? openAiEnvApiKey;
    const apiMode = parseProviderApiMode(env.LEAF_CUSTOM_GATEWAY_API_MODE) ?? fileEntry?.apiMode;
    const hasEnvCreds = Boolean(
      envBaseUrl && (customEnvApiKey || openAiEnvApiKey || nonEmpty(env.LEAF_CUSTOM_KEYS)),
    );
    return {
      apiKey,
      baseUrl,
      apiMode,
      fileEntry,
      hasEnvCreds,
      hasCreds: Boolean(hasEnvCreds || fileEntry?.hasCreds),
    };
  }
  const upper = kind.toUpperCase();
  const envApiKey =
    nonEmpty(env[`${upper}_API_KEY`]) ??
    (kind === 'gemini' ? nonEmpty(env.GOOGLE_API_KEY) : undefined);
  const apiKey = envApiKey ?? fileEntry?.apiKey;
  const baseUrl = nonEmpty(env[`${upper}_BASE_URL`]) ?? fileEntry?.baseUrl;
  const mode = kind === 'openai' ? nonEmpty(env.LEAF_OPENAI_API_MODE)?.toLowerCase() : undefined;
  const apiMode =
    (mode === 'chat' || mode === 'responses' ? mode : undefined) ??
    (kind === 'openai' && (fileEntry?.apiMode === 'chat' || fileEntry?.apiMode === 'responses')
      ? fileEntry.apiMode
      : undefined);
  const hasEnvCreds = Boolean(envApiKey || nonEmpty(env[`LEAF_${upper}_KEYS`]));
  return {
    apiKey,
    baseUrl,
    apiMode,
    fileEntry,
    hasEnvCreds,
    hasCreds: Boolean(hasEnvCreds || fileEntry?.hasCreds),
  };
}

function readProviderSettings(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const dbPath = nonEmpty(env.LEAF_STATE_DB);
  const dataDir = nonEmpty(env.LEAF_DATA_DIR);
  const settingsPath = nonEmpty(env.LEAF_SETTINGS_PATH) ??
    (!dbPath && dataDir ? path.join(dataDir, 'settings.json') : undefined);
  return readRuntimeSettings({ env, dbPath, settingsPath });
}

export function selectAutoConfiguredProviderKind(
  env: NodeJS.ProcessEnv,
  fileData: ParsedProviderKeysFile,
  settings = readProviderSettings(env),
): RealApiProviderKind | undefined {
  // Consult canonical active/default provider selection BEFORE auto-priority
  const envActiveRaw =
    nonEmpty(env.LEAF_ACTIVE_PROVIDER) ??
    nonEmpty(env.LEAF_DEFAULT_PROVIDER) ??
    nonEmpty(env.LEAF_PROVIDER);
  const envActive = envActiveRaw ? PROVIDER_KIND_ALIASES[envActiveRaw.toLowerCase()] : undefined;
  if (envActive && readProviderEnvForKind(envActive, env, fileData).hasCreds) {
    return envActive;
  }
  // Environment-only credentials have no slot to mark as default in provider-keys.json.
  const selected = nonEmpty(settings.activeProviderKind)?.toLowerCase();
  const active = selected && Object.hasOwn(PROVIDER_KIND_ALIASES, selected) ? PROVIDER_KIND_ALIASES[selected] : undefined;
  if (active && readProviderEnvForKind(active, env, fileData).hasCreds) return active;
  if (fileData.defaultProvider && readProviderEnvForKind(fileData.defaultProvider, env, fileData).hasCreds) {
    return fileData.defaultProvider;
  }
  const fromEnv = (['openai', 'anthropic', 'gemini', 'custom'] as const).find(
    (k) => readProviderEnvForKind(k, env, fileData).hasEnvCreds,
  );
  if (fromEnv) return fromEnv;
  if (fileData.kinds.length > 0) return fileData.kinds[0];
  return (['openai', 'anthropic', 'gemini', 'custom'] as const).find(
    (k) => readProviderEnvForKind(k, env, fileData).hasCreds,
  );
}

export function defaultModelForApiProviderKind(
  kind: RealApiProviderKind,
  baseUrl?: string,
): string | undefined {
  const effectiveKind = baseUrl ? inferOfficialProviderFromBaseUrl(baseUrl) : kind;
  if (effectiveKind === 'openai' || effectiveKind === 'anthropic' || effectiveKind === 'gemini') {
    return OFFICIAL_PROVIDER_DEFAULT_MODELS[effectiveKind];
  }
  return undefined;
}

export function resolveConfiguredProviderModel(
  kind: RealApiProviderKind,
  env: NodeJS.ProcessEnv = process.env,
  explicitEnvProvided = false,
): string | undefined {
  const { fileData, effectiveEnv } = loadEffectiveProviderKeysEnv(env, explicitEnvProvided);
  const info = readProviderEnvForKind(kind, effectiveEnv, fileData);
  return nonEmpty(info.fileEntry?.model) ?? defaultModelForApiProviderKind(kind, info.baseUrl);
}

export function hasNonOfficialProxyProvider(
  kind: RealApiProviderKind,
  env: NodeJS.ProcessEnv,
  fileData: ParsedProviderKeysFile,
): boolean {
  const info = readProviderEnvForKind(kind, env, fileData);
  return info.hasCreds && Boolean(info.baseUrl && !isOfficialProviderBaseUrl(info.baseUrl));
}

export function buildModelProviderConfigForKind(opts: {
  kind: RealApiProviderKind;
  effectiveEnv: NodeJS.ProcessEnv;
  fileData: ParsedProviderKeysFile;
  contextWindow?: number;
  piAiRuntime?: PiAiRuntime;
  retry?: CommonProviderOptions['retry'];
  headers?: Record<string, string>;
}): { readonly envInfo: ResolvedProviderEnvInfo; readonly config: ModelProviderConfig } {
  const envInfo = readProviderEnvForKind(opts.kind, opts.effectiveEnv, opts.fileData);
  const needsInlineFileKey =
    !envInfo.hasEnvCreds && !envInfo.fileEntry?.hasSlots && Boolean(envInfo.fileEntry?.apiKey);
  const mergedHeaders =
    envInfo.fileEntry?.headers || opts.headers
      ? { ...(envInfo.fileEntry?.headers ?? {}), ...(opts.headers ?? {}) }
      : undefined;
  const config = {
    kind: opts.kind,
    env: opts.effectiveEnv,
    ...(opts.contextWindow !== undefined ? { contextWindow: opts.contextWindow } : {}),
    ...(needsInlineFileKey ? { apiKey: envInfo.fileEntry!.apiKey } : {}),
    ...(envInfo.baseUrl ? { baseUrl: envInfo.baseUrl } : {}),
    ...(envInfo.apiMode ? { apiMode: envInfo.apiMode } : {}),
    ...(opts.piAiRuntime ? { piAiRuntime: opts.piAiRuntime } : {}),
    ...(opts.retry !== undefined ? { retry: opts.retry } : {}),
    ...(mergedHeaders ? { headers: mergedHeaders } : {}),
  } as ModelProviderConfig;
  return { envInfo, config };
}
