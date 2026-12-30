// Core turn-target types, constants, CLI/delegate/API model URI parsing,
// formatting, and role-policy delegate model resolution.

import {
  cliModelPrefixes,
  familyOrder,
  listCliDescriptors,
  resolveProviderAlias,
  storageProfiles,
  type CliRuntimeMode,
  type CliTurnRuntime,
  type ProviderStorageKind,
} from '../provider-descriptors.ts';

export const RELEASE_CANARY_ACTOR_ID = '__leaf_release_canary__';
export const DEFAULT_AGY_TOOL_MODEL = 'agy-cli/gemini-helium';

export const CANONICAL_CLI_FAMILIES = familyOrder;

export type CanonicalCliFamily = (typeof CANONICAL_CLI_FAMILIES)[number];

export type CanonicalApiProviderKind = ProviderStorageKind;

export interface ParsedApiTargetSpec {
  readonly provider?: CanonicalApiProviderKind;
  readonly model?: string;
  readonly actorModel: string;
}

export function isCanonicalCliFamily(raw: string | null | undefined): raw is CanonicalCliFamily {
  if (typeof raw !== 'string') return false;
  return (CANONICAL_CLI_FAMILIES as readonly string[]).includes(raw.trim().toLowerCase());
}

export type TurnTransportKind = 'native-cli' | 'delegate-cli' | 'http-api' | 'in-process-mock';

export type TurnRuntimeMode = 'api' | CliTurnRuntime | 'harness';

export interface ParsedCliModelPrefix {
  readonly cli: CanonicalCliFamily;
  readonly matchedPrefix: string;
  readonly strippedModel?: string;
  readonly preferredDriverId?: string;
}

export interface ParsedDelegateModel {
  readonly engine: string;
  readonly model?: string;
  readonly canonicalCli: CanonicalCliFamily | null;
}

export type DelegateModelValidationResult =
  | ({ readonly ok: true } & ParsedDelegateModel)
  | { readonly ok: false; readonly error: string };

const VALID_DELEGATE_ENGINE_RE = /^[a-z0-9][a-z0-9._-]*$/i;

export function nonEmpty(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

export function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function canonicalCliToRuntimeMode(cli: CanonicalCliFamily): CliRuntimeMode {
  return listCliDescriptors('family').find(row => row.id === cli)?.runtimeMode ?? 'opencode';
}

export function canonicalCliModelPrefix(cli: CanonicalCliFamily): CliRuntimeMode {
  return canonicalCliToRuntimeMode(cli);
}

/**
 * Parses an explicit CLI prefix or exact CLI identifier from a model URI:
 * `agy/*`, `agy-cli/*`, `oar-agy/*`, `codex/*`, `codex-cli/*`, `codex-exec/*`, `oar-codex/*`,
 * `claude/*`, `claude-cli/*`, `claude-code/*`, `oar-claude/*`, `opencode/*`, `opencode-acp/*`, `oar-opencode/*`.
 * Does NOT match bare API models like `claude-opus-4-6` or `gemini-2.5-pro`.
 */
export function parseCliPrefixFromModel(rawModel: string | null | undefined): ParsedCliModelPrefix | null {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('delegate:') || lower.startsWith('api:') || lower === 'mock' || lower.startsWith('mock/')) {
    return null;
  }
  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    const prefix = trimmed.slice(0, slash).trim().toLowerCase();
    const hit = Object.hasOwn(cliModelPrefixes, prefix) ? cliModelPrefixes[prefix] : undefined;
    if (!hit) return null;
    const tail = nonEmpty(trimmed.slice(slash + 1));
    // "default" selects the CLI's own default, never a literal model argument.
    const strippedModel = tail?.toLowerCase() === 'default' ? undefined : tail;
    return {
      cli: hit.cli,
      matchedPrefix: prefix,
      ...(strippedModel ? { strippedModel } : {}),
      ...(hit.preferredDriverId ? { preferredDriverId: hit.preferredDriverId } : {}),
    };
  }
  const exact = Object.hasOwn(cliModelPrefixes, lower) ? cliModelPrefixes[lower] : undefined;
  if (!exact) return null;
  return {
    cli: exact.cli,
    matchedPrefix: lower,
    ...(exact.preferredDriverId ? { preferredDriverId: exact.preferredDriverId } : {}),
  };
}

/**
 * Maps a runtime mode, harness driver ID, or alias (e.g. `agy-stream-json`, `oar-codex`, `claude-code`,
 * `opencode-acp`, `mock-driver`) to its canonical CLI family key (or `'mock'`).
 */
