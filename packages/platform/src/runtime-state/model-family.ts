// Pure, deterministic model-family normalization and actor runtime target routing
// matching Runner's quota-bucket isolation semantics.

import {
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  validateDelegateModelSyntax,
} from '../turn-target.ts';

export type KnownModelFamily = 'claude' | 'gemini' | 'gpt';

export interface ActorRuntimeTarget {
  readonly agentType?: string;
  readonly modelFamily?: KnownModelFamily;
  /** True for non-CLI transports (`api:*`, `mock`, `mock/*`, `delegate:mock`) exempt from CLI pool cooldowns. */
  readonly exempt?: boolean;
}

const NO_MODEL_SENTINELS = new Set<string>([
  'default',
  'auto',
  'none',
  'mock',
  'agy',
  'agy-cli',
  'antigravity',
  'agy-stream-json',
  'oar-agy',
]);

const CLI_DEFAULT_MODEL_SENTINELS = new Set<string>([
  ...NO_MODEL_SENTINELS,
  'claude',
  'claude-cli',
  'claude-code',
  'claude-stream-json',
  'oar-claude',
  'codex',
  'codex-cli',
  'codex-exec',
  'codex-exec-oneshot',
  'oar-codex',
  'codex-oar',
  'codex-app-server',
  'codex-persistent',
]);

const CLAUDE_FAMILY_RE = /(?:^|[-_/:.])(?:claude|opus|sonnet|haiku)(?:$|[-_/:.\d])/;
const GEMINI_FAMILY_RE = /(?:^|[-_/:.])(?:gemini|gemma)(?:$|[-_/:.\d])/;
const GPT_FAMILY_RE = /(?:^|[-_/:.])(?:gpt|codex|chatgpt|o[134])(?:$|[-_/:.\d])/;

const CLI_DEFAULT_FAMILY_MAP: Record<string, KnownModelFamily> = {
  agy: 'gemini',
  'agy-cli': 'gemini',
  antigravity: 'gemini',
  'agy-stream-json': 'gemini',
  'oar-agy': 'gemini',
  claude: 'claude',
  'claude-cli': 'claude',
  'claude-code': 'claude',
  'claude-stream-json': 'claude',
  'oar-claude': 'claude',
  codex: 'gpt',
  'codex-cli': 'gpt',
  'codex-exec': 'gpt',
  'codex-exec-oneshot': 'gpt',
  'oar-codex': 'gpt',
  'codex-oar': 'gpt',
  'codex-app-server': 'gpt',
  'codex-persistent': 'gpt',
};

function stripRoutingSpecPrefix(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (s.startsWith('delegate:')) s = s.slice('delegate:'.length).trim();
  else if (s.startsWith('api:')) s = s.slice('api:'.length).trim();
  return s;
}

function resolveDefaultFamilyForCli(rawCli: string | null | undefined): KnownModelFamily | undefined {
  return CLI_DEFAULT_FAMILY_MAP[(rawCli ?? '').trim().toLowerCase()];
}

/**
 * Pure, deterministic model-family normalizer for rate-limit quota bucket isolation.
 * Maps resolved model / cli specs to a canonical upstream quota family:
 * - `claude-opus-5-5-high`, `agy/claude-*`, `opus-*`, `sonnet-*`, `haiku-*` -> `'claude'`
 * - `gemini-4-neon`, `agy/gemini-*`, `gemma-*` -> `'gemini'`
 * - `gpt-*`, `codex*`, `o1`/`o3`/`o4` -> `'gpt'`
 * - empty, sentinel (`default`/`auto`/`agy`/`oar-agy`/`mock/*`), or unknown -> `undefined` (account-wide fallback).
 */
export function normalizeModelFamily(rawModel: string | null | undefined): KnownModelFamily | undefined {
  if (typeof rawModel !== 'string') return undefined;
  const cleaned = stripRoutingSpecPrefix(rawModel);
  if (!cleaned) return undefined;
  if (cleaned === 'mock' || cleaned.startsWith('mock/')) return undefined;

  const slashIdx = cleaned.lastIndexOf('/');
  const modelPart = slashIdx !== -1 ? cleaned.slice(slashIdx + 1).trim() : cleaned;
  if (!modelPart || NO_MODEL_SENTINELS.has(modelPart)) return undefined;

  if (CLAUDE_FAMILY_RE.test(modelPart)) return 'claude';
  if (GEMINI_FAMILY_RE.test(modelPart)) return 'gemini';
  if (GPT_FAMILY_RE.test(modelPart)) return 'gpt';
  return undefined;
}

