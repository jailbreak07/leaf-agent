// Official-interface-only CLI RuntimeDriver implementations + RuntimeDriverRegistry (D7 §4.1–§4.3).
//
// Security & Epistemic Invariants:
//   1. NEVER reads, copies, uploads, or parses third-party credential files to claim ready/verified.
//   2. Strictly enforces:
//        discovered !== verified
//        configured !== authenticated
//        authenticated !== inference succeeded
//   3. Default discover() and inspect() perform ZERO paid inference calls.
//   4. Validates model identifiers and isolates prompts from CLI option parsing (B2).
//   5. Uses @leaf/platform `resolveWindowsDirectLaunch` for safe zero-shell `.cmd`/`.bat` shims on win32.
//   6. execute(request, signal) supports AbortSignal cancellation and timeout.

import {
  defaultDrivers,
  driverOrder,
  listCliDescriptors,
  storageProviderEnvSpecs,
} from '@leaf/platform/provider-descriptors';
import { readTurnUsage, type RemoteTraceEvent, type TurnEffort, type TurnSandboxMode, type TurnTelemetry, type TurnUsage } from '../protocol.ts';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { normalizeCliCatalogId } from '../scan/cli-models.ts';
import { DEFAULT_CLI_AUTH_CACHE_TTL_MS, invalidateCliProbeDiskCache, readCliProbeDiskCache } from '../scan/cli-probe-cache.ts';
import { sanitizeCliProbeEnv } from '../scan/cli-probe-env.ts';
import {
  detectLocalCliAuthEnvVar,
  isInvalidCliAuthStatusOutput,
  OFFICIAL_CLI_AUTH_STATUS_COMMANDS,
  parseOfficialCliAuthStatusOutput,
} from '../scan/local-probes.ts';
import {
  AMBIENT_PROVIDER_API_KEYS,
  CLAUDE_PARENT_SESSION_MARKER_KEYS,
  allowsLocalAmbientCliEnv,
  isLocalCliProviderEnvKey,
  WindowsLaunchError,
  clampEffort,
  createUtf8LineDecoder,
  cliEffortLevels,
  isAgyNoEffortModel,
  normalizePolicyEffort,
  parseCliPrefixFromModel,
  reapExitedProcessGroup,
  reapProcessTree,
  redactSecrets,
  resolveWindowsDirectLaunch,
  withCliRuntimeOnPath,
  type EffortModel,
} from '../../../platform/src/index.ts';
import {
  getEnvVar,
  lookupBinaryOnPath,
  resolveHomeDir,
  resolvePlatformScanEnv,
} from '../scan/platform-paths.ts';
import type { FetchLike } from '../scan/types.ts';
import { createCursorDriver, createLocalModelDriver, type LocalDriverDeps } from './local-drivers.ts';
import type {
  DiscoveryContext,
  RuntimeCandidate,
  RuntimeCommandProbe,
  RuntimeCommandProbeOptions,
  RuntimeCommandProbeResult,
  RuntimeDriver,
  RuntimeEvidence,
  TurnEvent,
  TurnRequest,
  TurnResultMetrics,
} from './types.ts';

const DEFAULT_INSPECT_TIMEOUT_MS = 4_000;
export const DEFAULT_MAX_COMMAND_OUTPUT_BYTES = 8 * 1024 * 1024;
export const CLI_PROMPT_ARGV_MAX_BYTES = 16 * 1024;
export const CLI_STREAM_DELTA_THROTTLE_MS = 250;
export const CLI_STREAM_MAX_PENDING_BYTES = 64 * 1024;
export const CLI_STREAM_MAX_QUEUED_DELTAS = 64;
const CLI_STREAM_MAX_STDOUT_LINE_BYTES = 64 * 1024;
const CLI_STREAM_MAX_STDERR_LINE_BYTES = 16 * 1024;
const COMMAND_REAP_GRACE_MS = 500;
const COMMAND_REAP_SETTLE_GRACE_MS = 1_000;
const STREAM_TRUNCATION_MARKER = '\n...[output truncated]\n';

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

const AUTH_ERROR_RE =
  /(?:not\s+logged\s+in|login\s+required|sign\s*in|authenticate|authentication\s+failed|unauthorized|invalid\s+api\s+key|missing\s+api\s+key|401\b|auth_required)/i;

const VERSION_EXTRACT_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\b/;
const INVALID_MODEL_CHAR_RE = /[\x00-\x1f\x7f\s]/;
const WINDOWS_SHIM_EXT_RE = /\.(?:cmd|bat|ps1)$/i;

export const DEFAULT_RUNTIME_DRIVER_PRIORITY: readonly string[] = driverOrder;

/**
 * Validates a CLI `--model` identifier fail-closed against option injection and control characters.
 */
export function validateRuntimeModelArg(rawModel: string | undefined): { ok: true; value?: string } | { ok: false; reason: string } {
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
export function validateRuntimeSessionIdArg(rawSessionId: string | undefined): { ok: true; value?: string } | { ok: false; reason: string } {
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

const SENTINEL_REMOTE_CLI_MODELS = new Set<string>(['default', 'auto', 'none', 'mock']);
const VALID_CODEX_CLI_EFFORTS = new Set<TurnEffort>([
  'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent',
]);
const VALID_CLAUDE_CLI_EFFORTS = new Set<TurnEffort>(['low', 'medium', 'high', 'xhigh', 'max']);
const VALID_AGY_CLI_EFFORTS = new Set<TurnEffort>(['low', 'medium', 'high', 'xhigh', 'max']);

function normalizeRemoteCliModel(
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

interface BoundedStreamCollector {
  push(chunk: Buffer): void;
  toString(): string;
  readonly truncated: boolean;
}

function createBoundedStreamCollector(maxBytes: number): BoundedStreamCollector {
  const limit = Math.max(1024, Math.floor(maxBytes));
  const headLimit = Math.floor(limit / 4);
  const tailLimit = Math.max(1, limit - headLimit);

  let chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;
  let headBuf: Buffer = Buffer.alloc(0);
  const tailChunks: Buffer[] = [];
  let tailBytes = 0;

  const appendTail = (buf: Buffer): void => {
    if (buf.byteLength === 0) return;
    if (buf.byteLength >= tailLimit) {
      tailChunks.length = 0;
      tailChunks.push(buf.subarray(buf.byteLength - tailLimit));
      tailBytes = tailLimit;
      return;
    }
    tailChunks.push(buf);
    tailBytes += buf.byteLength;
    let overflow = tailBytes - tailLimit;
    while (overflow > 0 && tailChunks.length > 0) {
      const first = tailChunks[0]!;
      if (first.byteLength <= overflow) {
        tailChunks.shift();
        tailBytes -= first.byteLength;
        overflow -= first.byteLength;
      } else {
        tailChunks[0] = first.subarray(overflow);
        tailBytes -= overflow;
        overflow = 0;
      }
    }
  };

  return {
    push(chunk: Buffer): void {
      if (chunk.byteLength === 0) return;
      if (!truncated) {
        if (totalBytes + chunk.byteLength <= limit) {
          chunks.push(chunk);
          totalBytes += chunk.byteLength;
          return;
        }
        truncated = true;
        const combined = Buffer.concat([...chunks, chunk]);
        chunks = [];
        headBuf = headLimit > 0 ? Buffer.from(combined.subarray(0, headLimit)) : Buffer.alloc(0);
        const tailStart = Math.max(headLimit, combined.byteLength - tailLimit);
        appendTail(Buffer.from(combined.subarray(tailStart)));
        return;
      }
      appendTail(chunk);
    },
    toString(): string {
      if (!truncated) {
        return totalBytes === 0 ? '' : Buffer.concat(chunks, totalBytes).toString('utf8');
      }
      const tailText = tailBytes === 0 ? '' : Buffer.concat(tailChunks, tailBytes).toString('utf8');
      if (headBuf.byteLength === 0) return tailText;
      return `${headBuf.toString('utf8')}${STREAM_TRUNCATION_MARKER}${tailText}`;
    },
    get truncated(): boolean {
      return truncated;
    },
  };
}

export function defaultRuntimeCommandProbe(
  binaryPath: string,
  args: readonly string[],
  options: RuntimeCommandProbeOptions,
): Promise<RuntimeCommandProbeResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ exitCode: null, stdout: '', stderr: '', aborted: true, timedOut: true, errorCode: 'ABORT_ERR' });
      return;
    }

    const launchEnv = withCliRuntimeOnPath(binaryPath, options.env, { platform: process.platform });
    let launchBin = binaryPath;
    let launchArgs = [...args];
    if (process.platform === 'win32' && WINDOWS_SHIM_EXT_RE.test(binaryPath)) {
      try {
        const direct = resolveWindowsDirectLaunch(binaryPath, launchArgs, {
          platform: 'win32',
          env: launchEnv,
          allowPs1Fallback: true,
          strictBatchResolution: true,
        });
        launchBin = direct.bin;
        launchArgs = direct.args;
      } catch (err: unknown) {
        const msg =
          err instanceof WindowsLaunchError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
        resolve({
          exitCode: null,
          stdout: '',
          stderr: redactSecrets(msg),
          errorCode: 'WINDOWS_SHIM_UNRESOLVED',
        });
        return;
      }
    }

    const useDetachedGroup = process.platform !== 'win32';
    const maxOutputBytes = Math.max(1024, Math.floor(options.maxOutputBytes ?? DEFAULT_MAX_COMMAND_OUTPUT_BYTES));
    const stdoutCollector = createBoundedStreamCollector(maxOutputBytes);
    const stderrCollector = createBoundedStreamCollector(maxOutputBytes);
    const stdoutDecoder = options.onStdoutChunk ? new StringDecoder('utf8') : null;
    const stderrDecoder = options.onStderrChunk ? new StringDecoder('utf8') : null;

    const safeEmitChunk = (cb: ((chunk: string) => void) | undefined, text: string): void => {
      if (!cb || !text) return;
      try {
        cb(text);
      } catch {
        // Streaming callback errors must never disrupt subprocess cleanup or settlement.
      }
    };

    let settled = false;
    let aborted = false;
    let timedOut = false;
    let reapTriggered = false;
    let cancelReap: (() => void) | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let postResultReapTimer: ReturnType<typeof setTimeout> | null = null;
    let postResultReapTriggered = false;

    const cleanup = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (postResultReapTimer) {
        clearTimeout(postResultReapTimer);
        postResultReapTimer = null;
      }
      options.signal?.removeEventListener('abort', onAbort);
    };

    const finish = (result: RuntimeCommandProbeResult): void => {
      if (settled) return;
      settled = true;
      if (stdoutDecoder) safeEmitChunk(options.onStdoutChunk, stdoutDecoder.end());
      if (stderrDecoder) safeEmitChunk(options.onStderrChunk, stderrDecoder.end());
      cleanup();
      resolve(result);
    };

    const buildCloseResult = (code: number | null, sig: NodeJS.Signals | null): RuntimeCommandProbeResult => {
      const isAborted = Boolean(aborted || options.signal?.aborted);
      const isTimedOut = Boolean(timedOut || isAborted);
      const exitCode = typeof code === 'number' ? code : null;
      const outText = stdoutCollector.toString();
      const errText = stderrCollector.toString();
      const truncFlags = {
        ...(stdoutCollector.truncated ? { stdoutTruncated: true } : {}),
        ...(stderrCollector.truncated ? { stderrTruncated: true } : {}),
      };
      const reclaimed = postResultReapTriggered && exitCode === null && (sig === 'SIGTERM' || sig === 'SIGKILL');
      if (!isTimedOut && (exitCode === 0 || reclaimed)) {
        return { exitCode: 0, stdout: outText, stderr: errText, ...truncFlags };
      }
      return {
        exitCode,
        stdout: outText,
        stderr: errText,
        ...(isTimedOut ? { timedOut: true } : {}),
        ...(isAborted ? { aborted: true } : {}),
        ...(isAborted
          ? { errorCode: 'ABORT_ERR' }
          : isTimedOut
            ? { errorCode: 'ETIMEDOUT' }
            : sig
              ? { errorCode: sig }
              : {}),
        ...truncFlags,
      };
    };

    let child: ReturnType<typeof spawn>;
    const triggerReap = (reason: 'abort' | 'timeout' | 'result'): void => {
      if (reason === 'abort') aborted = true;
      if (reason !== 'result') timedOut = true;
      if (reapTriggered) return;
      reapTriggered = true;
      child?.stdin?.destroy();
      cancelReap = reapProcessTree(child?.pid, {
        detached: useDetachedGroup,
        graceMs: COMMAND_REAP_GRACE_MS,
      });
      if (!settleTimer) {
        settleTimer = setTimeout(() => {
          child?.stdout?.destroy();
          child?.stderr?.destroy();
          finish(buildCloseResult(child.exitCode, child.signalCode));
        }, COMMAND_REAP_GRACE_MS + COMMAND_REAP_SETTLE_GRACE_MS);
        settleTimer.unref?.();
      }
    };

    // Only a terminal result record can start the grace period. In particular,
    // an individual tool may also report SUCCESS while the model is running.
    const postResultReclaimMs = options.postResultReclaimMs;
    const resultDecoder = postResultReclaimMs === undefined ? null : createUtf8LineDecoder(line => {
      if (settled || reapTriggered) return;
      if (!line.includes('result') && !line.includes('turn.completed')) return;
      let frame: Record<string, unknown> | null;
      try { frame = asRecord(JSON.parse(line)); } catch { return; }
      if (!frame || frame.parent_tool_use_id) return;
      const isAgyOrClaudeResult = frame.event === 'result' || frame.type === 'result';
      const isCodexTurnCompleted = frame.type === 'turn.completed';
      if (!isAgyOrClaudeResult && !isCodexTurnCompleted) return;
      if (isAgyOrClaudeResult) {
        const result = asRecord(frame.result) ?? frame;
        if (result.is_error || frame.is_error) return;
        const status = String(result.status ?? result.subtype ?? '').trim();
        if (status && !/^(success|ok)$/i.test(status)) return;
        if (!status && frame.event === 'result') return;
      }
      if (postResultReapTimer) return;
      postResultReapTimer = setTimeout(() => {
        if (settled || reapTriggered || child.exitCode !== null || child.signalCode !== null) return;
        postResultReapTriggered = true;
        triggerReap('result');
      }, Math.max(50, postResultReclaimMs));
      postResultReapTimer.unref?.();
    }, { maxLineBytes: maxOutputBytes });

    const onAbort = (): void => {
      triggerReap('abort');
    };

    try {
      child = spawn(launchBin, launchArgs, {
        env: launchEnv,
        cwd: options.cwd,
        detached: useDetachedGroup,
        stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const errCode = (err as NodeJS.ErrnoException)?.code;
      finish({
        exitCode: null,
        stdout: '',
        stderr: redactSecrets(msg),
        errorCode: typeof errCode === 'string' ? errCode : 'SPAWN_ERROR',
      });
      return;
    }

    timeoutTimer = setTimeout(() => {
      triggerReap('timeout');
    }, Math.max(50, Math.floor(options.timeoutMs)));
    timeoutTimer.unref?.();

    options.signal?.addEventListener('abort', onAbort, { once: true });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.stdin, 'utf8');
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutCollector.push(chunk);
      resultDecoder?.push(chunk);
      if (stdoutDecoder) safeEmitChunk(options.onStdoutChunk, stdoutDecoder.write(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrCollector.push(chunk);
      if (stderrDecoder) safeEmitChunk(options.onStderrChunk, stderrDecoder.write(chunk));
    });

    child.once('error', (err: NodeJS.ErrnoException) => {
      cancelReap?.();
      cancelReap = null;
      const errText = stderrCollector.toString() || err.message || '';
      finish({
        exitCode: null,
        stdout: stdoutCollector.toString(),
        stderr: redactSecrets(errText),
        ...(timedOut ? { timedOut: true } : {}),
        ...(aborted ? { aborted: true } : {}),
        errorCode: typeof err.code === 'string' ? err.code : 'SPAWN_ERROR',
        ...(stdoutCollector.truncated ? { stdoutTruncated: true } : {}),
        ...(stderrCollector.truncated ? { stderrTruncated: true } : {}),
      });
    });

    child.once('exit', (code, sig) => {
      cancelReap?.();
      cancelReap = null;
      if (process.platform === 'win32' && !reapTriggered) {
        // Windows has no detached process groups. Always issue taskkill /T /F after
        // the leader exits so grandchildren that inherited no stdio are reaped too.
        reapExitedProcessGroup(child.pid, { graceMs: 300, platform: 'win32' });
      } else if (useDetachedGroup) {
        reapExitedProcessGroup(child.pid, { graceMs: 300 });
      }
      if (!settled && !settleTimer) {
        settleTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(buildCloseResult(code, sig));
        }, COMMAND_REAP_SETTLE_GRACE_MS);
        settleTimer.unref?.();
      }
    });

    child.once('close', (code, sig) => {
      finish(buildCloseResult(code, sig));
    });
  });
}

