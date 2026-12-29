import { stripApiModelPrefix, type PiApiName } from '../../../platform/src/model-effort.ts';
import { resolvePiAiEntrypoint } from '../../../platform/src/pi-ai-entrypoint.ts';
import { isLoopbackBaseUrl } from '../../../platform/src/provider-url.ts';
import { safeParseJson } from '../../../store/src/json.ts';
import { matchDefaultModelPricing, PROVIDER_FALLBACK_PRICING } from '../../../store/src/turn-telemetry-ro.ts';
export { isLoopbackBaseUrl, resolvePiAiEntrypoint };
export { probePiAiAvailable } from '../../../platform/src/pi-ai-entrypoint.ts';
export { stripApiModelPrefix, usesGoogleThinkingLevel, type PiApiName } from '../../../platform/src/model-effort.ts';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface PiAiRuntime {
  normalizeContext: (ctx: Record<string, unknown>) => unknown;
  loadApi: (api: PiApiName) => Promise<{
    stream: (
      model: Record<string, unknown>,
      ctx: unknown,
      opts?: Record<string, unknown>,
    ) => AsyncIterable<Record<string, unknown>> & { result(): Promise<Record<string, unknown>> };
  }>;
}

export interface ModelPricing {
  inputPerMillionCents: number;
  outputPerMillionCents: number;
  cacheReadPerMillionCents?: number;
  cacheWritePerMillionCents?: number;
}

export type PricingSource = 'local_free' | 'custom_override' | 'known_table' | 'provider_fallback' | 'unknown_custom';

export interface CostEstimateDetail {
  exactCents: number;
  pricingSource: PricingSource;
  /** True when a custom / third-party model has no configured or built-in pricing entry (never fabricated as $2.50/$10.00). */
  pricingUnknown: boolean;
}

function isOfficialOpenAiBaseUrl(baseUrl?: string): boolean {
  const raw = baseUrl?.trim();
  if (!raw) return true;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === 'openai.com' || host.endsWith('.openai.com') || host.endsWith('.openai.azure.com');
  } catch {
    return false;
  }
}

export interface EstimateCostOptions {
  pricing?: Record<string, ModelPricing>;
  env?: NodeJS.ProcessEnv;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  baseUrl?: string;
}

/**
 * Estimates exact non-negative fractional cost in USD cents along with pricing provenance.
 * - Loopback endpoints (Ollama, LM Studio, local vLLM, etc.) are local-free and always return `0`.
 * - Known built-in models (OpenAI, Anthropic, Gemini, xAI Grok, DeepSeek, Qwen, GLM, MiniMax, Kimi/Moonshot, Doubao, Llama, Mistral)
 *   use their reference rates unless overridden by `opts.pricing` or `LEAF_MODEL_PRICING_JSON`.
 * - Unknown custom / third-party OpenAI-compatible models return `exactCents: 0` with `pricingUnknown: true`
 *   instead of fabricating GPT-5 `$2.50/$10.00` charges that falsely trip workspace budget limits.
 */
export function estimateCostDetail(
  kind: 'openai' | 'anthropic' | 'gemini' | 'custom' | 'openai-compatible',
  model: string,
  inputTokens: number,
  outputTokens: number,
  opts?: EstimateCostOptions,
): CostEstimateDetail {
  if (isLoopbackBaseUrl(opts?.baseUrl)) {
    return { exactCents: 0, pricingSource: 'local_free', pricingUnknown: false };
  }
  const safeTok = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(v))
      : 0;
  const safeRate = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
  const finishExact = (raw: number): number => {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.round(raw * 1e6) / 1e6);
  };
  const normalizedKind = kind === 'openai-compatible' ? 'custom' : kind;
  const inTok = safeTok(inputTokens);
  const outTok = safeTok(outputTokens);
  const cacheReadTok = safeTok(opts?.cacheReadTokens);
  const cacheWriteTok = safeTok(opts?.cacheWriteTokens);
  const hasAnyTokens = inTok > 0 || outTok > 0 || cacheReadTok > 0 || cacheWriteTok > 0;
  const norm = stripApiModelPrefix(model).toLowerCase();
  const envTable = safeParseJson<Record<string, ModelPricing>>(
    (opts?.env ?? process.env).LEAF_MODEL_PRICING_JSON?.trim(),
  );
  for (const tbl of [opts?.pricing, envTable]) {
    if (!tbl) continue;
    const p =
      Object.entries(tbl).find(([k]) => k.toLowerCase() === norm)?.[1] ??
      Object.entries(tbl).find(([k]) => k !== 'default' && norm.includes(k.toLowerCase()))?.[1] ??
      tbl.default;
    if (p) {
      if (!hasAnyTokens) return { exactCents: 0, pricingSource: 'custom_override', pricingUnknown: false };
      const inRate = safeRate(p.inputPerMillionCents);
      const outRate = safeRate(p.outputPerMillionCents);
      const readRate = p.cacheReadPerMillionCents !== undefined
        ? safeRate(p.cacheReadPerMillionCents)
        : Math.round(inRate * (normalizedKind === 'openai' ? 0.5 : 0.1));
      const writeRate = p.cacheWritePerMillionCents !== undefined
        ? safeRate(p.cacheWritePerMillionCents)
        : (normalizedKind === 'anthropic' ? Math.round(inRate * 1.25) : inRate);
      return {
        exactCents: finishExact((inTok * inRate + outTok * outRate + cacheReadTok * readRate + cacheWriteTok * writeRate) / 1_000_000),
        pricingSource: 'custom_override',
        pricingUnknown: false,
      };
    }
  }
  const hit = matchDefaultModelPricing(norm);
  if (hit) {
    if (!hasAnyTokens) return { exactCents: 0, pricingSource: 'known_table', pricingUnknown: false };
    const [inRate, outRate, readRate, writeRate] = hit;
    return {
      exactCents: finishExact((inTok * inRate + outTok * outRate + cacheReadTok * readRate + cacheWriteTok * writeRate) / 1_000_000),
      pricingSource: 'known_table',
      pricingUnknown: false,
    };
  }
  if (normalizedKind === 'custom' || (normalizedKind === 'openai' && !isOfficialOpenAiBaseUrl(opts?.baseUrl))) {
    return { exactCents: 0, pricingSource: 'unknown_custom', pricingUnknown: true };
  }
  if (!hasAnyTokens) return { exactCents: 0, pricingSource: 'provider_fallback', pricingUnknown: false };
  const [inRate, outRate, readRate, writeRate] = PROVIDER_FALLBACK_PRICING[normalizedKind];
  return {
    exactCents: finishExact((inTok * inRate + outTok * outRate + cacheReadTok * readRate + cacheWriteTok * writeRate) / 1_000_000),
    pricingSource: 'provider_fallback',
    pricingUnknown: false,
  };
}

