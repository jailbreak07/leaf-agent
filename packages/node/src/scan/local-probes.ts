// Passive read-only probes for Coding CLIs, local models, and host readiness.
// Strictly NEVER reads, copies, or parses third-party OAuth/Cookie/Keychain credential files or queries macOS Keychain.
// CLI authentication status is determined ONLY via official CLI
// read-only status subcommands (returning `unknown` honestly when unavailable, deferring to on-demand official CLI verification).

import {
  listCliDescriptors,
  localModels,
  type CliFamilyDescriptor,
  type LocalModelDescriptor,
  type LocalModelId,
} from '@leaf/platform/provider-descriptors';
import { sanitizeCliProbeEnvWithOptions } from './cli-probe-env.ts';
import {
  buildIsolatedCliProbeEnv,
  resolveCliAuthProbeHomeCandidates,
  type CliAuthProbeHomeCandidate,
} from './cli-pool-homes.ts';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_AUTH_ENV_VARS,
  allowsLocalAmbientCliEnv,
  readPathEnv,
  redactSecrets,
  resolveWindowsDirectLaunch,
  reapExitedProcessGroup,
  reapProcessTree,
  stripAnsiEscapeSequences,
  withCliRuntimeOnPath,
} from '../../../platform/src/index.ts';

import { getPassiveCliModelCatalog, hasCliProfileDirectory, sanitizeCliModelId, type PassiveCliModelOption } from './cli-models.ts';
import {
  extractCrossPlatformBasename,
  getEnvVar,
  isWindowsExecutableFile,
  joinPathForHost,
  lookupBinaryOnPath,
  normalizePathKey,
  resolveHomeDir,
  resolveLoopbackBaseUrl,
  resolvePlatformUserDirs,
  type PlatformUserDirs,
  type WindowsExecutableFsOps,
} from './platform-paths.ts';
import type {
  CliAuthStatusProbeOutput,
  CliAuthStatusProbeRequest,
  CliAuthStatusProber,
  CodingCliAuthStatus,
  CodingCliDiscovery,
  DesktopCapabilityDescriptor,
  FetchLike,
  LocalModelEndpointDiscovery,
  NodeScanOptions,
} from './types.ts';

const MAX_LOCAL_MODEL_TIMEOUT_MS = 15_000;
const DEFAULT_CLI_AUTH_PROBE_TIMEOUT_MS = 2_500;
const WINDOWS_SHIM_MIN_CLI_AUTH_PROBE_TIMEOUT_MS = 3_000;
const MAX_CLI_AUTH_PROBE_TIMEOUT_MS = 15_000;
const MAX_CLI_AUTH_PROBE_BUFFER_BYTES = 64 * 1024;
const DEFAULT_CLI_SCAN_DEADLINE_MS = 8_000;
const CLI_SCAN_MAX_CONCURRENCY = 3;
const WINDOWS_SHIM_SCRIPT_RE = /\.(?:cmd|bat|ps1)$/i;

interface OfficialCliAuthCommandSpec {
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
    // Pi's auth command requires an explicit provider on stable releases.
    // Keep this read-only check aligned with OAR's supported provider contract.
    args: ['auth', 'check', '--provider', 'google-ai-ultra', '--json', '--no-refresh'],
    displayCommand: 'pi auth check --provider google-ai-ultra --json --no-refresh',
    jsonMode: true,
    defaultTimeoutMs: 2_500,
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

export function parseAgyModelsOutput(rawStdout: string): PassiveCliModelOption[] {
  const clean = stripAnsiEscapeSequences(typeof rawStdout === 'string' ? rawStdout : '');
  if (!clean.trim()) return [];
  const out: PassiveCliModelOption[] = [];
  const seen = new Set<string>();
  for (const rawLine of clean.split(/\r?\n/)) {
    const tsv = AGY_TSV_MODEL_LINE_RE.exec(rawLine);
    const match = tsv ?? AGY_KNOWN_MODEL_LINE_RE.exec(rawLine);
    if (!match) continue;
    const rawId = match[1]!.trim();
    if (tsv && AGY_HEADER_ID_RE.test(rawId)) continue;
    const id = sanitizeCliModelId(rawId);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const rawLabel = match[2] ? redactSecrets(match[2]).replace(/[\r\n\t]+/g, ' ').trim() : '';
    const label = rawLabel && !/^-+$/.test(rawLabel) && rawLabel !== id
      ? (rawLabel.length > 120 ? `${rawLabel.slice(0, 117)}…` : rawLabel)
      : undefined;
    out.push({
      id,
      ...(label ? { label } : {}),
      source: 'live',
    });
    if (out.length >= 120) break;
  }
  return out;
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

const INVALID_AUTH_STATUS_RE =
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

  if (spec?.jsonMode) {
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
            if (st === 'not_ready' || st === 'unauthenticated') return 'unauthenticated';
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

function prepareOfficialCliAuthLaunch(
  req: CliAuthStatusProbeRequest,
): { pairedEnv: NodeJS.ProcessEnv; bin: string; args: string[]; windowsVerbatimArguments?: boolean } | null {
  let pairedEnv = withCliRuntimeOnPath(req.binaryPath, req.env, { platform: req.platform });
  if (req.platform === process.platform && typeof process.execPath === 'string' && process.execPath.trim()) {
    const hostNodeDir = path.dirname(process.execPath);
    const pathKey =
      req.platform === 'win32'
        ? (Object.keys(pairedEnv).find((k) => k.toLowerCase() === 'path') ?? 'Path')
        : 'PATH';
    const sep = req.platform === 'win32' ? ';' : path.delimiter;
    const rawPath = pairedEnv[pathKey] ?? '';
    const segments = rawPath
      .split(sep)
      .map((s) => s.trim())
      .filter(Boolean);
    const sameDir = (a: string, b: string) =>
      req.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!segments.some((s) => sameDir(s, hostNodeDir))) {
      pairedEnv = {
        ...pairedEnv,
        [pathKey]: segments.length > 0 ? `${rawPath}${sep}${hostNodeDir}` : hostNodeDir,
      };
    }
  }
  try {
    const launch = resolveWindowsDirectLaunch(req.binaryPath, req.args, {
      platform: req.platform,
      env: pairedEnv,
      allowPs1Fallback: true,
    });
    return {
      pairedEnv,
      bin: launch.bin,
      args: launch.args,
      ...(launch.windowsVerbatimArguments !== undefined
        ? { windowsVerbatimArguments: launch.windowsVerbatimArguments }
        : {}),
    };
  } catch {
    return null;
  }
}

function defaultOfficialCliAuthProbe(req: CliAuthStatusProbeRequest): CliAuthStatusProbeOutput | null {
  const launch = prepareOfficialCliAuthLaunch(req);
  if (!launch) return null;

  const res = spawnSync(launch.bin, launch.args, {
    env: launch.pairedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: req.timeoutMs,
    maxBuffer: MAX_CLI_AUTH_PROBE_BUFFER_BYTES,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(launch.windowsVerbatimArguments),
  });

  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  if (errCode === 'ENOENT' || errCode === 'EACCES' || errCode === 'ENOEXEC') {
    return null;
  }
  const timedOut = errCode === 'ETIMEDOUT' || res.signal === 'SIGTERM';
  if (res.error && !timedOut && errCode !== 'ENOBUFS') {
    return null;
  }

  return {
    exitCode: typeof res.status === 'number' ? res.status : null,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    ...(timedOut ? { timedOut: true } : {}),
  };
}

async function defaultOfficialCliAuthProbeAsync(
  req: CliAuthStatusProbeRequest,
  signal?: AbortSignal,
): Promise<CliAuthStatusProbeOutput | null> {
  if (signal?.aborted) return null;
  const launch = prepareOfficialCliAuthLaunch(req);
  if (!launch) return null;

  return await new Promise<CliAuthStatusProbeOutput | null>((resolve) => {
    let child;
    try {
      child = spawn(launch.bin, launch.args, {
        detached: process.platform !== 'win32',
        env: launch.pairedEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: Boolean(launch.windowsVerbatimArguments),
      });
    } catch {
      resolve(null);
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const append = (target: Buffer[], chunk: Buffer): void => {
      if (totalBytes >= MAX_CLI_AUTH_PROBE_BUFFER_BYTES) return;
      const remaining = MAX_CLI_AUTH_PROBE_BUFFER_BYTES - totalBytes;
      const clipped = chunk.subarray(0, remaining);
      target.push(clipped);
      totalBytes += clipped.length;
    };
    child.stdout?.on('data', (chunk: Buffer) => append(stdout, Buffer.from(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => append(stderr, Buffer.from(chunk)));
    child.stdin?.end();
    // Own cancellation here. Passing signal to spawn would kill a Windows
    // shim before taskkill /T could follow its children.
    const terminate = (): void => {
      if (timedOut) return;
      timedOut = true;
      clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', terminate);
      if (process.platform === 'win32') {
        // The live child handle identifies this process. Avoid synchronous
        // PowerShell identity queries on the request's timeout path.
        if (child.exitCode === null && child.signalCode === null) {
          reapExitedProcessGroup(child.pid, { platform: 'win32' });
        }
      } else {
        // Keep the verified group escalation even if the leader exits first.
        reapProcessTree(child.pid, { detached: true, graceMs: 50 });
      }
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        }
      }, process.platform === 'win32' ? 1_000 : 100);
      killTimer.unref?.();
      // A grandchild can hold either pipe open after the launcher exits.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ exitCode: null, stdout: '', stderr: '', timedOut: true });
    };
    const timeoutTimer = setTimeout(terminate, req.timeoutMs);
    timeoutTimer.unref?.();
    signal?.addEventListener('abort', terminate, { once: true });
    const finish = (code: number | null, signalName: NodeJS.Signals | null): void => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', terminate);
      if (timedOut) return;
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        ...(signalName === 'SIGTERM' || signalName === 'SIGKILL' ? { timedOut: true } : {}),
      });
    };
    child.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'ENOEXEC') {
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener('abort', terminate);
        resolve(null);
      }
    });
    child.once('close', finish);
  });
}

