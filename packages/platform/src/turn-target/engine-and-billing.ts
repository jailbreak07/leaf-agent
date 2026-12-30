// Canonical engine/provider key normalization, actor engine resolution, and billing contract.

import type { LeafRuntimePolicy, PolicyRoleName } from '../policy-schema.ts';
import {
  billingProviderId,
  isLocalModelId,
  listCliDescriptors,
  resolveProviderAlias,
} from '../provider-descriptors.ts';
import { resolveTurnExecutionPlan } from './execution-plan.ts';
import {
  extractApiModelFromDelegatePrefix,
  nonEmpty,
  parseCliPrefixFromModel,
  type CanonicalCliFamily,
} from './model-specs.ts';

export const DEFAULT_CANONICAL_ENGINE_KEY = 'default';

const CANONICAL_CLI_ENGINE_ALIAS_MAP = new Map(
  listCliDescriptors('family').map(row => [row.id, Object.freeze(Object.keys(row.modelPrefixes))]),
);

/** All recognized CLI prefix aliases for a canonical CLI family (derived from `cliModelPrefixes`). */
export function canonicalCliEngineAliases(cli: CanonicalCliFamily): readonly string[] {
  return CANONICAL_CLI_ENGINE_ALIAS_MAP.get(cli) ?? [cli];
}

function canonicalizeCliEngineFamily(raw: string): string {
  const lower = raw.trim().toLowerCase().split('/')[0]?.trim() ?? '';
  if (!lower) return '';
  const parsed = parseCliPrefixFromModel(lower)?.cli;
  if (parsed) return parsed;
  if (lower.startsWith('oar-') && lower.length > 4) {
    return canonicalizeCliEngineFamily(lower.slice(4));
  }
  const stripped = lower.replace(/-(?:cli|code|exec|acp|rpc|oar)$/i, '');
  return stripped || lower;
}

function canonicalizeApiEngineProvider(raw: string): string {
  const lower = raw.trim().toLowerCase().split('/')[0]?.trim() ?? '';
  if (!lower) return '';
  return resolveProviderAlias('apiEngine', lower) ?? lower;
}

function inferBareApiEngineProvider(lowerModel: string): 'gemini' | 'anthropic' | 'openai' | null {
  if (/^(?:gemini|gemma)(?:[-_.]|$)/.test(lowerModel)) return 'gemini';
  if (/^claude(?:[-_.]|$)/.test(lowerModel)) return 'anthropic';
  if (/^(?:gpt(?:[-_.]|5|$)|o[1-9](?:[-_.]|$))/.test(lowerModel)) return 'openai';
  return null;
}

/**
 * Single Source of Truth canonical engine/provider key normalizer shared across
 * `@leaf/platform`, `@leaf/kernel` (`EngineHealthStore` + `TurnScheduler` + `ProviderCircuitBreaker`),
 * `@leaf/runner` (`<world>` capabilities), and `@leaf/gateway`:
 * - Any CLI pool / delegate / `cli:` / `*-cli` / `oar-*` -> `pool:<family>`
 * - HTTP API models (`anthropic/claude-*`, `api:anthropic`, `openai/gpt-5`, `openai-compatible/*`) -> `api:<provider>`
 * - Unified Gemini/Google API alias (`google/*`, `aistudio/*`, `gemini/*`, `api:google`, `gemini-*`, `gemma-*`) -> `api:gemini`
 * - Bare API models (`claude-*` -> `api:anthropic`, `gpt-*`/`o1*`/`o3*`/`o4*` -> `api:openai`, `gemini-*` -> `api:gemini`)
 * - Unwrapped API delegate specs (`delegate:openai/*`, `delegate:google/*`, `delegate:ollama/*`) -> `api:<provider>`
 * - `mock` / `mock/*` -> `mock`
 * - Empty / invalid prefixed token (`pool:`, `delegate:`, `cli:`, `api:`) -> `null`
 */
export function normalizeCanonicalEngineKey(raw: string | null | undefined): string | null {
  const effective = nonEmpty(raw)?.toLowerCase();
  if (!effective) return null;
  if (effective === DEFAULT_CANONICAL_ENGINE_KEY) return DEFAULT_CANONICAL_ENGINE_KEY;
  if (effective === 'mock' || effective.startsWith('mock/')) return 'mock';

  const parsedCli = parseCliPrefixFromModel(effective)?.cli ?? null;
  if (parsedCli) return `pool:${parsedCli}`;

  if (effective.startsWith('pool:')) {
    const family = canonicalizeCliEngineFamily(effective.slice('pool:'.length));
    return family ? `pool:${family}` : null;
  }
  if (effective.startsWith('delegate:')) {
    const unwrappedApi = extractApiModelFromDelegatePrefix(effective);
    if (unwrappedApi) return normalizeCanonicalEngineKey(unwrappedApi);
    const family = canonicalizeCliEngineFamily(effective.slice('delegate:'.length));
    return family ? `pool:${family}` : null;
  }
  if (effective.startsWith('cli:')) {
    const family = canonicalizeCliEngineFamily(effective.slice('cli:'.length));
    return family ? `pool:${family}` : null;
  }
  if (effective.startsWith('api:')) {
    const rest = effective.slice('api:'.length).trim();
    if (!rest) return null;
    if (rest.includes('/')) {
      const provider = canonicalizeApiEngineProvider(rest);
      return provider ? `api:${provider}` : null;
    }
    const aliased = resolveProviderAlias('apiEngine', rest);
    if (aliased) return `api:${aliased}`;
    const inferred = inferBareApiEngineProvider(rest);
    if (inferred) return `api:${inferred}`;
    return `api:${rest}`;
  }

  const slashIdx = effective.indexOf('/');
  const head = slashIdx > 0 ? effective.slice(0, slashIdx).trim() : effective;
  if (head.endsWith('-cli') || head.startsWith('oar-')) {
    const family = canonicalizeCliEngineFamily(head);
    if (family) return `pool:${family}`;
  }
  if (slashIdx > 0) {
    const provider = canonicalizeApiEngineProvider(head);
    return provider ? `api:${provider}` : null;
  }

  const bareApiProvider = inferBareApiEngineProvider(effective);
  if (bareApiProvider) return `api:${bareApiProvider}`;
  const apiAlias = resolveProviderAlias('apiEngine', effective);
  if (apiAlias) return `api:${apiAlias}`;

  return effective;
}

