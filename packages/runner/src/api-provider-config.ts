// Provider configuration and model normalization shared by the OAR runtime and CLI probes.
import { parseTestForceDriver } from '../../platform/src/index.ts';
import {
  type CommonProviderOptions, type ModelProviderConfig, type PiAiRuntime,
} from './pi-core/provider.ts';
import {
  DEFAULT_AISTUDIO_CONTEXT_WINDOW,
} from './pi-core/key-pool.ts';
import { resolveModelDefaultContextWindow } from './pi-core/model-capabilities.ts';
import {
  PROVIDER_KIND_ALIASES,
  buildModelProviderConfigForKind,
  hasNonOfficialProxyProvider,
  loadEffectiveProviderKeysEnv,
  readProviderEnvForKind,
  readProviderKeysFile,
  resolveDefaultProviderKeysFilePath,
  selectAutoConfiguredProviderKind,
  type RealApiProviderKind,
} from './provider-keys-resolver.ts';
import { stripApiModelPrefix } from '../../platform/src/index.ts';

export { resolveDefaultProviderKeysFilePath };

export type ApiProviderKind = 'openai' | 'anthropic' | 'gemini' | 'custom' | 'mock';
export interface ResolveApiProviderConfigOptions {
  readonly model?: string | null; readonly env?: NodeJS.ProcessEnv; readonly providerConfig?: ModelProviderConfig;
  readonly piAiRuntime?: PiAiRuntime; readonly retry?: CommonProviderOptions['retry'];
  readonly headers?: Record<string, string>; readonly contextWindow?: number;
}
export interface ResolvedApiProviderConfig {
  readonly kind: ApiProviderKind; readonly config: ModelProviderConfig; readonly upstreamModel?: string;
  readonly baseUrl?: string; readonly apiMode?: 'chat' | 'responses' | 'anthropic';
  readonly contextWindow: number; readonly hasCredentials: boolean;
}

const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);
const parsePositiveInt = (v: unknown): number | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
  if (typeof v === 'string' && v.trim().length > 0) {
    const n = Number(v.trim());
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  }
  return undefined;
};
const defaultContextWindowForKind = (
  kind: ApiProviderKind,
  model?: string,
  baseUrl?: string,
): number =>
  resolveModelDefaultContextWindow(kind, model, {
    baseUrl,
    defaultAiStudioWindow: DEFAULT_AISTUDIO_CONTEXT_WINDOW,
  });