/**
 * Estimates exact non-negative fractional cost in USD cents (micro-cent precision, no minimum $0.01 floor).
 * Loopback endpoints (Ollama, LM Studio, local vLLM, etc.) are local-free and always return `0`.
 */
export function estimateExactCostCents(
  kind: 'openai' | 'anthropic' | 'gemini' | 'custom' | 'openai-compatible',
  model: string,
  inputTokens: number,
  outputTokens: number,
  opts?: EstimateCostOptions,
): number {
  return estimateCostDetail(kind, model, inputTokens, outputTokens, opts).exactCents;
}

/**
 * Estimates integer USD cents using unbiased nearest-cent rounding (zero minimum $0.01 floor).
 * Loopback endpoints are local-free and always return `0`.
 */
export function estimateCostCents(
  kind: 'openai' | 'anthropic' | 'gemini' | 'custom' | 'openai-compatible',
  model: string,
  inputTokens: number,
  outputTokens: number,
  opts?: EstimateCostOptions,
): number {
  const raw = estimateExactCostCents(kind, model, inputTokens, outputTokens, opts);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.round(raw));
}

const piAiCache = new Map<string, Promise<PiAiRuntime>>();

export { loadPiProviderBaseUrl } from '../../../platform/src/pi-ai-entrypoint.ts';

export function resetPiAiLoaderCacheForTest(): void {
  piAiCache.clear();
}

export async function loadPiAi(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<PiAiRuntime> {
  const entry = resolvePiAiEntrypoint(env, cwd);
  const cacheKey = entry ?? '__pkg__:@earendil-works/pi-ai';
  const cached = piAiCache.get(cacheKey);
  if (cached) return cached;

  const p = (async (): Promise<PiAiRuntime> => {
    if (!entry) {
      try {
        const pkg = '@earendil-works/pi-ai';
        const mod = (await import(pkg)) as {
          normalizeContext: PiAiRuntime['normalizeContext'];
          loadApi?: PiAiRuntime['loadApi'];
        };
        return {
          normalizeContext: mod.normalizeContext,
          loadApi: mod.loadApi ?? ((api) => import(`${pkg}/api/${api}`)),
        };
      } catch {
        const err = new Error(
          'Cannot resolve @earendil-works/pi-ai (install optional package @earendil-works/pi-ai or set LEAF_PI_AI_PATH)',
        ) as Error & { code?: string };
        err.code = 'PI_AI_NOT_INSTALLED';
        throw err;
      }
    }
    const mod = (await import(pathToFileURL(entry).href)) as {
      normalizeContext: PiAiRuntime['normalizeContext'];
      loadApi?: PiAiRuntime['loadApi'];
    };
    const distDir = path.dirname(entry);
    return {
      normalizeContext: mod.normalizeContext,
      loadApi:
        mod.loadApi ??
        ((api) => import(pathToFileURL(path.join(distDir, 'api', `${api}.js`)).href)),
    };
  })().catch((err) => {
    piAiCache.delete(cacheKey);
    throw err;
  });

  piAiCache.set(cacheKey, p);
  return p;
}