function buildOfficialCliAuthProbeRequest(
  cliId: CodingCliDiscovery['id'],
  binaryPath: string,
  spec: OfficialCliAuthCommandSpec,
  opts: {
    homeDir: string;
    env: NodeJS.ProcessEnv;
    platform: NodeJS.Platform;
    cliAuthProbeTimeoutMs?: number;
    preserveAmbientProviderKeys?: boolean;
  },
): CliAuthStatusProbeRequest {
  const timeoutMs = resolveCliAuthProbeTimeoutMs(cliId, {
    binaryPath,
    platform: opts.platform,
    timeoutOverrideMs: opts.cliAuthProbeTimeoutMs,
  });
  const probeEnv = sanitizeCliProbeEnvWithOptions(opts.env, {
    preserveAmbientProviderKeys: opts.preserveAmbientProviderKeys,
  });
  if (opts.homeDir) {
    if (opts.platform === 'win32') {
      if (!getEnvVar(probeEnv, 'USERPROFILE', 'win32')?.trim()) {
        probeEnv.USERPROFILE = opts.homeDir;
      }
    } else if (!getEnvVar(probeEnv, 'HOME', opts.platform)?.trim()) {
      probeEnv.HOME = opts.homeDir;
    }
  }
  if (spec.extraEnv) {
    for (const [key, value] of Object.entries(spec.extraEnv)) {
      if (!getEnvVar(probeEnv, key, opts.platform)?.trim()) {
        probeEnv[key] = value;
      }
    }
  }
  return {
    cliId,
    binaryPath,
    args: spec.args,
    env: probeEnv,
    platform: opts.platform,
    timeoutMs,
  };
}

interface OfficialCliAuthProbeOptions {
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  cliAuthProbe?: CliAuthStatusProber;
  skipCliAuthProbe?: boolean;
  cliAuthProbeTimeoutMs?: number;
  deadline?: number;
  preserveAmbientProviderKeys?: boolean;
}

function resolveOfficialCliAuthSpec(
  cliId: CodingCliDiscovery['id'],
  opts: OfficialCliAuthProbeOptions,
): OfficialCliAuthCommandSpec | null {
  const spec = OFFICIAL_CLI_AUTH_STATUS_COMMANDS[cliId];
  if (!spec) return null;
  if (
    opts.skipCliAuthProbe ||
    getEnvVar(opts.env, 'LEAF_SKIP_CLI_AUTH_PROBE', opts.platform)?.trim() === '1'
  ) {
    return null;
  }
  return spec;
}

function resolveEffectiveCliAuthProbeHomeCandidates(
  cliId: CodingCliDiscovery['id'],
  opts: OfficialCliAuthProbeOptions,
): readonly CliAuthProbeHomeCandidate[] {
  const candidates = resolveCliAuthProbeHomeCandidates(cliId, opts.env, {
    defaultHomeDir: opts.homeDir,
    platform: opts.platform,
  });
  return candidates.length > 0
    ? candidates
    : [{ homeDir: opts.homeDir, source: 'host_home', isolated: false }];
}

function allowsAmbientProviderEnv(opts: Pick<OfficialCliAuthProbeOptions, 'env' | 'platform' | 'preserveAmbientProviderKeys'>): boolean {
  if (!opts.preserveAmbientProviderKeys) return false;
  return allowsLocalAmbientCliEnv(opts.env);
}

