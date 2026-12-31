// Official CLI auth-status command registry, environment credential-var checks,
// pure stdout/stderr auth-status parsers, Agy model-list parser, and crash diagnostics.
// Strictly NEVER reads, copies, or parses third-party credential files or OS Keychain.

import {
  listCliDescriptors,
  type CliFamilyDescriptor,
} from '@leaf/platform/provider-descriptors';
import {
  CLI_AUTH_ENV_VARS,
  redactSecrets,
  stripAnsiEscapeSequences,
} from '../../../../platform/src/index.ts';
import {
  hasCliProfileDirectory,
  sanitizeCliModelId,
  type PassiveCliModelOption,
} from '../cli-models.ts';
import { resolveCliAuthProbeHomeCandidates } from '../cli-pool-homes.ts';
import { getEnvVar, resolveHomeDir } from '../platform-paths.ts';
import type {
  CliAuthStatusProbeOutput,
  CodingCliAuthStatus,
  CodingCliDiscovery,
} from '../types.ts';

const DEFAULT_CLI_AUTH_PROBE_TIMEOUT_MS = 2_500;
const WINDOWS_SHIM_MIN_CLI_AUTH_PROBE_TIMEOUT_MS = 3_000;
const MAX_CLI_AUTH_PROBE_TIMEOUT_MS = 15_000;
const WINDOWS_SHIM_SCRIPT_RE = /\.(?:cmd|bat|ps1)$/i;

