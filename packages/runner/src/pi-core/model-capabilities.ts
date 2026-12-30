// Canonical model capability metadata for API-direct providers:
// reasoning support, output token hard caps, default context windows, and vendor effort/thinking mappings.

import { isLoopbackBaseUrl } from '../../../platform/src/provider-url.ts';
import { extractBareModelId, stripApiModelPrefix, type PiApiName } from '../../../platform/src/model-effort.ts';
export {
  DEFAULT_THINKING_BUDGETS, isReasoningModel, resolveGoogleThinkingOption, resolveOpenAiReasoningEffort,
  supportsOpenAiResponsesNoneEffort, type ActiveReasoningEffort, type ReasoningEffort,
} from '../../../platform/src/model-effort.ts';

const MIN_THINKING_BUDGET_TOKENS = 1024;
const THINKING_OUTPUT_HEADROOM_TOKENS = 4096;
const DEFAULT_MAX_OUTPUT_TOKENS = 32768;
const DEFAULT_CONTEXT_WINDOW_OUTPUT_RATIO = 0.25;
const MAX_CONTEXT_WINDOW_OUTPUT_RATIO = 0.75;
const INPUT_ESTIMATE_SAFETY_MARGIN_RATIO = 0.15;
/** Returns known hard max output token limit for the model, or `undefined` when unknown. */
export function resolveModelMaxOutputTokens(_api: PiApiName, modelId: string): number | undefined {
  const bare = extractBareModelId(modelId);
  if (!bare) return undefined;
  if (bare.startsWith('claude-')) {
    if (/^claude-3[.-]5-(?:sonnet|haiku)/.test(bare)) return 8_192;
    if (/^claude-3-(?:opus|sonnet|haiku)/.test(bare)) return 4_096;
    if (/^claude-opus-4(?:[.-][01])?(?:[-_]\d+|$)/.test(bare)) return 32_000;
    if (/^claude-(?:3[.-]7|[4-9])|^claude-(?:opus|sonnet|haiku)-[4-9]/.test(bare)) return 64_000;
    return undefined;
  }
  if (bare.startsWith('gemini-') || bare.startsWith('gemma-')) {
    if (/^gemini-(?:1\.5|2\.0)-/.test(bare)) return 8_192;
    if (/^gemini-(?:2\.5|[3-9]|[1-9]\d)|^gemini-flash-latest$|^gemini-flash-lite-latest$|^gemma-?4/.test(bare)) {
      return 65_536;
    }
    return undefined;
  }
  if (/^(?:gpt-4o|chatgpt-4o)(?:[-_./]|$)/.test(bare)) return 16_384;
  if (/^gpt-4\.1(?:[-_./]|$)/.test(bare)) return 32_768;
  if (/^(?:gpt-4-turbo|gpt-4(?:-0\d{3}|-32k)?|gpt-3\.5)(?:[-_./]|$)/.test(bare)) return 4_096;
  if (/^(?:o1|o3|o4|gpt-5|gpt-6|gpt-reserve|codex)(?:[-_./]|$)/.test(bare)) return 65_536;
  if (/^deepseek-(?:chat|v3)(?:[-_./:]|$)/.test(bare)) return 8_192;
  if (/^deepseek-(?:r1|reasoner)(?:[-_./:]|$)/.test(bare)) return 64_000;
  return undefined;
}

/**
 * Computes safe `(maxTokens, thinkingBudget)` bounded by model hard output limits, optional
 * `LEAF_MAX_OUTPUT_TOKENS`, and effective `contextWindow` headroom (preventing `max_tokens` from
 * filling small context windows or violating strict `input_tokens + max_tokens <= context_window`
 * endpoints, as well as preventing unconditional `36864` overflow on <=32k output models).
 */