function buildCandidateAuthProbeRequest(
  cliId: CodingCliDiscovery['id'],
  binaryPath: string,
  spec: OfficialCliAuthCommandSpec,
  opts: OfficialCliAuthProbeOptions,
  candidate: CliAuthProbeHomeCandidate,
): CliAuthStatusProbeRequest | null {
  const candidateEnv = buildIsolatedCliProbeEnv(opts.env, candidate, opts.platform);
  // agy models cannot take ACP's --gemini-dir. Leave non-default profiles
  // unconfirmed until the live ACP probe instead of querying a different account.
  const geminiDir = cliId === 'agy' && getEnvVar(candidateEnv, 'GEMINI_HOME', opts.platform);
  if (geminiDir) {
    const win = opts.platform === 'win32';
    const paths = win ? path.win32 : path.posix;
    const home = getEnvVar(candidateEnv, win ? 'USERPROFILE' : 'HOME', opts.platform) || candidate.homeDir;
    if (!home) return null;
    const defaultDir = paths.resolve(home, '.gemini');
    const configuredDir = paths.resolve(geminiDir);
    const isDefault = opts.platform === 'darwin'
      ? normalizePathKey(defaultDir, opts.platform) === normalizePathKey(configuredDir, opts.platform)
      : paths.relative(defaultDir, configuredDir) === '';
    if (!isDefault) return null;
  }
  return buildOfficialCliAuthProbeRequest(cliId, binaryPath, spec, {
    ...opts,
    homeDir: candidate.homeDir,
    // Seeded/runtime-pool homes are managed credentials. Never forward a host
    // API key or cloud credential while probing those isolated accounts.
    preserveAmbientProviderKeys: allowsAmbientProviderEnv(opts) && !candidate.isolated,
    env: candidateEnv,
  });
}

function resolveAmbientAuthFallback(
  cliId: CodingCliDiscovery['id'],
  output: CliAuthStatusProbeOutput | null,
  request: CliAuthStatusProbeRequest,
  opts: OfficialCliAuthProbeOptions,
  candidate: CliAuthProbeHomeCandidate,
): CodingCliAuthStatus | null {
  if (!output || output.timedOut || output.exitCode === null || candidate.isolated || !allowsAmbientProviderEnv(opts)) {
    return null;
  }
  if (!detectLocalCliAuthEnvVar(cliId, request.env, opts.platform)) return null;
  const combined = `${request.env.CLAUDE_CODE_USE_BEDROCK ?? ''}\n${output.stdout ?? ''}\n${output.stderr ?? ''}`;
  if (INVALID_AUTH_STATUS_RE.test(combined)) return null;
  const parsed = parseOfficialCliAuthStatusOutput(cliId, output);
  // Codex (and several API-key-only CLIs) report "Not logged in" because this
  // status command checks the subscription session, even though execution uses
  // the API key. A successful process with an ambient key is still executable.
  if (parsed === 'unauthenticated' || (parsed === 'unknown' && output.exitCode === 0)) {
    return 'authenticated';
  }
  return null;
}

function formatAuthenticatedCliLocator(
  spec: OfficialCliAuthCommandSpec,
  candidate: CliAuthProbeHomeCandidate,
): string {
  return candidate.isolated
    ? `official CLI (${spec.displayCommand}, runtime pool)`
    : `official CLI (${spec.displayCommand})`;
}

/**
 * Invokes an official CLI's own read-only auth-status subcommand (never reads third-party
 * credential files or OS Keychain directly). Returns `'unknown'` when no fast read-only
 * status command exists for that CLI, when probing is skipped, or when status cannot be determined.
 */
export function probeOfficialCliAuthStatus(
  cliId: CodingCliDiscovery['id'],
  binaryPath: string,
  opts: OfficialCliAuthProbeOptions,
): { status: CodingCliAuthStatus; locator: string | null; probeError?: string } {
  const spec = resolveOfficialCliAuthSpec(cliId, opts);
  if (!spec) return { status: 'unknown', locator: null };

  const probeFn = opts.cliAuthProbe ?? (opts.platform === process.platform ? defaultOfficialCliAuthProbe : null);
  if (!probeFn) return { status: 'unknown', locator: null };

  let sawUnauthenticated = false;
  let sawUnknown = false;
  let firstProbeError: string | undefined;

  for (const candidate of resolveEffectiveCliAuthProbeHomeCandidates(cliId, opts)) {
    if (opts.deadline !== undefined && performance.now() >= opts.deadline) return { status: 'unknown', locator: null };
    const req = buildCandidateAuthProbeRequest(cliId, binaryPath, spec, opts, candidate);
    if (!req) {
      sawUnknown = true;
      continue;
    }
    let out: CliAuthStatusProbeOutput | null = null;
    if (opts.deadline !== undefined) {
      const remaining = Math.ceil(opts.deadline - performance.now());
      if (remaining <= 0) return { status: 'unknown', locator: null };
      req.timeoutMs = Math.min(req.timeoutMs, remaining);
    }
    try {
      out = probeFn(req);
    } catch {
      out = null;
    }

    const status = parseOfficialCliAuthStatusOutput(cliId, out);
    const effectiveStatus =
      resolveAmbientAuthFallback(cliId, out, req, opts, candidate) ?? status;
    if (effectiveStatus === 'authenticated') {
      return { status: effectiveStatus, locator: formatAuthenticatedCliLocator(spec, candidate) };
    }
    if (effectiveStatus === 'unauthenticated') {
      sawUnauthenticated = true;
    } else {
      sawUnknown = true;
      firstProbeError ??= summarizeCliProbeCrashStderr(out);
    }
  }

  const finalStatus: CodingCliAuthStatus = sawUnauthenticated && !sawUnknown ? 'unauthenticated' : 'unknown';
  return {
    status: finalStatus,
    locator: null,
    ...(finalStatus === 'unknown' && firstProbeError ? { probeError: firstProbeError } : {}),
  };
}

/**
 * Non-blocking async version of `probeOfficialCliAuthStatus`.
 * Uses `execFile` so multiple CLIs can be probed concurrently without blocking the event loop.
 */
