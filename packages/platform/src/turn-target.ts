// Single Source of Truth (SSoT) for turn-target routing, CLI driver-family parsing,
// delegate syntax validation, release SHA resolution, and the internal release canary actor ID.
// Pure, zero external dependencies (Node 24 stdlib only) — shared by @leaf/platform,
// @leaf/harness, @leaf/kernel, @leaf/runner, @leaf/cli, and release scripts.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFFICIAL_PROVIDER_DEFAULT_MODELS } from './desktop-contracts/official-provider-defaults.ts';
import { resolveLeafRuntimeRoot } from './paths.ts';
import {
  clampSandboxModeWithRolePolicy,
  normalizePolicyEffort,
  normalizePolicySandboxMode,
  resolveActorRoleModelPolicy,
  resolveModelFromPolicyAndEnv,
  type LeafRuntimePolicy,
  type PolicyEffortLevel,
  type PolicyRoleName,
  type PolicySandboxMode,
} from './policy-schema.ts';

export const RELEASE_CANARY_ACTOR_ID = '__leaf_release_canary__';
export const DEFAULT_AGY_TOOL_MODEL = 'agy-cli/gemini-helium';

export const CANONICAL_CLI_FAMILIES = ['agy', 'codex', 'claude', 'opencode', 'devin', 'kimi', 'pi'] as const;

export type CanonicalCliFamily = (typeof CANONICAL_CLI_FAMILIES)[number];

export type CanonicalApiProviderKind = 'openai' | 'anthropic' | 'gemini' | 'custom';

export interface ParsedApiTargetSpec {
  readonly provider?: CanonicalApiProviderKind;
  readonly model?: string;
  readonly actorModel: string;
}

const API_DELEGATE_PROVIDER_ALIASES: Readonly<Record<string, CanonicalApiProviderKind>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  gemini: 'gemini',
  google: 'gemini',
  custom: 'custom',
  'openai-compatible': 'custom',
  ollama: 'custom',
  lmstudio: 'custom',
  'lm-studio': 'custom',
};

export function isCanonicalCliFamily(raw: string | null | undefined): raw is CanonicalCliFamily {
  if (typeof raw !== 'string') return false;
  return (CANONICAL_CLI_FAMILIES as readonly string[]).includes(raw.trim().toLowerCase());
}

export type TurnTransportKind = 'native-cli' | 'delegate-cli' | 'http-api' | 'in-process-mock';

export type TurnRuntimeMode =
  | 'api'
  | 'agy-cli'
  | 'agy'
  | 'codex-cli'
  | 'codex'
  | 'claude-cli'
  | 'claude'
  | 'claude-code'
  | 'opencode'
  | 'opencode-acp'
  | 'oar-opencode'
  | 'devin'
  | 'devin-cli'
  | 'devin-acp'
  | 'oar-devin'
  | 'kimi'
  | 'kimi-cli'
  | 'kimi-acp'
  | 'oar-kimi'
  | 'pi'
  | 'pi-cli'
  | 'pi-rpc'
  | 'oar-pi'
  | 'harness';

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

export interface ResolveTurnExecutionPlanInput {
  readonly actor: { readonly id: string; readonly kind: string; readonly model?: string | null };
  readonly resolvedModel?: string | null;
  readonly explicitModel?: string | null;
  readonly explicitEffort?: PolicyEffortLevel | (string & {}) | null;
  readonly explicitSandboxMode?: PolicySandboxMode | null;
  readonly explicitRuntimeMode?: string | null;
  readonly explicitDriverId?: string | null;
  readonly role?: PolicyRoleName | (string & {}) | null;
  readonly policy?: LeafRuntimePolicy | null;
  readonly settings?: Record<string, unknown> | null;
  readonly env?: NodeJS.ProcessEnv;
}

export interface TurnExecutionPlan {
  readonly transport: TurnTransportKind;
  readonly runtimeMode: TurnRuntimeMode;
  readonly rawCli: string | null;
  readonly engine: string | null;
  readonly continuationKey: string | null;
  readonly driverId?: string;
  readonly modelRaw: string;
  readonly strippedModel?: string;
  readonly apiProviderHint?: string;
  readonly effort?: PolicyEffortLevel;
  readonly sandboxMode?: PolicySandboxMode;
  readonly matchedPolicyRole?: PolicyRoleName;
  readonly forcedByTestEnv?: boolean;
  readonly reason: string;
}

const VALID_TURN_RUNTIME_MODES = new Set<string>([
  'api',
  'agy-cli',
  'agy',
  'codex-cli',
  'codex',
  'claude-cli',
  'claude',
  'claude-code',
  'opencode',
  'opencode-acp',
  'oar-opencode',
  'devin',
  'devin-cli',
  'devin-acp',
  'oar-devin',
  'kimi',
  'kimi-cli',
  'kimi-acp',
  'oar-kimi',
  'pi',
  'pi-cli',
  'pi-rpc',
  'oar-pi',
  'harness',
]);