export function parseCanonicalCliDriverName(raw: string | null | undefined): string | null {
  const norm = nonEmpty(raw)?.toLowerCase();
  if (!norm || norm === 'api' || norm === 'harness') return null;
  if (norm === 'antigravity-acp' || norm === 'stream-json') return 'agy';
  for (const family of CANONICAL_CLI_FAMILIES) {
    if (norm === family || norm === `oar-${family}` || norm.startsWith(`${family}-`)) return family;
  }
  if (norm === 'mock' || norm === 'in-process' || norm.startsWith('mock-')) {
    return 'mock';
  }
  return norm.replace(/-cli$/, '');
}

/** Strips any canonical CLI routing prefix (`agy-cli/`, `oar-agy/`, `codex/`, `claude-code/`, `opencode-acp/`, etc.) from a model spec. */
export function stripCliModelPrefix(
  rawModel: string | null | undefined,
  cliHint?: string | null,
): string | undefined {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'mock' || lower.startsWith('mock/') || lower.startsWith('delegate:')) return undefined;
  const parsed = parseCliPrefixFromModel(trimmed);
  if (parsed) return parsed.strippedModel;
  const hint = nonEmpty(cliHint)?.toLowerCase();
  if (hint) {
    for (const prefix of [`${hint}/`, `${hint}-cli/`, `oar-${hint}/`]) {
      if (lower.startsWith(prefix)) {
        return nonEmpty(trimmed.slice(prefix.length)) ?? undefined;
      }
    }
  }
  return trimmed;
}

/**
 * Validates `delegate:<cli>[/<model>]` syntax when `rawModel` starts with `delegate:`.
 * Returns `null` if `rawModel` is not a delegate model spec.
 * Rejects malformed second colons (e.g. `delegate:agy:foo`), empty engines, or empty model tails.
 */
export function validateDelegateModelSyntax(
  rawModel: string | null | undefined,
): DelegateModelValidationResult | null {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed || !trimmed.toLowerCase().startsWith('delegate:')) return null;
  const rest = trimmed.slice('delegate:'.length).trim();
  if (!rest) {
    return { ok: false, error: `Invalid delegate model "${trimmed}": expected delegate:<cli>[/<model>]` };
  }
  const slashIdx = rest.indexOf('/');
  const engineRaw = (slashIdx === -1 ? rest : rest.slice(0, slashIdx)).trim();
  const modelPart = slashIdx === -1 ? undefined : rest.slice(slashIdx + 1).trim();
  if (!engineRaw) {
    return { ok: false, error: `Invalid delegate model "${trimmed}": missing CLI name after "delegate:"` };
  }
  if (engineRaw.includes(':')) {
    return {
      ok: false,
      error: `Invalid delegate model "${trimmed}": unexpected ":" in engine "${engineRaw}"; use "/" before model name (delegate:<cli>/<model>)`,
    };
  }
  if (!VALID_DELEGATE_ENGINE_RE.test(engineRaw)) {
    return {
      ok: false,
      error: `Invalid delegate model "${trimmed}": invalid CLI engine "${engineRaw}" (expected delegate:<cli>[/<model>])`,
    };
  }
  if (slashIdx !== -1 && !modelPart) {
    return {
      ok: false,
      error: `Invalid delegate model "${trimmed}": empty model name after "/"`,
    };
  }
  const engine = engineRaw.toLowerCase();
  const canonicalCli = parseCliPrefixFromModel(engine)?.cli ?? null;
  return {
    ok: true,
    engine,
    ...(modelPart ? { model: modelPart } : {}),
    canonicalCli,
  };
}

function inferBareModelFamily(lowerModel: string): 'claude' | 'openai' | 'gemini' | null {
  if (
    lowerModel.startsWith('claude') ||
    lowerModel === 'opus' ||
    lowerModel === 'sonnet' ||
    lowerModel === 'haiku' ||
    /^(?:opus|sonnet|haiku)[-._\d]/.test(lowerModel)
  ) {
    return 'claude';
  }
  if (
    lowerModel.startsWith('gpt-') ||
    lowerModel.startsWith('gpt5') ||
    lowerModel.startsWith('codex') ||
    /^o[1-9](?:$|[-._])/.test(lowerModel)
  ) {
    return 'openai';
  }
  if (lowerModel.startsWith('gemini')) {
    return 'gemini';
  }
  return null;
}