interface PreparedCliLaunch {
  readonly bin: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

/** Pair script CLIs with their sibling Node runtime and resolve Windows shims before probing. */
function prepareCliLaunch(
  binaryPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): PreparedCliLaunch {
  const pairedEnv = withCliRuntimeOnPath(binaryPath, env, { platform });
  if (platform !== 'win32' || !WINDOWS_SHIM_EXT_RE.test(binaryPath)) {
    return { bin: binaryPath, args: [...args], env: pairedEnv };
  }
  try {
    const direct = resolveWindowsDirectLaunch(binaryPath, args, {
      platform,
      env: pairedEnv,
      allowPs1Fallback: true,
      strictBatchResolution: true,
    });
    return { bin: direct.bin, args: direct.args, env: pairedEnv };
  } catch {
    // Keep the original command so defaultRuntimeCommandProbe can return its
    // structured WindowsLaunchError result. Custom probes can report the same
    // unresolved command without turning an inspection into an uncaught throw.
    return { bin: binaryPath, args: [...args], env: pairedEnv };
  }
}

function defaultPathExists(filePath: string): boolean {
  try {
    fs.statSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function buildDiscoveryContext(
  partial: Partial<DiscoveryContext> = {},
): DiscoveryContext {
  const platform = partial.platform ?? process.platform;
  const rawEnv = partial.env ?? process.env;
  const homeDir = resolveHomeDir({ homeDir: partial.homeDir, env: rawEnv, platform });
  const env = resolvePlatformScanEnv(rawEnv, homeDir, platform);
  return {
    env,
    platform,
    homeDir,
    timeoutMs: Math.max(50, partial.timeoutMs ?? DEFAULT_INSPECT_TIMEOUT_MS),
    signal: partial.signal,
    runCommand: partial.runCommand ?? defaultRuntimeCommandProbe,
    fetchFn: partial.fetchFn ?? (globalThis.fetch as unknown as FetchLike),
    pathExists: partial.pathExists ?? defaultPathExists,
    now: partial.now ?? (() => Date.now()),
  };
}

function parseVersionString(stdout: string, stderr: string): string | undefined {
  const combined = `${stdout}\n${stderr}`.trim();
  if (!combined) return undefined;
  const match = VERSION_EXTRACT_RE.exec(combined);
  if (match?.[1]) return match[1];
  const firstLine = combined.split(/\r?\n/)[0]?.trim();
  return firstLine ? redactSecrets(firstLine).slice(0, 64) : undefined;
}

const CODEX_SANDBOX = {
  read_only: 'read-only',
  workspace_write: 'workspace-write',
  full_access: 'danger-full-access',
} as const;

function resolveDeliverablesDirForSandbox(deliverablesDir: string, platform: NodeJS.Platform): string {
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

interface ParsedCliExecuteOutput extends TurnResultMetrics {
  readonly text: string;
  readonly sessionId?: string;
  readonly isError?: boolean;
  readonly errorMessage?: string;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function extractNonEmptyString(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function extractContentBlockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    const rec = asRecord(block);
    if (!rec) continue;
    const type = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
    if (type && type !== 'text' && type !== 'output_text' && type !== 'message') continue;
    if (typeof rec.text === 'string') parts.push(rec.text);
  }
  return parts.join('');
}

function parseJsonObjectsFromStdout(stdout: string): Record<string, unknown>[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{')) {
    try {
      const single = JSON.parse(trimmed) as unknown;
      const rec = asRecord(single);
      if (rec) return [rec];
    } catch { /* fall through to NDJSON line parsing */ }
  }
  const objs: Record<string, unknown>[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      const rec = asRecord(parsed);
      if (rec) objs.push(rec);
    } catch { /* ignore non-JSON log lines */ }
  }
  return objs;
}

function positiveTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function explicitContext(u: Record<string, unknown> | null | undefined): number | undefined {
  return positiveTokens(u?.context_tokens) ?? positiveTokens(u?.contextTokens);
}

function cliUsage(u: Record<string, unknown> | null, costUsd?: unknown) {
  const details = asRecord(u?.prompt_tokens_details ?? u?.input_tokens_details);
  const cached = u?.cached_input_tokens ?? u?.cachedInputTokens ?? details?.cached_tokens;
  return readTurnUsage({
    inputTokens: u?.input_tokens ?? u?.inputTokens ?? u?.prompt_tokens ?? u?.prompt_token_count,
    outputTokens: u?.output_tokens ?? u?.outputTokens ?? u?.completion_tokens ?? u?.candidates_token_count,
    cacheReadTokens: cached ?? u?.cache_read_input_tokens ?? u?.cacheReadTokens ?? u?.cache_read_tokens,
    cacheWriteTokens: u?.cache_creation_input_tokens ?? u?.cacheWriteTokens ?? u?.cache_write_tokens,
    inputTokensIncludesCache: cached !== undefined,
    costUsd: costUsd ?? u?.total_cost_usd ?? u?.cost_usd ?? u?.costUsd,
    contextTokens: explicitContext(u),
  });
}

// Only a single model call has a prompt count comparable to the current window.
// Claude/AGY cache counters are additive unless the provider reports a subset.
function stepContext(usage: TurnUsage | undefined): number | undefined {
  if (!usage || usage.contextTokens) return usage?.contextTokens;
  const cached = usage.cacheReadTokens ?? 0;
  const prompt = usage.inputTokensIncludesCache ? Math.max(usage.inputTokens, cached) : usage.inputTokens + cached;
  return positiveTokens(prompt + (usage.cacheWriteTokens ?? 0));
}

function lastStepContext(objs: Record<string, unknown>[]): number | undefined {
  for (let i = objs.length - 1; i >= 0; i--) {
    const obj = objs[i]!;
    if (obj.parent_tool_use_id) continue;
    const step = obj.type === 'assistant' ? asRecord(obj.message) : asRecord(obj.step_update);
    const u = asRecord(step?.usage);
    if (!u || u.usageKind === 'cumulative_session' || u.usageKind === 'turn_total') continue;
    const context = explicitContext(step) ?? stepContext(cliUsage(u));
    if (context) return context;
  }
}

function resultMetrics(objs: Record<string, unknown>[]) {
  const last = objs.findLast(o => o.type === 'result' || o.type === 'turn.completed' || o.event === 'result'
    || (o.type === 'turn.failed' && (o.usage || o.stats || o.total_cost_usd !== undefined || o.cost_usd !== undefined)));
  const result = asRecord(last?.result) ?? last;
  const u = asRecord(result?.usage ?? result?.stats);
  const usage = cliUsage(u, result?.total_cost_usd ?? last?.total_cost_usd ?? result?.cost_usd);
  if (usage) {
    const context = usage.contextTokens ?? explicitContext(result) ?? lastStepContext(objs)
      ?? (result?.num_turns === 1 ? stepContext(usage) : undefined);
    if (context) usage.contextTokens = context;
  }
  const models = Object.keys(asRecord(result?.modelUsage) ?? {});
  const model = extractNonEmptyString(result ?? null, ['model']) ??
    (models.length === 1 ? models[0] : extractNonEmptyString(objs.findLast(o => typeof o.model === 'string') ?? null, ['model']));
  return { usage, model };
}

// A killed CLI may never flush its terminal usage. Count complete step
// records only, replacing repeated updates of the same assistant message.
function interruptedStepUsage(stdout: string): TurnUsage | undefined {
  const objs = parseJsonObjectsFromStdout(stdout);
  const counters = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd'] as const;
  const steps = new Map<string | number, TurnUsage>();
  for (const obj of objs) {
    const step = obj.type === 'assistant' ? asRecord(obj.message) : asRecord(obj.step_update);
    if (!step || step.model === '<synthetic>') continue;
    const u = asRecord(step.usage);
    if (!u || u.usageKind === 'cumulative_session' || u.usageKind === 'turn_total') continue;
    const usage = cliUsage(u, step.cost_usd);
    if (!usage) continue;
    const id = step.id ?? step.step_index;
    const key = id == null ? steps.size : JSON.stringify([obj.parent_tool_use_id, id]);
    const prev = steps.get(key);
    if (prev) {
      for (const k of counters) {
        if (prev[k] !== undefined) usage[k] = Math.max(prev[k], usage[k] ?? 0);
      }
    }
    steps.set(key, usage);
  }
  if (!steps.size) return;
  const total: TurnUsage = { inputTokens: 0, outputTokens: 0, contextTokens: lastStepContext(objs) };
  for (const usage of steps.values()) {
    for (const k of counters) {
      if (usage[k] !== undefined) total[k] = (total[k] ?? 0) + usage[k];
    }
    if (usage.inputTokensIncludesCache) total.inputTokensIncludesCache = true;
  }
  return readTurnUsage(total);
}

// Some CLIs fail before JSON mode starts. Accept only standalone diagnostics
// here, never arbitrary stdout (including truncated JSONL and tool transcripts).
function plainCliDiagnostic(stdout: string): string | undefined {
  const line = stdout.trim();
  if (/[\r\n]/.test(line)) return;
  if (/^(?:(?:fatal )?error:|not logged in\b|(?:login|sign in) required\b|please sign in\b|authentication failed\b|unauthorized\b|(?:invalid|missing) api key\b|401 Unauthorized\b|auth_required\b)/i.test(line)) {
    return line;
  }
}

function cliErrorMessage(obj: Record<string, unknown>): string | undefined {
  return extractNonEmptyString(asRecord(obj.error), ['message', 'detail'])
    ?? extractNonEmptyString(obj, ['error', 'message']);
}

function parseGeminiExecuteOutput(stdout: string): ParsedCliExecuteOutput {
  const obj = parseJsonObjectsFromStdout(stdout).at(-1);
  if (!obj) return { text: stdout.trim() };
  const stats = asRecord(obj.stats);
  const models = asRecord(stats?.models) ?? {};
  const names = Object.keys(models).sort();
  const modelUsage: { model: string; usage: TurnUsage }[] = [];
  const singleModel = names.length === 1 ? asRecord(models[names[0]!]) : null;
  let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0;
  for (const model of names) {
    const tokens = asRecord(asRecord(models[model])?.tokens);
    const usage = readTurnUsage({
      inputTokens: tokens?.prompt, outputTokens: tokens?.candidates,
      cacheReadTokens: tokens?.cached, inputTokensIncludesCache: true,
    });
    if (!usage) continue;
    modelUsage.push({ model, usage });
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    cacheReadTokens += usage.cacheReadTokens ?? 0;
  }
  const contextTokens = explicitContext(stats) ?? explicitContext(asRecord(singleModel?.tokens))
    ?? (asRecord(singleModel?.api)?.totalRequests === 1 ? positiveTokens(inputTokens) : undefined);
  const isError = obj.error || obj.type === 'error' || obj.is_error === true;
  return {
    ...(isError ? { text: '', isError: true, errorMessage: cliErrorMessage(obj) }
      : { text: typeof obj.response === 'string' ? obj.response : stats ? '' : stdout.trim() }),
    model: names.length === 1 ? names[0] : modelUsage.length === 1 ? modelUsage[0]!.model : undefined,
    ...(modelUsage.length > 1 ? { modelUsage } : {}),
    usage: modelUsage.length ? readTurnUsage({
      inputTokens, outputTokens, cacheReadTokens, contextTokens, inputTokensIncludesCache: true,
    }) : undefined,
  };
}

function parseClaudeExecuteOutput(stdout: string): ParsedCliExecuteOutput {
  const objs = parseJsonObjectsFromStdout(stdout);
  if (objs.length === 0) return { text: stdout.trim() };
  let sessionId: string | undefined;
  let resultText: string | undefined;
  let isError = false;
  let errorMessage: string | undefined;
  const assistantParts: string[] = [];
  const deltaParts: string[] = [];
  for (const obj of objs) {
    const sid = extractNonEmptyString(obj, ['session_id', 'sessionId']);
    if (sid) sessionId = sid;
    const kind = typeof obj.type === 'string' ? obj.type : '';
    if (kind === 'result') {
      if (obj.is_error === true) {
        isError = true;
        errorMessage = extractNonEmptyString(obj, ['result', 'error', 'message']);
      } else if (typeof obj.result === 'string' && obj.result.trim()) {
        resultText = obj.result;
      }
    } else if (kind === 'assistant') {
      const msg = asRecord(obj.message);
      const t = extractContentBlockText(msg?.content);
      if (t) assistantParts.push(t);
    } else if (kind === 'content_block_delta') {
      const delta = asRecord(obj.delta);
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        deltaParts.push(delta.text);
      }
    }
  }
  const text = (resultText ?? (assistantParts.join('') || deltaParts.join(''))).trim();
  return {
    text,
    ...resultMetrics(objs),
    ...(sessionId ? { sessionId } : {}),
    ...(isError ? { isError: true, ...(errorMessage ? { errorMessage } : {}) } : {}),
  };
}

// `codex exec --json` can expose only turn totals. Match the local OAR
// reading (last.totalTokens) using just this thread's latest token_count.
// The UUIDv7 creation date locates resumed threads without scanning history.
async function codexLastContext(
  ctx: DiscoveryContext, threadId: string, startedAt: number, finishedAt: number,
): Promise<number | undefined> {
  if (!/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[\da-f]{4}-[\da-f]{12}$/i.test(threadId)) return;
  const created = new Date(Number.parseInt(threadId.slice(0, 13).replace('-', ''), 16));
  const home = getEnvVar(ctx.env, 'CODEX_HOME', ctx.platform) || path.join(ctx.homeDir, '.codex');
  if (!path.isAbsolute(home)) return;
  const dir = path.join(home, 'sessions', String(created.getFullYear()),
    String(created.getMonth() + 1).padStart(2, '0'), String(created.getDate()).padStart(2, '0'));
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const file = entries.find(e => e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith(`-${threadId}.jsonl`));
    if (!file) return;
    const handle = await fs.promises.open(path.join(dir, file.name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const { size } = await handle.stat();
      const tail = Buffer.alloc(Math.min(size, 256 * 1024));
      const { bytesRead } = await handle.read(tail, 0, tail.length, size - tail.length);
      const lines = tail.toString('utf8', 0, bytesRead).split('\n');
      if (size > tail.length) lines.shift();
      for (const line of lines.reverse()) {
        if (!line.includes('"token_count"')) continue;
        const event = asRecord(JSON.parse(line));
        const payload = asRecord(event?.payload);
        if (event?.type !== 'event_msg' || payload?.type !== 'token_count') continue;
        const timestamp = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
        if (!Number.isFinite(timestamp) || timestamp > finishedAt) continue;
        if (timestamp < startedAt) return;
        if (!payload.info) continue; // Rate-limit-only update.
        const last = asRecord(asRecord(payload.info)?.last_token_usage);
        return positiveTokens(last?.total_tokens);
      }
    } finally {
      await handle.close();
    }
  } catch { /* Missing or incomplete telemetry must not fail a completed turn. */ }
}

function parseCodexExecuteOutput(stdout: string): ParsedCliExecuteOutput {
  const objs = parseJsonObjectsFromStdout(stdout);
  if (objs.length === 0) return { text: stdout.trim() };
  let sessionId: string | undefined;
  let isError = false;
  let errorMessage: string | undefined;
  const completedMessages: string[] = [];
  const deltaMessages: string[] = [];
  for (const obj of objs) {
    const tid = extractNonEmptyString(obj, ['thread_id', 'threadId', 'session_id', 'sessionId']);
    if (tid) sessionId = tid;
    const kind = typeof obj.type === 'string' ? obj.type : '';
    if (kind === 'item.completed' || kind === 'item.updated') {
      const item = asRecord(obj.item);
      if (!item) continue;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'agent_message' || itemType === 'message') {
        const role = typeof item.role === 'string' ? item.role.toLowerCase() : '';
        if (role === 'user' || role === 'system') continue;
        if (kind === 'item.completed') {
          const t = typeof item.text === 'string' ? item.text : extractContentBlockText(item.content);
          if (t.trim()) completedMessages.push(t);
        } else if (typeof item.delta === 'string' && item.delta) {
          deltaMessages.push(item.delta);
        }
      }
    } else if (kind === 'error' || kind === 'turn.failed') {
      isError = true;
      errorMessage = cliErrorMessage(obj) ?? errorMessage;
    }
  }
  const text = (completedMessages.join('\n').trim() || deltaMessages.join('').trim());
  return {
    text,
    ...resultMetrics(objs),
    ...(sessionId ? { sessionId } : {}),
    ...(isError ? { isError: true, ...(errorMessage ? { errorMessage } : {}) } : {}),
  };
}

function parseAgyExecuteOutput(stdout: string): ParsedCliExecuteOutput {
  const objs = parseJsonObjectsFromStdout(stdout);
  if (objs.length === 0) return { text: stdout.trim() };
  const sidKeys = ['session_id', 'sessionId', 'conversation_id', 'conversationId'] as const;
  let sessionId: string | undefined;
  let resultText: string | undefined;
  let isError = false;
  let errorMessage: string | undefined;
  const deltaParts: string[] = [];
  const assistantParts: string[] = [];
  for (const obj of objs) {
    const initObj = asRecord(obj.init);
    const stepObj = asRecord(obj.step_update);
    const resObj = asRecord(obj.result);
    const sid =
      extractNonEmptyString(obj, sidKeys) ??
      extractNonEmptyString(initObj, sidKeys) ??
      extractNonEmptyString(stepObj, sidKeys) ??
      extractNonEmptyString(resObj, sidKeys);
    if (sid) sessionId = sid;

    const evKind = typeof obj.event === 'string' ? obj.event : '';
    const kind = typeof obj.type === 'string' ? obj.type : '';
    if (evKind === 'error' || kind === 'error') {
      isError = true;
      errorMessage = cliErrorMessage(obj) ?? errorMessage;
    } else if (evKind === 'result' && resObj) {
      const status = typeof resObj.status === 'string' ? resObj.status.toLowerCase() : '';
      if (resObj.is_error === true || status === 'error' || status === 'failed') {
        isError = true;
        errorMessage = cliErrorMessage(resObj) ?? errorMessage ?? extractNonEmptyString(resObj, ['response']);
      } else {
        const t = extractNonEmptyString(resObj, ['response', 'text', 'final_text']);
        if (t) resultText = t;
      }
    } else if (kind === 'result') {
      if (obj.is_error === true) {
        isError = true;
        errorMessage = cliErrorMessage(obj) ?? extractNonEmptyString(obj, ['result']);
      } else {
        const t = extractNonEmptyString(obj, ['result', 'response', 'text']);
        if (t) resultText = t;
      }
    } else if (evKind === 'step_update' && stepObj) {
      if (stepObj.step_type === 'agent_response' && typeof stepObj.text_delta === 'string' && stepObj.text_delta) {
        deltaParts.push(stepObj.text_delta);
      }
    } else if (kind === 'final_text' && typeof obj.text === 'string' && obj.text.trim()) {
      resultText = obj.text;
    } else if (kind === 'text_delta' && typeof obj.text === 'string' && obj.text) {
      deltaParts.push(obj.text);
    } else if (kind === 'content_block_delta') {
      const delta = asRecord(obj.delta);
      if (typeof delta?.text === 'string' && delta.text) deltaParts.push(delta.text);
    } else if (kind === 'assistant') {
      const msg = asRecord(obj.message);
      const t = extractContentBlockText(msg?.content);
      if (t) assistantParts.push(t);
    }
  }
  const text = (resultText ?? (deltaParts.join('') || assistantParts.join(''))).trim();
  return {
    text,
    ...resultMetrics(objs),
    ...(sessionId ? { sessionId } : {}),
    ...(isError ? { isError: true, ...(errorMessage ? { errorMessage } : {}) } : {}),
  };
}

interface CliStreamProgressExtractor {
  push(stream: 'stdout' | 'stderr', chunk: string): void;
  flush(): void;
}

const TRACE_EVENT_MAX_TEXT_BYTES = 4_096;
const TRACE_EVENT_MAX_DETAIL_BYTES = 2_048;
const TRACE_EVENT_MAX_PENDING_EVENTS = 64;

function truncateUtf8Head(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function sanitizeTraceText(raw: string, maxBytes: number): string {
  return truncateUtf8Head(redactSecrets(raw), maxBytes);
}

function extractToolInputDetailAndCwd(
  rawInput: unknown,
): { detail?: string; cwd?: string } {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    return trimmed ? { detail: sanitizeTraceText(trimmed, TRACE_EVENT_MAX_DETAIL_BYTES) } : {};
  }
  const obj = asRecord(rawInput);
  if (!obj) return {};
  const cwd = extractNonEmptyString(obj, ['cwd', 'workdir', 'Cwd', 'working_directory']);
  const primary =
    extractNonEmptyString(obj, [
      'CommandLine', 'command', 'commandLine', 'command_line', 'cmd',
      'file_path', 'filePath', 'path', 'Path', 'TargetFile', 'target_file',
      'pattern', 'query', 'url',
    ]);
  let detail = primary;
  if (!detail) {
    try {
      const serialized = JSON.stringify(obj);
      if (serialized && serialized !== '{}') detail = serialized;
    } catch { /* ignore */ }
  }
  return {
    ...(detail ? { detail: sanitizeTraceText(detail, TRACE_EVENT_MAX_DETAIL_BYTES) } : {}),
    ...(cwd && !cwd.includes('\0') ? { cwd: cwd.slice(0, 1_024) } : {}),
  };
}

function extractToolOutputText(rawOutput: unknown): string {
  if (typeof rawOutput === 'string') return rawOutput;
  if (Array.isArray(rawOutput)) {
    const parts: string[] = [];
    for (const entry of rawOutput) {
      if (typeof entry === 'string') {
        if (entry) parts.push(entry);
        continue;
      }
      const rec = asRecord(entry);
      if (!rec) continue;
      if (typeof rec.text === 'string' && rec.text) parts.push(rec.text);
      else if (typeof rec.content === 'string' && rec.content) parts.push(rec.content);
      else if (typeof rec.stdout === 'string' && rec.stdout) parts.push(rec.stdout);
    }
    return parts.join('\n');
  }
  const obj = asRecord(rawOutput);
  if (!obj) return '';
  const direct = extractNonEmptyString(obj, ['aggregated_output', 'output', 'stdout', 'text', 'content', 'result', 'summary', 'message', 'error']);
  if (direct) return direct;
  try {
    const serialized = JSON.stringify(obj);
    return serialized && serialized !== '{}' ? serialized : '';
  } catch {
    return '';
  }
}

function extractToolExitCode(obj: Record<string, unknown> | null | undefined): number | undefined {
  if (!obj) return undefined;
  const raw = obj.exit_code ?? obj.exitCode ?? obj.code;
  return typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : undefined;
}

interface ExtractedCliLine {
  readonly assistantText?: string;
  readonly events: RemoteTraceEvent[];
  readonly telemetry?: TurnTelemetry;
}

function extractLineStepTelemetry(obj: Record<string, unknown>): TurnTelemetry | undefined {
  if (obj.parent_tool_use_id) return undefined;
  const step =
    obj.type === 'assistant'
      ? asRecord(obj.message)
      : obj.event === 'step_update'
        ? asRecord(obj.step_update)
        : obj.type === 'turn.completed' || obj.type === 'result' || obj.event === 'result'
          ? (asRecord(obj.result) ?? obj)
          : obj;
  const rawUsage = asRecord(step?.usage ?? step?.stats ?? obj.usage);
  if (!rawUsage || rawUsage.usageKind === 'cumulative_session' || rawUsage.usageKind === 'turn_total') return undefined;
  const usage = cliUsage(rawUsage);
  if (!usage) return undefined;
  const ctx = explicitContext(step) ?? explicitContext(obj) ?? stepContext(usage);
  if (!ctx) return undefined;
  const contextWindowTokens =
    positiveTokens(step?.contextWindowTokens) ??
    positiveTokens(step?.context_window_tokens) ??
    positiveTokens(rawUsage.contextWindowTokens) ??
    positiveTokens(rawUsage.context_window_tokens) ??
    positiveTokens(obj.contextWindowTokens) ??
    positiveTokens(obj.context_window_tokens);
  return {
    usage: { ...usage, contextTokens: ctx },
    ...(contextWindowTokens ? { contextWindowTokens } : {}),
  };
}

function createCliStreamProgressExtractor(
  driverId: CliDriverSpec['id'],
  now: () => number,
  onExtracted: (extracted: ExtractedCliLine) => void,
): CliStreamProgressExtractor {
  let stdoutLineBuf = '';
  let stderrLineBuf = '';
  const toolNameByCallId = new Map<string, string>();
  const startedCallIds = new Set<string>();
  const endedCallIds = new Set<string>();
  let streamedClaudeDeltaText = false;

  const rememberTool = (callId: string | undefined, toolName: string): void => {
    if (!callId) return;
    if (toolNameByCallId.size >= 512) {
      const oldest = toolNameByCallId.keys().next().value;
      if (oldest !== undefined) toolNameByCallId.delete(oldest);
    }
    toolNameByCallId.set(callId, toolName);
  };

  const makeToolStart = (
    ts: number,
    toolName: string,
    callId: string | undefined,
    rawInput: unknown,
    explicitCwd?: string,
  ): RemoteTraceEvent | null => {
    const cleanName = toolName.trim().slice(0, 128) || 'tool';
    const cleanCallId = callId?.trim().slice(0, 256) || undefined;
    if (cleanCallId) {
      if (startedCallIds.has(cleanCallId)) return null;
      if (startedCallIds.size >= 512) {
        const oldest = startedCallIds.values().next().value;
        if (oldest !== undefined) startedCallIds.delete(oldest);
      }
      startedCallIds.add(cleanCallId);
      rememberTool(cleanCallId, cleanName);
    }
    const parsedInput = extractToolInputDetailAndCwd(rawInput);
    const cwd = (explicitCwd?.trim() && !explicitCwd.includes('\0') ? explicitCwd.trim().slice(0, 1_024) : undefined) ?? parsedInput.cwd;
    return {
      kind: 'tool_start',
      ts,
      toolName: cleanName,
      ...(cleanCallId ? { callId: cleanCallId } : {}),
      ...(parsedInput.detail ? { detail: parsedInput.detail } : {}),
      ...(cwd ? { cwd } : {}),
    };
  };

  const makeToolEnd = (
    ts: number,
    toolName: string | undefined,
    callId: string | undefined,
    rawOutput: unknown,
    opts?: { detail?: string; cwd?: string; exitCode?: number; isError?: boolean },
  ): RemoteTraceEvent | null => {
    const cleanCallId = callId?.trim().slice(0, 256) || undefined;
    if (cleanCallId) {
      if (endedCallIds.has(cleanCallId)) return null;
      if (endedCallIds.size >= 512) {
        const oldest = endedCallIds.values().next().value;
        if (oldest !== undefined) endedCallIds.delete(oldest);
      }
      endedCallIds.add(cleanCallId);
    }
    const resolvedName = (toolName?.trim() || (cleanCallId ? toolNameByCallId.get(cleanCallId) : undefined) || 'tool').slice(0, 128);
    const outText = extractToolOutputText(rawOutput);
    const cleanText = outText ? sanitizeTraceText(outText, TRACE_EVENT_MAX_TEXT_BYTES) : undefined;
    const cleanDetail = opts?.detail ? sanitizeTraceText(opts.detail, TRACE_EVENT_MAX_DETAIL_BYTES) : undefined;
    const cleanCwd = opts?.cwd?.trim() && !opts.cwd.includes('\0') ? opts.cwd.trim().slice(0, 1_024) : undefined;
    const exitCode = opts?.exitCode;
    const isError = opts?.isError ?? (exitCode !== undefined ? exitCode !== 0 : undefined);
    return {
      kind: 'tool_end',
      ts,
      toolName: resolvedName,
      ...(cleanCallId ? { callId: cleanCallId } : {}),
      ...(cleanDetail ? { detail: cleanDetail } : {}),
      ...(cleanCwd ? { cwd: cleanCwd } : {}),
      ...(cleanText ? { text: cleanText } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(isError !== undefined ? { isError } : {}),
    };
  };

  const extractLine = (stream: 'stdout' | 'stderr', rawLine: string): ExtractedCliLine | null => {
    const line = rawLine.trim();
    if (!line) return null;
    if (isStaleRemoteSessionError(line)) return null;
    const ts = now();

    if (stream === 'stdout' && line.startsWith('{')) {
      try {
        const parsed = JSON.parse(line) as unknown;
        const obj = asRecord(parsed);
        if (obj) {
          const kind = typeof obj.type === 'string' ? obj.type : '';
          const evKind = typeof obj.event === 'string' ? obj.event : '';
          const events: RemoteTraceEvent[] = [];
          const textParts: string[] = [];
          const telemetry = extractLineStepTelemetry(obj);

          const pushAssistantText = (rawText: string, appendNewline = false): void => {
            if (!rawText) return;
            const clean = redactSecrets(rawText);
            if (!clean) return;
            const out = appendNewline ? `${clean}\n` : clean;
            textParts.push(out);
            events.push({ kind: 'token', ts, text: truncateUtf8Head(out, TRACE_EVENT_MAX_TEXT_BYTES) });
          };
          const pushThinking = (rawThinking: string): void => {
            if (!rawThinking || !rawThinking.trim()) return;
            events.push({ kind: 'thinking', ts, text: sanitizeTraceText(rawThinking, TRACE_EVENT_MAX_TEXT_BYTES) });
          };
          const extractContentBlocks = (content: unknown, allowText: boolean): void => {
            if (typeof content === 'string') {
              if (allowText && content.trim()) pushAssistantText(content, true);
              return;
            }
            if (!Array.isArray(content)) return;
            for (const block of content) {
              const b = asRecord(block);
              if (!b) continue;
              const bType = typeof b.type === 'string' ? b.type : '';
              if (bType === 'thinking' || bType === 'reasoning') {
                const t = typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : '';
                if (t) pushThinking(t);
              } else if (bType === 'text' && typeof b.text === 'string' && b.text) {
                if (allowText) pushAssistantText(b.text, true);
              } else if (bType === 'tool_use') {
                const name = extractNonEmptyString(b, ['name', 'toolName', 'tool_name']) ?? 'tool';
                const cid = extractNonEmptyString(b, ['id', 'call_id', 'callId']);
                const ev = makeToolStart(ts, name, cid, b.input ?? b.args ?? b.arguments);
                if (ev) events.push(ev);
              } else if (bType === 'tool_result') {
                const cid = extractNonEmptyString(b, ['tool_use_id', 'call_id', 'callId', 'id']);
                const name = extractNonEmptyString(b, ['name', 'toolName', 'tool_name']);
                const exitCode = extractToolExitCode(b) ?? extractToolExitCode(asRecord(b.content));
                const isErr = b.is_error === true || b.isError === true;
                const ev = makeToolEnd(ts, name, cid, b.content ?? b.output ?? b.result, { exitCode, isError: isErr });
                if (ev) events.push(ev);
              }
            }
          };

          if (driverId === 'claude') {
            if (kind === 'content_block_start') {
              const cb = asRecord(obj.content_block);
              if (cb?.type === 'tool_use') {
                const name = extractNonEmptyString(cb, ['name', 'toolName']) ?? 'tool';
                const cid = extractNonEmptyString(cb, ['id', 'call_id', 'callId']);
                const ev = makeToolStart(ts, name, cid, cb.input);
                if (ev) events.push(ev);
              } else if (cb?.type === 'thinking' || cb?.type === 'reasoning') {
                const t = typeof cb.thinking === 'string' ? cb.thinking : typeof cb.text === 'string' ? cb.text : '';
                if (t) pushThinking(t);
              } else if (cb?.type === 'text' && typeof cb.text === 'string' && cb.text) {
                streamedClaudeDeltaText = true;
                pushAssistantText(cb.text);
              }
            } else if (kind === 'content_block_delta') {
              const delta = asRecord(obj.delta);
              if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
                streamedClaudeDeltaText = true;
                pushAssistantText(delta.text);
              } else if (delta?.type === 'thinking_delta') {
                const t = typeof delta.thinking === 'string' ? delta.thinking : typeof delta.text === 'string' ? delta.text : '';
                if (t) pushThinking(t);
              }
            } else if (kind === 'assistant') {
              extractContentBlocks(asRecord(obj.message)?.content, !streamedClaudeDeltaText);
            } else if (kind === 'user') {
              extractContentBlocks(asRecord(obj.message)?.content, false);
            } else if (kind === 'tool_use') {
              const name = extractNonEmptyString(obj, ['name', 'toolName', 'tool_name']) ?? 'tool';
              const cid = extractNonEmptyString(obj, ['id', 'call_id', 'callId']);
              const ev = makeToolStart(ts, name, cid, obj.input ?? obj.args);
              if (ev) events.push(ev);
            } else if (kind === 'tool_result') {
              const cid = extractNonEmptyString(obj, ['tool_use_id', 'call_id', 'callId', 'id']);
              const name = extractNonEmptyString(obj, ['name', 'toolName', 'tool_name']);
              const exitCode = extractToolExitCode(obj);
              const ev = makeToolEnd(ts, name, cid, obj.content ?? obj.output ?? obj.result, {
                exitCode,
                isError: obj.is_error === true || obj.isError === true,
              });
              if (ev) events.push(ev);
            } else if (kind === 'thinking') {
              const t = typeof obj.thinking === 'string' ? obj.thinking : typeof obj.text === 'string' ? obj.text : '';
              if (t) pushThinking(t);
            } else if (kind === 'result' && obj.is_error !== true && typeof obj.result === 'string' && obj.result.trim()) {
              if (!streamedClaudeDeltaText) pushAssistantText(obj.result, true);
            }
            const assistantText = textParts.join('');
            return assistantText || events.length > 0 || telemetry
              ? { ...(assistantText ? { assistantText } : {}), events, ...(telemetry ? { telemetry } : {}) }
              : null;
          }

          if (driverId === 'codex') {
            if (kind === 'item.started' || kind === 'item.updated' || kind === 'item.completed') {
              const item = asRecord(obj.item);
              if (!item) return null;
              const itemType = typeof item.type === 'string' ? item.type : '';
              const callId = extractNonEmptyString(item, ['id', 'call_id', 'callId']);
              if (itemType === 'agent_message' || itemType === 'message') {
                const role = typeof item.role === 'string' ? item.role.toLowerCase() : '';
                if (role === 'user' || role === 'system') return null;
                if (kind === 'item.updated' && typeof item.delta === 'string' && item.delta) {
                  pushAssistantText(item.delta);
                } else if (kind === 'item.completed') {
                  const t = typeof item.text === 'string' ? item.text : extractContentBlockText(item.content);
                  if (t.trim()) pushAssistantText(t, true);
                }
              } else if (itemType === 'command_execution') {
                const cmd = typeof item.command === 'string' ? item.command.trim() : '';
                const cwd = extractNonEmptyString(item, ['cwd', 'workdir']);
                if (kind === 'item.started') {
                  const ev = makeToolStart(ts, 'command_execution', callId, cmd ? { command: cmd, ...(cwd ? { cwd } : {}) } : undefined, cwd);
                  if (ev) events.push(ev);
                } else if (kind === 'item.updated') {
                  const outChunk = extractNonEmptyString(item, ['delta', 'stdout', 'output', 'aggregated_output']);
                  if (outChunk) {
                    events.push({
                      kind: 'tool_stdout',
                      ts,
                      toolName: 'command_execution',
                      ...(callId ? { callId } : {}),
                      text: sanitizeTraceText(outChunk, TRACE_EVENT_MAX_TEXT_BYTES),
                    });
                  }
                } else if (kind === 'item.completed') {
                  const exitCode = extractToolExitCode(item);
                  const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
                  const isError = status === 'failed' || status === 'error' || (exitCode !== undefined && exitCode !== 0);
                  const ev = makeToolEnd(
                    ts,
                    'command_execution',
                    callId,
                    item.aggregated_output ?? item.output ?? item.stdout,
                    { ...(cmd ? { detail: cmd } : {}), ...(cwd ? { cwd } : {}), exitCode, isError },
                  );
                  if (ev) events.push(ev);
                }
              } else if (itemType === 'reasoning') {
                const t = typeof item.delta === 'string' && item.delta ? item.delta : typeof item.text === 'string' ? item.text : '';
                if (t.trim()) pushThinking(t);
              } else if (itemType === 'file_change' || itemType === 'mcp_tool_call' || itemType === 'tool_call' || itemType === 'web_search') {
                const toolName = extractNonEmptyString(item, ['tool_name', 'toolName', 'name']) ?? itemType;
                if (kind === 'item.started') {
                  const ev = makeToolStart(ts, toolName, callId, item.arguments ?? item.input ?? item.changes ?? item.path ?? item.query);
                  if (ev) events.push(ev);
                } else if (kind === 'item.completed') {
                  const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
                  const isError = status === 'failed' || status === 'error' || item.is_error === true;
                  const ev = makeToolEnd(ts, toolName, callId, item.result ?? item.output ?? item.changes, {
                    exitCode: extractToolExitCode(item),
                    isError,
                  });
                  if (ev) events.push(ev);
                }
              }
            }
            const assistantText = textParts.join('');
            return assistantText || events.length > 0 || telemetry
              ? { ...(assistantText ? { assistantText } : {}), events, ...(telemetry ? { telemetry } : {}) }
              : null;
          }

          if (driverId === 'agy') {
            const stepObj = asRecord(obj.step_update);
            const resObj = asRecord(obj.result);
            if (evKind === 'step_update' && stepObj) {
              const st = typeof stepObj.step_type === 'string' ? stepObj.step_type : '';
              const rawState = typeof stepObj.state === 'string' ? stepObj.state : typeof stepObj.status === 'string' ? stepObj.status : '';
              const state = rawState.toUpperCase();
              if (st === 'agent_response' && typeof stepObj.text_delta === 'string' && stepObj.text_delta) {
                pushAssistantText(stepObj.text_delta);
              } else if (st === 'thinking' || st === 'thought' || st === 'reasoning') {
                const t = extractNonEmptyString(stepObj, ['text_delta', 'thinking', 'text']);
                if (t) pushThinking(t);
              } else {
                const info = asRecord(stepObj.tool_info);
                const toolName =
                  extractNonEmptyString(stepObj, ['tool_name', 'toolName']) ??
                  extractNonEmptyString(info, ['name', 'tool_name', 'toolName']) ??
                  (st === 'tool' || st === 'tool_call' || st === 'tool_use' || st === 'tool_result' ? 'tool' : undefined);
                if (toolName) {
                  const cid =
                    extractNonEmptyString(stepObj, ['call_id', 'callId', 'tool_use_id', 'step_id', 'id']) ??
                    (typeof stepObj.step_index === 'number' ? `step:${stepObj.step_index}` : undefined);
                  const rawInput = info?.parameters ?? stepObj.input ?? stepObj.args ?? stepObj.arguments ?? stepObj;
                  const failed = state === 'ERROR' || state === 'FAILED' || stepObj.is_error === true || info?.is_error === true;
                  if (st === 'tool_result' || state === 'DONE' || state === 'COMPLETED' || failed) {
                    const ev = makeToolEnd(
                      ts,
                      toolName,
                      cid,
                      info?.output ?? stepObj.output ?? stepObj.result ?? stepObj.content,
                      {
                        ...extractToolInputDetailAndCwd(rawInput),
                        exitCode: extractToolExitCode(info) ?? extractToolExitCode(stepObj),
                        isError: failed,
                      },
                    );
                    if (ev) events.push(ev);
                  } else {
                    const ev = makeToolStart(ts, toolName, cid, rawInput);
                    if (ev) events.push(ev);
                  }
                }
              }
            } else if (kind === 'content_block_start') {
              const cb = asRecord(obj.content_block);
              if (cb?.type === 'tool_use') {
                const ev = makeToolStart(ts, extractNonEmptyString(cb, ['name', 'toolName']) ?? 'tool', extractNonEmptyString(cb, ['id', 'call_id', 'callId']), cb.input);
                if (ev) events.push(ev);
              } else if (cb?.type === 'thinking' || cb?.type === 'reasoning') {
                const t = typeof cb.thinking === 'string' ? cb.thinking : typeof cb.text === 'string' ? cb.text : '';
                if (t) pushThinking(t);
              } else if (cb?.type === 'text' && typeof cb.text === 'string' && cb.text) {
                pushAssistantText(cb.text);
              }
            } else if (kind === 'thinking' || kind === 'thinking_delta') {
              const t = typeof obj.thinking === 'string' ? obj.thinking : typeof obj.text === 'string' ? obj.text : typeof obj.delta === 'string' ? obj.delta : '';
              if (t) pushThinking(t);
            } else if (kind === 'text_delta' && typeof obj.text === 'string' && obj.text) {
              pushAssistantText(obj.text);
            } else if (kind === 'content_block_delta') {
              const delta = asRecord(obj.delta);
              if (delta?.type === 'thinking_delta') {
                const t = typeof delta.thinking === 'string' ? delta.thinking : typeof delta.text === 'string' ? delta.text : '';
                if (t) pushThinking(t);
              } else if (typeof delta?.text === 'string' && delta.text) {
                pushAssistantText(delta.text);
              }
            } else if (kind === 'assistant') {
              extractContentBlocks(asRecord(obj.message)?.content, true);
            } else if (kind === 'user') {
              extractContentBlocks(asRecord(obj.message)?.content, false);
            } else if (kind === 'tool_use') {
              const ev = makeToolStart(ts, extractNonEmptyString(obj, ['name', 'toolName', 'tool_name']) ?? 'tool', extractNonEmptyString(obj, ['id', 'call_id', 'callId']), obj.input ?? obj.args);
              if (ev) events.push(ev);
            } else if (kind === 'tool_result') {
              const ev = makeToolEnd(ts, extractNonEmptyString(obj, ['name', 'toolName', 'tool_name']), extractNonEmptyString(obj, ['tool_use_id', 'call_id', 'callId', 'id']), obj.content ?? obj.output ?? obj.result, {
                exitCode: extractToolExitCode(obj),
                isError: obj.is_error === true || obj.isError === true,
              });
              if (ev) events.push(ev);
            } else if (kind === 'final_text' && typeof obj.text === 'string' && obj.text.trim()) {
              pushAssistantText(obj.text, true);
            } else if (evKind === 'result' && resObj) {
              const status = typeof resObj.status === 'string' ? resObj.status.toLowerCase() : '';
              if (resObj.is_error !== true && status !== 'error' && status !== 'failed') {
                const t = extractNonEmptyString(resObj, ['response', 'text', 'final_text']);
                if (t) pushAssistantText(t, true);
              }
            } else if (kind === 'result' && obj.is_error !== true) {
              const t = extractNonEmptyString(obj, ['result', 'response', 'text']);
              if (t) pushAssistantText(t, true);
            }
            const assistantText = textParts.join('');
            return assistantText || events.length > 0 || telemetry
              ? { ...(assistantText ? { assistantText } : {}), events, ...(telemetry ? { telemetry } : {}) }
              : null;
          }

          if (driverId === 'gemini') {
            if (typeof obj.response === 'string' && obj.response.trim()) {
              pushAssistantText(obj.response, true);
            } else if (kind === 'text_delta' && typeof obj.text === 'string' && obj.text) {
              pushAssistantText(obj.text);
            } else if (kind === 'content_block_delta') {
              const delta = asRecord(obj.delta);
              if (typeof delta?.text === 'string' && delta.text) pushAssistantText(delta.text);
            } else if (kind === 'assistant') {
              extractContentBlocks(asRecord(obj.message)?.content, true);
            } else if (kind === 'user') {
              extractContentBlocks(asRecord(obj.message)?.content, false);
            }
            const assistantText = textParts.join('');
            return assistantText || events.length > 0 || telemetry
              ? { ...(assistantText ? { assistantText } : {}), events, ...(telemetry ? { telemetry } : {}) }
              : null;
          }
        }
      } catch {
        // Non-JSON line starting with '{' falls through to plain-text progress extraction.
      }
    }

    // Verbose Claude records can span the line buffer. Never forward raw
    // tool payload fragments as plain-text progress.
    if (driverId === 'claude' && stream === 'stdout') return null;
    const plain = `${redactSecrets(line)}\n`;
    return {
      assistantText: plain,
      events: [{ kind: 'token', ts, text: truncateUtf8Head(plain, TRACE_EVENT_MAX_TEXT_BYTES) }],
    };
  };

  const emitLine = (stream: 'stdout' | 'stderr', line: string): void => {
    const extracted = extractLine(stream, line);
    if (extracted && ((extracted.assistantText && extracted.assistantText.trim().length > 0) || extracted.events.length > 0 || extracted.telemetry)) {
      onExtracted(extracted);
    }
  };

  const pushStream = (stream: 'stdout' | 'stderr', chunk: string): void => {
    if (!chunk) return;
    const maxLineBytes = stream === 'stdout' ? CLI_STREAM_MAX_STDOUT_LINE_BYTES : CLI_STREAM_MAX_STDERR_LINE_BYTES;
    const combined = (stream === 'stdout' ? stdoutLineBuf : stderrLineBuf) + chunk;
    const lines = combined.split(/\r?\n/);
    let remainder = lines.pop() ?? '';
    for (const line of lines) {
      emitLine(stream, line);
    }
    if (Buffer.byteLength(remainder, 'utf8') > maxLineBytes) {
      const trimmedStart = remainder.trimStart();
      if (!trimmedStart.startsWith('{')) {
        const tail = Buffer.from(remainder, 'utf8').subarray(-Math.min(4096, maxLineBytes)).toString('utf8');
        emitLine(stream, tail);
      }
      remainder = '';
    }
    if (stream === 'stdout') stdoutLineBuf = remainder;
    else stderrLineBuf = remainder;
  };

  return {
    push: pushStream,
    flush(): void {
      if (stdoutLineBuf) {
        const line = stdoutLineBuf;
        stdoutLineBuf = '';
        emitLine('stdout', line);
      }
      if (stderrLineBuf) {
        const line = stderrLineBuf;
        stderrLineBuf = '';
        emitLine('stderr', line);
      }
    },
  };
}

interface ThrottledDeltaItem {
  readonly text: string;
  readonly events: readonly RemoteTraceEvent[];
  readonly telemetry?: TurnTelemetry;
  readonly timestamp: number;
}

interface ThrottledDeltaChannel {
  push(extracted: ExtractedCliLine): void;
  close(): void;
  dispose(): void;
  next(): Promise<ThrottledDeltaItem | null>;
}

function truncateUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  let start = buf.byteLength - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) to avoid splitting a multi-byte character.
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