export function normalizeApiHarnessModelName(rawModel: string | null | undefined): string | undefined {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed) return undefined;
  return stripApiModelPrefix(trimmed) || undefined;
}
function parseModelPrefixKind(rawModel: string | null | undefined): ApiProviderKind | undefined {
  const norm = normalizeApiHarnessModelName(rawModel);
  if (!norm) return undefined;
  const slash = norm.indexOf('/');
  if (slash <= 0) return undefined;
  const prefix = norm.slice(0, slash).trim().toLowerCase();
  if (prefix === 'mock') return 'mock';
  return PROVIDER_KIND_ALIASES[prefix] ?? 'custom';
}
function inferUnconfiguredFallbackKind(rawModel: string | null | undefined): RealApiProviderKind {
  const norm = normalizeApiHarnessModelName(rawModel)?.trim().toLowerCase();
  if (!norm) return 'openai';
  if (norm.startsWith('claude-') || norm === 'claude') return 'anthropic';
  if (norm.startsWith('gemini-') || norm === 'gemini') return 'gemini';
  return 'openai';
}
function resolveUpstreamModel(rawModel: string | null | undefined, kind: ApiProviderKind): string | undefined {
  const norm = normalizeApiHarnessModelName(rawModel);
  if (!norm) return undefined;
  const slash = norm.indexOf('/');
  if (slash <= 0) return norm;
  const prefix = norm.slice(0, slash).trim().toLowerCase();
  const rest = norm.slice(slash + 1).trim() || norm;
  if (kind === 'custom') return prefix === 'custom' || prefix === 'openai-compatible' ? rest : norm;
  if (kind === 'mock') return prefix === 'mock' ? rest : norm;
  return PROVIDER_KIND_ALIASES[prefix] === kind ? rest : norm;
}
export function resolveApiProviderConfigFromEnv(opts: ResolveApiProviderConfigOptions = {}): ResolvedApiProviderConfig {
  const env = opts.env ?? process.env;
  if (opts.providerConfig) {
    const pc = opts.providerConfig;
    if (pc.kind === 'mock') {
      const contextWindow = parsePositiveInt(opts.contextWindow) ?? parsePositiveInt(env.LEAF_CONTEXT_WINDOW) ?? defaultContextWindowForKind('mock');
      return { kind: 'mock', config: pc, upstreamModel: resolveUpstreamModel(opts.model, 'mock'), contextWindow, hasCredentials: true };
    }
    const kind: RealApiProviderKind = pc.kind === 'openai-compatible' ? 'custom' : pc.kind;
    const rawEffectiveEnv = pc.env ?? env;
    const { fileData, effectiveEnv } = loadEffectiveProviderKeysEnv(
      rawEffectiveEnv,
      Boolean(pc.env || opts.env !== undefined),
    );
    const envInfo = readProviderEnvForKind(kind, effectiveEnv, fileData);
    const resolvedBaseUrl = nonEmpty(pc.baseUrl) ?? envInfo.baseUrl;
    const upstreamModel = resolveUpstreamModel(opts.model, kind);
    const resolvedContextWindow =
      parsePositiveInt(opts.contextWindow) ??
      parsePositiveInt(pc.contextWindow) ??
      parsePositiveInt(effectiveEnv.LEAF_CONTEXT_WINDOW) ??
      defaultContextWindowForKind(kind, upstreamModel, resolvedBaseUrl);
    const mergedHeaders =
      envInfo.fileEntry?.headers || opts.headers || pc.headers
        ? { ...(envInfo.fileEntry?.headers ?? {}), ...(opts.headers ?? {}), ...(pc.headers ?? {}) }
        : undefined;
    const hasExplicitPool =
      Boolean(pc.keyPool && pc.keyPool.snapshot().totalSlots > 0) ||
      Boolean(
        pc.keyPoolConfig &&
          ((pc.keyPoolConfig.slots && pc.keyPoolConfig.slots.length > 0) ||
            (pc.keyPoolConfig.configPath && readProviderKeysFile(pc.keyPoolConfig.configPath, effectiveEnv).kinds.length > 0) ||
            (pc.keyPoolConfig.envKeysVar && nonEmpty(effectiveEnv[pc.keyPoolConfig.envKeysVar]))),
      );
    const needsInlineFileKey =
      !nonEmpty(pc.apiKey) &&
      !hasExplicitPool &&
      !envInfo.hasEnvCreds &&
      !envInfo.fileEntry?.hasSlots &&
      Boolean(envInfo.fileEntry?.apiKey);
    const explicitPcApiMode = 'apiMode' in pc && pc.apiMode !== undefined ? pc.apiMode : undefined;
    const resolvedApiMode = explicitPcApiMode ?? envInfo.apiMode;
    const config = {
      ...pc,
      env: effectiveEnv,
      contextWindow: resolvedContextWindow,
      ...(resolvedBaseUrl && !nonEmpty(pc.baseUrl) ? { baseUrl: resolvedBaseUrl } : {}),
      ...(envInfo.apiMode && !explicitPcApiMode ? { apiMode: envInfo.apiMode } : {}),
      ...(needsInlineFileKey ? { apiKey: envInfo.fileEntry!.apiKey } : {}),
      ...(opts.piAiRuntime && !pc.piAiRuntime ? { piAiRuntime: opts.piAiRuntime } : {}),
      ...(opts.retry !== undefined && pc.retry === undefined ? { retry: opts.retry } : {}),
      ...(mergedHeaders ? { headers: mergedHeaders } : {}),
    } as ModelProviderConfig;
    const hasEnvCredsForPc =
      kind === 'custom'
        ? Boolean((resolvedBaseUrl && (envInfo.apiKey || nonEmpty(effectiveEnv.LEAF_CUSTOM_KEYS))) || fileData.kinds.includes('custom'))
        : envInfo.hasCreds;
    const hasCredentials = Boolean(nonEmpty(pc.apiKey) || hasExplicitPool || hasEnvCredsForPc);
    return {
      kind, config, upstreamModel: resolveUpstreamModel(opts.model, kind), baseUrl: resolvedBaseUrl,
      apiMode: resolvedApiMode, contextWindow: resolvedContextWindow, hasCredentials,
    };
  }
  const { fileData, effectiveEnv } = loadEffectiveProviderKeysEnv(env, opts.env !== undefined);
  const forcedTest = parseTestForceDriver(effectiveEnv.LEAF_TEST_FORCE_DRIVER);
  const explicitEnv =
    (forcedTest?.kind === 'mock'
      ? 'mock'
      : forcedTest?.kind === 'api' && forcedTest.apiProviderHint
        ? forcedTest.apiProviderHint
        : undefined) ?? nonEmpty(effectiveEnv.LEAF_MODEL_PROVIDER)?.toLowerCase();
  const explicitKind: ApiProviderKind | undefined =
    explicitEnv === 'mock' ? 'mock' : explicitEnv ? PROVIDER_KIND_ALIASES[explicitEnv] : undefined;
  const modelPrefixKind = parseModelPrefixKind(opts.model);
  const autoEnvKind = selectAutoConfiguredProviderKind(effectiveEnv, fileData);
  let kind: ApiProviderKind;
  if (explicitKind) {
    kind = explicitKind;
  } else if (modelPrefixKind === 'mock') {
    kind = 'mock';
  } else if (autoEnvKind === 'custom') {
    // A relay's model ID can start with an official provider even when its key is still installed.
    kind = 'custom';
  } else if (modelPrefixKind) {
    const prefixHasCreds = readProviderEnvForKind(modelPrefixKind, effectiveEnv, fileData).hasCreds;
    if (prefixHasCreds) {
      kind = modelPrefixKind;
    } else if (hasNonOfficialProxyProvider('custom', effectiveEnv, fileData)) {
      kind = 'custom';
    } else if (autoEnvKind && hasNonOfficialProxyProvider(autoEnvKind, effectiveEnv, fileData)) {
      kind = autoEnvKind;
    } else {
      kind = modelPrefixKind;
    }
  } else {
    kind = autoEnvKind ?? inferUnconfiguredFallbackKind(opts.model);
  }
  const upstreamModel = resolveUpstreamModel(opts.model, kind);
  if (kind === 'mock') {
    const resolvedContextWindow =
      parsePositiveInt(opts.contextWindow) ??
      parsePositiveInt(effectiveEnv.LEAF_CONTEXT_WINDOW) ??
      defaultContextWindowForKind('mock', upstreamModel);
    return {
      kind: 'mock', config: { kind: 'mock', steps: [{ text: 'ok' }] },
      upstreamModel, contextWindow: resolvedContextWindow, hasCredentials: explicitKind === 'mock' || modelPrefixKind === 'mock',
    };
  }
  const preliminaryEnvInfo = readProviderEnvForKind(kind, effectiveEnv, fileData);
  const resolvedContextWindow =
    parsePositiveInt(opts.contextWindow) ??
    parsePositiveInt(effectiveEnv.LEAF_CONTEXT_WINDOW) ??
    defaultContextWindowForKind(kind, upstreamModel, preliminaryEnvInfo.baseUrl);
  // Leave apiKey unset when resolving from env/slots so createModelProvider prefers KeyPool failover (LEAF_PROVIDER_KEYS_FILE / LEAF_*_KEYS) and falls back to single env key automatically.
  const { envInfo, config } = buildModelProviderConfigForKind({
    kind,
    effectiveEnv,
    fileData,
    contextWindow: resolvedContextWindow,
    piAiRuntime: opts.piAiRuntime,
    retry: opts.retry,
    headers: opts.headers,
  });
  return {
    kind,
    config,
    upstreamModel,
    baseUrl: envInfo.baseUrl,
    apiMode: envInfo.apiMode,
    contextWindow: resolvedContextWindow,
    hasCredentials: envInfo.hasCreds,
  };
}