const CLI_PREFIX_MAP: Readonly<Record<string, { readonly cli: CanonicalCliFamily; readonly preferredDriverId?: string }>> = {
  agy: { cli: 'agy', preferredDriverId: 'oar-agy' },
  'agy-cli': { cli: 'agy', preferredDriverId: 'oar-agy' },
  'agy-stream-json': { cli: 'agy', preferredDriverId: 'agy-stream-json' },
  'oar-agy': { cli: 'agy', preferredDriverId: 'oar-agy' },
  codex: { cli: 'codex' },
  'codex-cli': { cli: 'codex' },
  'codex-exec': { cli: 'codex', preferredDriverId: 'codex-exec' },
  'codex-exec-oneshot': { cli: 'codex', preferredDriverId: 'codex-exec' },
  'oar-codex': { cli: 'codex', preferredDriverId: 'oar-codex' },
  'codex-oar': { cli: 'codex', preferredDriverId: 'oar-codex' },
  'codex-app-server': { cli: 'codex', preferredDriverId: 'oar-codex' },
  'codex-persistent': { cli: 'codex', preferredDriverId: 'oar-codex' },
  claude: { cli: 'claude' },
  'claude-cli': { cli: 'claude' },
  'claude-code': { cli: 'claude' },
  'oar-claude': { cli: 'claude', preferredDriverId: 'oar-claude' },
  opencode: { cli: 'opencode' },
  'opencode-acp': { cli: 'opencode' },
  'oar-opencode': { cli: 'opencode', preferredDriverId: 'oar-opencode' },
  devin: { cli: 'devin' },
  'devin-cli': { cli: 'devin' },
  'devin-acp': { cli: 'devin' },
  'devin-oar': { cli: 'devin', preferredDriverId: 'oar-devin' },
  'oar-devin': { cli: 'devin', preferredDriverId: 'oar-devin' },
  kimi: { cli: 'kimi' },
  'kimi-cli': { cli: 'kimi' },
  'kimi-acp': { cli: 'kimi' },
  'kimi-oar': { cli: 'kimi', preferredDriverId: 'oar-kimi' },
  'oar-kimi': { cli: 'kimi', preferredDriverId: 'oar-kimi' },
  pi: { cli: 'pi' },
  'pi-cli': { cli: 'pi' },
  'pi-rpc': { cli: 'pi' },
  'pi-oar': { cli: 'pi', preferredDriverId: 'oar-pi' },
  'oar-pi': { cli: 'pi', preferredDriverId: 'oar-pi' },
};

const VALID_DELEGATE_ENGINE_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const RELEASE_DIR_CURRENT_RE = /\/releases\/([^/]+)$/;
const RELEASE_DIR_ANCESTOR_RE = /\/releases\/([^/]+)(?:\/|$)/;

function nonEmpty(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

const THIS_MODULE_FILE = (() => {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return '';
  }
})();

