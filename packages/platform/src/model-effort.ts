export type PiApiName = 'anthropic-messages' | 'openai-completions' | 'openai-responses' | 'google-generative-ai';

const API_PROVIDER_PREFIX_ALIASES: Readonly<Record<string, string>> = {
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

/**
 * Strips routing-only `api:` prefix (and, when `providerKind` is supplied, a matching
 * Leaf-synthesized `<provider>/` routing prefix from `api:<provider>/<model>`) before
 * passing a model string to an API provider.
 * Preserves bare model IDs and intentional vendor-qualified model IDs (e.g. OpenRouter
 * `anthropic/claude-3.5-sonnet` on a `custom` provider).
 */
export function stripApiModelPrefix(model: string, providerKind?: string | null): string {
  const trimmed = model.trim();
  if (!/^api:/i.test(trimmed)) return trimmed;
  const afterApi = trimmed.slice(4).trim();
  const rawKind = providerKind?.trim().toLowerCase();
  const normalizedKind = rawKind ? API_PROVIDER_PREFIX_ALIASES[rawKind] ?? rawKind : undefined;
  if (!normalizedKind) return afterApi;
  const slash = afterApi.indexOf('/');
  if (slash <= 0) return afterApi;
  const prefix = afterApi.slice(0, slash).trim().toLowerCase();
  const rest = afterApi.slice(slash + 1).trim();
  if (!rest) return afterApi;
  return API_PROVIDER_PREFIX_ALIASES[prefix] === normalizedKind ? rest : afterApi;
}

/** Matches upstream `@earendil-works/pi-ai` `google-shared.js:usesGoogleThinkingLevel`. */
export function usesGoogleThinkingLevel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return (
    /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
    /gemini-(?:[4-9]|[1-9]\d)/.test(id) ||
    id === 'gemini-flash-latest' ||
    id === 'gemini-flash-lite-latest' ||
    /gemma-?4/.test(id)
  );
}

export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'none' | 'off';
export type ActiveReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const DEFAULT_THINKING_BUDGETS: Readonly<Record<ActiveReasoningEffort, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768,
};

const GEMINI_25_PRO_MIN_THINKING_BUDGET = 128;

export function extractBareModelId(modelId: string): string {
  const id = stripApiModelPrefix(modelId).trim().toLowerCase();
  return id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id;
}

// Agy accepts the generic --effort flag for most model families (including
// gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen, and claude-*), while base
// selectors such as gemini-pro-orchestrator* reject it and pinned-effort
// variants (e.g. gemini-4-neon-high, gemini-4-carbon-high, claude-opus-5-5-high)
// encode effort directly in the model ID. Keep those effort-free across every
// Leaf entry point so agy CLI never rejects conflicting or unsupported flags.
const AGY_NO_EFFORT_PREFIXES = ['gemini-pro-orchestrator'] as const;
const AGY_PINNED_EFFORT_SUFFIX_RE = /-(?:minimal|low|medium|high|xhigh|max)$/;
const AGY_THREE_TIER_MODEL_RE = /^(?:gemini-4-carbon|claude-[a-z0-9._-]+-5-5)(?:$|-)/;
const AGY_FOUR_TIER_MODEL_RE = /^(?:gemini-4-neon|gemini-4-hydrogen|gemini-helium)(?:$|-)/;

export function isAgyNoEffortModel(modelId: string | null | undefined): boolean {
  if (typeof modelId !== 'string') return false;
  const bare = extractBareModelId(modelId);
  if (!bare) return false;
  if (AGY_NO_EFFORT_PREFIXES.some((prefix) => bare === prefix || bare.startsWith(`${prefix}-`))) return true;
  return AGY_PINNED_EFFORT_SUFFIX_RE.test(bare);
}

/**
 * Determines whether a specific `(api, modelId)` supports native reasoning/thinking parameters.
 * Strictly based on model capability — never short-circuited by caller `effort !== null`.
 */