export interface OfficialCliAuthCommandSpec {
  readonly args: readonly string[];
  readonly displayCommand: string;
  readonly jsonMode?: boolean;
  readonly defaultTimeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

type CliAuthStrategyId = CliFamilyDescriptor['authStrategy'];

const CLI_AUTH_STATUS_STRATEGIES: Readonly<Record<CliAuthStrategyId, OfficialCliAuthCommandSpec>> = {
  claude: {
    args: ['auth', 'status', '--json'],
    displayCommand: 'claude auth status',
    jsonMode: true,
    defaultTimeoutMs: 6_000,
  },
  codex: {
    args: ['login', 'status'],
    displayCommand: 'codex login status',
    defaultTimeoutMs: 6_000,
  },
  agy: {
    args: ['models'],
    displayCommand: 'agy models',
    defaultTimeoutMs: 8_000,
    extraEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  },
  opencode: {
    args: ['auth', 'list'],
    displayCommand: 'opencode auth list',
    defaultTimeoutMs: 2_500,
    extraEnv: {
      CI: '1',
      NO_COLOR: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    },
  },
  devin: {
    args: ['auth', 'status'],
    displayCommand: 'devin auth status',
    defaultTimeoutMs: 5_000,
  },
  kimi: {
    args: ['provider', 'list', '--json'],
    displayCommand: 'kimi provider list --json',
    jsonMode: true,
    defaultTimeoutMs: 2_500,
  },
  pi: {
    // `pi --list-models` inspects Pi's own model runtime across all configured providers
    // (OAuth or API key in ~/.pi/agent/auth.json, PI_CODING_AGENT_DIR, models.json, or ambient keys),
    // matching Pi RPC `get_available_models` without hardcoding a single provider.
    args: ['--list-models'],
    displayCommand: 'pi --list-models',
    defaultTimeoutMs: 5_000,
  },
};

const CLI_AUTH_STRATEGY_BY_ID: Readonly<Record<CodingCliDiscovery['id'], CliAuthStrategyId>> =
  Object.fromEntries(
    listCliDescriptors('scan').map((desc) => [desc.id, desc.authStrategy] as const),
  ) as Readonly<Record<CodingCliDiscovery['id'], CliAuthStrategyId>>;

export const OFFICIAL_CLI_AUTH_STATUS_COMMANDS: Readonly<
  Partial<Record<CodingCliDiscovery['id'], OfficialCliAuthCommandSpec>>
> = Object.fromEntries(
  listCliDescriptors('scan').map((desc) => [desc.id, CLI_AUTH_STATUS_STRATEGIES[desc.authStrategy]] as const),
);

export function resolveCliAuthProbeTimeoutMs(
  cliId: CodingCliDiscovery['id'],
  opts: {
    binaryPath?: string | null;
    platform?: NodeJS.Platform;
    timeoutOverrideMs?: number;
  } = {},
): number {
  const spec = OFFICIAL_CLI_AUTH_STATUS_COMMANDS[cliId];
  let baseTimeoutMs = spec?.defaultTimeoutMs ?? DEFAULT_CLI_AUTH_PROBE_TIMEOUT_MS;
  if (
    opts.timeoutOverrideMs === undefined &&
    opts.platform === 'win32' &&
    typeof opts.binaryPath === 'string' &&
    WINDOWS_SHIM_SCRIPT_RE.test(opts.binaryPath)
  ) {
    baseTimeoutMs = Math.max(baseTimeoutMs, WINDOWS_SHIM_MIN_CLI_AUTH_PROBE_TIMEOUT_MS);
  }
  const raw = opts.timeoutOverrideMs ?? baseTimeoutMs;
  return Math.max(50, Math.min(Math.floor(raw), MAX_CLI_AUTH_PROBE_TIMEOUT_MS));
}

const NEGATIVE_AUTH_STATUS_RE =
  /\b(?:not\s+(?:logged\s+in|authenticated|signed\s+in)|unauthenticated|logged\s+out|signed\s+out|no\s+active\s+(?:session|login|auth)|no\s+api\s+key\s+configured|api\s+key\s+not\s+configured|please\s+(?:sign\s+in|log\s+in)|login\s+required|authentication\s+required)\b/i;
const POSITIVE_AUTH_STATUS_RE = /\b(?:logged\s+in|authenticated|signed\s+in|api\s+key\s+configured)\b/i;
const AGY_MODEL_LIST_LINE_RE = /^[ \t]*(?:[a-z0-9][a-z0-9._:/-]{1,127}\t+\S|(?:gemini|claude|gpt)-[a-z0-9._:/-]+(?:[ \t]+\S|[ \t]*$))/im;
const AGY_TSV_MODEL_LINE_RE = /^[ \t]*([a-z0-9][a-z0-9._:/-]{1,127})\t+(.+?)[ \t]*$/i;
const AGY_KNOWN_MODEL_LINE_RE = /^[ \t]*((?:gemini|claude|gpt)-[a-z0-9._:/-]+)(?:[ \t]+(.+?))?[ \t]*$/i;
const AGY_HEADER_ID_RE = /^(?:id|model|models|name|slug|key)$/i;
const PI_NO_MODELS_RE = /\bno\s+models\s+available\b/i;
const PI_MODEL_TABLE_HEADER_RE = /^[ \t]*provider[ \t]+model(?:\s|$)/i;
const PI_MODEL_TABLE_ROW_RE = /^[ \t]*([a-z0-9][a-z0-9._-]{0,63})[ \t]+([a-z0-9][a-z0-9._:/@-]{0,127})(?:[ \t]|$)/i;

export function parsePiModelsOutput(rawStdout: string): PassiveCliModelOption[] {
  const clean = stripAnsiEscapeSequences(typeof rawStdout === 'string' ? rawStdout : '');
  if (!clean.trim() || PI_NO_MODELS_RE.test(clean)) return [];
  const lines = clean.split(/\r?\n/);
  const headerIdx = lines.findIndex((line) => PI_MODEL_TABLE_HEADER_RE.test(line));
  if (headerIdx < 0) return [];
  const out: PassiveCliModelOption[] = [];
  const seen = new Set<string>();
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || /^[ \t]*[-=─━]+[ \t]*$/.test(line)) continue;
    const match = PI_MODEL_TABLE_ROW_RE.exec(line);
    if (!match) continue;
    const provider = match[1]!.trim();
    const model = match[2]!.trim();
    if (/^provider$/i.test(provider) && /^model$/i.test(model)) continue;
    const id = sanitizeCliModelId(`${provider}/${model}`);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id,
      source: 'live',
    });
    if (out.length >= 120) break;
  }
  return out;
}

const AGY_EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const AGY_EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;
const AGY_EFFORT_LABEL_SUFFIX_RE = /\s*\((?:minimal|low|medium|high|xhigh|extra\s+high|max)\)\s*$/i;

function sortAgyEffortLevels(levels: readonly string[]): string[] {
  const rank = (level: string): number => {
    const idx = (AGY_EFFORT_ORDER as readonly string[]).indexOf(level);
    return idx >= 0 ? idx : AGY_EFFORT_ORDER.length;
  };
  return [...levels].sort((a, b) => rank(a) - rank(b));
}