/**
 * Resolves the effective upstream model family for a turn.
 *
 * Preferred mode (`hasEffectiveModel: true`, used by `harness-turn-runner.ts` with the driver's
 * actual normalized model):
 * - Non-empty `effectiveModel` -> an explicit `--model` WILL be sent -> `normalizeModelFamily(effectiveModel)`
 *   (explicit unrecognized models return `undefined` for safe account-wide fallback).
 * - Empty / `undefined` `effectiveModel` -> NO `--model` will be sent -> canonical CLI default
 *   (`'gemini'` for `agy`/`oar-agy`, `'claude'` for `claude`, `'gpt'` for `codex`).
 *
 * Fallback mode (direct callers passing `{ rawCli, cliModel, resolvedModelRaw, actorModel }`):
 * - Evaluates `cliModel`, then `resolvedModelRaw` (stopping immediately when policy/default
 *   resolution produces a default sentinel — never falling back to a pre-policy `actorModel` alias).
 */
export function resolveRuntimeModelFamily(opts: {
  rawCli?: string | null;
  effectiveModel?: string | null;
  hasEffectiveModel?: boolean;
  cliModel?: string | null;
  resolvedModelRaw?: string | null;
  actorModel?: string | null;
}): KnownModelFamily | undefined {
  if (opts.hasEffectiveModel) {
    const eff = typeof opts.effectiveModel === 'string' ? opts.effectiveModel.trim() : '';
    if (eff) return normalizeModelFamily(eff);
    return resolveDefaultFamilyForCli(opts.rawCli);
  }

  const classifyCandidate = (
    raw: string | null | undefined,
  ): { kind: 'absent' | 'cli_default' | 'family' | 'explicit_unknown'; family?: KnownModelFamily } => {
    if (typeof raw !== 'string') return { kind: 'absent' };
    const cleaned = stripRoutingSpecPrefix(raw);
    if (!cleaned || cleaned === 'mock' || cleaned.startsWith('mock/')) {
      return { kind: 'absent' };
    }
    if (cleaned.includes('/mock/') || cleaned.endsWith('/mock')) {
      return { kind: 'cli_default' };
    }
    const slashIdx = cleaned.lastIndexOf('/');
    const modelPart = slashIdx !== -1 ? cleaned.slice(slashIdx + 1).trim() : cleaned;
    if (!modelPart || CLI_DEFAULT_MODEL_SENTINELS.has(modelPart)) {
      return { kind: 'cli_default' };
    }
    const fam = normalizeModelFamily(cleaned);
    if (fam) return { kind: 'family', family: fam };
    return { kind: 'explicit_unknown' };
  };

  const cliRes = classifyCandidate(opts.cliModel);
  if (cliRes.kind === 'family') return cliRes.family;
  if (cliRes.kind === 'explicit_unknown') return undefined;
  if (cliRes.kind === 'cli_default') return resolveDefaultFamilyForCli(opts.rawCli);

  const resolvedRes = classifyCandidate(opts.resolvedModelRaw);
  if (resolvedRes.kind === 'family') return resolvedRes.family;
  if (resolvedRes.kind === 'explicit_unknown') return undefined;
  if (resolvedRes.kind === 'cli_default') return resolveDefaultFamilyForCli(opts.rawCli);

  const actorRes = classifyCandidate(opts.actorModel);
  if (actorRes.kind === 'family') return actorRes.family;
  if (actorRes.kind === 'explicit_unknown') return undefined;

  return resolveDefaultFamilyForCli(opts.rawCli);
}

/**
 * Resolves an actor's configured `model` string into its canonical runtime pool (`agentType`)
 * and upstream quota bucket (`modelFamily`), matching Runner's routing semantics.
 */
export function resolveActorRuntimeTarget(rawModel: string | null | undefined): ActorRuntimeTarget {
  if (typeof rawModel !== 'string') return {};
  const trimmed = rawModel.trim();
  if (!trimmed) return {};

  const lower = trimmed.toLowerCase();
  if (
    lower === 'api' ||
    lower.startsWith('api:') ||
    lower === 'mock' ||
    lower.startsWith('mock/')
  ) {
    return { exempt: true };
  }

  const delegate = validateDelegateModelSyntax(trimmed);
  if (delegate?.ok) {
    const agentType =
      delegate.canonicalCli ?? parseCanonicalCliDriverName(delegate.engine) ?? delegate.engine.trim().toLowerCase();
    if (agentType === 'mock') {
      return { exempt: true };
    }
    const modelFamily = resolveRuntimeModelFamily({
      rawCli: agentType,
      cliModel: delegate.model ?? null,
      actorModel: trimmed,
    });
    return {
      ...(agentType ? { agentType } : {}),
      ...(modelFamily ? { modelFamily } : {}),
    };
  }

  const cliPrefix = parseCliPrefixFromModel(trimmed);
  if (cliPrefix) {
    const modelFamily = resolveRuntimeModelFamily({
      rawCli: cliPrefix.cli,
      cliModel: cliPrefix.strippedModel ?? null,
      actorModel: trimmed,
    });
    return {
      agentType: cliPrefix.cli,
      ...(modelFamily ? { modelFamily } : {}),
    };
  }

  const modelFamily = normalizeModelFamily(trimmed);
  return modelFamily ? { modelFamily } : {};
}