export async function probeOfficialCliAuthStatusAsync(
  cliId: CodingCliDiscovery['id'],
  binaryPath: string,
  opts: OfficialCliAuthProbeOptions & {
    signal?: AbortSignal;
    onAuthenticated?: (candidate: CliAuthProbeHomeCandidate) => void;
  },
): Promise<{
  status: CodingCliAuthStatus;
  locator: string | null;
  probeError?: string;
  subscriptionType?: string;
  subscriptionExpiresAt?: string;
  models?: PassiveCliModelOption[];
}> {
  const spec = resolveOfficialCliAuthSpec(cliId, opts);
  if (!spec) return { status: 'unknown', locator: null };

  let sawUnauthenticated = false;
  let sawUnknown = false;
  let firstProbeError: string | undefined;

  for (const candidate of resolveEffectiveCliAuthProbeHomeCandidates(cliId, opts)) {
    if (opts.signal?.aborted) {
      sawUnknown = true;
      break;
    }
    const req = buildCandidateAuthProbeRequest(cliId, binaryPath, spec, opts, candidate);
    if (!req) {
      sawUnknown = true;
      continue;
    }
    let out: CliAuthStatusProbeOutput | null = null;
    try {
      if (opts.cliAuthProbe) {
        out = await opts.cliAuthProbe(req);
      } else if (opts.platform === process.platform) {
        out = await defaultOfficialCliAuthProbeAsync(req, opts.signal);
      }
    } catch {
      out = null;
    }

    const status = parseOfficialCliAuthStatusOutput(cliId, out);
    const effectiveStatus =
      resolveAmbientAuthFallback(cliId, out, req, opts, candidate) ?? status;
    if (effectiveStatus === 'authenticated') {
      const locator = formatAuthenticatedCliLocator(spec, candidate);
      opts.onAuthenticated?.(candidate);
      // Project only subscription facts, never credentials or token expiration.
      const stdout = stripAnsiEscapeSequences(out?.stdout ?? '');
      let plan: unknown, expiry: unknown;
      if (spec.jsonMode && stdout.trimStart().startsWith('{')) {
        try {
          const info = JSON.parse(stdout);
          plan = info.subscriptionType;
          expiry = info.subscriptionExpiresAt;
        } catch { /* Ignore malformed status metadata. */ }
      } else if (cliId === 'devin') {
        const account = stdout.split(/^Account:[ \t]*\r?$/m)[1]?.split(/\r?\n(?=\S)/)[0];
        plan = account?.match(/^[ \t]+Plan:[ \t]*(.+)$/m)?.[1]?.trim();
      }
      const models = cliId === 'agy' ? parseAgyModelsOutput(stdout) : [];
      return {
        status: effectiveStatus, locator,
        ...(typeof plan === 'string' && /^[a-z][a-z0-9 _-]{0,39}$/i.test(plan) ? { subscriptionType: plan } : {}),
        ...(typeof expiry === 'string' && Number.isFinite(Date.parse(expiry))
          ? { subscriptionExpiresAt: new Date(expiry).toISOString() } : {}),
        ...(models.length > 0 ? { models } : {}),
      };
    }
    if (effectiveStatus === 'unauthenticated') {
      sawUnauthenticated = true;
    } else {
      sawUnknown = true;
      firstProbeError ??= summarizeCliProbeCrashStderr(out);
    }
  }

  const finalStatus: CodingCliAuthStatus = sawUnauthenticated && !sawUnknown ? 'unauthenticated' : 'unknown';
  return {
    status: finalStatus,
    locator: null,
    ...(finalStatus === 'unknown' && firstProbeError ? { probeError: firstProbeError } : {}),
  };
}

function isMisidentifiedAgyBinary(binaryPath: string): boolean {
  const lower = binaryPath.replace(/\\/g, '/').toLowerCase();
  const base = extractCrossPlatformBasename(binaryPath).toLowerCase();
  if (base === 'agy_acp_server' || base === 'agy_acp_server.exe') return true;
  if (base === 'antigravity' || base === 'antigravity.exe') return true;
  if (lower.includes('/antigravity.app/contents/macos/')) return true;
  return false;
}

interface CodingCliSpec {
  id: CodingCliDiscovery['id'];
  binaryName: string;
  fallbackBinaryNames?: readonly string[];
  detectCompanionIde?: (
    homeDir: string,
    dirs: PlatformUserDirs,
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    includeSystemDirs: boolean,
  ) => string | null;
}