export function parseAgyModelsOutput(rawStdout: string): PassiveCliModelOption[] {
  const clean = stripAnsiEscapeSequences(typeof rawStdout === 'string' ? rawStdout : '');
  if (!clean.trim()) return [];
  const entries: Array<{
    id: string;
    label?: string;
    efforts: string[];
  }> = [];
  const byKey = new Map<string, (typeof entries)[number]>();
  for (const rawLine of clean.split(/\r?\n/)) {
    const tsv = AGY_TSV_MODEL_LINE_RE.exec(rawLine);
    const match = tsv ?? AGY_KNOWN_MODEL_LINE_RE.exec(rawLine);
    if (!match) continue;
    const rawId = match[1]!.trim();
    if (tsv && AGY_HEADER_ID_RE.test(rawId)) continue;
    const id = sanitizeCliModelId(rawId);
    if (!id) continue;

    const effortMatch = AGY_EFFORT_SUFFIX_RE.exec(id);
    const baseId = effortMatch ? (sanitizeCliModelId(effortMatch[1]!) ?? id) : id;
    const effort = effortMatch ? effortMatch[2]!.toLowerCase() : null;
    const rawLabel = match[2] ? redactSecrets(match[2]).replace(/[\r\n\t]+/g, ' ').trim() : '';
    const strippedLabel = effort ? rawLabel.replace(AGY_EFFORT_LABEL_SUFFIX_RE, '').trim() : rawLabel;
    const label = strippedLabel && !/^-+$/.test(strippedLabel) && strippedLabel !== baseId
      ? (strippedLabel.length > 120 ? `${strippedLabel.slice(0, 117)}…` : strippedLabel)
      : undefined;

    const key = baseId.toLowerCase();
    let entry = byKey.get(key);
    if (!entry) {
      if (entries.length >= 120) break;
      entry = { id: baseId, ...(label ? { label } : {}), efforts: [] };
      byKey.set(key, entry);
      entries.push(entry);
    } else if (!entry.label && label) {
      entry.label = label;
    }
    if (effort && !entry.efforts.includes(effort)) {
      entry.efforts.push(effort);
    }
  }
  return entries.map((entry) => ({
    id: entry.id,
    ...(entry.label ? { label: entry.label } : {}),
    source: 'live' as const,
    ...(entry.efforts.length > 0 ? { effortLevels: sortAgyEffortLevels(entry.efforts) } : {}),
  }));
}

function hasOpenCodeV2StoredRow(text: string): boolean {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*[│|]\s*/, '').trim();
    if (!line) continue;
    const cols = line.split(/\t+|\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length < 2) continue;
    const last = cols[cols.length - 1]!;
    if (!/^stored$/i.test(last)) continue;
    const first = cols[0]!;
    if (/^(?:provider|name|service|status|credentials?)$/i.test(first)) continue;
    if (/^(?:0\s+credentials?|no\s+credentials?|none)$/i.test(first)) continue;
    if (/^[a-z0-9]/i.test(first)) return true;
  }
  return false;
}

const OPENCODE_POSITIVE_COUNT_RE = /\b[1-9]\d*\s+(?:credentials?|environment\s+variables?)\b/i;
const OPENCODE_CREDENTIAL_BULLET_RE =
  /^\s*[│|]?\s*[●○◆◇•*-]\s+\S+(?:\s+\S+)*\s+(?:oauth|api|key|wellknown|token)\b/im;
const OPENCODE_CREDENTIAL_TABLE_RE =
  /^\s*[a-z0-9][a-z0-9._-]*\s+(?:oauth|api|key|env|wellknown|token)\s+\S+\s+(?:active|configured|detected)\b/im;
const OPENCODE_NEGATIVE_STATUS_RE =
  /\b(?:0\s+credentials?|no\s+credentials?(?:\s+(?:found|configured|saved))?|no\s+providers?\s+configured)\b/i;