/** Harness mode honors an explicit CLI binding before inferring a bare model's family. */
export function inferHarnessCli(model: string | null | undefined): CanonicalCliFamily | undefined {
  const prefix = parseCliPrefixFromModel(model);
  if (prefix) return prefix.cli;
  const bare = nonEmpty(model);
  if (!bare || bare.includes('/') || bare.includes(':')) return;
  switch (inferBareModelFamily(bare.toLowerCase())) {
    case 'claude': return 'claude';
    case 'openai': return 'codex';
    case 'gemini': return 'agy';
  }
}

export function parseApiTargetSpec(raw: string | null | undefined): ParsedApiTargetSpec | null {
  const trimmed = nonEmpty(raw);
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'api') {
    return { actorModel: 'api' };
  }
  if (lower.startsWith('api:') || lower.startsWith('api/')) {
    const rest = trimmed.slice(4).trim();
    if (!rest) return { actorModel: 'api' };
    const slash = rest.indexOf('/');
    if (slash > 0) {
      const rawProv = rest.slice(0, slash).trim().toLowerCase();
      const mapped = resolveProviderAlias('apiTarget', rawProv);
      const modelPart = nonEmpty(rest.slice(slash + 1)) ?? undefined;
      if (mapped) {
        return {
          provider: mapped,
          ...(modelPart ? { model: modelPart } : {}),
          actorModel: modelPart ? `api:${mapped}/${modelPart}` : `api:${mapped}`,
        };
      }
      return { model: rest, actorModel: `api:${rest}` };
    }
    const lowerRest = rest.toLowerCase();
    const mapped = resolveProviderAlias('apiTarget', lowerRest);
    if (mapped) {
      return { provider: mapped, actorModel: `api:${mapped}` };
    }
    return { model: rest, actorModel: `api:${rest}` };
  }
  if (
    lower.startsWith('delegate:') ||
    lower === 'mock' ||
    lower.startsWith('mock/') ||
    parseCliPrefixFromModel(trimmed)
  ) {
    return null;
  }
  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    const rawProv = trimmed.slice(0, slash).trim().toLowerCase();
    const mapped = resolveProviderAlias('apiTarget', rawProv);
    if (!mapped) return null;
    const modelPart = nonEmpty(trimmed.slice(slash + 1)) ?? undefined;
    return {
      provider: mapped,
      ...(modelPart ? { model: modelPart } : {}),
      actorModel: modelPart ? `api:${mapped}/${modelPart}` : `api:${mapped}`,
    };
  }
  const bareMapped = resolveProviderAlias('apiTarget', lower);
  if (bareMapped) {
    return { provider: bareMapped, actorModel: `api:${bareMapped}` };
  }
  return null;
}

/**
 * Unwraps a non-CLI API/local-model target accidentally wrapped with `delegate:`
 * (e.g. `delegate:api`, `delegate:openai/gpt-4o`, `delegate:ollama/qwen3:8b`, `delegate:custom/deepseek-chat`)
 * into its canonical `api:...` model string. Returns `null` for all native CLI / mock / unknown specs.
 */
export function extractApiModelFromDelegatePrefix(rawModel: string | null | undefined): string | null {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed || !trimmed.toLowerCase().startsWith('delegate:')) return null;
  const rest = trimmed.slice('delegate:'.length).trim();
  if (!rest) return null;
  const parsed = parseApiTargetSpec(rest);
  return parsed ? parsed.actorModel : null;
}

export function formatApiWorkerModel(
  provider: CanonicalApiProviderKind,
  rawModel?: string | null,
): string {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed) return `api:${provider}`;
  if (/^api:/i.test(trimmed)) {
    return parseApiTargetSpec(trimmed)?.actorModel ?? trimmed;
  }
  if (trimmed.toLowerCase().startsWith(`${provider}/`)) {
    return `api:${trimmed}`;
  }
  return `api:${provider}/${trimmed}`;
}

export function defaultOfficialApiModel(
  provider: CanonicalApiProviderKind,
  baseUrl?: string,
): string | undefined {
  // Custom base URLs (relays, Ollama, LM Studio) must specify an explicit model name or let runner resolve it.
  if (baseUrl) return undefined;
  const profile = storageProfiles.find(row => row.id === provider);
  return profile && 'defaultModel' in profile ? profile.defaultModel : undefined;
}

/** Older setup flows copied the root target into worker policy without recording
 * ownership. Only refresh a matching copy, leaving independent role pins intact. */