function fileExistsPassive(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function dirExistsPassive(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function fileExistsNonEmptyPassive(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function detectAntigravityProfile(dir: string): string | null {
  const markers = [
    joinPathForHost(dir, 'User', 'globalStorage', 'state.vscdb'),
    joinPathForHost(dir, 'User', 'globalStorage', 'storage.json'),
    joinPathForHost(dir, 'Preferences'),
    joinPathForHost(dir, 'Local State'),
  ];
  return markers.some(fileExistsNonEmptyPassive) ? dir : null;
}

/**
 * Passive existence-only detection of Antigravity IDE (Electron desktop app / userData profile).
 * Strictly NEVER reads file contents or conflates IDE Electron state with `agy` CLI credentials.
 */
function detectAntigravityIdeInstall(
  homeDir: string,
  dirs: PlatformUserDirs,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  includeSystemDirs: boolean,
): string | null {
  if (platform === 'win32') {
    const programFiles = getEnvVar(env, 'ProgramFiles', 'win32')?.trim() || '';
    const programFilesX86 = getEnvVar(env, 'ProgramFiles(x86)', 'win32')?.trim() || '';
    const exeCandidates = [
      joinPathForHost(dirs.localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      ...(programFiles ? [joinPathForHost(programFiles, 'Antigravity', 'Antigravity.exe')] : []),
      ...(programFilesX86 ? [joinPathForHost(programFilesX86, 'Antigravity', 'Antigravity.exe')] : []),
    ];
    for (const exePath of exeCandidates) {
      if (isWindowsExecutableFile(exePath)) return exePath;
    }
    return detectAntigravityProfile(joinPathForHost(dirs.appData, 'Antigravity'));
  }

  if (platform === 'darwin') {
    const userAppBundle = joinPathForHost(homeDir, 'Applications', 'Antigravity.app');
    if (dirExistsPassive(userAppBundle)) return userAppBundle;
    if (includeSystemDirs && dirExistsPassive('/Applications/Antigravity.app')) {
      return '/Applications/Antigravity.app';
    }
    return detectAntigravityProfile(joinPathForHost(homeDir, 'Library', 'Application Support', 'Antigravity'));
  }

  // Linux: check user-local AppImage / Flatpak / bin installs, system packages, and XDG profile markers
  const linuxUserFileCandidates = [
    joinPathForHost(homeDir, '.local', 'bin', 'antigravity'),
    joinPathForHost(homeDir, 'Applications', 'Antigravity.AppImage'),
  ];
  for (const cand of linuxUserFileCandidates) {
    if (fileExistsPassive(cand)) return cand;
  }
  const userFlatpakDir = joinPathForHost(dirs.xdgData, 'flatpak', 'app', 'com.google.Antigravity');
  if (dirExistsPassive(userFlatpakDir)) return userFlatpakDir;

  if (includeSystemDirs) {
    if (fileExistsPassive('/usr/bin/antigravity')) return '/usr/bin/antigravity';
    for (const sysDir of [
      '/opt/Antigravity',
      '/opt/antigravity',
      '/var/lib/flatpak/app/com.google.Antigravity',
    ]) {
      if (dirExistsPassive(sysDir)) return sysDir;
    }
  }

  return detectAntigravityProfile(joinPathForHost(dirs.xdgConfig, 'Antigravity'));
}

type CompanionIdeId = Extract<CliFamilyDescriptor, { readonly companionIde: string }>['companionIde'];

const COMPANION_IDE_DETECTORS: Readonly<
  Record<CompanionIdeId, NonNullable<CodingCliSpec['detectCompanionIde']>>
> = {
  antigravity: detectAntigravityIdeInstall,
};

const CODING_CLI_SPECS: readonly CodingCliSpec[] = listCliDescriptors('scan').map((desc) => ({
  id: desc.id,
  binaryName: desc.binaryName,
  ...('fallbackBinaryNames' in desc && desc.fallbackBinaryNames
    ? { fallbackBinaryNames: desc.fallbackBinaryNames }
    : {}),
  ...('companionIde' in desc && desc.companionIde
    ? { detectCompanionIde: COMPANION_IDE_DETECTORS[desc.companionIde] }
    : {}),
}));

function buildCodingCliDiscoveryRecord(
  spec: CodingCliSpec,
  binaryPath: string | null,
  probeResult: {
    status: CodingCliAuthStatus;
    locator: string | null;
    probeError?: string;
    models?: readonly PassiveCliModelOption[];
  },
  ctx: {
    homeDir: string;
    dirs: PlatformUserDirs;
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    includeSystemDirs: boolean;
    preserveAmbientProviderKeys: boolean;
    deadline: number;
    findBinaries: (name: string, fallbackNames?: readonly string[], firstOnly?: boolean) => string[];
  },
): CodingCliDiscovery {
  const authStatus = binaryPath !== null ? probeResult.status : 'unknown';
  const credentialKind: CodingCliDiscovery['credentialKind'] =
    binaryPath !== null && probeResult.status === 'authenticated' && probeResult.locator
      ? 'cli_probe'
      : undefined;
  const credentialLocator =
    binaryPath !== null && probeResult.status === 'authenticated' && probeResult.locator
      ? probeResult.locator
      : undefined;

  const hasCredentialFile = authStatus === 'authenticated';
  const ideInstallPath = performance.now() < ctx.deadline
    ? spec.detectCompanionIde?.(ctx.homeDir, ctx.dirs, ctx.platform, ctx.env, ctx.includeSystemDirs) ?? null
    : null;
  const ideDetected = ideInstallPath !== null;
  const isolatedAuth = binaryPath && !hasCredentialFile && detectLocalCliAuthEnvVar(spec.id, ctx.env, ctx.platform);
  const authHint = isolatedAuth
    ? (ctx.preserveAmbientProviderKeys
      ? 'API-key or cloud-provider environment detected, but the official CLI status probe did not confirm it. Sign in via the CLI or verify its API-key/cloud configuration and re-check.'
      : 'Host API-key or cloud-provider variables are isolated from this CLI. Sign in via the CLI in your terminal and re-check.')
    : undefined;
  const baseDetectionNote = ideDetected
    ? binaryPath === null
      ? 'Detected Antigravity IDE, but standalone agy CLI was not found on PATH. Antigravity IDE login cannot be reused; install and sign in to agy CLI separately.'
      : !hasCredentialFile
        ? 'Detected Antigravity IDE alongside agy CLI. Antigravity IDE login is not shared with agy CLI; verify agy CLI sign-in on demand via the official agy CLI.'
        : undefined
    : authHint;
  // Gemini CLI has its own protocol. Never run it as an agy login probe or
  // offer its path to the runtime as an Antigravity executable.
  const geminiCliDetected = spec.id === 'agy' && !binaryPath &&
    ctx.findBinaries('gemini', [], true).length > 0;
  const probeCrashNote = binaryPath !== null && !hasCredentialFile ? probeResult.probeError : undefined;
  const detectionNote =
    probeCrashNote && baseDetectionNote
      ? `${probeCrashNote} ${baseDetectionNote}`
      : (probeCrashNote ?? baseDetectionNote);

  const modelCatalog =
    binaryPath !== null && performance.now() < ctx.deadline
      ? getPassiveCliModelCatalog(spec.id, { homeDir: ctx.homeDir, env: ctx.env, platform: ctx.platform })
      : null;
  const suggestedModels = (() => {
    const liveModels = probeResult.models ?? [];
    if (liveModels.length === 0) return modelCatalog?.suggestedModels;
    const configured = modelCatalog?.configuredModel ?? null;
    if (!configured) return [...liveModels];
    const idx = liveModels.findIndex((m) => m.id.toLowerCase() === configured.toLowerCase());
    if (idx >= 0) {
      return liveModels.map((m, i) => (i === idx ? { ...m, isDefault: true } : m));
    }
    return [{ id: configured, isDefault: true, source: 'local_config' as const }, ...liveModels];
  })();

  return {
    id: spec.id,
    binaryName: spec.binaryName,
    found: binaryPath !== null,
    binaryPath,
    hasCredentialFile,
    authStatus,
    ...(credentialKind ? { credentialKind } : {}),
    ...(credentialLocator ? { credentialLocator } : {}),
    tier: hasCredentialFile ? 'tier2LocalCredentials' : 'tier1Safe',
    ...(modelCatalog
      ? {
          configuredModel: modelCatalog.configuredModel,
          suggestedModels: suggestedModels ?? modelCatalog.suggestedModels,
        }
      : {}),
    ...(ideDetected ? { ideDetected: true, ideInstallPath } : {}),
    ...(geminiCliDetected ? {
      geminiCliDetected: true,
      detectionNote: 'Found Gemini CLI (gemini). Leaf requires Antigravity CLI (agy). Install agy and sign in, or choose another engine.',
    } : detectionNote ? { detectionNote } : {}),
  };
}

function deduplicateCliBinaryTargets(candidates: readonly string[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    let key = candidate;
    try {
      key = fs.realpathSync(candidate);
    } catch { /* Keep the resolver's path when realpath is unavailable. */ }
    try {
      const stat = fs.statSync(candidate);
      if (Number.isInteger(stat.dev) && Number.isInteger(stat.ino) && stat.ino > 0) {
        key = `inode:${stat.dev}:${stat.ino}`;
      }
    } catch { /* A test seam or a disappearing binary may not stat. */ }
    const normalized = platform === 'win32' ? key.toLowerCase() : key;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(candidate);
  }
  return out;
}

function chooseBestCliProbeResult(
  results: readonly { binaryPath: string; probeResult: ReturnType<typeof probeOfficialCliAuthStatus> }[],
): { binaryPath: string; probeResult: ReturnType<typeof probeOfficialCliAuthStatus> } | null {
  const rank = (status: CodingCliAuthStatus): number =>
    status === 'authenticated' ? 3 : status === 'unauthenticated' ? 2 : 1;
  return results.reduce<{ binaryPath: string; probeResult: ReturnType<typeof probeOfficialCliAuthStatus> } | null>(
    (best, current) => (!best || rank(current.probeResult.status) > rank(best.probeResult.status) ? current : best),
    null,
  );
}

async function chooseBestCliProbeResultAsync(
  candidates: readonly string[],
  spec: CodingCliSpec,
  probeOpts: OfficialCliAuthProbeOptions,
  signal?: AbortSignal,
): Promise<{ binaryPath: string; probeResult: Awaited<ReturnType<typeof probeOfficialCliAuthStatusAsync>> } | null> {
  let best: { binaryPath: string; probeResult: Awaited<ReturnType<typeof probeOfficialCliAuthStatusAsync>> } | null = null;
  const rank = (status: CodingCliAuthStatus): number =>
    status === 'authenticated' ? 3 : status === 'unauthenticated' ? 2 : 1;
  for (const binaryPath of deduplicateCliBinaryTargets(candidates, probeOpts.platform)) {
    if (signal?.aborted) break;
    const probeResult = await probeOfficialCliAuthStatusAsync(spec.id, binaryPath, { ...probeOpts, signal });
    if (!best || rank(probeResult.status) > rank(best.probeResult.status)) {
      best = { binaryPath, probeResult };
    }
    if (probeResult.status === 'authenticated') break;
  }
  return best;
}

type ScanCodingClisOptions = Pick<
  NodeScanOptions,
  'homeDir' | 'env' | 'platform' | 'includeSystemDirs' | 'cliAuthProbe' | 'skipCliAuthProbe' | 'cliAuthProbeTimeoutMs' | 'cliScanDeadlineMs'
> & {
  windowsFsOps?: WindowsExecutableFsOps;
  preserveAmbientProviderKeys?: boolean;
};

function withUserNpmInstallBinsOnPath(
  rawEnv: NodeJS.ProcessEnv,
  opts: ScanCodingClisOptions,
  homeDir: string,
  dirs: PlatformUserDirs,
  platform: NodeJS.Platform,
  includeSystemDirs: boolean,
): NodeJS.ProcessEnv {
  const extraDirs: string[] = [];
  const configuredPrefix = getEnvVar(rawEnv, 'NPM_CONFIG_PREFIX', platform)?.trim() || '';
  if (configuredPrefix) {
    if (platform === 'win32') {
      extraDirs.push(configuredPrefix);
    } else if (path.posix.isAbsolute(configuredPrefix)) {
      extraDirs.push(joinPathForHost(configuredPrefix, 'bin'));
    }
  }

  if (platform === 'win32') {
    const hasExplicitWinHome = Boolean(
      opts.homeDir?.trim() ||
        getEnvVar(rawEnv, 'APPDATA', 'win32')?.trim() ||
        getEnvVar(rawEnv, 'USERPROFILE', 'win32')?.trim(),
    );
    if ((hasExplicitWinHome || includeSystemDirs) && dirs.appData) {
      extraDirs.push(joinPathForHost(dirs.appData, 'npm'));
    }
  } else {
    const hasExplicitPosixHome = Boolean(
      opts.homeDir?.trim() || getEnvVar(rawEnv, 'HOME', platform)?.trim(),
    );
    if ((hasExplicitPosixHome || includeSystemDirs) && homeDir) {
      extraDirs.push(
        joinPathForHost(homeDir, '.npm-global', 'bin'),
        joinPathForHost(homeDir, '.local', 'bin'),
      );
    }
  }

  if (extraDirs.length === 0) return rawEnv;
  const sep = platform === 'win32' ? ';' : ':';
  const currentPath =
    platform === 'win32'
      ? readPathEnv(rawEnv, 'win32')
      : (getEnvVar(rawEnv, 'PATH', platform) ?? '');
  const normalizeEntry = (entry: string): string =>
    platform === 'win32'
      ? entry.replace(/[\\/]+$/, '').toLowerCase()
      : entry.replace(/\/+$/, '') || '/';
  const entries = currentPath
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const seen = new Set(entries.map(normalizeEntry));
  let added = false;
  for (const dir of extraDirs) {
    const key = normalizeEntry(dir);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    entries.push(dir);
    added = true;
  }
  if (!added) return rawEnv;
  if (platform === 'win32') {
    const pathKey = Object.keys(rawEnv).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    return { ...rawEnv, [pathKey]: entries.join(';') };
  }
  return { ...rawEnv, PATH: entries.join(':') };
}

function buildCodingCliScanContext(opts: ScanCodingClisOptions) {
  const deadline = performance.now() + (opts.cliScanDeadlineMs ?? Infinity);
  const rawEnv = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const preserveAmbientProviderKeys =
    allowsLocalAmbientCliEnv(rawEnv) &&
    (opts.preserveAmbientProviderKeys ?? true);
  const homeDir = resolveHomeDir({ homeDir: opts.homeDir, env: rawEnv, platform });
  const dirs = resolvePlatformUserDirs(homeDir, rawEnv, platform);
  const includeSystemDirs =
    opts.includeSystemDirs ?? (getEnvVar(rawEnv, 'LEAF_SCAN_SKIP_SYSTEM_DIRS', platform)?.trim() !== '1');
  const env = withUserNpmInstallBinsOnPath(rawEnv, opts, homeDir, dirs, platform, includeSystemDirs);
  // Resolve each directory once per name. Searching every suffix of PATH made
  // a missing tool quadratic, especially expensive with Windows directory listings.
  const entries = readPathEnv(env, platform).split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const PATHEXT = getEnvVar(env, 'PATHEXT', platform);
  function findBinaries(name: string, fallbackNames: readonly string[] = [], firstOnly = false): string[] {
    const found = new Set<string>();
    for (const binary of [name, ...fallbackNames]) {
      for (const dir of entries) {
        if (performance.now() >= deadline) return [...found];
        const resolved = lookupBinaryOnPath(binary, { PATH: dir, PATHEXT }, platform, opts.windowsFsOps);
        if (!resolved || (binary === 'agy' && isMisidentifiedAgyBinary(resolved))) continue;
        if (firstOnly) return [resolved];
        found.add(resolved);
      }
    }
    return [...found];
  }
  const probeOpts: OfficialCliAuthProbeOptions = {
    homeDir,
    env,
    platform,
    cliAuthProbe: opts.cliAuthProbe,
    skipCliAuthProbe: opts.skipCliAuthProbe,
    cliAuthProbeTimeoutMs: opts.cliAuthProbeTimeoutMs,
    deadline,
    preserveAmbientProviderKeys,
  };
  return {
    ctx: {
      homeDir,
      dirs,
      platform,
      env,
      includeSystemDirs,
      preserveAmbientProviderKeys,
      deadline,
      findBinaries,
    },
    probeOpts,
  };
}

/**
 * (a) Passive Coding CLI binary lookup on PATH + zero-credential-read auth status check.
 * Strictly NEVER reads, stats, copies, or parses third-party OAuth/Cookie/Keychain credential files.
 * Determines auth status ONLY via official CLI
 * read-only status subcommands; returns `authStatus: 'unknown'` honestly when unavailable.
 */
export function scanCodingClis(opts: ScanCodingClisOptions = {}): CodingCliDiscovery[] {
  const { ctx, probeOpts } = buildCodingCliScanContext(opts);
  return CODING_CLI_SPECS.map((spec) => {
    const candidates = ctx.findBinaries(spec.binaryName, spec.fallbackBinaryNames, opts.skipCliAuthProbe);
    const selected = candidates.length > 0
      ? chooseBestCliProbeResult(candidates.map((binaryPath) => ({
          binaryPath,
          probeResult: probeOfficialCliAuthStatus(spec.id, binaryPath, probeOpts),
        })))
      : null;
    return buildCodingCliDiscoveryRecord(spec, selected?.binaryPath ?? null, selected?.probeResult ?? { status: 'unknown', locator: null }, ctx);
  });
}

/**
 * Non-blocking parallel async Coding CLI scanner.
 * Resolves binaries on PATH synchronously (<5ms) and runs all official CLI auth-status probes
 * concurrently via `Promise.all` without blocking the Node.js event loop.
 */
export async function scanCodingClisAsync(opts: ScanCodingClisOptions = {}): Promise<CodingCliDiscovery[]> {
  const { ctx, probeOpts } = buildCodingCliScanContext({
    ...opts,
    cliScanDeadlineMs: Math.min(opts.cliScanDeadlineMs ?? DEFAULT_CLI_SCAN_DEADLINE_MS, 15_000),
  });
  const candidates = CODING_CLI_SPECS.map((spec) => ({
    spec,
    binaries: deduplicateCliBinaryTargets(
      ctx.findBinaries(spec.binaryName, spec.fallbackBinaryNames, opts.skipCliAuthProbe),
      ctx.platform,
    ),
  }));
  const results: Array<Awaited<ReturnType<typeof buildCodingCliDiscoveryRecord>> | undefined> = [];
  const controller = new AbortController();
  let next = 0;
  const runWorker = async (): Promise<void> => {
    while (!controller.signal.aborted && performance.now() < ctx.deadline) {
      const index = next++;
      const item = candidates[index];
      if (!item) return;
      const selected = item.binaries.length > 0
        ? await chooseBestCliProbeResultAsync(item.binaries, item.spec, probeOpts, controller.signal)
        : null;
      results[index] = buildCodingCliDiscoveryRecord(
        item.spec,
        selected?.binaryPath ?? item.binaries[0] ?? null,
        selected?.probeResult ?? { status: 'unknown', locator: null },
        ctx,
      );
    }
  };
  const workers = Array.from({ length: Math.min(CLI_SCAN_MAX_CONCURRENCY, candidates.length) }, () => runWorker());
  const expired = Promise.withResolvers<void>();
  const timer = setTimeout(expired.resolve, Math.max(0, ctx.deadline - performance.now()));
  try {
    await Promise.race([Promise.all(workers), expired.promise]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return candidates.map((item, index) => results[index] ?? buildCodingCliDiscoveryRecord(
    item.spec,
    item.binaries[0] ?? null,
    { status: 'unknown', locator: null },
    ctx,
  ));
}

const NON_CHAT_UTILITY_MODEL_RE =
  /(?:embedding|rerank|whisper|dall-e|gpt-image|moderation|all-minilm|(?:^|[-_/:.])(?:embed|bge|tts|transcribe|imagen)(?:$|[-_/:.\d]))/i;

/**
 * Returns true for non-chat utility models (Embedding / Rerank / TTS / Whisper / ASR /
 * Moderation / Image-gen) that must never be selected as the default chat model.
 */
export function isNonChatUtilityModel(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  return NON_CHAT_UTILITY_MODEL_RE.test(trimmed);
}

/**
 * Deduplicates, filters out non-chat utility models, and sorts chat-capable model IDs.
 */
export function filterChatCapableModels(models: readonly string[]): string[] {
  return [...new Set(models.map((m) => m.trim()).filter(Boolean))]
    .filter((m) => !isNonChatUtilityModel(m))
    .sort();
}

const LOCAL_MODEL_NET_ERROR_CODE_RE =
  /\b(ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|EACCES|EPERM)\b/;

function collectErrorChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  const queue: unknown[] = [err];
  const seen = new Set<unknown>();
  while (queue.length > 0 && chain.length < 12) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    chain.push(cur);
    const rec = cur as { cause?: unknown; errors?: unknown };
    if (rec.cause !== undefined) queue.push(rec.cause);
    if (Array.isArray(rec.errors)) {
      for (const inner of rec.errors.slice(0, 4)) queue.push(inner);
    }
  }
  return chain;
}

function formatLocalModelProbeError(err: unknown, timedOut = false): string {
  if (timedOut) return 'timeout';
  if (err === null || err === undefined || typeof err !== 'object') {
    return typeof err === 'string'
      ? LOCAL_MODEL_NET_ERROR_CODE_RE.exec(err)?.[1] ?? 'unreachable'
      : 'unreachable';
  }
  const chain = collectErrorChain(err);
  for (const item of chain) {
    const rec = item as { code?: unknown };
    if (typeof rec.code === 'string') {
      const matched = LOCAL_MODEL_NET_ERROR_CODE_RE.exec(rec.code)?.[1];
      if (matched) return matched;
      if (/^UND_ERR_.*TIMEOUT$/i.test(rec.code) || rec.code === 'ABORT_ERR') return 'timeout';
    }
  }
  for (const item of chain) {
    const rec = item as { name?: unknown; message?: unknown };
    if (typeof rec.message === 'string') {
      const matched = LOCAL_MODEL_NET_ERROR_CODE_RE.exec(rec.message)?.[1];
      if (matched) return matched;
    }
    if (rec.name === 'AbortError' || rec.name === 'TimeoutError') return 'timeout';
  }
  for (const item of chain) {
    const rec = item as { name?: unknown; message?: unknown };
    if (typeof rec.message === 'string' && /\b(?:timed?\s*out|aborted)\b/i.test(rec.message)) {
      return 'timeout';
    }
    if (rec.name === 'SyntaxError') return 'invalid response';
  }
  return err instanceof Error ? 'connect failed' : 'unreachable';
}

async function probeLocalModelEndpoint(
  spec: LocalModelDescriptor,
  baseUrl: string,
  timeoutMs: number,
  fetchFn: FetchLike,
  now: () => number,
): Promise<LocalModelEndpointDiscovery> {
  const provider = spec.id;
  const started = now();
  const controller = new AbortController();
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    controller.abort();
    expired.reject(controller.signal.reason);
  }, timeoutMs);

  try {
    const url = `${baseUrl.replace(/\/+$/, '')}${spec.modelsPath}`;
    const res = await Promise.race([expired.promise, fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })]);
    const latencyMs = Math.max(0, now() - started);
    if (!res.ok) {
      return {
        provider,
        baseUrl,
        reachable: false,
        models: [],
        latencyMs,
        error: `HTTP ${res.status}`,
        tier: 'tier1Safe',
      };
    }
    const body = (await Promise.race([expired.promise, res.json()])) as Record<string, unknown>;
    const models: string[] = [];
    const rawList = body && typeof body === 'object' ? body[spec.listKey] : undefined;
    if (Array.isArray(rawList)) {
      for (const m of rawList) {
        if (m && typeof m === 'object' && typeof (m as Record<string, unknown>)[spec.modelField] === 'string') {
          models.push(((m as Record<string, unknown>)[spec.modelField] as string).trim());
        }
      }
    }
    return {
      provider,
      baseUrl,
      reachable: true,
      models: filterChatCapableModels(models),
      latencyMs,
      tier: 'tier1Safe',
    };
  } catch (err: unknown) {
    const latencyMs = Math.max(0, now() - started);
    return {
      provider,
      baseUrl,
      reachable: false,
      models: [],
      latencyMs,
      error: formatLocalModelProbeError(err, controller.signal.aborted),
      tier: 'tier1Safe',
    };
  } finally {
    clearTimeout(timer);
  }
}