function appendCoalescedTraceEvent(target: RemoteTraceEvent[], ev: RemoteTraceEvent): void {
  const prev = target.length > 0 ? target[target.length - 1] : undefined;
  if (
    prev &&
    prev.kind === ev.kind &&
    (ev.kind === 'token' || ev.kind === 'thinking' || (ev.kind === 'tool_stdout' && prev.callId === ev.callId)) &&
    typeof prev.text === 'string' &&
    typeof ev.text === 'string'
  ) {
    prev.text = truncateUtf8Tail(prev.text + ev.text, TRACE_EVENT_MAX_TEXT_BYTES);
    prev.ts = ev.ts;
    return;
  }
  if (target.length >= TRACE_EVENT_MAX_PENDING_EVENTS) {
    const dropIdx = target.findIndex((item) => item.kind !== 'tool_start' && item.kind !== 'tool_end');
    if (dropIdx >= 0) {
      target.splice(dropIdx, 1);
    }
  }
  target.push({ ...ev });
}

function createThrottledDeltaChannel(
  now: () => number,
  throttleMs: number = CLI_STREAM_DELTA_THROTTLE_MS,
): ThrottledDeltaChannel {
  const queue: ThrottledDeltaItem[] = [];
  let pendingChunks: string[] = [];
  let pendingBytes = 0;
  let pendingEvents: RemoteTraceEvent[] = [];
  let pendingTelemetry: TurnTelemetry | undefined;
  let lastEmitAt = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let waiter: (() => void) | null = null;

  const wake = (): void => {
    const fn = waiter;
    waiter = null;
    fn?.();
  };

  const enqueue = (text: string, events: RemoteTraceEvent[], telemetry: TurnTelemetry | undefined, timestamp: number): void => {
    if (!text && events.length === 0 && !telemetry) return;
    if (queue.length >= CLI_STREAM_MAX_QUEUED_DELTAS) {
      const nonBoundaryIdx = queue.findIndex(
        (item) => !item.events.some((ev) => ev.kind === 'tool_start' || ev.kind === 'tool_end'),
      );
      if (nonBoundaryIdx >= 0) {
        queue.splice(nonBoundaryIdx, 1);
      } else {
        const oldest = queue.shift()!;
        const keptBoundaries = oldest.events.filter((ev) => ev.kind === 'tool_start' || ev.kind === 'tool_end');
        if (keptBoundaries.length > 0 && queue.length > 0) {
          queue[0] = {
            ...queue[0]!,
            events: [...keptBoundaries, ...queue[0]!.events].slice(0, TRACE_EVENT_MAX_PENDING_EVENTS),
          };
        }
      }
    }
    queue.push({ text, events, ...(telemetry ? { telemetry } : {}), timestamp });
    wake();
  };

  const flushPending = (): void => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pendingChunks.length === 0 && pendingEvents.length === 0 && !pendingTelemetry) return;
    const combined = pendingChunks.join('');
    const batchEvents = pendingEvents;
    const batchTelemetry = pendingTelemetry;
    pendingChunks = [];
    pendingBytes = 0;
    pendingEvents = [];
    pendingTelemetry = undefined;
    const ts = now();
    lastEmitAt = ts;
    enqueue(combined, batchEvents, batchTelemetry, ts);
  };

  return {
    push(extracted: ExtractedCliLine): void {
      if (closed) return;
      const text = extracted.assistantText ?? '';
      if (text) {
        const bounded = truncateUtf8Tail(text, CLI_STREAM_MAX_PENDING_BYTES);
        const chunkBytes = Buffer.byteLength(bounded, 'utf8');
        if (chunkBytes >= CLI_STREAM_MAX_PENDING_BYTES) {
          pendingChunks = [bounded];
          pendingBytes = chunkBytes;
        } else {
          pendingChunks.push(bounded);
          pendingBytes += chunkBytes;
          while (pendingBytes > CLI_STREAM_MAX_PENDING_BYTES && pendingChunks.length > 1) {
            const dropped = pendingChunks.shift()!;
            pendingBytes -= Buffer.byteLength(dropped, 'utf8');
          }
        }
      }
      for (const ev of extracted.events) {
        appendCoalescedTraceEvent(pendingEvents, ev);
      }
      if (extracted.telemetry) {
        pendingTelemetry = extracted.telemetry;
      }
      if (pendingChunks.length === 0 && pendingEvents.length === 0 && !pendingTelemetry) return;

      const ts = now();
      const elapsed = lastEmitAt === 0 ? throttleMs : Math.max(0, ts - lastEmitAt);
      if (elapsed >= throttleMs) {
        flushPending();
      } else if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          if (!closed) flushPending();
        }, Math.max(1, throttleMs - elapsed));
        flushTimer.unref?.();
      }
    },
    close(): void {
      if (closed) return;
      flushPending();
      closed = true;
      wake();
    },
    dispose(): void {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      closed = true;
      pendingChunks = [];
      pendingBytes = 0;
      pendingEvents = [];
      wake();
    },
    async next(): Promise<ThrottledDeltaItem | null> {
      while (true) {
        if (queue.length > 0) return queue.shift()!;
        if (closed) return null;
        await new Promise<void>((resolve) => {
          waiter = resolve;
        });
      }
    },
  };
}