export function resolveOutputAndThinkingBudget(opts: {
  api: PiApiName;
  modelId: string;
  requestedMaxTokens?: number;
  envMaxOutputTokens?: string;
  rawThinkingBudget?: number;
  contextWindow?: number;
  estimatedInputTokens?: number;
}): { maxTokens: number; thinkingBudget?: number } {
  const modelCap = resolveModelMaxOutputTokens(opts.api, opts.modelId);
  const rawEnv = opts.envMaxOutputTokens?.trim();
  const parsedEnv = rawEnv ? Number(rawEnv) : NaN;
  const envCap = Number.isFinite(parsedEnv) && parsedEnv > 0 ? Math.floor(parsedEnv) : undefined;
  const requested =
    typeof opts.requestedMaxTokens === 'number' && Number.isFinite(opts.requestedMaxTokens) && opts.requestedMaxTokens > 0
      ? Math.floor(opts.requestedMaxTokens)
      : undefined;
  const contextWindow =
    typeof opts.contextWindow === 'number' && Number.isFinite(opts.contextWindow) && opts.contextWindow > 0
      ? Math.floor(opts.contextWindow)
      : undefined;
  const estimatedInputTokens =
    typeof opts.estimatedInputTokens === 'number' &&
    Number.isFinite(opts.estimatedInputTokens) &&
    opts.estimatedInputTokens >= 0
      ? Math.ceil(opts.estimatedInputTokens)
      : undefined;

  // Hard ceiling: smallest of known model cap and explicit env cap; for unknown models without
  // explicit env/request > 32k, keep default 32768 ceiling so effort='max' never jumps to 36864.
  let hardCap: number;
  if (modelCap !== undefined && envCap !== undefined) hardCap = Math.min(modelCap, envCap);
  else if (modelCap !== undefined) hardCap = modelCap;
  else if (envCap !== undefined) hardCap = envCap;
  else hardCap = Math.max(DEFAULT_MAX_OUTPUT_TOKENS, requested ?? 0);

  let windowDefaultCap: number | undefined;
  if (contextWindow !== undefined) {
    windowDefaultCap = Math.max(1, Math.floor(contextWindow * DEFAULT_CONTEXT_WINDOW_OUTPUT_RATIO));
    let windowHardCap = Math.max(1, Math.floor(contextWindow * MAX_CONTEXT_WINDOW_OUTPUT_RATIO));
    if (estimatedInputTokens !== undefined) {
      const rawRemaining = Math.max(0, contextWindow - estimatedInputTokens);
      const margin = Math.ceil(estimatedInputTokens * INPUT_ESTIMATE_SAFETY_MARGIN_RATIO);
      const remainingCap =
        rawRemaining > margin
          ? rawRemaining - margin
          : Math.max(1, Math.floor(rawRemaining * 0.5));
      windowHardCap = Math.min(windowHardCap, remainingCap);
    }
    hardCap = Math.min(hardCap, windowHardCap);
  }

  const defaultBase = Math.min(
    DEFAULT_MAX_OUTPUT_TOKENS,
    hardCap,
    ...(windowDefaultCap !== undefined ? [windowDefaultCap] : []),
  );
  const baseMaxTokens = requested !== undefined ? Math.min(requested, hardCap) : defaultBase;

  if (opts.rawThinkingBudget === undefined) {
    return { maxTokens: baseMaxTokens };
  }

  const maxAllowedBudget = Math.max(MIN_THINKING_BUDGET_TOKENS, hardCap - THINKING_OUTPUT_HEADROOM_TOKENS);
  const effectiveBudget = Math.min(opts.rawThinkingBudget, maxAllowedBudget);
  const targetMaxTokens = Math.max(baseMaxTokens, effectiveBudget + THINKING_OUTPUT_HEADROOM_TOKENS);
  const maxTokens = Math.min(hardCap, targetMaxTokens);
  // Guarantee thinkingBudget < maxTokens for Anthropic/Gemini thinking APIs.
  const finalBudget = maxTokens > MIN_THINKING_BUDGET_TOKENS
    ? Math.min(effectiveBudget, maxTokens - 1)
    : undefined;
  return { maxTokens, ...(finalBudget !== undefined ? { thinkingBudget: finalBudget } : {}) };
}

/**
 * Model-aware default context window resolution for API paths (replaces binary `gemini ? 400k : 200k`).
 */
export function resolveModelDefaultContextWindow(
  providerKind: string,
  modelId?: string,
  opts?: { baseUrl?: string; defaultAiStudioWindow?: number },
): number {
  const norm = stripApiModelPrefix(modelId ?? '').trim().toLowerCase();
  const bare = extractBareModelId(norm);
  const kind = providerKind.trim().toLowerCase();

  if (bare) {
    // Gemini
    if (/^gemini-1\.5-pro(?:[-_./]|$)/.test(bare)) return 2_000_000;
    if (/^gemini-(?:1\.5-flash|2\.0|2\.5|[3-9]|[1-9]\d)|^gemini-flash-latest$|^gemini-flash-lite-latest$|^gemma-?4/.test(bare)) {
      return 1_000_000;
    }
    // OpenAI
    if (/^gpt-4\.1(?:[-_./]|$)/.test(bare)) return 1_000_000;
    if (/^(?:gpt-4o|chatgpt-4o|gpt-4-turbo)(?:[-_./]|$)/.test(bare)) return 128_000;
    if (/^gpt-4-32k(?:[-_./]|$)/.test(bare)) return 32_768;
    if (/^gpt-4(?:-\d{4}|$)/.test(bare)) return 8_192;
    if (/^gpt-3\.5(?:[-_./]|$)/.test(bare)) return 16_384;
    if (/^codex(?:[-_./]|$)|-codex(?:[-_./]|$)/.test(bare)) return 272_000;
    if (/^(?:gpt-5|gpt-6|gpt-reserve)(?:[-_./]|$)/.test(bare)) return 400_000;
    if (/^(?:o1|o3|o4)(?:[-_./]|$)/.test(bare)) return 200_000;
    // Anthropic
    if (/^claude-/.test(bare)) {
      return /(?:^|[-_.\[])1m(?:\]|[-_.]|$)/.test(bare) ? 1_000_000 : 200_000;
    }
    // DeepSeek
    if (/^deepseek-(?:chat|reasoner|r1|v3)(?:[-_./:]|$)/.test(bare)) return 64_000;
    // Ollama / local tagged models (e.g. qwen2.5:7b, llama3.2:latest, mistral:7b)
    if (bare.includes(':')) return 32_768;
  }

  if (isLoopbackBaseUrl(opts?.baseUrl)) {
    return 32_768;
  }
  if (kind === 'gemini' || kind === 'aistudio' || /gemini/i.test(norm)) {
    return opts?.defaultAiStudioWindow ?? 1_000_000;
  }
  if (kind === 'custom' || kind === 'openai-compatible') {
    return 128_000;
  }
  return 200_000;
}
