// Shared CLI driver contracts, environment sanitization, fail-closed argument
// validators, reasoning effort calibration, and remote model/driver routing.

import {
  defaultDrivers,
  driverOrder,
  listCliDescriptors,
} from '@leaf/platform/provider-descriptors';
import fs from 'node:fs';
import path from 'node:path';
import type { RemoteTraceEvent, TurnEffort, TurnSandboxMode } from '../../protocol.ts';
import { normalizeCliCatalogId } from '../../scan/cli-models.ts';
import { readCliProbeDiskCache } from '../../scan/cli-probe-cache.ts';
import {
  AMBIENT_PROVIDER_API_KEYS,
  CLAUDE_PARENT_SESSION_MARKER_KEYS,
  allowsLocalAmbientCliEnv,
  clampEffort,
  cliEffortLevels,
  isAgyNoEffortModel,
  isLocalCliProviderEnvKey,
  normalizePolicyEffort,
  parseCliPrefixFromModel,
  redactSecrets,
  type EffortModel,
} from '../../../../platform/src/index.ts';
import type { DiscoveryContext, RuntimeDriver, TurnRequest, TurnResultMetrics } from '../types.ts';

export const CLI_PROMPT_ARGV_MAX_BYTES = 16 * 1024;
export const DEFAULT_RUNTIME_DRIVER_PRIORITY: readonly string[] = driverOrder;

export const AUTH_ERROR_RE =
  /(?:not\s+logged\s+in|login\s+required|sign\s*in|authenticate|authentication\s+failed|unauthorized|invalid\s+api\s+key|missing\s+api\s+key|401\b|auth_required)/i;

const VERSION_EXTRACT_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\b/;
const INVALID_MODEL_CHAR_RE = /[\x00-\x1f\x7f\s]/;

export const CODEX_SANDBOX = {
  read_only: 'read-only',
  workspace_write: 'workspace-write',
  full_access: 'danger-full-access',
} as const;

const CLI_EXECUTE_STRIPPED_NESTED_ENV_KEYS: ReadonlySet<string> = CLAUDE_PARENT_SESSION_MARKER_KEYS;

const CLI_EXECUTE_STRIPPED_HOST_ENV_EXACT: ReadonlySet<string> = new Set([
  ...AMBIENT_PROVIDER_API_KEYS,
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'FORGEJO_TOKEN',
  'MOONSHOT_API_KEY',
]);

const CLI_EXECUTE_SENSITIVE_ENV_RE =
  /(?:^|_)(?:API_KEY|KEYS?|SECRETS?|TOKEN|PASSWORDS?|PASSPHRASES?|CREDENTIALS?|COOKIES?)(?:_|$)/i;

export type DefaultDriverDescriptor = (typeof defaultDrivers)[number];
export type CliDriverDescriptor = ReturnType<typeof listCliDescriptors<'driver'>>[number];
export type CliExecuteAdapterId = CliDriverDescriptor['executeAdapter'];
export type DesktopAppDriverDescriptor = Extract<DefaultDriverDescriptor, { readonly kind: 'desktop_app' }>;

export interface ParsedCliExecuteOutput extends TurnResultMetrics {
  readonly text: string;
  readonly sessionId?: string;
  readonly isError?: boolean;
  readonly errorMessage?: string;
}

export interface CliExecuteInvocation {
  readonly args: readonly string[];
  readonly stdin?: string;
}