interface CliExecuteInvocation {
  readonly args: readonly string[];
  readonly stdin?: string;
}

interface CliExecuteInvocationInput {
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

const CODEX_EXEC_SUBAGENTS_MIN_VERSION: readonly [number, number, number] = [0, 179, 0];
const MAX_CODEX_EXEC_CAPABILITY_CACHE_ENTRIES = 64;
const codexExecSubagentsSupportCache = new Map<string, boolean>();

export function clearCodexExecCapabilityCacheForTests(): void {
  codexExecSubagentsSupportCache.clear();
}

function supportsCodexExecSubagentsFlag(
  binaryPath: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!binaryPath) return true;
  let fingerprint = '';
  try {
    const st = fs.statSync(binaryPath);
    fingerprint = `${st.mtimeMs}:${st.size}`;
  } catch {
    return true;
  }
  const cacheKey = `${platform}|${binaryPath}|${fingerprint}`;
  const cached = codexExecSubagentsSupportCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const store = (supported: boolean): boolean => {
    if (codexExecSubagentsSupportCache.size >= MAX_CODEX_EXEC_CAPABILITY_CACHE_ENTRIES) {
      const oldest = codexExecSubagentsSupportCache.keys().next().value;
      if (oldest !== undefined) codexExecSubagentsSupportCache.delete(oldest);
    }
    codexExecSubagentsSupportCache.set(cacheKey, supported);
    return supported;
  };