const LOCAL_CLOUD_AUTH_ENV_KEYS = {
  claude: [
    'AWS_ACCESS_KEY_ID',
    'AWS_PROFILE',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AWS_BEARER_TOKEN_BEDROCK',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
    'ANTHROPIC_VERTEX_PROJECT_ID',
    'AZURE_CLIENT_ID',
    'AZURE_CLIENT_SECRET',
    'AZURE_TENANT_ID',
    'AZURE_FOUNDRY_RESOURCE',
    'ANTHROPIC_FOUNDRY_RESOURCE',
  ],
} as const;

export const INVALID_AUTH_STATUS_RE =
  /\b(?:(?:invalid|expired|revoked|forbidden|denied|unauthorized|unauthorised)\b.{0,48}\b(?:api\s*key|token|credential|auth|login)\b|(?:api\s*key|token|credential|auth|login)\b.{0,48}\b(?:invalid|expired|revoked|forbidden|denied|unauthorized|unauthorised)\b)/i;

function detectLocalCloudAuthEnvVar(
  cliId: CodingCliDiscovery['id'],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  if (cliId !== 'claude') return null;
  const useBedrock = getEnvVar(env, 'CLAUDE_CODE_USE_BEDROCK', platform)?.trim() === '1';
  const useVertex = getEnvVar(env, 'CLAUDE_CODE_USE_VERTEX', platform)?.trim() === '1';
  const useFoundry = getEnvVar(env, 'CLAUDE_CODE_USE_FOUNDRY', platform)?.trim() === '1';
  if (!useBedrock && !useVertex && !useFoundry) return null;
  for (const key of LOCAL_CLOUD_AUTH_ENV_KEYS.claude) {
    if (
      (useBedrock && (key.startsWith('AWS_') || key === 'AWS_PROFILE')) ||
      (useVertex && (key.startsWith('GOOGLE_') || key === 'ANTHROPIC_VERTEX_PROJECT_ID')) ||
      (useFoundry && (key.startsWith('AZURE_') || key.startsWith('ANTHROPIC_FOUNDRY_')))
    ) {
      const value = getEnvVar(env, key, platform);
      if (typeof value === 'string' && value.trim().length > 0) return key;
    }
  }
  return null;
}

export function detectLocalCliAuthEnvVar(
  cliId: CodingCliDiscovery['id'],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  return detectCliAuthEnvVar(cliId, env, platform) ?? detectLocalCloudAuthEnvVar(cliId, env, platform);
}

// Only defer automatic probes where the absence of a profile is meaningful.
// A desktop credential store, environment login or pool still needs the CLI.
export function isBlankLocalCliProfile(
  id: CodingCliDiscovery['id'], env: NodeJS.ProcessEnv, platform: NodeJS.Platform,
): boolean {
  if (platform !== 'linux' || env.DBUS_SESSION_BUS_ADDRESS || detectLocalCliAuthEnvVar(id, env, platform)) return false;
  const home = resolveHomeDir({ env, platform });
  return !hasCliProfileDirectory(id, home, env, platform) &&
    !resolveCliAuthProbeHomeCandidates(id, env, { platform }).some(candidate => candidate.isolated);
}

export function isInvalidCliAuthStatusOutput(output: Pick<CliAuthStatusProbeOutput, 'stdout' | 'stderr'> | null | undefined): boolean {
  if (!output) return false;
  return INVALID_AUTH_STATUS_RE.test(`${output.stdout ?? ''}\n${output.stderr ?? ''}`);
}

function hasConfiguredKimiProvider(providers: Record<string, unknown>): boolean {
  for (const rawProvider of Object.values(providers)) {
    if (!rawProvider || typeof rawProvider !== 'object' || Array.isArray(rawProvider)) continue;
    const provider = rawProvider as Record<string, unknown>;
    // The managed provider exposes an OAuth object after sign-in. Kimi's
    // custom providers use one of the API-key/token spellings below. Never
    // return or log the value, only use its presence as a readiness signal.
    for (const key of Object.keys(provider)) {
      const normalized = key.toLowerCase().replace(/[-_]/g, '');
      if (!['oauth', 'apikey', 'token', 'key', 'credentials', 'auth'].includes(normalized)) continue;
      const value = provider[key];
      // Kimi's managed provider emits an OAuth object even when the backing
      // credential lives in its own protected store. Presence of that object
      // is the CLI's readiness signal, so do not inspect or require its fields.
      if (normalized === 'oauth' && value && typeof value === 'object' && !Array.isArray(value)) return true;
      if (typeof value === 'string' && value.trim().length > 0) return true;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        if (Object.keys(value as Record<string, unknown>).length > 0) return true;
      }
    }
  }
  return false;
}