export function isDefaultWorkerModel(
  current: string | undefined,
  settings: Record<string, unknown>,
  policyDefault?: string,
): boolean {
  if (!current || current === 'auto') return true;
  const canonical = (value: string) =>
    resolveDelegateModelFromRolePolicy(value, 'auto') ?? parseApiTargetSpec(value)?.actorModel ?? value;
  const worker = canonical(current);
  if (policyDefault && worker === canonical(policyDefault)) return true;
  const runtime = nonEmpty(settings.rootRuntime) ?? nonEmpty(settings['runtime.root']) ?? nonEmpty(settings.runtimeMode);
  const model = nonEmpty(settings['model.root']) ?? nonEmpty(settings.defaultModel);
  const cli = parseCanonicalCliDriverName(runtime);
  if (isCanonicalCliFamily(cli)) {
    return worker === canonical(model && !parseCliPrefixFromModel(model) ? `${cli}/${model}` : model ?? cli);
  }
  const provider = parseApiTargetSpec(nonEmpty(settings.activeProviderKind) ?? nonEmpty(settings.providerKind))?.provider;
  if (!provider) return false;
  const implicit = defaultOfficialApiModel(provider, nonEmpty(settings.providerBaseUrl) ?? undefined);
  return worker === formatApiWorkerModel(provider, model) ||
    (!model && !!implicit && worker === formatApiWorkerModel(provider, implicit));
}

/**
 * Resolves a role policy `model` string for a delegate CLI call:
 * - When `requestedCli === 'auto'`, returns `<cli>` or `<cli>/<model>` if the role policy
 *   specifies a CLI-prefixed (`codex/...`, `claude/...`, `agy-cli/...`) or `delegate:<cli>[/<model>]` target.
 * - Otherwise returns only the stripped `<model>` suffix when the role policy targets the same
 *   CLI family (or is a compatible bare model ID without `/` or `:`).
 *   Never leaks a model from another CLI family (e.g. `claude/*` into `codex`), API vendor
 *   qualified IDs (`openai/gpt-5.4`, `anthropic/claude-opus-4-6`), or `api:*`/`mock`.
 */
export function resolveDelegateModelFromRolePolicy(
  roleModel: string | null | undefined,
  requestedCli: string,
): string | undefined {
  const trimmed = nonEmpty(roleModel);
  const reqCli = nonEmpty(requestedCli)?.toLowerCase();
  if (!trimmed || !reqCli) return undefined;
  const lower = trimmed.toLowerCase();
  const reqCanonical = parseCanonicalCliDriverName(reqCli) ?? reqCli;
  const stripSentinelDefault = (modelPart: string | undefined): string | undefined =>
    modelPart && modelPart.trim().toLowerCase() === 'default' ? undefined : modelPart;

  if (lower.startsWith('delegate:')) {
    if (extractApiModelFromDelegatePrefix(trimmed)) return undefined;
    const parsed = validateDelegateModelSyntax(trimmed);
    if (!parsed || !parsed.ok) return undefined;
    const effectiveModel = stripSentinelDefault(parsed.model);
    if (reqCli === 'auto') {
      return effectiveModel ? `${parsed.engine}/${effectiveModel}` : parsed.engine;
    }
    const roleCanonical = parsed.canonicalCli ?? parseCanonicalCliDriverName(parsed.engine) ?? parsed.engine;
    return roleCanonical === reqCanonical ? effectiveModel : undefined;
  }

  if (lower.startsWith('api:') || lower === 'mock' || lower.startsWith('mock/')) {
    return undefined;
  }

  const cliPrefix = parseCliPrefixFromModel(trimmed);
  if (cliPrefix) {
    const effectiveModel = stripSentinelDefault(cliPrefix.strippedModel);
    if (reqCli === 'auto') {
      return effectiveModel ? `${cliPrefix.cli}/${effectiveModel}` : cliPrefix.cli;
    }
    return cliPrefix.cli === reqCanonical ? effectiveModel : undefined;
  }

  // Bare model name (no CLI prefix): reject vendor/scheme-qualified strings (`/` or `:`),
  // never guess a CLI for `auto`, and prevent obvious cross-family bare model leakage.
  if (reqCli === 'auto' || trimmed.includes('/') || trimmed.includes(':')) {
    return undefined;
  }
  const bareFamily = inferBareModelFamily(lower);
  if (reqCanonical === 'codex' && bareFamily !== null && bareFamily !== 'openai') {
    return undefined;
  }
  if (reqCanonical === 'claude' && bareFamily !== null && bareFamily !== 'claude') {
    return undefined;
  }
  return trimmed;
}