  const probeEnv: NodeJS.ProcessEnv = env ? { ...env } : { ...process.env };
  const codexHomeKey = Object.keys(probeEnv).find((k) => k.toUpperCase() === 'CODEX_HOME');
  if (codexHomeKey) {
    const val = probeEnv[codexHomeKey]?.trim();
    if (!val || !fs.existsSync(val)) delete probeEnv[codexHomeKey];
  }

  const runSyncProbe = (args: readonly string[]): { stdout: string; stderr: string } | null => {
    try {
      const launch = prepareCliLaunch(binaryPath, args, probeEnv, platform);
      const stdout = execFileSync(launch.bin, [...launch.args], {
        env: launch.env,
        encoding: 'utf8',
        timeout: 3_000,
        maxBuffer: 256 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      return { stdout: stdout ?? '', stderr: '' };
    } catch (err: unknown) {
      const rec = err as { status?: unknown; stdout?: unknown; stderr?: unknown };
      if (typeof rec.status === 'number') {
        return {
          stdout: typeof rec.stdout === 'string' ? rec.stdout : Buffer.isBuffer(rec.stdout) ? rec.stdout.toString('utf8') : '',
          stderr: typeof rec.stderr === 'string' ? rec.stderr : Buffer.isBuffer(rec.stderr) ? rec.stderr.toString('utf8') : '',
        };
      }
      return null;
    }
  };

  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

  const helpRes = runSyncProbe(['exec', '--help']);
  if (helpRes) {
    const combinedHelp = stripAnsi(`${helpRes.stdout}\n${helpRes.stderr}`);
    if (/--subagents\b/.test(combinedHelp) && /--no-subagents\b/.test(combinedHelp)) {
      return store(true);
    }
    if (/\bUsage:\s+codex(?:\.exe)?\s+exec\b/i.test(combinedHelp)) {
      return store(false);
    }
  }

  const verRes = runSyncProbe(['--version']);
  if (verRes) {
    const combinedVer = stripAnsi(`${verRes.stdout}\n${verRes.stderr}`);
    const m = /\bcodex(?:-cli)?\s+(\d+)\.(\d+)\.(\d+)\b/i.exec(combinedVer);
    if (m) {
      const triple: readonly [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const cmp =
        triple[0] !== CODEX_EXEC_SUBAGENTS_MIN_VERSION[0]
          ? triple[0] - CODEX_EXEC_SUBAGENTS_MIN_VERSION[0]
          : triple[1] !== CODEX_EXEC_SUBAGENTS_MIN_VERSION[1]
            ? triple[1] - CODEX_EXEC_SUBAGENTS_MIN_VERSION[1]
            : triple[2] - CODEX_EXEC_SUBAGENTS_MIN_VERSION[2];
      return store(cmp >= 0);
    }
  }

  return store(true);
}

type DefaultDriverDescriptor = (typeof defaultDrivers)[number];
type CliDriverDescriptor = ReturnType<typeof listCliDescriptors<'driver'>>[number];
type CliExecuteAdapterId = CliDriverDescriptor['executeAdapter'];
type DesktopAppDriverDescriptor = Extract<DefaultDriverDescriptor, { readonly kind: 'desktop_app' }>;

interface CliExecuteAdapterSpec {
  readonly versionArgs: readonly string[];
  readonly buildExecuteInvocation: (input: CliExecuteInvocationInput) => CliExecuteInvocation;
  readonly parseExecuteOutput?: (stdout: string) => ParsedCliExecuteOutput;
  readonly signInAction: string;
}

interface CliDriverSpec extends CliExecuteAdapterSpec {
  readonly id: CliDriverDescriptor['id'];
  readonly label: string;
  readonly binaryName: string;
  readonly sandboxModes: NonNullable<RuntimeDriver['sandboxModes']>;
  readonly supportsSessionResume: boolean;
}

function shouldDeliverPromptViaStdin(prompt: string): boolean {
  return Buffer.byteLength(prompt, 'utf8') > CLI_PROMPT_ARGV_MAX_BYTES;
}

const CLI_EXECUTE_ADAPTERS: Readonly<Record<CliExecuteAdapterId, CliExecuteAdapterSpec>> = {
  claude: {
    versionArgs: ['--version'],
    buildExecuteInvocation: ({ prompt, model, mode, effort, resumeSessionId }) => {
      const base = [
        ...(mode === 'full_access' ? ['--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions'] : []),
        '-p',
        '--output-format',
        'stream-json', '--verbose', // Per-message usage is absent from the aggregate JSON result.
        ...(model ? ['--model', model] : []),
        ...(effort ? ['--effort', effort] : []),
        ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
      ];
      return shouldDeliverPromptViaStdin(prompt)
        ? { args: base, stdin: prompt }
        : { args: [...base, '--', prompt] };
    },
    parseExecuteOutput: parseClaudeExecuteOutput,
    signInAction: 'Run `claude` in your terminal to sign in with your official Anthropic account.',
  },
  codex: {
    versionArgs: ['--version'],
    buildExecuteInvocation: ({ prompt, model, mode, effort, subagents, resumeSessionId, deliverablesDir, binaryPath, env, platform }) => {
      const subagentArgs =
        subagents !== undefined && supportsCodexExecSubagentsFlag(binaryPath, env, platform)
          ? (subagents === true ? ['--subagents'] : ['--no-subagents'])
          : [];
      const base = [
        'exec',
        '--json',
        '-c', 'approval_policy="never"',
        ...(mode ? ['--sandbox', CODEX_SANDBOX[mode]] : []),
        ...(mode === 'workspace_write' && deliverablesDir
          ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([deliverablesDir])}`]
          : []),
        '--skip-git-repo-check',
        ...(model ? ['--model', model] : []),
        ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
        ...subagentArgs,
        ...(resumeSessionId ? ['resume', resumeSessionId] : []),
      ];
      return shouldDeliverPromptViaStdin(prompt)
        ? { args: [...base, '-'], stdin: prompt }
        : { args: [...base, '--', prompt] };
    },
    parseExecuteOutput: parseCodexExecuteOutput,
    signInAction: 'Run `codex login` in your terminal to sign in with your official OpenAI account.',
  },
  gemini: {
    versionArgs: ['--version'],
    // Bind short prompts to `--prompt=<text>` so a leading `-` prompt can never be parsed as a CLI option;
    // deliver long prompts on stdin to avoid OS argv E2BIG / Windows 32 KiB command-line limits.
    buildExecuteInvocation: ({ prompt, model, mode }) => {
      const prefix = mode === 'full_access' ? ['--approval-mode', 'yolo'] : [];
      const suffix = ['--output-format', 'json', ...(model ? ['--model', model] : [])];
      return shouldDeliverPromptViaStdin(prompt)
        ? { args: [...prefix, ...suffix], stdin: prompt }
        : { args: [...prefix, `--prompt=${prompt}`, ...suffix] };
    },
    parseExecuteOutput: parseGeminiExecuteOutput,
    signInAction: 'Run `gemini` in your terminal to sign in with your official Google account.',
  },
  agy: {
    versionArgs: ['--version'],
    // `agy` reads prompts from `-p=<text>` or stdin (never positional args after `--`);
    // always deliver prompts via `--input-format stream-json` on stdin to match `AgyStreamJsonDriver`
    // and avoid argv flag parsing ambiguities, OS argv limits, and prompt exposure in process listings.
    buildExecuteInvocation: ({ prompt, model, mode, effort, resumeSessionId }) => {
      const modeArgs = mode === 'full_access' ? ['--mode', 'auto', '--dangerously-skip-permissions'] : [];
      const tailArgs = [
        ...(model ? ['--model', model] : []),
        ...(effort ? ['--effort', effort] : []),
        ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
      ];
      return {
        args: [...modeArgs, '--input-format', 'stream-json', '--output-format', 'stream-json', ...tailArgs],
        stdin: `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`,
      };
    },
    parseExecuteOutput: parseAgyExecuteOutput,
    signInAction: 'Run `agy` in your terminal to sign in with your official account.',
  },
};

function buildCliDriverSpec(descriptor: CliDriverDescriptor): CliDriverSpec {
  return {
    id: descriptor.id,
    label: descriptor.driverLabel,
    binaryName: descriptor.binaryName,
    sandboxModes: descriptor.sandboxModes,
    supportsSessionResume: descriptor.supportsSessionResume,
    ...CLI_EXECUTE_ADAPTERS[descriptor.executeAdapter],
  };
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

const MAX_CLI_AUTH_QUARANTINE_ENTRIES = 64;
const cliRuntimeAuthFailureQuarantine = new Map<string, number>();

function canonicalizePathForQuarantineKey(rawPath: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    const normalized = path.win32.normalize(rawPath);
    if (process.platform === 'win32') {
      try {
        return fs.realpathSync.native(normalized).toLowerCase();
      } catch {
        // Fall back to lexical normalization when path does not exist on host.
      }
    }
    return normalized.toLowerCase();
  }
  const resolved = path.resolve(rawPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function buildCliAuthQuarantineKey(
  driverId: CliDriverSpec['id'],
  binaryPath: string,
  ctx: DiscoveryContext,
): string {
  const normBin = canonicalizePathForQuarantineKey(binaryPath, ctx.platform);
  const normHome = canonicalizePathForQuarantineKey(ctx.homeDir, ctx.platform);
  return `${driverId}|${ctx.platform}|${normBin}|${normHome}`;
}

function recordCliRuntimeAuthFailure(
  driverId: CliDriverSpec['id'],
  binaryPath: string,
  ctx: DiscoveryContext,
  nowMs: number,
): void {
  for (const [k, exp] of cliRuntimeAuthFailureQuarantine) {
    if (exp <= nowMs) cliRuntimeAuthFailureQuarantine.delete(k);
  }
  const key = buildCliAuthQuarantineKey(driverId, binaryPath, ctx);
  cliRuntimeAuthFailureQuarantine.delete(key);
  if (cliRuntimeAuthFailureQuarantine.size >= MAX_CLI_AUTH_QUARANTINE_ENTRIES) {
    const oldest = cliRuntimeAuthFailureQuarantine.keys().next().value;
    if (oldest !== undefined) cliRuntimeAuthFailureQuarantine.delete(oldest);
  }
  cliRuntimeAuthFailureQuarantine.set(key, nowMs + DEFAULT_CLI_AUTH_CACHE_TTL_MS);
}

function clearCliRuntimeAuthFailure(
  driverId: CliDriverSpec['id'],
  binaryPath: string,
  ctx: DiscoveryContext,
): void {
  cliRuntimeAuthFailureQuarantine.delete(buildCliAuthQuarantineKey(driverId, binaryPath, ctx));
}

function isCliRuntimeAuthQuarantined(
  driverId: CliDriverSpec['id'],
  binaryPath: string,
  ctx: DiscoveryContext,
  nowMs: number,
): boolean {
  const key = buildCliAuthQuarantineKey(driverId, binaryPath, ctx);
  const expiresAt = cliRuntimeAuthFailureQuarantine.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= nowMs) {
    cliRuntimeAuthFailureQuarantine.delete(key);
    return false;
  }
  return true;
}

function invalidateCliAuthProbeCaches(
  driverId: CliDriverSpec['id'],
  ctx: DiscoveryContext,
  nowMs: number,
): void {
  const candidateIds = new Set<string>([driverId, `cli-${driverId}`]);
  const canonical = normalizeCliCatalogId(driverId);
  if (canonical) candidateIds.add(canonical);
  for (const cliId of candidateIds) {
    invalidateCliProbeDiskCache({
      cliId,
      env: ctx.env,
      homeDir: ctx.homeDir,
      platform: ctx.platform,
      now: () => nowMs,
    });
  }
}

function createOfficialCliDriver(spec: CliDriverSpec): RuntimeDriver {
  return {
    id: spec.id,
    label: spec.label,
    kind: 'cli',
    sandboxModes: spec.sandboxModes,
    supportsSessionResume: spec.supportsSessionResume,
    supportsCapabilityMount: (mount) => mount.capabilities.every((cap) => cap === `cli:${spec.id}`),

    async discover(context: DiscoveryContext): Promise<RuntimeCandidate[]> {
      // Strictly binary discovery on augmented PATH only; ZERO third-party credential file reads!
      const effectiveEnv = resolvePlatformScanEnv(context.env, context.homeDir, context.platform);
      const binaryPath = lookupBinaryOnPath(spec.binaryName, effectiveEnv, context.platform);
      if (!binaryPath) return [];
      return [{ runtimeId: spec.id, label: spec.label, kind: 'cli', binaryPath }];
    },

    async inspect(candidate: RuntimeCandidate, rawContext?: DiscoveryContext): Promise<RuntimeEvidence> {
      const ctx = buildDiscoveryContext(rawContext);
      const checkedAt = (ctx.now ?? Date.now)();
      const binaryPath = candidate.binaryPath;
      if (!binaryPath) {
        return {
          runtimeId: spec.id,
          label: spec.label,
          kind: 'cli',
          state: 'not_found',
          checkedAt,
          inference: 'untested',
          reasonCode: 'CLI_NOT_FOUND',
          nextAction: `Install ${spec.label} (\`${spec.binaryName}\`) and re-run \`leaf setup\`.`,
        };
      }

      const preserveAmbientProviderKeys = allowsLocalAmbientCliEnv(ctx.env);
      const probe: RuntimeCommandProbe = ctx.runCommand ?? defaultRuntimeCommandProbe;
      const versionLaunch = prepareCliLaunch(
        binaryPath,
        spec.versionArgs,
        sanitizeCliProbeEnv(ctx.env, { preserveAmbientProviderKeys }),
        ctx.platform,
      );
      const res = await probe(versionLaunch.bin, versionLaunch.args, {
        env: versionLaunch.env,
        timeoutMs: Math.min(ctx.timeoutMs, DEFAULT_INSPECT_TIMEOUT_MS),
        signal: ctx.signal,
      });

      if (res.timedOut || res.aborted) {
        return {
          runtimeId: spec.id,
          label: spec.label,
          kind: 'cli',
          binaryPath,
          state: 'unavailable',
          checkedAt,
          inference: 'untested',
          reasonCode: 'INSPECT_TIMEOUT',
          nextAction: `Check \`${spec.binaryName} --version\` in your terminal; inspection timed out.`,
        };
      }

      const combined = `${res.stdout}\n${res.stderr}`;
      if (AUTH_ERROR_RE.test(combined)) {
        return {
          runtimeId: spec.id,
          label: spec.label,
          kind: 'cli',
          binaryPath,
          version: parseVersionString(res.stdout, res.stderr),
          state: 'needs_sign_in',
          checkedAt,
          inference: 'untested',
          reasonCode: 'AUTH_REQUIRED',
          nextAction: spec.signInAction,
        };
      }

      if (res.exitCode !== 0) {
        return {
          runtimeId: spec.id,
          label: spec.label,
          kind: 'cli',
          binaryPath,
          state: 'unavailable',
          checkedAt,
          inference: 'untested',
          reasonCode: 'CLI_UNAVAILABLE',
          nextAction: `Verify that \`${spec.binaryName} --version\` succeeds in your terminal.`,
        };
      }

      // In server/managed/strict modes, host keys are isolated from the CLI.
      // In local/desktop modes, align with cli-probe-env and local-probes so
      // valid ambient API keys and cloud-provider env vars are recognized.
      const id = spec.id;
      const geminiAuthEnvVars = storageProviderEnvSpecs.gemini.primaryKeyVars;
      const detectedAuthEnv = id === 'gemini'
        ? (geminiAuthEnvVars.find(key => getEnvVar(ctx.env, key, ctx.platform)?.trim()) ?? null)
        : detectLocalCliAuthEnvVar(id, ctx.env, ctx.platform);
      const auth = id === 'gemini' ? undefined : OFFICIAL_CLI_AUTH_STATUS_COMMANDS[id];
      const authEnv = auth
        ? { ...sanitizeCliProbeEnv(ctx.env, { preserveAmbientProviderKeys }), ...auth.extraEnv }
        : undefined;
      const authLaunch = auth && authEnv
        ? prepareCliLaunch(binaryPath, auth.args, authEnv, ctx.platform)
        : undefined;
      const status = auth && getEnvVar(ctx.env, 'LEAF_SKIP_CLI_AUTH_PROBE', ctx.platform)?.trim() !== '1'
        ? await probe(authLaunch!.bin, authLaunch!.args, {
            env: authLaunch!.env,
            timeoutMs: Math.min(ctx.timeoutMs, DEFAULT_INSPECT_TIMEOUT_MS),
            signal: ctx.signal,
          })
        : undefined;
      let login = id === 'gemini' ? 'unknown' : parseOfficialCliAuthStatusOutput(id, status);
      if (
        preserveAmbientProviderKeys &&
        detectedAuthEnv &&
        login !== 'authenticated' &&
        (id === 'gemini' ||
          (status &&
            !status.timedOut &&
            status.exitCode !== null &&
            !isInvalidCliAuthStatusOutput(status) &&
            (login === 'unauthenticated' || (login === 'unknown' && status.exitCode === 0))))
      ) {
        login = 'authenticated';
      }
      if (login === 'authenticated') {
        clearCliRuntimeAuthFailure(id, binaryPath, ctx);
      }
      const isolatedKey = Boolean(detectedAuthEnv && !preserveAmbientProviderKeys);
      if (
        login === 'unauthenticated' ||
        (isolatedKey && login !== 'authenticated') ||
        (login !== 'authenticated' && isCliRuntimeAuthQuarantined(id, binaryPath, ctx, checkedAt))
      ) {
        return {
          runtimeId: id, label: spec.label, kind: 'cli', binaryPath, checkedAt,
          version: parseVersionString(res.stdout, res.stderr),
          state: 'needs_sign_in', inference: 'untested', reasonCode: 'AUTH_REQUIRED',
          nextAction: !isolatedKey ? spec.signInAction : id === 'gemini'
            ? `Leaf isolates host API keys. Unset ${geminiAuthEnvVars.join(' and ')} before retrying. ${spec.signInAction}`
            : `Leaf isolates host API keys. ${spec.signInAction}`,
        };
      }

      // Epistemic invariant: discovered + healthy CLI binary is `unverified` (NOT `verified`)
      // until an explicit user-approved inference turn succeeds.
      return {
        runtimeId: spec.id,
        label: spec.label,
        kind: 'cli',
        binaryPath,
        version: parseVersionString(res.stdout, res.stderr),
        state: 'unverified',
        ...(login === 'authenticated' ? { authenticated: true } : {}),
        checkedAt,
        inference: 'untested',
        nextAction: `Run \`leaf doctor --verify-inference\` or send your first message to verify ${spec.label}.`,
      };
    },

    async *execute(
      request: TurnRequest,
      signal: AbortSignal,
      rawContext?: Partial<DiscoveryContext>,
    ): AsyncIterable<TurnEvent> {
      const ctx = buildDiscoveryContext(rawContext);
      const now = ctx.now ?? (() => Date.now());
      const startedAt = now();

      if (request.sandboxMode !== undefined && !this.sandboxModes?.includes(request.sandboxMode)) {
        yield {
          type: 'error',
          code: 'UNSUPPORTED_SANDBOX',
          message: formatUnsupportedSandboxMessage({
            driverId: spec.id,
            driverLabel: spec.label,
            sandboxMode: request.sandboxMode,
            supportedModes: this.sandboxModes,
          }),
          timestamp: now(),
        };
        return;
      }
      if (request.capabilityMount?.capabilities.length && !this.supportsCapabilityMount?.(request.capabilityMount)) {
        yield { type: 'error', code: 'UNSUPPORTED_MOUNT', message: `${spec.id} cannot enforce requested tool grants`, timestamp: now() };
        return;
      }
      const modelCheck = validateRuntimeModelArg(request.model);
      if (!modelCheck.ok) {
        yield {
          type: 'error',
          code: 'INVALID_MODEL',
          message: modelCheck.reason,
          timestamp: now(),
        };
        return;
      }
      const effortCheck = validateRuntimeEffortArg(request.effort);
      if (!effortCheck.ok) {
        yield {
          type: 'error',
          code: 'INVALID_EFFORT',
          message: effortCheck.reason,
          timestamp: now(),
        };
        return;
      }
      const sessionCheck = spec.supportsSessionResume
        ? validateRuntimeSessionIdArg(request.resumeSessionId)
        : ({ ok: true as const, value: undefined });
      if (!sessionCheck.ok) {
        yield {
          type: 'error',
          code: 'INVALID_SESSION_ID',
          message: sessionCheck.reason,
          timestamp: now(),
        };
        return;
      }
      if (request.prompt.includes('\0')) {
        yield {
          type: 'error',
          code: 'INVALID_PROMPT',
          message: 'Prompt must not contain NUL bytes.',
          timestamp: now(),
        };
        return;
      }

      const candidates = await this.discover(ctx);
      const binaryPath = candidates[0]?.binaryPath;

      if (!binaryPath) {
        invalidateCliAuthProbeCaches(spec.id, ctx, startedAt);
        yield {
          type: 'error',
          code: 'NO_SUPPORTED_RUNTIME',
          message: `${spec.label} (\`${spec.binaryName}\`) was not found on PATH.`,
          timestamp: now(),
        };
        return;
      }

      const effectiveModel = normalizeRemoteCliModel(spec.id, modelCheck.value);
      const effectiveEffort = resolveRemoteCliEffort({
        driverId: spec.id,
        model: effectiveModel,
        effort: effortCheck.value,
        binaryPath,
        cwd: request.cwd,
        ctx,
      });

      yield {
        type: 'started',
        runtimeId: spec.id,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(sessionCheck.value ? { sessionId: sessionCheck.value } : {}),
        timestamp: startedAt,
      };

      const probe = ctx.runCommand ?? defaultRuntimeCommandProbe;
      const sandboxDeliverablesDir = request.deliverablesDir
        ? resolveDeliverablesDirForSandbox(request.deliverablesDir, ctx.platform)
        : undefined;
      const invocation = spec.buildExecuteInvocation({
        prompt: request.prompt,
        model: effectiveModel,
        mode: request.sandboxMode,
        effort: effectiveEffort,
        subagents: request.subagents,
        resumeSessionId: sessionCheck.value,
        deliverablesDir: sandboxDeliverablesDir,
        binaryPath,
        env: ctx.env,
        platform: ctx.platform,
      });
      const executeEnv = {
        ...sanitizeCliExecuteEnv(ctx.env, { preserveAmbientProviderKeys: allowsLocalAmbientCliEnv(ctx.env) }),
        ...(request.deliverablesDir ? { LEAF_DELIVERABLES_DIR: request.deliverablesDir } : {}),
      };
      const executeLaunch = prepareCliLaunch(binaryPath, invocation.args, executeEnv, ctx.platform);
      const deltaChannel = createThrottledDeltaChannel(now);
      const progressExtractor = createCliStreamProgressExtractor(spec.id, now, (extracted) => {
        deltaChannel.push(extracted);
      });
      let probeResult: RuntimeCommandProbeResult | undefined;
      let probeErr: unknown;
      let hasProbeErr = false;
      const probePromise = Promise.resolve()
        .then(() =>
          probe(
            executeLaunch.bin,
            executeLaunch.args,
            {
              env: executeLaunch.env,
              cwd: request.cwd,
              timeoutMs: Math.max(50, request.timeoutMs ?? ctx.timeoutMs),
              signal,
              ...(invocation.stdin !== undefined ? { stdin: invocation.stdin } : {}),
              ...(spec.id === 'agy' ? { postResultReclaimMs: 1_000 } : spec.id === 'claude' || spec.id === 'codex' ? { postResultReclaimMs: 5_000 } : {}),
              onStdoutChunk: (chunk) => progressExtractor.push('stdout', chunk),
              onStderrChunk: (chunk) => progressExtractor.push('stderr', chunk),
            },
          ),
        )
        .then(
          (result) => {
            probeResult = result;
            progressExtractor.flush();
            deltaChannel.close();
          },
          (err: unknown) => {
            probeErr = err;
            hasProbeErr = true;
            progressExtractor.flush();
            deltaChannel.close();
          },
        );

      let streamedAssistantText = false;
      try {
        while (true) {
          const item = await deltaChannel.next();
          if (!item) break;
          if (item.text.length > 0) streamedAssistantText = true;
          const deltaEvent: TurnEvent & { readonly traceEvents?: readonly RemoteTraceEvent[]; readonly telemetry?: TurnTelemetry } = {
            type: 'delta',
            text: item.text,
            timestamp: item.timestamp,
            ...(item.events.length > 0 ? { traceEvents: item.events } : {}),
            ...(item.telemetry ? { telemetry: item.telemetry } : {}),
          };
          yield deltaEvent;
        }
        await probePromise;
      } finally {
        deltaChannel.dispose();
      }
      if (hasProbeErr) throw probeErr;
      const res = probeResult!;

      const finishedAt = now();
      const parsedOutput = spec.parseExecuteOutput
        ? spec.parseExecuteOutput(res.stdout)
        : { text: res.stdout.trim() };
      const usage = parsedOutput.usage;
      const model = parsedOutput.model || effectiveModel;
      const metrics: TurnResultMetrics = {
        ...(model ? { model } : {}),
        ...(usage ? { usage } : {}),
        ...(parsedOutput.modelUsage ? { modelUsage: parsedOutput.modelUsage } : {}),
      };
      if (signal.aborted || res.aborted || res.timedOut) {
        // Reaping can interrupt the last line. Bill complete records already
        // in the bounded collectors and preserve a redacted diagnostic tail.
        const stderr = redactSecrets(res.stderr.trim()).slice(-4096);
        const partial = !usage && (spec.id === 'claude' || spec.id === 'agy')
          ? interruptedStepUsage(res.stdout) : undefined;
        yield {
          type: 'error',
          code: 'VERIFY_TIMEOUT',
          message: `${spec.label} verification timed out or was cancelled.`,
          ...metrics,
          ...(partial ? { usage: partial, stepUsage: true } : {}),
          ...(stderr ? { stderr } : {}),
          timestamp: finishedAt,
        };
        return;
      }
      if (res.exitCode !== 0 || parsedOutput.isError) {
        const stderr = res.stderr.split(/\r?\n/)
          .filter(line => line.trim() !== 'Reading additional input from stdin. Close stdin to start the turn.')
          .join('\n').trim();
        const errDetail = parsedOutput.errorMessage || stderr || plainCliDiagnostic(res.stdout)
          || (res.exitCode !== 0 ? `${spec.label} exited with code ${res.exitCode}` : `${spec.label} returned an error.`);
        const isAuth = AUTH_ERROR_RE.test(errDetail);
        if (isAuth) {
          invalidateCliAuthProbeCaches(spec.id, ctx, finishedAt);
          recordCliRuntimeAuthFailure(spec.id, binaryPath, ctx, finishedAt);
        }
        yield {
          type: 'error',
          code: isAuth ? 'AUTH_REQUIRED' : 'INFERENCE_FAILED',
          message: redactSecrets(errDetail),
          ...metrics,
          timestamp: finishedAt,
        };
        return;
      }

      clearCliRuntimeAuthFailure(spec.id, binaryPath, ctx);

      const text = parsedOutput.text.trim();
      if (!text) {
        yield {
          type: 'error',
          code: 'EMPTY_INFERENCE_RESPONSE',
          ...metrics,
          message: `${spec.label} returned an empty response.`,
          timestamp: finishedAt,
        };
        return;
      }

      const parsedSidCheck = spec.supportsSessionResume && parsedOutput.sessionId
        ? validateRuntimeSessionIdArg(parsedOutput.sessionId)
        : undefined;
      const effectiveSessionId =
        parsedSidCheck && parsedSidCheck.ok && parsedSidCheck.value
          ? parsedSidCheck.value
          : sessionCheck.value;

      if (spec.id === 'codex' && usage?.inputTokens && !usage.contextTokens && parsedOutput.sessionId) {
        const context = await codexLastContext(ctx, parsedOutput.sessionId, startedAt, finishedAt);
        if (context) usage.contextTokens = context;
      }

      if (!streamedAssistantText) {
        yield { type: 'delta', text, timestamp: finishedAt };
      }
      yield {
        type: 'completed',
        text,
        runtimeId: spec.id,
        ...metrics,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        latencyMs: Math.max(0, finishedAt - startedAt),
        timestamp: finishedAt,
      };
    },
  };
}

export class RuntimeDriverRegistry {
  readonly #drivers = new Map<string, RuntimeDriver>();

  constructor(initialDrivers: readonly RuntimeDriver[] = []) {
    for (const driver of initialDrivers) {
      this.register(driver);
    }
  }

  register(driver: RuntimeDriver): this {
    this.#drivers.set(driver.id, driver);
    return this;
  }

  get(id: string): RuntimeDriver | undefined {
    return this.#drivers.get(id);
  }

  has(id: string): boolean {
    return this.#drivers.has(id);
  }

  list(): RuntimeDriver[] {
    return [...this.#drivers.values()];
  }
}

const CLI_DRIVER_FACTORIES: Readonly<
  Record<CliExecuteAdapterId, (descriptor: CliDriverDescriptor) => RuntimeDriver>
> = {
  claude: (descriptor) => createOfficialCliDriver(buildCliDriverSpec(descriptor)),
  codex: (descriptor) => createOfficialCliDriver(buildCliDriverSpec(descriptor)),
  gemini: (descriptor) => createOfficialCliDriver(buildCliDriverSpec(descriptor)),
  agy: (descriptor) => createOfficialCliDriver(buildCliDriverSpec(descriptor)),
};

const DESKTOP_APP_DRIVER_FACTORIES: Readonly<
  Record<DesktopAppDriverDescriptor['id'], (descriptor: DesktopAppDriverDescriptor, deps: LocalDriverDeps) => RuntimeDriver>
> = {
  cursor: (descriptor, deps) => createCursorDriver(deps, descriptor),
};

function createDefaultDriverFromDescriptor(
  descriptor: DefaultDriverDescriptor,
  localDeps: LocalDriverDeps,
): RuntimeDriver {
  switch (descriptor.kind) {
    case 'cli':
      return CLI_DRIVER_FACTORIES[descriptor.executeAdapter](descriptor);
    case 'local_model':
      return createLocalModelDriver(descriptor, localDeps);
    case 'desktop_app':
      return DESKTOP_APP_DRIVER_FACTORIES[descriptor.id](descriptor, localDeps);
  }
}

export function createDefaultRuntimeDriverRegistry(): RuntimeDriverRegistry {
  const localDeps: LocalDriverDeps = {
    buildContext: buildDiscoveryContext,
    defaultPathExists,
    lookupBinary: lookupBinaryOnPath,
  };
  return new RuntimeDriverRegistry(
    defaultDrivers.map((descriptor) => createDefaultDriverFromDescriptor(descriptor, localDeps)),
  );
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