function resolveLegacyLocalModelBaseUrlOverride(
  id: LocalModelId,
  opts: Pick<NodeScanOptions, 'ollamaBaseUrl' | 'lmStudioBaseUrl'>,
): string | undefined {
  switch (id) {
    case 'ollama':
      return opts.ollamaBaseUrl;
    case 'lmstudio':
      return opts.lmStudioBaseUrl;
  }
}

/**
 * (b) Passive short-timeout (<=400ms) probes for local model HTTP servers.
 */
export async function scanLocalModels(
  opts: Pick<
    NodeScanOptions,
    | 'env'
    | 'platform'
    | 'skipLocalModels'
    | 'localModelTimeoutMs'
    | 'fetchFn'
    | 'localModelBaseUrls'
    | 'ollamaBaseUrl'
    | 'lmStudioBaseUrl'
    | 'now'
  > = {},
): Promise<LocalModelEndpointDiscovery[]> {
  const platform = opts.platform ?? process.platform;
  const targets = localModels.map((spec) => {
    const hostEnv = opts.env ? getEnvVar(opts.env, spec.hostEnv, platform) : undefined;
    const baseUrl =
      opts.localModelBaseUrls?.[spec.id] ??
      resolveLegacyLocalModelBaseUrlOverride(spec.id, opts) ??
      resolveLoopbackBaseUrl(hostEnv, spec.defaultOrigin);
    return { spec, baseUrl };
  });

  if (opts.skipLocalModels) {
    return targets.map(({ spec, baseUrl }) => ({
      provider: spec.id,
      baseUrl,
      reachable: false,
      models: [],
      latencyMs: 0,
      error: 'skipped',
      tier: 'tier1Safe',
    }));
  }

  const timeoutMs = Math.max(25, Math.min(opts.localModelTimeoutMs ?? 350, MAX_LOCAL_MODEL_TIMEOUT_MS));
  const fetchFn: FetchLike = opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  const now = opts.now ?? (() => Date.now());

  return Promise.all(
    targets.map(({ spec, baseUrl }) => probeLocalModelEndpoint(spec, baseUrl, timeoutMs, fetchFn, now)),
  );
}