/**
 * Checks ONLY whether an official authentication environment variable NAME is set and non-empty.
 * Strictly NEVER logs, copies, parses, or exposes the secret value — returns the variable name only.
 */
export function detectCliAuthEnvVar(
  cliId: CodingCliDiscovery['id'],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const candidates = CLI_AUTH_ENV_VARS[cliId] ?? [];
  for (const key of candidates) {
    const val = getEnvVar(env, key, platform);
    if (typeof val === 'string' && val.trim().length > 0) {
      return key;
    }
  }
  return null;
}

/**
 * Pure parser for official CLI read-only auth-status subcommand output.
 * Fail-closed: negative auth indicators always take precedence over exit code 0,
 * and ambiguous/empty/unrecognized output honestly returns `'unknown'`.
 */
export function parseOfficialCliAuthStatusOutput(
  cliId: CodingCliDiscovery['id'],
  output: CliAuthStatusProbeOutput | null | undefined,
): CodingCliAuthStatus {
  if (!output || output.timedOut) return 'unknown';

  const spec = OFFICIAL_CLI_AUTH_STATUS_COMMANDS[cliId];
  const authStrategy = Object.hasOwn(CLI_AUTH_STRATEGY_BY_ID, cliId)
    ? CLI_AUTH_STRATEGY_BY_ID[cliId]
    : undefined;
  const stdout = stripAnsiEscapeSequences(typeof output.stdout === 'string' ? output.stdout : '');
  const stderr = stripAnsiEscapeSequences(typeof output.stderr === 'string' ? output.stderr : '');

  // A proxy challenge says nothing about the CLI account, even when it says
  // "Authentication Required" (also a generic sign-out indicator below).
  const combined = `${stdout}\n${stderr}`;
  if (/\b(?:HTTP(?:\/[\d.]+)?\s+407|407\s+proxy|proxy\s+auth(?:entication)?\s+required)\b/i.test(combined)) {
    return 'unknown';
  }

  // Explicit sign-out/error text wins over a structured positive payload.
  if (NEGATIVE_AUTH_STATUS_RE.test(combined)) {
    return 'unauthenticated';
  }

  if (spec?.jsonMode || authStrategy === 'pi') {
    const trimmed = stdout.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if (typeof rec.loggedIn === 'boolean') {
            return rec.loggedIn ? 'authenticated' : 'unauthenticated';
          }
          if (typeof rec.authenticated === 'boolean') {
            return rec.authenticated ? 'authenticated' : 'unauthenticated';
          }
          if (authStrategy === 'pi' && typeof rec.status === 'string') {
            const st = rec.status.trim().toLowerCase();
            if (st === 'ready') return 'authenticated';
            if (st === 'not_ready' || st === 'unauthenticated' || st === 'invalid') return 'unauthenticated';
          }
          if (authStrategy === 'kimi' && output.exitCode === 0 && rec.providers && typeof rec.providers === 'object' && !Array.isArray(rec.providers)) {
            const providers = rec.providers as Record<string, unknown>;
            if (hasConfiguredKimiProvider(providers)) return 'authenticated';
            // `provider list --json` exits successfully with an empty map on a
            // fresh Kimi install. That is a confirmed signed-out state.
            if (Object.keys(providers).length === 0) return 'unauthenticated';
          }
        }
      } catch {
        // Fall through to text parser below
      }
    }
  }

  if (authStrategy === 'pi') {
    if (PI_NO_MODELS_RE.test(combined)) {
      return 'unauthenticated';
    }
    if (output.exitCode === 0 && (parsePiModelsOutput(stdout).length > 0 || POSITIVE_AUTH_STATUS_RE.test(combined))) {
      return 'authenticated';
    }
    return 'unknown';
  }

  if (authStrategy === 'devin') {
    // Stored login can still print "Logged in" when server verification failed.
    if (/^\s*Failed to fetch from server:.*invalid api key/im.test(combined)) return 'unauthenticated';
    if (/^\s*(?:Failed to fetch from server|Unavailable):/im.test(combined)) return 'unknown';
  }

  if (authStrategy === 'opencode') {
    if (
      output.exitCode === 0 &&
      (OPENCODE_POSITIVE_COUNT_RE.test(combined) ||
        OPENCODE_CREDENTIAL_BULLET_RE.test(combined) ||
        OPENCODE_CREDENTIAL_TABLE_RE.test(combined) ||
        hasOpenCodeV2StoredRow(stdout) ||
        POSITIVE_AUTH_STATUS_RE.test(combined))
    ) {
      return 'authenticated';
    }
    if (OPENCODE_NEGATIVE_STATUS_RE.test(combined)) {
      return 'unauthenticated';
    }
    return 'unknown';
  }

  if (authStrategy === 'agy') {
    if (output.exitCode === 0 && (POSITIVE_AUTH_STATUS_RE.test(combined) || AGY_MODEL_LIST_LINE_RE.test(stdout))) {
      return 'authenticated';
    }
    return 'unknown';
  }

  if (output.exitCode === 0 && POSITIVE_AUTH_STATUS_RE.test(combined)) {
    return 'authenticated';
  }
  return 'unknown';
}