export interface CliExecuteInvocationInput {
  readonly prompt: string;
  readonly model?: string;
  readonly mode?: TurnRequest['sandboxMode'];
  readonly effort?: TurnEffort;
  readonly subagents?: boolean;
  readonly resumeSessionId?: string;
  readonly deliverablesDir?: string;
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

export interface CliStreamLineContext {
  readonly obj: Record<string, unknown>;
  readonly kind: string;
  readonly evKind: string;
  readonly ts: number;
  readonly events: RemoteTraceEvent[];
  pushAssistantText(rawText: string, appendNewline?: boolean): void;
  pushThinking(rawThinking: string): void;
  extractContentBlocks(content: unknown, allowText: boolean): void;
  makeToolStart(
    toolName: string,
    callId: string | undefined,
    rawInput: unknown,
    explicitCwd?: string,
  ): RemoteTraceEvent | null;
  makeToolEnd(
    toolName: string | undefined,
    callId: string | undefined,
    rawOutput: unknown,
    opts?: { detail?: string; cwd?: string; exitCode?: number; isError?: boolean },
  ): RemoteTraceEvent | null;
}

/** Returns `false` to discard the entire JSON line immediately (including extracted telemetry). */
export type CliStreamLineExtractor = (ctx: CliStreamLineContext) => boolean | void;

export interface CliExecuteAdapterSpec {
  readonly versionArgs: readonly string[];
  readonly buildExecuteInvocation: (input: CliExecuteInvocationInput) => CliExecuteInvocation;
  readonly parseExecuteOutput?: (stdout: string) => ParsedCliExecuteOutput;
  readonly createStreamLineExtractor?: () => CliStreamLineExtractor;
  readonly ignorePlainStdoutProgress?: boolean;
  readonly postResultReclaimMs?: number;
  readonly supportsInterruptedStepUsage?: boolean;
  readonly resolvePostTurnContext?: (
    ctx: DiscoveryContext,
    sessionId: string,
    startedAt: number,
    finishedAt: number,
  ) => Promise<number | undefined>;
  readonly signInAction: string;
}

export interface CliDriverSpec extends CliExecuteAdapterSpec {
  readonly id: CliDriverDescriptor['id'];
  readonly label: string;
  readonly binaryName: string;
  readonly sandboxModes: NonNullable<RuntimeDriver['sandboxModes']>;
  readonly supportsSessionResume: boolean;
}

/**
 * Sanitizes an environment snapshot for Coding Agent CLI execution turns
 * using a denylist strategy: strips Leaf control-plane & proxy isolation vars,
 * nested parent-agent session markers, and sensitive host credential variables
 * while preserving developer toolchain & model-routing variables. Ambient
 * provider API keys and cloud-IAM credentials are retained only when explicitly
 * opted in for a local/desktop non-strict environment (`preserveAmbientProviderKeys`).
 */
export function sanitizeCliExecuteEnv(
  rawEnv: NodeJS.ProcessEnv,
  opts: { readonly preserveAmbientProviderKeys?: boolean } = {},
): NodeJS.ProcessEnv {
  const preserveLocal =
    opts.preserveAmbientProviderKeys === true && allowsLocalAmbientCliEnv(rawEnv);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v !== 'string') continue;
    const upper = k.trim().toUpperCase();
    if (!upper) continue;
    if (
      upper.startsWith('LEAF_') ||
      upper.startsWith('LARKSUITE_') ||
      CLI_EXECUTE_STRIPPED_NESTED_ENV_KEYS.has(upper)
    ) {
      continue;
    }
    const allowLocalProvider = preserveLocal && isLocalCliProviderEnvKey(upper);
    if (
      !allowLocalProvider &&
      (CLI_EXECUTE_STRIPPED_HOST_ENV_EXACT.has(upper) || CLI_EXECUTE_SENSITIVE_ENV_RE.test(upper))
    ) {
      continue;
    }
    out[k] = v;
  }
  out.LEAF_REMOTE_CAS_WORKER = '1';
  return out;
}

/**
 * Validates a CLI `--model` identifier fail-closed against option injection and control characters.
 */
export function validateRuntimeModelArg(
  rawModel: string | undefined,
): { ok: true; value?: string } | { ok: false; reason: string } {
  if (rawModel === undefined) return { ok: true };
  if (rawModel.length === 0) return { ok: true };
  if (rawModel.startsWith('-') || INVALID_MODEL_CHAR_RE.test(rawModel)) {
    return {
      ok: false,
      reason: 'Model identifier must not start with "-" or contain whitespace/control characters.',
    };
  }
  return { ok: true, value: rawModel };
}

/**
 * Validates a CLI session/thread ID fail-closed against option injection and control characters.
 */
