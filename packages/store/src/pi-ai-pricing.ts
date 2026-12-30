// Narrow model-pricing leaf used by the Pi AI loader. Keep SQLite telemetry out of this path.

export type ModelPricingRateTuple = readonly [number, number, number, number];
export type ModelPricingEntry = readonly [string | RegExp, number, number, number, number];

// [pattern, inputPerMillionCents, outputPerMillionCents, cacheReadPerMillionCents, cacheWritePerMillionCents]
// Ordered most-specific pattern first (flash-lite/flash/nano/mini/opus-4-5+ before generic family prefixes).
// Shared with runner pricing (packages/runner/src/pi-core/pi-ai-loader.ts) so API billing and
// CLI subscription equivalent estimates stay aligned.
export const DEFAULT_MODEL_PRICING: ReadonlyArray<ModelPricingEntry> = [
  // OpenAI
  ['gpt-6-mini', 30, 240, 3, 30],
  ['gpt-6.3', 300, 1500, 30, 300],
  ['gpt-6', 250, 1250, 25, 250],
  ['gpt-5.4-nano', 20, 125, 2, 20],
  ['gpt-5.4-mini', 75, 450, 7.5, 75],
  [/gpt-5(?:\.\d+)?-nano(?:$|[/:_.-])/, 5, 40, 0.5, 5],
  [/gpt-5(?:\.\d+)?-mini(?:$|[/:_.-])/, 25, 200, 3, 25],
  ['gpt-5', 250, 1000, 25, 250],
  ['gpt-4.1-nano', 10, 40, 2.5, 10],
  ['gpt-4.1-mini', 40, 160, 10, 40],
  ['gpt-4.1', 200, 800, 50, 200],
  ['gpt-4o-mini', 15, 60, 8, 15],
  ['gpt-4o', 250, 1000, 125, 250],
  [/(?:^|[/:_-])o4-mini(?:$|[/:_.-])/, 110, 440, 27.5, 110],
  [/(?:^|[/:_-])o3-mini(?:$|[/:_.-])/, 110, 440, 55, 110],
  [/(?:^|[/:_-])o3-pro(?:$|[/:_.-])/, 2000, 8000, 2000, 2000],
  [/(?:^|[/:_-])o3(?:$|[/:_.-])/, 200, 800, 50, 200],
  [/(?:^|[/:_-])o1-mini(?:$|[/:_.-])/, 110, 440, 55, 110],
  [/(?:^|[/:_-])o1(?:$|[/:_.-])/, 1500, 6000, 750, 1500],
  // Anthropic
  [/opus-4[.-][5-9](?:$|[/:_.-])/, 500, 2500, 50, 625],
  ['opus', 1500, 7500, 150, 1875],
  ['sonnet', 300, 1500, 30, 375],
  [/haiku-4[.-][5-9](?:$|[/:_.-])/, 100, 500, 10, 125],
  ['haiku', 80, 400, 8, 100],
  // Google Gemini
  ['gemini-4-carbon', 300, 1500, 15, 300],
  ['gemini-4-neon', 75, 375, 7.5, 75],
  ['gemini-helium', 30, 120, 3, 30],
  ['gemini-4-helium', 30, 120, 3, 30],
  ['gemini-4-hydrogen', 15, 60, 2, 15],
  // Standard through 2026-12-31: https://aistudio.google.com/docs/pricing#gemini-3.8-flash
  ['gemini-3.8-flash', 75, 375, 7.5, 75],
  [/gemini-[^/]*flash-lite/, 10, 40, 1, 10],
  ['gemini-3-flash', 50, 300, 5, 50],
  ['gemini-2.5-flash', 30, 250, 3, 30],
  [/gemini-[^/]*flash/, 15, 60, 2, 15],
  ['gemini-', 125, 1000, 13, 125],
  // xAI Grok
  ['grok-code-fast', 20, 150, 2, 20],
  [/grok-4(?:[.-]\d+)?-fast/, 20, 50, 5, 20],
  ['grok-3-mini', 30, 50, 7.5, 30],
  ['grok-4', 300, 1500, 75, 300],
  ['grok-3', 300, 1500, 75, 300],
  ['grok-2', 200, 1000, 50, 200],
  ['grok-', 300, 1500, 75, 300],
  // DeepSeek (reference USD cents/1M: reasoner/r1 ~$0.55/$2.19, chat/v3 ~$0.27/$1.10)
  ['deepseek-reasoner', 55, 219, 14, 55],
  ['deepseek-r1', 55, 219, 14, 55],
  ['deepseek-chat', 27, 110, 7, 27],
  ['deepseek-v3', 27, 110, 7, 27],
  ['deepseek-coder', 27, 110, 7, 27],
  ['deepseek', 27, 110, 7, 27],
  // Qwen / Tongyi (reference USD cents/1M: max ~$1.60/$6.40, plus/coder ~$0.40/$1.20, turbo/flash ~$0.05/$0.20)
  ['qwen3-max', 160, 640, 32, 160],
  ['qwen-max', 160, 640, 32, 160],
  ['qwen3-coder', 40, 120, 8, 40],
  ['qwen-coder', 40, 120, 8, 40],
  ['qwen-plus', 40, 120, 8, 40],
  ['qwq', 40, 120, 8, 40],
  ['qwen-turbo', 5, 20, 1, 5],
  ['qwen-flash', 5, 20, 1, 5],
  ['qwen-long', 5, 20, 1, 5],
  ['qwen', 25, 80, 5, 25],
  // GLM / Zhipu (reference USD cents/1M: flash/air ~$0.10/$0.30, plus/4.5+ ~$0.60/$2.20, base ~$0.30/$1.00)
  ['glm-4.5-flash', 10, 30, 2, 10],
  ['glm-4-flash', 10, 30, 2, 10],
  ['glm-4.5-air', 10, 30, 2, 10],
  ['glm-4-air', 10, 30, 2, 10],
  ['glm-4-plus', 60, 220, 12, 60],
  ['glm-4.5', 60, 220, 12, 60],
  ['glm-4.6', 60, 220, 12, 60],
  ['glm-4.7', 60, 220, 12, 60],
  ['glm-5', 60, 220, 12, 60],
  ['glm-', 30, 100, 6, 30],
  // MiniMax (reference USD cents/1M: ~$0.30/$1.20)
  ['minimax-m2', 30, 120, 6, 30],
  ['minimax-m1', 30, 120, 6, 30],
  ['minimax-text', 30, 120, 6, 30],
  ['minimax', 30, 120, 6, 30],
  ['abab', 30, 120, 6, 30],
  // Moonshot / Kimi (reference USD cents/1M: ~$0.60/$2.50)
  ['kimi-k2', 60, 250, 15, 60],
  ['moonshot', 60, 250, 15, 60],
  ['kimi', 60, 250, 15, 60],
  // Doubao / Seed (reference USD cents/1M: ~$0.15/$0.60)
  ['doubao-', 15, 60, 3, 15],
  ['seed-', 15, 60, 3, 15],
  // Common open-weight models on OpenRouter / compatible APIs
  ['llama-', 20, 60, 4, 20],
  ['mistral', 25, 75, 5, 25],
];

export function matchDefaultModelPricing(model: string | null | undefined): ModelPricingRateTuple | null {
  const norm = (model ?? '').trim().toLowerCase();
  if (!norm) return null;
  for (const [pat, inRate, outRate, readRate, writeRate] of DEFAULT_MODEL_PRICING) {
    if (typeof pat === 'string' ? norm.includes(pat) : pat.test(norm)) {
      return [inRate, outRate, readRate, writeRate];
    }
  }
  return null;
}

// Shared with runner pricing when only the provider is known (CLI default model).
export const PROVIDER_FALLBACK_PRICING = {
  openai: [250, 1000, 125, 250], anthropic: [300, 1500, 30, 375], gemini: [125, 500, 13, 125],
} as const;