/** True when two engine identifiers or model specs normalize to the same canonical engine key. */
export function areEngineKeysEquivalent(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const normA = nonEmpty(a)?.toLowerCase();
  const normB = nonEmpty(b)?.toLowerCase();
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const canonA = normalizeCanonicalEngineKey(normA);
  const canonB = normalizeCanonicalEngineKey(normB);
  return Boolean(canonA && canonB && canonA === canonB);
}

export interface ResolveActorCanonicalEngineKeyOptions {
  readonly resolvedModel?: string | null;
  readonly defaultModel?: string | null;
  readonly explicitRuntimeMode?: string | null;
  readonly policy?: LeafRuntimePolicy | null;
  readonly role?: PolicyRoleName | (string & {}) | null;
  readonly settings?: Record<string, unknown> | null;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Resolve an actor's canonical engine/provider key using the `resolveTurnExecutionPlan` SSoT
 * so bare-model actors running on a CLI runtime mode (`settings.json` / `actorRuntimes` / `runtimeMode` /
 * `policy.roleModels`), bare API models, and cross-prefix aliases map to one authoritative key.
 */
export function resolveActorCanonicalEngineKey(
  actor: { readonly id: string; readonly kind: string; readonly model?: string | null },
  opts: ResolveActorCanonicalEngineKeyOptions = {},
): string {
  const env = opts.env ?? process.env;
  const effectiveModel =
    nonEmpty(opts.resolvedModel) ??
    nonEmpty(actor.model) ??
    nonEmpty(opts.defaultModel) ??
    '';
  const plan = resolveTurnExecutionPlan({
    actor: { id: actor.id, kind: actor.kind, model: actor.model ?? null },
    resolvedModel: effectiveModel,
    explicitRuntimeMode: opts.explicitRuntimeMode,
    policy: opts.policy,
    role: opts.role,
    settings: opts.settings ?? null,
    env,
  });
  if (plan.transport === 'native-cli' || plan.transport === 'delegate-cli') {
    if (plan.engine) return normalizeCanonicalEngineKey(plan.engine) ?? DEFAULT_CANONICAL_ENGINE_KEY;
    if (plan.rawCli) return normalizeCanonicalEngineKey(`pool:${plan.rawCli}`) ?? DEFAULT_CANONICAL_ENGINE_KEY;
  }
  if (plan.transport === 'in-process-mock') {
    return 'mock';
  }
  const normalizedModelKey = effectiveModel ? normalizeCanonicalEngineKey(effectiveModel) : null;
  if (normalizedModelKey && normalizedModelKey.startsWith('pool:')) {
    return normalizedModelKey;
  }
  const apiProviderHint = plan.apiProviderHint?.trim();
  if (apiProviderHint && apiProviderHint !== 'mock') {
    return normalizeCanonicalEngineKey(`api:${apiProviderHint}`) ?? DEFAULT_CANONICAL_ENGINE_KEY;
  }
  if (normalizedModelKey) {
    return normalizedModelKey;
  }
  return DEFAULT_CANONICAL_ENGINE_KEY;
}

// Resolve the billing contract before dispatch. Unknown drivers remain subject
// to the API cap because some CLI integrations report metered usage.
export function turnBillingMode(target: string, env: NodeJS.ProcessEnv) {
  const trimmed = target.trim().toLowerCase();
  const explicitApi = trimmed.startsWith('api:');
  const id = trimmed.replace(/^(?:delegate:|api:)/, '').split('/')[0];
  const provider = billingProviderId(id);
  if (id === 'local' || isLocalModelId(provider)) return 'local_free';
  switch (provider) {
    case 'claude':
      if (explicitApi) return 'billed';
      return env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() ? 'billed' : 'subscription_estimated';
    case 'codex':
      if (explicitApi) return 'billed';
      return env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'agy':
    case 'gemini':
      if (explicitApi) return 'billed';
      return env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'kimi':
      if (explicitApi) return 'billed';
      return env.KIMI_MODEL_API_KEY?.trim() || env.KIMI_API_KEY?.trim() || env.MOONSHOT_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'devin':
      if (explicitApi) return 'billed';
      return env.DEVIN_API_KEY?.trim() || env.WINDSURF_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'opencode':
      if (explicitApi) return 'billed';
      return env.OPENCODE_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim()
        ? 'billed'
        : 'subscription_estimated';
    case 'pi':
      if (explicitApi) return 'billed';
      return env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || env.OPENAI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim() || env.DEEPSEEK_API_KEY?.trim() || env.KIMI_API_KEY?.trim()
        ? 'billed'
        : 'subscription_estimated';
    default:
      return undefined;
  }
}
