// Bounded subprocess execution, Windows shim launch preparation, post-result
// process-tree reaping, and DiscoveryContext hydration for setup drivers.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import {
  WindowsLaunchError,
  createUtf8LineDecoder,
  reapExitedProcessGroup,
  reapProcessTree,
  redactSecrets,
  resolveWindowsDirectLaunch,
  withCliRuntimeOnPath,
} from '../../../../platform/src/index.ts';
import { resolveHomeDir, resolvePlatformScanEnv } from '../../scan/platform-paths.ts';
import type { FetchLike } from '../../scan/types.ts';
import type {
  DiscoveryContext,
  RuntimeCommandProbeOptions,
  RuntimeCommandProbeResult,
} from '../types.ts';
import { asRecord } from './output-metrics.ts';

export const DEFAULT_INSPECT_TIMEOUT_MS = 4_000;
export const DEFAULT_MAX_COMMAND_OUTPUT_BYTES = 8 * 1024 * 1024;
const COMMAND_REAP_GRACE_MS = 500;
const COMMAND_REAP_SETTLE_GRACE_MS = 1_000;
const STREAM_TRUNCATION_MARKER = '\n...[output truncated]\n';
const WINDOWS_SHIM_EXT_RE = /\.(?:cmd|bat|ps1)$/i;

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

export interface PreparedCliLaunch {
  readonly bin: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

/** Pair script CLIs with their sibling Node runtime and resolve Windows shims before probing. */
export function prepareCliLaunch(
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

export function defaultPathExists(filePath: string): boolean {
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