export function isReasoningModel(api: PiApiName, modelId: string, _effort?: ActiveReasoningEffort | null): boolean {
  const id = stripApiModelPrefix(modelId).trim().toLowerCase();
  if (!id) return false;
  if (api === 'google-generative-ai') {
    return usesGoogleThinkingLevel(id) || /gemini-2\.5|thinking|reasoning/.test(id);
  }
  const bare = extractBareModelId(id);
  if (bare.startsWith('claude-')) {
    return /^claude-(?:3[.-]7|[4-9])|^claude-(?:opus|sonnet|haiku)-[4-9]/.test(bare);
  }
  return (
    usesGoogleThinkingLevel(id) ||
    /gemini-2\.5/.test(id) ||
    /^(?:o1|o3|o4|gpt-5|gpt-6|gpt-reserve|codex|deepseek-r1|deepseek-reasoner|qwq)(?:[-_./:]|$)/.test(bare) ||
    /(?:^|[-_./:])(?:thinking|reasoning|reasoner)(?:[-_./:]|$)/.test(bare)
  );
}

/**
 * Maps `ActiveReasoningEffort` to a valid OpenAI `reasoning_effort` value for the target model.
 * Models that only accept `low|medium|high` (`o1`/`o3`/`o4-mini`/`gpt-5`) clamp `xhigh`/`max` -> `high`.
 */
export function resolveOpenAiReasoningEffort(modelId: string, effort: ActiveReasoningEffort): string {
  const bare = extractBareModelId(modelId);
  const supportsXhigh = /^(?:gpt-6|gpt-reserve|gpt-5\.[2-9]|gpt-5\.\d{2}|codex)(?:[-_./]|$)/.test(bare);
  const supportsMinimal = /^(?:gpt-5|gpt-6|gpt-reserve)(?:[-_./]|$)/.test(bare);
  if (effort === 'minimal') return supportsMinimal ? 'minimal' : 'low';
  if (effort === 'xhigh' || effort === 'max') return supportsXhigh ? 'xhigh' : 'high';
  return effort;
}

/** True when an OpenAI Responses model natively accepts `reasoning.effort = "none"` (GPT-5.1+/6+). */
export function supportsOpenAiResponsesNoneEffort(modelId: string): boolean {
  const bare = extractBareModelId(modelId);
  return /^(?:gpt-5\.[1-9]|gpt-5\.\d{2}|gpt-6|gpt-reserve)(?:[-_./]|$)/.test(bare);
}

/**
 * Builds the `pi-ai` `google-generative-ai` `thinking` option respecting model capability:
 * - Non-thinking models (`gemini-2.0-flash`, `gemini-1.5-pro`) -> omitted completely.
 * - Gemini 3/4 level models -> preserves `MINIMAL` on Flash (clamps to `LOW` on Pro), clamps `xhigh`/`max` -> `HIGH`.
 * - Always-thinking models (`gemini-2.5-pro`, `gemini-3*-pro`) with `effort === null` -> minimum valid budget/level
 *   instead of `{ enabled: false }` (`thinkingBudget: 0` triggers HTTP 400).
 */
export function resolveGoogleThinkingOption(
  modelId: string,
  effort: ActiveReasoningEffort | null,
  thinkingBudget: number | undefined,
): { thinking?: { enabled: boolean; level?: string; budgetTokens?: number } } {
  const id = stripApiModelPrefix(modelId).trim().toLowerCase();
  if (!isReasoningModel('google-generative-ai', id)) {
    return {};
  }
  const usesLevel = usesGoogleThinkingLevel(id);
  const isAlwaysThinking25Pro = /gemini-2\.5-pro/.test(id);
  const isAlwaysThinking3Pro = /gemini-3(?:\.\d+)?-pro/.test(id);
  const supportsMinimalLevel = /flash/.test(id);

  if (effort === null) {
    if (isAlwaysThinking25Pro) {
      return { thinking: { enabled: true, budgetTokens: GEMINI_25_PRO_MIN_THINKING_BUDGET } };
    }
    if (isAlwaysThinking3Pro) {
      return { thinking: { enabled: true, level: 'LOW' } };
    }
    return { thinking: { enabled: false } };
  }

  if (usesLevel) {
    const level =
      effort === 'minimal'
        ? supportsMinimalLevel ? 'MINIMAL' : 'LOW'
        : effort === 'xhigh' || effort === 'max'
          ? 'HIGH'
          : effort.toUpperCase();
    return { thinking: { enabled: true, level } };
  }

  return {
    thinking: {
      enabled: true,
      budgetTokens: thinkingBudget ?? DEFAULT_THINKING_BUDGETS[effort],
    },
  };
}

const activeLevels = Object.keys(DEFAULT_THINKING_BUDGETS) as ActiveReasoningEffort[];