export function validateRuntimeSessionIdArg(
  rawSessionId: string | undefined,
): { ok: true; value?: string } | { ok: false; reason: string } {
  if (rawSessionId === undefined) return { ok: true };
  const trimmed = rawSessionId.trim();
  if (trimmed.length === 0) return { ok: true };
  if (trimmed.length > 256 || trimmed.startsWith('-') || INVALID_MODEL_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      reason: 'Session identifier must be <= 256 chars and must not start with "-" or contain whitespace/control characters.',
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates a requested reasoning effort level fail-closed against option injection and unknown values.
 */
export function validateRuntimeEffortArg(
  rawEffort: string | undefined,
): { ok: true; value?: TurnEffort } | { ok: false; reason: string } {
  if (rawEffort === undefined) return { ok: true };
  if (typeof rawEffort !== 'string') {
    return {
      ok: false,
      reason: 'Effort level must be a valid effort string (none|minimal|low|medium|high|xhigh|max|persistent).',
    };
  }
  const trimmed = rawEffort.trim();
  if (trimmed.length === 0) return { ok: true };
  const normalized = normalizePolicyEffort(trimmed);
  if (!normalized) {
    return {
      ok: false,
      reason: `Unsupported effort level "${trimmed}" (expected none|minimal|low|medium|high|xhigh|max|persistent).`,
    };
  }
  return { ok: true, value: normalized };
}

const REMOTE_DRIVER_ALIASES: Readonly<Record<string, string>> = Object.fromEntries(
  defaultDrivers.flatMap((row) =>
    'aliasesByInput' in row && 'remoteDriver' in row.aliasesByInput
      ? row.aliasesByInput.remoteDriver.map((alias) => [alias, row.id] as const)
      : [],
  ),
);

const BARE_REMOTE_NON_FAMILY_DRIVER_IDS: ReadonlySet<string> = new Set(
  defaultDrivers
    .filter((row) => row.kind === 'local_model' || (row.kind === 'cli' && !('scanOrder' in row)))
    .map((row) => row.id),
);

export function remoteRuntimeId(raw: string): string {
  const id = raw.trim().toLowerCase();
  if (Object.hasOwn(REMOTE_DRIVER_ALIASES, id)) return REMOTE_DRIVER_ALIASES[id]!;
  if (id === 'http-api') return 'api';
  return parseCliPrefixFromModel(id)?.cli ?? id;
}

// Preserve unknown pins so neither placement nor execution can treat them as unpinned.
export function parseRemoteModel(raw?: string): { driverId?: string; model?: string } {
  const value = raw?.trim();
  if (!value) return {};
  const delegate = /^delegate:([^:/]*)(?:[:/](.*))?$/is.exec(value);
  if (delegate) {
    const driverId = remoteRuntimeId(delegate[1]!) || 'invalid';
    const model = delegate[2]?.trim();
    return { driverId, ...(model ? { model } : {}) };
  }
  const api = /^(?:api|http-api)(?:[:/](.*))?$/i.exec(value);
  if (api) {
    const model = api[1]?.trim();
    return { driverId: 'api', ...(model ? { model } : {}) };
  }
  const slash = value.indexOf('/');
  const prefix = slash > 0 ? value.slice(0, slash) : value;
  const driverId = remoteRuntimeId(prefix);
  if (slash > 0 || parseCliPrefixFromModel(prefix)?.cli || BARE_REMOTE_NON_FAMILY_DRIVER_IDS.has(driverId)) {
    const model = slash > 0 ? value.slice(slash + 1).trim() : undefined;
    return { driverId, ...(model ? { model } : {}) };
  }
  return { model: value };
}

const SENTINEL_REMOTE_CLI_MODELS = new Set<string>(['default', 'auto', 'none', 'mock']);
const VALID_CODEX_CLI_EFFORTS = new Set<TurnEffort>([
  'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent',
]);
const VALID_CLAUDE_CLI_EFFORTS = new Set<TurnEffort>(['low', 'medium', 'high', 'xhigh', 'max']);
const VALID_AGY_CLI_EFFORTS = new Set<TurnEffort>(['low', 'medium', 'high', 'xhigh', 'max']);

export function normalizeRemoteCliModel(
  driverId: CliDriverSpec['id'],
  rawModel: string | undefined,
): string | undefined {
  if (!rawModel) return undefined;
  let candidate = rawModel.trim();
  if (!candidate) return undefined;
  const parsed = parseRemoteModel(candidate);
  if (parsed.driverId === driverId) {
    candidate = parsed.model?.trim() ?? '';
  }
  if (!candidate) return undefined;
  const lower = candidate.toLowerCase();
  if (SENTINEL_REMOTE_CLI_MODELS.has(lower)) return undefined;
  if (!candidate.includes('/') && remoteRuntimeId(lower) === driverId) return undefined;
  return candidate;
}

/**
 * Calibrates a requested reasoning effort for a remote CLI driver using the same
 * `@leaf/platform` `cliEffortLevels` + `clampEffort` + disk-probe-cache contract as
 * local `@leaf/runner`'s `resolveHarnessEffort`.
 */
export function resolveRemoteCliEffort(opts: {
  readonly driverId: CliDriverSpec['id'];
  readonly model?: string;
  readonly effort?: TurnEffort;
  readonly binaryPath?: string;
  readonly cwd?: string;
  readonly ctx: DiscoveryContext;
}): TurnEffort | undefined {
  const { driverId, model, effort, binaryPath, cwd, ctx } = opts;
  if (!effort) return undefined;
  const cliId = normalizeCliCatalogId(driverId);
  if (!cliId) return undefined;
  type Catalog = { defaultModel?: string; models?: EffortModel[] };
  let catalog: Catalog | undefined;
  if (binaryPath) {
    try {
      catalog = readCliProbeDiskCache<Catalog>({
        cliId,
        cwd: cwd ?? ctx.homeDir,
        binaryPath,
        env: ctx.env,
        homeDir: ctx.homeDir,
        platform: ctx.platform,
        allowOtherCwds: true,
        ...(ctx.now ? { now: ctx.now } : {}),
      }).entry?.data;
    } catch {
      // Best-effort disk cache read; fall back to built-in model effort table.
    }
  }
  const targetModel = model || (typeof catalog?.defaultModel === 'string' ? catalog.defaultModel : '');
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  const clamped = normalizePolicyEffort(clampEffort(effort, cliEffortLevels(cliId, targetModel, models)));
  if (!clamped) return undefined;
  switch (driverId) {
    case 'codex':
      return VALID_CODEX_CLI_EFFORTS.has(clamped) ? clamped : undefined;
    case 'claude':
      return VALID_CLAUDE_CLI_EFFORTS.has(clamped) ? clamped : undefined;
    case 'agy':
      return VALID_AGY_CLI_EFFORTS.has(clamped) && !isAgyNoEffortModel(targetModel) ? clamped : undefined;
    case 'gemini':
    default:
      return undefined;
  }
}

const STALE_REMOTE_SESSION_ERROR_RE =
  /(?:SESSION_RESUME_INVALID|INVALID_SESSION_ID|session(?:[_\s]+id)?\s*(?:not\s+found|expired|invalid|does\s+not\s+exist|unknown|missing|gone)|no\s+conversation\s+found|conversation(?:[_\s]+id)?\s*(?:not\s+found|expired|invalid|does\s+not\s+exist|unknown|missing)|thread(?:[_\s]+id)?\s*(?:not\s+found|expired|invalid|does\s+not\s+exist|unknown|missing)|unknown\s+(?:session|thread|conversation)|invalid[_\s]+(?:session|thread|conversation)(?:[_\s]+id)?)/i;

/**
 * Returns true when an error code/message indicates a remote driver's cached resume session ID
 * is invalid, expired, or not found.
 */
export function isStaleRemoteSessionError(errorCodeOrMsg: string | undefined, message?: string): boolean {
  if (errorCodeOrMsg === 'INVALID_SESSION_ID' || errorCodeOrMsg === 'SESSION_RESUME_INVALID') return true;
  const combined = `${errorCodeOrMsg ?? ''}\n${message ?? ''}`.trim();
  return combined.length > 0 && STALE_REMOTE_SESSION_ERROR_RE.test(combined);
}

const SANDBOX_MODE_LABELS: Record<TurnSandboxMode, string> = {
  read_only: '只读沙箱（read_only）',
  workspace_write: '受限工作区写沙箱（workspace_write）',
  full_access: '完全访问模式（full_access）',
};

export function formatUnsupportedSandboxMessage(input: {
  readonly driverId: string;
  readonly driverLabel?: string;
  readonly sandboxMode: TurnSandboxMode;
  readonly supportedModes?: readonly TurnSandboxMode[];
}): string {
  const { driverId, driverLabel, sandboxMode, supportedModes } = input;
  const driverName = driverLabel && driverLabel !== driverId ? `${driverLabel}（${driverId}）` : driverId;
  const modeLabel = SANDBOX_MODE_LABELS[sandboxMode] ?? sandboxMode;
  const supported = supportedModes?.length ? supportedModes : [];
  const onlyFullAccess = supported.length === 1 && supported[0] === 'full_access';
  if (onlyFullAccess && sandboxMode !== 'full_access') {
    return (
      `远端 CLI ${driverName} 不支持${modeLabel}，该驱动仅支持 full_access，已拒绝执行以避免沙箱降级越权。` +
      `建议改用支持 ${sandboxMode} 的远端运行时（如 codex）、改回本地执行，或确认风险后显式使用 full_access 模式重试。`
    );
  }
  const supportedText = supported.length > 0 ? supported.join(' / ') : '无';
  return (
    `远端 CLI ${driverName} 不支持${modeLabel}（当前仅支持：${supportedText}），已拒绝执行。` +
    `请切换至支持 ${sandboxMode} 的运行时或调整沙箱模式。`
  );
}

export function shouldDeliverPromptViaStdin(prompt: string): boolean {
  return Buffer.byteLength(prompt, 'utf8') > CLI_PROMPT_ARGV_MAX_BYTES;
}

export function parseVersionString(stdout: string, stderr: string): string | undefined {
  const combined = `${stdout}\n${stderr}`.trim();
  if (!combined) return undefined;
  const match = VERSION_EXTRACT_RE.exec(combined);
  if (match?.[1]) return match[1];
  const firstLine = combined.split(/\r?\n/)[0]?.trim();
  return firstLine ? redactSecrets(firstLine).slice(0, 64) : undefined;
}

export function resolveDeliverablesDirForSandbox(deliverablesDir: string, platform: NodeJS.Platform): string {
  if (platform !== 'darwin') return deliverablesDir;
  try {
    return fs.realpathSync(deliverablesDir);
  } catch (err: unknown) {
    // The issue directory may be created immediately after the command is
    // assembled. Canonicalize its existing parent while retaining the leaf.
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return deliverablesDir;
    try {
      return path.join(fs.realpathSync(path.dirname(deliverablesDir)), path.basename(deliverablesDir));
    } catch {
      return deliverablesDir;
    }
  }
}