function matchReleaseDirSha(targetPath: string, pattern: RegExp): string | null {
  if (!targetPath) return null;
  try {
    const resolved = fs.realpathSync(targetPath).replaceAll('\\', '/');
    const m = pattern.exec(resolved);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

function resolveInstallRootSha(installRoot: string | null): string | null {
  if (!installRoot) return null;
  return (
    matchReleaseDirSha(installRoot, RELEASE_DIR_ANCESTOR_RE) ??
    matchReleaseDirSha(path.join(installRoot, 'current'), RELEASE_DIR_CURRENT_RE)
  );
}

/**
 * Resolves the active release SHA:
 * 1. `env.LEAF_RELEASE_SHA` if non-empty;
 * 2. If explicit `cwd` is provided: `fs.realpathSync(cwd)` matching `/releases/<sha>(/|$)` else `'dev'`
 *    (never misattributing a staged candidate or dev checkout to another install root);
 * 3. Explicit `env.LEAF_INSTALL_ROOT` (or `<LEAF_INSTALL_ROOT>/current` symlink) matching `/releases/<sha>`;
 * 4. Module path (`import.meta.url`) and dynamically derived runtime/repository root matching `/releases/<sha>(/|$)`
 *    (pins in-flight turns to the exact release loaded in V8 even during symlink cutover);
 * 5. `fs.realpathSync(process.cwd())` matching `/releases/<sha>(/|$)`;
 * 6. `'dev'`.
 */
export function resolveCurrentReleaseSha(
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): string {
  const envSha = nonEmpty(env?.LEAF_RELEASE_SHA);
  if (envSha) return envSha;
  if (cwd !== undefined) {
    return matchReleaseDirSha(cwd, RELEASE_DIR_ANCESTOR_RE) ?? 'dev';
  }
  const installRootSha = resolveInstallRootSha(nonEmpty(env?.LEAF_INSTALL_ROOT));
  if (installRootSha) return installRootSha;
  const moduleSha = matchReleaseDirSha(THIS_MODULE_FILE, RELEASE_DIR_ANCESTOR_RE);
  if (moduleSha) return moduleSha;
  const runtimeRootSha = resolveInstallRootSha(resolveLeafRuntimeRoot(import.meta.url, '../../..', env));
  if (runtimeRootSha) return runtimeRootSha;
  const procCwdSha = matchReleaseDirSha(process.cwd(), RELEASE_DIR_ANCESTOR_RE);
  if (procCwdSha) return procCwdSha;
  return 'dev';
}

export function normalizeTurnRuntimeMode(raw: unknown): TurnRuntimeMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return VALID_TURN_RUNTIME_MODES.has(v) ? (v as TurnRuntimeMode) : undefined;
}

export function canonicalCliToRuntimeMode(cli: CanonicalCliFamily): 'agy-cli' | 'codex-cli' | 'claude-cli' | 'opencode' | 'devin' | 'kimi' | 'pi' {
  if (cli === 'agy') return 'agy-cli';
  if (cli === 'codex') return 'codex-cli';
  if (cli === 'claude') return 'claude-cli';
  if (cli === 'devin') return 'devin';
  if (cli === 'kimi') return 'kimi';
  if (cli === 'pi') return 'pi';
  return 'opencode';
}

export function canonicalCliModelPrefix(cli: CanonicalCliFamily): 'agy-cli' | 'codex-cli' | 'claude-cli' | 'opencode' | 'devin' | 'kimi' | 'pi' {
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
    const hit = Object.hasOwn(CLI_PREFIX_MAP, prefix) ? CLI_PREFIX_MAP[prefix] : undefined;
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
  const exact = Object.hasOwn(CLI_PREFIX_MAP, lower) ? CLI_PREFIX_MAP[lower] : undefined;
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
  if (norm === 'agy' || norm === 'agy-cli' || norm === 'oar-agy' || norm === 'antigravity-acp' || norm === 'stream-json' || norm.startsWith('agy-')) {
    return 'agy';
  }
  if (norm === 'codex' || norm === 'codex-cli' || norm === 'codex-exec' || norm === 'oar-codex' || norm.startsWith('codex-')) {
    return 'codex';
  }
  if (norm === 'claude' || norm === 'claude-cli' || norm === 'claude-code' || norm === 'oar-claude' || norm.startsWith('claude-')) {
    return 'claude';
  }
  if (norm === 'opencode' || norm === 'opencode-acp' || norm === 'oar-opencode' || norm.startsWith('opencode-')) {
    return 'opencode';
  }
  if (norm === 'devin' || norm === 'devin-cli' || norm === 'devin-acp' || norm === 'devin-oar' || norm === 'oar-devin' || norm.startsWith('devin-')) {
    return 'devin';
  }
  if (norm === 'kimi' || norm === 'kimi-cli' || norm === 'kimi-acp' || norm === 'kimi-oar' || norm === 'oar-kimi' || norm.startsWith('kimi-')) {
    return 'kimi';
  }
  if (norm === 'pi' || norm === 'pi-cli' || norm === 'pi-rpc' || norm === 'pi-oar' || norm === 'oar-pi' || norm.startsWith('pi-')) {
    return 'pi';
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

/**
 * Resolves a role policy `model` string for a delegate CLI call:
 * - When `requestedCli === 'auto'`, returns `<cli>` or `<cli>/<model>` if the role policy
 *   specifies a CLI-prefixed (`codex/...`, `claude/...`, `agy-cli/...`) or `delegate:<cli>[/<model>]` target.
 * - Otherwise returns only the stripped `<model>` suffix when the role policy targets the same
 *   CLI family (or is a compatible bare model ID without `/` or `:`).
 *   Never leaks a model from another CLI family (e.g. `claude/*` into `codex`), API vendor
 *   qualified IDs (`openai/gpt-5.4`, `anthropic/claude-opus-4-6`), or `api:*`/`mock`.
 */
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
      const mapped = Object.hasOwn(API_DELEGATE_PROVIDER_ALIASES, rawProv) ? API_DELEGATE_PROVIDER_ALIASES[rawProv] : undefined;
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
    const mapped = Object.hasOwn(API_DELEGATE_PROVIDER_ALIASES, lowerRest) ? API_DELEGATE_PROVIDER_ALIASES[lowerRest] : undefined;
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
    const mapped = Object.hasOwn(API_DELEGATE_PROVIDER_ALIASES, rawProv) ? API_DELEGATE_PROVIDER_ALIASES[rawProv] : undefined;
    if (!mapped) return null;
    const modelPart = nonEmpty(trimmed.slice(slash + 1)) ?? undefined;
    return {
      provider: mapped,
      ...(modelPart ? { model: modelPart } : {}),
      actorModel: modelPart ? `api:${mapped}/${modelPart}` : `api:${mapped}`,
    };
  }
  const bareMapped = Object.hasOwn(API_DELEGATE_PROVIDER_ALIASES, lower) ? API_DELEGATE_PROVIDER_ALIASES[lower] : undefined;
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
  if (provider === 'openai' || provider === 'anthropic' || provider === 'gemini') {
    return OFFICIAL_PROVIDER_DEFAULT_MODELS[provider];
  }
  return undefined;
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

export interface ParsedTestForceDriver {
  readonly kind: 'mock' | 'api' | 'cli' | 'harness';
  readonly apiProviderHint?: string;
  readonly cli?: CanonicalCliFamily;
  readonly driverId?: string;
}

/**
 * Parses `LEAF_TEST_FORCE_DRIVER` (the sole canonical test override env knob):
 * - `'mock'` -> in-process mock
 * - `'api'` or `'api:<vendor>'` -> HTTP API (optional vendor hint, e.g. `'api:custom'`)
 * - `'agy'`/`'agy-cli'`/`'oar-agy'`/`'codex'`/`'codex-cli'`/`'claude'`/`'claude-cli'`/`'opencode'` -> native CLI
 * - `'harness'` -> generic native harness
 */
export function parseTestForceDriver(raw: string | null | undefined): ParsedTestForceDriver | null {
  const trimmed = nonEmpty(raw);
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'mock' || lower === 'mock-driver' || lower === 'in-process') {
    return { kind: 'mock', driverId: 'mock' };
  }
  if (lower === 'api') {
    return { kind: 'api' };
  }
  if (lower.startsWith('api:')) {
    const vendor = lower.slice('api:'.length).trim();
    return { kind: 'api', ...(vendor ? { apiProviderHint: vendor } : {}) };
  }
  if (lower === 'harness') {
    return { kind: 'harness' };
  }
  const parsed = parseCliPrefixFromModel(lower);
  if (parsed) {
    return {
      kind: 'cli',
      cli: parsed.cli,
      ...(parsed.preferredDriverId ? { driverId: parsed.preferredDriverId } : {}),
    };
  }
  const driverCli = parseCanonicalCliDriverName(lower);
  if (isCanonicalCliFamily(driverCli)) {
    return { kind: 'cli', cli: driverCli, driverId: lower };
  }
  return null;
}

/**
 * Resolves a role/actor runtime mode solely from `settings.json` (zero legacy env knobs).
 */
export function resolveSettingsRuntimeMode(
  actor: { readonly id: string; readonly kind: string },
  settings: Record<string, unknown> | null | undefined,
): TurnRuntimeMode | undefined {
  if (!settings) return undefined;
  const actorRuntimes = asObj(settings.actorRuntimes);
  const actorOverride =
    normalizeTurnRuntimeMode(settings[`runtimeMode::${actor.id}`]) ??
    normalizeTurnRuntimeMode(settings[`runtime.${actor.id}`]) ??
    normalizeTurnRuntimeMode(actorRuntimes?.[actor.id]);
  if (actorOverride) return actorOverride;

  if (actor.kind === 'project' || (actor.kind === 'worker' && actor.id.startsWith('dream-'))) {
    const isDream = actor.kind === 'worker';
    return (
      normalizeTurnRuntimeMode(settings.projectRuntime) ??
      normalizeTurnRuntimeMode(settings['runtime.project']) ??
      (isDream
        ? normalizeTurnRuntimeMode(settings.rootRuntime) ?? normalizeTurnRuntimeMode(settings['runtime.root'])
        : undefined) ??
      normalizeTurnRuntimeMode(settings.runtimeMode)
    );
  }
  if (actor.kind === 'root' || actor.id === RELEASE_CANARY_ACTOR_ID) {
    return (
      normalizeTurnRuntimeMode(settings.rootRuntime) ??
      normalizeTurnRuntimeMode(settings['runtime.root']) ??
      normalizeTurnRuntimeMode(settings.runtimeMode)
    );
  }
  return undefined;
}

export function hasDesktopRuntimeSettings(settings: Record<string, unknown>): boolean {
  return Boolean(settings.onboardingCompleted || settings['desktop.imports'] ||
    settings.activeProviderKind === 'local_cli' || settings.providerKind === 'local_cli');
}

/** Older desktop saves and newly created roots may have no actor model yet. */
export function desktopRootCliModel(
  actor: { readonly id: string; readonly kind: string } | null | undefined,
  settings: Record<string, unknown> | null | undefined,
): string | undefined {
  if (actor?.kind !== 'root' || !settings || !hasDesktopRuntimeSettings(settings)) return;
  const mode = resolveSettingsRuntimeMode(actor, settings);
  const model = nonEmpty(settings['model.root']);
  if (mode === 'harness' && model && parseCliPrefixFromModel(model)) return model;
  const cli = mode === 'harness' ? inferHarnessCli(model) : parseCanonicalCliDriverName(mode);
  if (!isCanonicalCliFamily(cli)) return;
  const prefix = parseCliPrefixFromModel(model);
  const name = prefix ? (prefix.cli === cli ? prefix.strippedModel : undefined) : model;
  return canonicalCliModelPrefix(cli) + '/' + (name || 'default');
}

/**
 * Single Source of Truth turn-target resolver unifying runtime mode, transport, CLI family,
 * engine key, continuation key, driver ID, and stripped model name.
 *
 * Hard routing invariants:
 * 1. Explicit `delegate:*` always routes to `'delegate-cli'` (never hijacked by `LEAF_MODEL_PROVIDER`).
 * 2. Explicit `api:*` always routes to `'http-api'` (unless `LEAF_TEST_FORCE_DRIVER=mock`).
 * 3. `explicitRuntimeMode` (programmatic caller override) beats `LEAF_TEST_FORCE_DRIVER`.
 * 4. `LEAF_TEST_FORCE_DRIVER` is the sole env-level test override (`'mock'`, `'api'`, `'api:<vendor>'`, `'agy-cli'`, `'codex'`, `'claude'`, `'opencode'`).
 * 5. Explicit `mock` / `mock/*` models route to `'in-process-mock'`.
 * 6. Explicit CLI model prefixes (`agy-cli/<m>`, `agy/<m>`, `oar-agy/<m>`, `codex/<m>`, `claude/<m>`, `opencode/<m>`)
 *    ALWAYS route to `'native-cli'` — `LEAF_MODEL_PROVIDER` NEVER overrides them.
 * 7. `settings.json` (`actorRuntimes`, `rootRuntime`, `projectRuntime`, `runtimeMode`) selects native CLI for
 *    bare coordinator/dream models — `LEAF_MODEL_PROVIDER` NEVER overrides `settings.json`.
 * 8. `LEAF_MODEL_PROVIDER` is strictly scoped to HTTP API vendor selection (and bare non-CLI fallback
 *    when `=== 'mock'` if no native runtime is configured).
 */
function isDreamOrToolTarget(
  actor: { readonly id: string; readonly kind: string },
  role?: PolicyRoleName | (string & {}) | null,
): boolean {
  const normRole = typeof role === 'string' ? role.trim().toLowerCase() : '';
  if (normRole === 'dream' || normRole === 'tool') return true;
  return actor.kind === 'worker' && actor.id.trim().toLowerCase().startsWith('dream-');
}

function isAgyModelSpec(rawModel: string | null | undefined): boolean {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed) return false;
  if (parseCliPrefixFromModel(trimmed)?.cli === 'agy') return true;
  const del = validateDelegateModelSyntax(trimmed);
  return Boolean(del?.ok && del.canonicalCli === 'agy');
}