/** Expose distinct provider settings only, using the same conversions as the wire adapter. */
export function apiEffortLevels(model: string, provider?: string | null): string[] {
  const bare = extractBareModelId(model);
  if (provider === 'gemini' || provider === 'aistudio' || (!provider && /^gem(?:ini|ma)/.test(bare))) {
    const levels: string[] = [];
    if (resolveGoogleThinkingOption(model, null, undefined).thinking?.enabled === false) levels.push('none');
    for (const level of activeLevels) {
      const option = resolveGoogleThinkingOption(model, level, undefined).thinking;
      if (option && (!option.level || option.level === level.toUpperCase())) levels.push(level);
    }
    return levels;
  }
  if (provider === 'anthropic' || (!provider && bare.startsWith('claude-'))) {
    return isReasoningModel('anthropic-messages', model) ? ['none', ...activeLevels] : [];
  }
  if (!isReasoningModel('openai-responses', model)) return [];
  return [
    ...(supportsOpenAiResponsesNoneEffort(model) ? ['none'] : []),
    ...activeLevels.filter(level => resolveOpenAiReasoningEffort(model, level) === level),
  ];
}

export interface EffortModel { id: string; effortLevels?: readonly string[] }

/** Prefer a matching probe over conservative defaults. An empty menu explicitly disables effort. */
export function cliEffortLevels(cli: string, model: string, models: readonly EffortModel[] = []): readonly string[] {
  const key = model.trim().toLowerCase();
  const bare = key.replace(/^[^/]+\//, '');
  const match = models.find(m => typeof m?.id === 'string' && m.id.toLowerCase() === key)
    ?? models.find(m => typeof m?.id === 'string' && m.id.toLowerCase() === bare);
  const menu = Array.isArray(match?.effortLevels)
    ? [...new Set<string>(match.effortLevels.filter(v => typeof v === 'string').map(v => v.trim().toLowerCase()))]
        .filter(v => v === 'none' || v === 'persistent' || Object.hasOwn(DEFAULT_THINKING_BUDGETS, v))
    : match && models.some(m => Array.isArray(m?.effortLevels)) ? [] : undefined;
  const id = extractBareModelId(model);
  const common = ['low', 'medium', 'high'];
  const fourTier = [...common, 'xhigh'];
  const claude = [...fourTier, 'max'];
  switch (cli) {
    case 'cli-antigravity':
      if (isAgyNoEffortModel(id)) return [];
      if (AGY_THREE_TIER_MODEL_RE.test(id)) {
        return menu ? menu.filter((level) => common.includes(level)) : common;
      }
      if (AGY_FOUR_TIER_MODEL_RE.test(id)) {
        return menu ? menu.filter((level) => fourTier.includes(level)) : fourTier;
      }
      if (/^claude-/.test(id)) return menu ?? claude;
      return menu ?? (/^gemini-/.test(id) ? fourTier : common);
    case 'cli-claude-code':
      if (/haiku/.test(id)) return [];
      if (/^claude-[a-z0-9._-]+-5-5(?:$|-)/.test(id)) {
        return menu ? menu.filter((level) => common.includes(level)) : common;
      }
      return menu ?? claude;
    case 'cli-codex':
      if (menu) return menu;
      // Native Codex supports persistent mode and higher efforts independently of HTTP Responses.
      if (!id || /^(?:gpt-6|gpt-reserve|gpt-5\.[2-9]|gpt-5\.\d{2}|codex)(?:[-_./]|$)/.test(id)) {
        return [...activeLevels, 'persistent'];
      }
      if (/^(?:o1|o3|o4)(?:[-_./]|$)/.test(id)) return common;
      return /^gpt-5(?:[-_./]|$)/.test(id) ? ['minimal', ...common] : [];
    default:
      return menu ?? [];
  }
}

export function clampEffort(requested: string, levels: readonly string[]): string | undefined {
  if (levels.includes(requested)) return requested;
  // Never turn "off" into an active effort or implicitly opt into persistent mode.
  const index = activeLevels.findIndex(level => level === requested);
  if (index < 0) return undefined;
  return activeLevels.filter(level => levels.includes(level))
    .sort((a, b) => Math.abs(activeLevels.indexOf(a) - index) - Math.abs(activeLevels.indexOf(b) - index))[0];
}