const NODE_RUNTIME_CRASH_STDERR_RE =
  /(?:\bSyntaxError:|\bERR_UNKNOWN_BUILTIN_MODULE\b|\bERR_MODULE_NOT_FOUND\b|\bERR_DLOPEN_FAILED\b|\bNODE_MODULE_VERSION\b|compiled against a different Node\.js version|Cannot find (?:module|package) ['"]node:|(?:requires?|minimum|unsupported)\s+Node(?:\.js)?\b|env:\s*['"‘`]?node['"’`]?\s*:\s*No such file)/i;

const CLI_PROBE_NETWORK_OFFLINE_STDERR_RE =
  /\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|no such host|network is unreachable|Temporary failure in name resolution|Failed to fetch from server|Unavailable:\s*timeout)\b/i;

const PRIORITY_STDERR_LINE_RE =
  /(?:SyntaxError|TypeError|ReferenceError|RangeError|ERR_[A-Z0-9_]+|NODE_MODULE_VERSION|Cannot find (?:module|package)|requires? Node|unsupported Node|No such file or directory|HTTP(?:\/[\d.]+)?\s+407|Proxy Authentication Required|Permission denied|dyld:|error while loading shared libraries|\bError:)/i;

/**
 * Extracts a redacted, single-line diagnostic when a child CLI status probe exits non-zero
 * with crash output on `stderr` (e.g. hitting an older Node.js on `PATH`), returning `undefined`
 * for timeouts, exit-0 responses, empty stderr, or genuine network-offline errors.
 */
export function summarizeCliProbeCrashStderr(
  output: CliAuthStatusProbeOutput | null | undefined,
): string | undefined {
  if (!output || output.timedOut || output.exitCode === null || output.exitCode === 0) {
    return undefined;
  }
  const rawStderr = stripAnsiEscapeSequences(typeof output.stderr === 'string' ? output.stderr : '').trim();
  if (!rawStderr) return undefined;

  const isNodeRuntimeCrash = NODE_RUNTIME_CRASH_STDERR_RE.test(rawStderr);
  if (!isNodeRuntimeCrash && CLI_PROBE_NETWORK_OFFLINE_STDERR_RE.test(rawStderr)) {
    return undefined;
  }

  const lines = rawStderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;

  const nonStackLines = lines.filter((line) => !/^at\s+\S/.test(line) && !/^Fetching\b/i.test(line));
  const chosen =
    nonStackLines.find((line) => PRIORITY_STDERR_LINE_RE.test(line)) ??
    lines.find((line) => PRIORITY_STDERR_LINE_RE.test(line)) ??
    nonStackLines[0] ??
    lines[0]!;

  const sanitized = redactSecrets(chosen)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!sanitized) return undefined;
  const snippet = sanitized.length > 200 ? `${sanitized.slice(0, 197)}…` : sanitized;

  if (isNodeRuntimeCrash) {
    return `CLI probe crashed (exit ${output.exitCode}) due to a Node.js runtime error on PATH (ensure Node.js >= 24 precedes older Node versions on PATH): ${snippet}`;
  }
  return `CLI probe failed (exit ${output.exitCode}): ${snippet}`;
}