/**
 */
export function scanDesktopCapabilities(
  opts: Pick<NodeScanOptions, 'platform' | 'env'> = {},
): DesktopCapabilityDescriptor[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const hasLinuxGui = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);

  if (platform === 'darwin') {
    return [
      {
        id: 'desktop:screen-capture',
        label: 'macOS Screen Recording',
        platform,
        available: true,
        requiresPermission: true,
        tier: 'tier4DesktopControl',
        notes: 'Passive descriptor only; requires explicit Tier 4 opt-in and macOS TCC approval at runtime.',
      },
      {
        id: 'desktop:accessibility',
        label: 'macOS Accessibility / UI Automation',
        platform,
        available: true,
        requiresPermission: true,
        tier: 'tier4DesktopControl',
        notes: 'Passive descriptor only; requires explicit Tier 4 opt-in and Touch ID session gate.',
      },
      {
        id: 'desktop:clipboard',
        label: 'Desktop Clipboard Read/Write',
        platform,
        available: true,
        requiresPermission: false,
        tier: 'tier4DesktopControl',
      },
    ];
  }

  if (platform === 'win32') {
    return [
      {
        id: 'desktop:screen-capture',
        label: 'Windows Graphics Capture',
        platform,
        available: true,
        requiresPermission: true,
        tier: 'tier4DesktopControl',
        notes: 'Passive descriptor only; requires explicit Tier 4 opt-in and user confirmation at runtime.',
      },
      {
        id: 'desktop:ui-automation',
        label: 'Windows UI Automation',
        platform,
        available: true,
        requiresPermission: true,
        tier: 'tier4DesktopControl',
      },
      {
        id: 'desktop:clipboard',
        label: 'Desktop Clipboard Read/Write',
        platform,
        available: true,
        requiresPermission: false,
        tier: 'tier4DesktopControl',
      },
    ];
  }

  return [
    {
      id: 'desktop:gui-session',
      label: 'Linux Display Server (X11/Wayland)',
      platform,
      available: hasLinuxGui,
      requiresPermission: true,
      tier: 'tier4DesktopControl',
      notes: hasLinuxGui ? 'Display session detected via env.' : 'Headless environment (no DISPLAY/WAYLAND_DISPLAY).',
    },
  ];
}