function isAgyHeliumUnavailable(
  settings?: Record<string, unknown> | null,
  env?: NodeJS.ProcessEnv,
): boolean {
  const envFlag = env?.LEAF_DISABLE_AGY_HELIUM?.trim().toLowerCase();
  if (envFlag === '1' || envFlag === 'true' || envFlag === 'yes') return true;
  if (settings?.['tool.disableAgyHelium'] === true) return true;
  const disabled = settings?.disabledModels;
  if (Array.isArray(disabled)) {
    for (const entry of disabled) {
      if (typeof entry !== 'string') continue;
      const norm = entry.trim().toLowerCase();
      if (norm === 'gemini-helium' || norm === 'agy/gemini-helium' || norm === 'agy-cli/gemini-helium') {
        return true;
      }
    }
  }
  return false;
}

export function resolveTurnExecutionPlan(input: ResolveTurnExecutionPlanInput): TurnExecutionPlan {
  const env = input.env ?? process.env;
  const rolePolicy = input.policy
    ? resolveActorRoleModelPolicy(input.policy, input.actor, input.role)
    : undefined;
  const rawActorModel = (input.actor.model ?? '').trim();
  const explicitModel = nonEmpty(input.explicitModel) ??
    (!rawActorModel ? desktopRootCliModel(input.actor, input.settings) : undefined);
  const isDreamOrTool = isDreamOrToolTarget(input.actor, input.role);
  const rawSettingsToolModel = isDreamOrTool ? nonEmpty(input.settings?.['model.tool']) : null;
  const settingsToolModel =
    rawSettingsToolModel &&
    rawSettingsToolModel.toLowerCase() !== 'auto' &&
    rawSettingsToolModel.toLowerCase() !== 'default'
      ? rawSettingsToolModel
      : undefined;
  const roleModel = nonEmpty(rolePolicy?.model) ?? settingsToolModel;
  const explicitOrActorRaw = explicitModel ?? (rawActorModel || undefined);
  const explicitOrRoleRaw = explicitOrActorRaw ?? roleModel;
  const lowerConfiguredModel = (explicitOrRoleRaw ?? '').toLowerCase();
  const passedResolvedModel = nonEmpty(input.resolvedModel);

  // When a Dream or Tool role runs on agy without an explicit dream/tool model pin,
  // default to the low-cost fast agy-cli/gemini-helium model unless explicitly disabled.
  let defaultDreamAgyModel: string | undefined;
  if (isDreamOrTool && !explicitOrRoleRaw && !isAgyHeliumUnavailable(input.settings, env)) {
    const explicitMode = normalizeTurnRuntimeMode(input.explicitRuntimeMode);
    const settingsMode = resolveSettingsRuntimeMode(input.actor, input.settings);
    const lowerPassed = (passedResolvedModel ?? '').toLowerCase();
    const passedCli = parseCliPrefixFromModel(passedResolvedModel)?.cli;
    const passedDelegate = validateDelegateModelSyntax(passedResolvedModel);
    const passedHasNonAgyExplicitTarget = Boolean(
      lowerPassed.startsWith('api:') ||
        lowerPassed === 'api' ||
        (passedCli && passedCli !== 'agy') ||
        (passedDelegate?.ok && passedDelegate.canonicalCli !== 'agy'),
    );
    const agyByExplicitMode = explicitMode ? parseCanonicalCliDriverName(explicitMode) === 'agy' : false;
    const agyBySettingsMode =
      !explicitMode &&
      !passedHasNonAgyExplicitTarget &&
      Boolean(
        settingsMode &&
          (parseCanonicalCliDriverName(settingsMode) === 'agy' ||
            (settingsMode === 'harness' &&
              inferHarnessCli(
                passedResolvedModel ??
                  nonEmpty(input.policy?.defaultModel) ??
                  nonEmpty(input.settings?.['model.root']) ??
                  nonEmpty(input.settings?.defaultModel),
              ) === 'agy')),
      );
    const agyByPassedOrPolicyModel =
      !explicitMode &&
      (isAgyModelSpec(passedResolvedModel) ||
        (!passedResolvedModel && isAgyModelSpec(input.policy?.defaultModel)));
    if (agyByExplicitMode || agyBySettingsMode || agyByPassedOrPolicyModel) {
      defaultDreamAgyModel = DEFAULT_AGY_TOOL_MODEL;
    }
  }

  const modelRaw = (
    explicitModel
      ? (input.policy ? resolveModelFromPolicyAndEnv(explicitModel, input.policy, env, explicitModel) : explicitModel)
      : rawActorModel
        ? (passedResolvedModel ??
            (input.policy ? resolveModelFromPolicyAndEnv(rawActorModel, input.policy, env, rawActorModel) : rawActorModel))
        : roleModel
          ? (input.policy ? resolveModelFromPolicyAndEnv(roleModel, input.policy, env, roleModel) : roleModel)
          : defaultDreamAgyModel
            ? (input.policy
                ? resolveModelFromPolicyAndEnv(defaultDreamAgyModel, input.policy, env, defaultDreamAgyModel)
                : defaultDreamAgyModel)
            : (passedResolvedModel ??
                (input.policy ? resolveModelFromPolicyAndEnv(undefined, input.policy, env, '') : ''))
  ).trim();
  const lowerModel = modelRaw.toLowerCase();
  const explicitDriverId = nonEmpty(input.explicitDriverId) ?? undefined;
  const apiProviderFromEnv = nonEmpty(env.LEAF_MODEL_PROVIDER)?.toLowerCase() ?? undefined;
  const activeProvider = parseApiTargetSpec(nonEmpty(input.settings?.activeProviderKind))?.provider;
  const resolvedEffort = normalizePolicyEffort(input.explicitEffort) ?? rolePolicy?.effort;
  const resolvedSandboxMode = clampSandboxModeWithRolePolicy(
    normalizePolicySandboxMode(input.explicitSandboxMode),
    rolePolicy?.sandboxMode,
  );
  const withPolicyMeta = (plan: TurnExecutionPlan): TurnExecutionPlan => ({
    ...plan,
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    ...(resolvedSandboxMode ? { sandboxMode: resolvedSandboxMode } : {}),
    ...(rolePolicy?.role ? { matchedPolicyRole: rolePolicy.role } : {}),
  });

  // 1. Explicit delegate:<cli>[/<model>] (unwrap non-CLI API/local delegate specs to http-api)
  const apiFromDelegate = lowerModel.startsWith('delegate:')
    ? extractApiModelFromDelegatePrefix(modelRaw)
    : null;
  if (lowerModel.startsWith('delegate:') && !apiFromDelegate) {
    const rest = modelRaw.slice('delegate:'.length).trim();
    const slash = rest.indexOf('/');
    const engineCli = (slash === -1 ? rest : rest.slice(0, slash)).trim().toLowerCase() || 'custom';
    const delegateModel = slash === -1 ? undefined : nonEmpty(rest.slice(slash + 1)) ?? undefined;
    return withPolicyMeta({
      transport: 'delegate-cli',
      runtimeMode: 'api',
      rawCli: engineCli,
      engine: `delegate:${engineCli}`,
      continuationKey: engineCli,
      modelRaw,
      ...(delegateModel ? { strippedModel: delegateModel } : {}),
      reason: 'explicit_delegate_prefix',
    });
  }

  // 2. Explicit api:<vendor>/<model>, bare api, or unwrapped delegate:<api|openai|ollama|custom>
  const effectiveApiModelRaw = apiFromDelegate ?? modelRaw;
  const lowerEffectiveApiModel = effectiveApiModelRaw.toLowerCase();
  if (apiFromDelegate || lowerEffectiveApiModel.startsWith('api:') || lowerEffectiveApiModel === 'api') {
    const forcedTest = parseTestForceDriver(env.LEAF_TEST_FORCE_DRIVER);
    if (forcedTest?.kind === 'mock') {
      return withPolicyMeta({
        transport: 'in-process-mock',
        runtimeMode: 'api',
        rawCli: 'mock',
        engine: 'mock',
        continuationKey: 'mock',
        driverId: 'mock',
        modelRaw: effectiveApiModelRaw,
        forcedByTestEnv: true,
        reason: 'test_force_driver_mock',
      });
    }
    const withoutApi = lowerEffectiveApiModel.startsWith('api:')
      ? effectiveApiModelRaw.slice('api:'.length).trim()
      : '';
    const slash = withoutApi.indexOf('/');
    const lowerWithoutApi = withoutApi.toLowerCase();
    const vendor =
      slash > 0
        ? withoutApi.slice(0, slash).trim().toLowerCase()
        : withoutApi && Object.hasOwn(API_DELEGATE_PROVIDER_ALIASES, lowerWithoutApi)
          ? API_DELEGATE_PROVIDER_ALIASES[lowerWithoutApi]
          : undefined;
    const effectiveVendor =
      (forcedTest?.kind === 'api' ? forcedTest.apiProviderHint : undefined) ??
      (apiProviderFromEnv !== 'mock' ? apiProviderFromEnv : undefined) ??
      vendor ?? activeProvider;
    return withPolicyMeta({
      transport: 'http-api',
      runtimeMode: 'api',
      rawCli: null,
      engine: effectiveVendor ? `api:${effectiveVendor}` : 'api',
      continuationKey: 'api',
      modelRaw: effectiveApiModelRaw,
      strippedModel: withoutApi || undefined,
      ...(effectiveVendor ? { apiProviderHint: effectiveVendor } : {}),
      ...(forcedTest?.kind === 'api' ? { forcedByTestEnv: true } : {}),
      reason: apiFromDelegate ? 'delegate_api_model' : 'explicit_api_prefix',
    });
  }

  // 3. Programmatic caller explicit runtimeMode override
  const explicitMode = normalizeTurnRuntimeMode(input.explicitRuntimeMode);
  if (explicitMode) {
    if (explicitMode === 'api') {
      const isMockModel = lowerModel === 'mock' || lowerModel.startsWith('mock/');
      const vendor = apiProviderFromEnv ?? activeProvider;
      const isMockFallback = isMockModel || apiProviderFromEnv === 'mock';
      return withPolicyMeta({
        transport: isMockFallback ? 'in-process-mock' : 'http-api',
        runtimeMode: 'api',
        rawCli: isMockFallback ? 'mock' : null,
        engine: isMockFallback ? 'mock' : vendor ? `api:${vendor}` : 'api',
        continuationKey: isMockFallback ? 'mock' : 'api',
        ...(isMockFallback ? { driverId: 'mock' } : {}),
        modelRaw,
        strippedModel: stripCliModelPrefix(modelRaw),
        ...(vendor ? { apiProviderHint: vendor } : {}),
        reason: 'explicit_runtime_mode_api',
      });
    }
    const modeCli = explicitMode === 'harness' ? inferHarnessCli(modelRaw) : parseCanonicalCliDriverName(explicitMode);
    const cliFamily: CanonicalCliFamily = isCanonicalCliFamily(modeCli) ? modeCli : 'agy';
    return withPolicyMeta({
      transport: 'native-cli',
      runtimeMode: explicitMode,
      rawCli: cliFamily,
      engine: `pool:${cliFamily}`,
      continuationKey: cliFamily,
      driverId: explicitDriverId ?? (explicitMode === 'harness' ? undefined : cliFamily),
      modelRaw,
      strippedModel: stripCliModelPrefix(modelRaw, cliFamily),
      reason: 'explicit_runtime_mode_native',
    });
  }

  // 4. Canonical test/override env knob: LEAF_TEST_FORCE_DRIVER
  const forcedTest = parseTestForceDriver(env.LEAF_TEST_FORCE_DRIVER);
  if (forcedTest) {
    if (forcedTest.kind === 'mock') {
      return withPolicyMeta({
        transport: 'in-process-mock',
        runtimeMode: 'api',
        rawCli: 'mock',
        engine: 'mock',
        continuationKey: 'mock',
        driverId: 'mock',
        modelRaw,
        forcedByTestEnv: true,
        reason: 'test_force_driver_mock',
      });
    }
    if (forcedTest.kind === 'api') {
      const vendor = forcedTest.apiProviderHint ?? (apiProviderFromEnv !== 'mock' ? apiProviderFromEnv : undefined);
      return withPolicyMeta({
        transport: 'http-api',
        runtimeMode: 'api',
        rawCli: null,
        engine: vendor ? `api:${vendor}` : 'api',
        continuationKey: 'api',
        modelRaw,
        strippedModel: stripCliModelPrefix(modelRaw),
        ...(vendor ? { apiProviderHint: vendor } : {}),
        forcedByTestEnv: true,
        reason: 'test_force_driver_api',
      });
    }
    const cli: CanonicalCliFamily = forcedTest.cli ?? inferHarnessCli(modelRaw) ?? 'agy';
    return withPolicyMeta({
      transport: 'native-cli',
      runtimeMode: forcedTest.kind === 'harness' ? 'harness' : canonicalCliToRuntimeMode(cli),
      rawCli: cli,
      engine: `pool:${cli}`,
      continuationKey: cli,
      driverId: explicitDriverId ?? forcedTest.driverId ?? cli,
      modelRaw,
      strippedModel: stripCliModelPrefix(modelRaw, cli),
      forcedByTestEnv: true,
      reason: 'test_force_driver_cli',
    });
  }

  // 5. Explicit actor-level or role-policy mock / mock/* model (or explicit non-empty modelMap -> mock/* rewrite;
  // do NOT let null/empty actor.model fallback 'mock/leaf-agent' hijack settings.json!)
  if (
    lowerConfiguredModel === 'mock' ||
    lowerConfiguredModel.startsWith('mock/') ||
    (Boolean(explicitOrRoleRaw) && (lowerModel === 'mock' || lowerModel.startsWith('mock/')))
  ) {
    return withPolicyMeta({
      transport: 'in-process-mock',
      runtimeMode: 'api',
      rawCli: 'mock',
      engine: 'mock',
      continuationKey: 'mock',
      driverId: 'mock',
      modelRaw,
      reason: 'explicit_mock_model',
    });
  }

  // 6. Explicit CLI model prefix (NEVER overridden by LEAF_MODEL_PROVIDER).
  // Also preserve explicit CLI prefix from rawActorModel / roleModel when policy/env modelMap
  // maps e.g. "agy-cli/<model>" -> "<model>" (bare alias without switching
  // transport to delegate:/api:/mock, handled in Steps 1/2/5/8).
  const cliPrefixFallbackSource = explicitOrActorRaw ?? roleModel ?? defaultDreamAgyModel ?? '';
  const parsedResolvedCliPrefix = parseCliPrefixFromModel(modelRaw);
  const parsedRawCliPrefix =
    !parsedResolvedCliPrefix && lowerModel !== 'mock' && !lowerModel.startsWith('mock/')
      ? parseCliPrefixFromModel(cliPrefixFallbackSource)
      : null;
  const parsedCliPrefix = parsedResolvedCliPrefix ?? parsedRawCliPrefix;
  if (parsedCliPrefix) {
    const strippedModel = parsedResolvedCliPrefix
      ? parsedResolvedCliPrefix.strippedModel
      : (modelRaw || parsedCliPrefix.strippedModel);
    return withPolicyMeta({
      transport: 'native-cli',
      runtimeMode: canonicalCliToRuntimeMode(parsedCliPrefix.cli),
      rawCli: parsedCliPrefix.cli,
      engine: `pool:${parsedCliPrefix.cli}`,
      continuationKey: parsedCliPrefix.cli,
      ...(explicitDriverId ?? parsedCliPrefix.preferredDriverId
        ? { driverId: explicitDriverId ?? parsedCliPrefix.preferredDriverId }
        : {}),
      modelRaw,
      ...(strippedModel ? { strippedModel } : {}),
      reason: 'explicit_cli_model_prefix',
    });
  }

  // 7. settings.json role/actor native runtime override (NEVER overridden by LEAF_MODEL_PROVIDER)
  const settingsMode = resolveSettingsRuntimeMode(input.actor, input.settings);
  if (settingsMode && settingsMode !== 'api') {
    const modeCli = settingsMode === 'harness' ? inferHarnessCli(modelRaw) : parseCanonicalCliDriverName(settingsMode);
    const cliFamily: CanonicalCliFamily = isCanonicalCliFamily(modeCli) ? modeCli : 'agy';
    return withPolicyMeta({
      transport: 'native-cli',
      runtimeMode: settingsMode,
      rawCli: cliFamily,
      engine: `pool:${cliFamily}`,
      continuationKey: cliFamily,
      driverId: explicitDriverId ?? (settingsMode === 'harness' ? undefined : cliFamily),
      modelRaw,
      strippedModel: stripCliModelPrefix(modelRaw, cliFamily),
      reason: 'settings_native_runtime',
    });
  }

  // 8. Fallback mock model or bare/vendor-prefixed non-CLI fallback (LEAF_MODEL_PROVIDER applies ONLY here)
  if (lowerModel === 'mock' || lowerModel.startsWith('mock/')) {
    return withPolicyMeta({
      transport: 'in-process-mock',
      runtimeMode: 'api',
      rawCli: 'mock',
      engine: 'mock',
      continuationKey: 'mock',
      driverId: 'mock',
      modelRaw,
      reason: 'fallback_mock_model',
    });
  }
  if (apiProviderFromEnv === 'mock') {
    return withPolicyMeta({
      transport: 'in-process-mock',
      runtimeMode: 'api',
      rawCli: 'mock',
      engine: 'mock',
      continuationKey: 'mock',
      driverId: 'mock',
      modelRaw,
      apiProviderHint: 'mock',
      reason: 'env_model_provider_mock_fallback',
    });
  }

  const slash = modelRaw.indexOf('/');
  const modelVendor = slash > 0 ? modelRaw.slice(0, slash).trim().toLowerCase() : undefined;
  // A custom relay's model ID can itself be vendor-qualified (e.g. google/gemini-*).
  const effectiveVendor = apiProviderFromEnv ?? (activeProvider === 'custom' ? activeProvider : modelVendor ?? activeProvider);
  return withPolicyMeta({
    transport: 'http-api',
    runtimeMode: 'api',
    rawCli: null,
    engine: effectiveVendor ? `api:${effectiveVendor}` : 'api',
    continuationKey: 'api',
    modelRaw,
    ...(modelRaw ? { strippedModel: modelRaw } : {}),
    ...(effectiveVendor ? { apiProviderHint: effectiveVendor } : {}),
    reason: 'default_http_api',
  });
}

export const DEFAULT_CANONICAL_ENGINE_KEY = 'default';

const CANONICAL_CLI_ENGINE_ALIAS_MAP: ReadonlyMap<CanonicalCliFamily, readonly string[]> = (() => {
  const byFamily = new Map<CanonicalCliFamily, string[]>();
  for (const fam of CANONICAL_CLI_FAMILIES) {
    byFamily.set(fam, [fam]);
  }
  for (const [alias, entry] of Object.entries(CLI_PREFIX_MAP)) {
    const list = byFamily.get(entry.cli);
    if (list && !list.includes(alias)) list.push(alias);
  }
  return byFamily;
})();

const CANONICAL_API_ENGINE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['google', 'gemini'],
  ['aistudio', 'gemini'],
  ['gemini', 'gemini'],
  ['anthropic', 'anthropic'],
  ['openai', 'openai'],
]);

/** All recognized CLI prefix aliases for a canonical CLI family (derived from `CLI_PREFIX_MAP`). */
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
  return CANONICAL_API_ENGINE_ALIASES.get(lower) ?? lower;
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
    const aliased = CANONICAL_API_ENGINE_ALIASES.get(rest);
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
  const apiAlias = CANONICAL_API_ENGINE_ALIASES.get(effective);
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
  switch (id) {
    case 'ollama': case 'lmstudio': case 'lm-studio': case 'lm_studio': case 'local':
      return 'local_free';
    case 'claude': case 'claude-stream-json': case 'claude-code': case 'claude-cli': case 'oar-claude':
      if (explicitApi) return 'billed';
      return env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() ? 'billed' : 'subscription_estimated';
    case 'codex': case 'codex-cli': case 'codex-exec': case 'codex-exec-oneshot': case 'oar-codex': case 'codex-oar': case 'codex-app-server': case 'codex-persistent':
      if (explicitApi) return 'billed';
      return env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'agy': case 'agy-cli': case 'agy-stream-json': case 'oar-agy':
    case 'gemini-cli': case 'oar-gemini': case 'google-gemini-cli':
      if (explicitApi) return 'billed';
      return env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'kimi': case 'kimi-cli': case 'kimi-acp': case 'kimi-oar': case 'oar-kimi':
      if (explicitApi) return 'billed';
      return env.KIMI_MODEL_API_KEY?.trim() || env.KIMI_API_KEY?.trim() || env.MOONSHOT_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'devin': case 'devin-cli': case 'devin-acp': case 'devin-oar': case 'oar-devin':
      if (explicitApi) return 'billed';
      return env.DEVIN_API_KEY?.trim() || env.WINDSURF_API_KEY?.trim() ? 'billed' : 'subscription_estimated';
    case 'opencode': case 'opencode-cli': case 'opencode-acp': case 'oar-opencode':
      if (explicitApi) return 'billed';
      return env.OPENCODE_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim()
        ? 'billed'
        : 'subscription_estimated';
    case 'pi': case 'pi-cli': case 'pi-rpc': case 'pi-oar': case 'oar-pi':
      if (explicitApi) return 'billed';
      return env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || env.OPENAI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim() || env.DEEPSEEK_API_KEY?.trim() || env.KIMI_API_KEY?.trim()
        ? 'billed'
        : 'subscription_estimated';
    default:
      return undefined;
  }
}
