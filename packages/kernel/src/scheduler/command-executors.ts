import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  isolateWorkerInstanceEnv,
  isWindowsNamedPipe,
  LEAF_ENVELOPE_ID_ENV,
  normalizeWindowsNamedPipe,
  resolveRealPathWithMissingLeaf,
  resolveShellCommand,
  sanitizeLocalCommandEnv,
  type ResolvedShellCommand,
  type ResolveShellCommandOptions,
} from '../../../platform/src/index.ts';

export const MAX_CMD_OUTPUT_BYTES = 16 * 1024;
const EXECD_EXEC_TIMEOUT_MS = 60_000;
export const DEFAULT_LOCAL_EXEC_TIMEOUT_MS = EXECD_EXEC_TIMEOUT_MS;
const MAX_LOCAL_TIMEOUT_MS = 2_147_483_647;

export type CommandSandboxMode = 'lightweight' | 'strict' | 'local';

export interface CommandSandboxPolicy {
  worktreeRoot: string;
  writeScope: readonly string[];
}

export interface CommandExecRequest {
  command: string;
  cwd: string;
  policy: CommandSandboxPolicy;
  ownerActorId?: string;
  /** Local only. Publish crash-recovery identity before releasing the shell. */
  registerLocalGroup?: (pid: number, envelopeId: string) => () => void;
  signal?: AbortSignal;
  /** Optional per-invocation execution timeout in ms (local mode defaults to DEFAULT_LOCAL_EXEC_TIMEOUT_MS). */
  timeoutMs?: number;
}

export interface CommandExecOutcome {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

export interface CommandStreamRequest extends CommandExecRequest {
  onStdoutChunk: (chunk: Buffer | string) => void;
  onStderrChunk?: (chunk: Buffer | string) => void;
}

export interface CommandStreamExit {
  exitCode: number | null;
  signal: string | null;
  stderrTail: string;
}

export interface CommandExecutor {
  readonly mode?: CommandSandboxMode;
  probe?: () => Promise<{ available: boolean; reason?: string }>;
  exec: (req: CommandExecRequest) => Promise<CommandExecOutcome>;
  execStream?: (req: CommandStreamRequest) => Promise<CommandStreamExit>;
}

function isSubpath(parentReal: string, childReal: string): boolean {
  const rel = path.relative(parentReal, childReal);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function isNonBlankWriteScopeEntry(entry: unknown): entry is string {
  return typeof entry === 'string' && entry.trim() !== '';
}

export function assertWithinWriteScope(
  worktreeRoot: string,
  targetPath: string,
  writeScope: readonly string[] = ['.'],
): string {
  if (worktreeRoot.includes('\0') || targetPath.includes('\0')) throw new Error('path contains null byte');
  if (!fs.existsSync(worktreeRoot)) throw new Error(`worktree root "${worktreeRoot}" does not exist`);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(worktreeRoot);
  } catch (err) {
    throw new Error(`unable to resolve worktree root "${worktreeRoot}": ${(err as Error).message}`);
  }
  const candidateAbs = path.isAbsolute(targetPath)
    ? targetPath
    : `${realRoot}${path.sep}${targetPath}`;
  let realTarget: string;
  try {
    realTarget = resolveRealPathWithMissingLeaf(candidateAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR' || code === 'ELOOP' || code === 'EINVAL') {
      throw new Error(`invalid target path "${targetPath}" (${code})`);
    }
    throw err;
  }
  if (!isSubpath(realRoot, realTarget)) {
    throw new Error(`resolved path "${realTarget}" escapes worktree root "${realRoot}"`);
  }
  const nonBlankScope = writeScope.filter(isNonBlankWriteScopeEntry);
  if (nonBlankScope.length === 0) throw new Error('writeScope is empty (read-only)');
  for (const scopeEntry of nonBlankScope) {
    if (scopeEntry.includes('\0')) continue;
    const scopeAbs = path.isAbsolute(scopeEntry)
      ? scopeEntry
      : `${realRoot}${path.sep}${scopeEntry}`;
    let realScope: string;
    try {
      realScope = resolveRealPathWithMissingLeaf(scopeAbs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOTDIR' || code === 'ELOOP' || code === 'EINVAL') continue;
      throw err;
    }
    if (!isSubpath(realRoot, realScope)) continue;
    if (isSubpath(realScope, realTarget)) return realTarget;
  }
  throw new Error(`resolved path "${realTarget}" is outside allowed writeScope [${writeScope.join(', ')}]`);
}

function execdRpc<T>(
  sockPath: string,
  method: string,
  params: Record<string, unknown> | undefined,
  authToken: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    const err = new Error('Execd RPC aborted') as Error & { code: string };
    err.code = 'ABORTED';
    return Promise.reject(err);
  }
  return new Promise<T>((resolve, reject) => {
    const id = `kcmd-${crypto.randomBytes(6).toString('hex')}`;
    const sock = net.createConnection(sockPath);
    sock.setEncoding('utf8');
    let settled = false;
    let buf = '';
    const finish = (err: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      sock.destroy();
      if (err) reject(err);
      else resolve(value as T);
    };
    const onAbort = () => {
      const err = new Error('Execd RPC aborted') as Error & { code: string };
      err.code = 'ABORTED';
      finish(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      const err = new Error(`Execd RPC "${method}" timed out after ${timeoutMs}ms`) as Error & { code: string };
      err.code = 'TIMEOUT';
      finish(err);
    }, timeoutMs);
    timer.unref();
    sock.once('error', (err) => finish(err));
    sock.once('close', () => finish(new Error(`Execd socket closed before response for "${method}"`)));
    sock.once('connect', () => {
      const frame = JSON.stringify({
        id,
        method,
        ...(authToken ? { token: authToken } : {}),
        ...(params ? { params } : {}),
      });
      sock.write(`${frame}\n`);
    });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as {
            id?: string;
            ok?: boolean;
            stream?: boolean;
            result?: T;
            error?: { code?: string; message?: string };
          };
          if (msg.id !== id || msg.stream) continue;
          if (msg.ok) finish(null, msg.result);
          else {
            const err = new Error(msg.error?.message ?? `Execd RPC "${method}" failed`) as Error & { code?: string };
            if (msg.error?.code) err.code = msg.error.code;
            finish(err);
          }
          return;
        } catch (parseErr) {
          finish(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
          return;
        }
      }
    });
  });
}

export const DEFAULT_EXECD_BG_ACTIVE_TIMEOUT_MS = 1_500;

export async function queryExecdActorHasActiveBgTasks(
  sockPath: string | null | undefined,
  authToken: string | undefined,
  actorId: string,
  timeoutMs = DEFAULT_EXECD_BG_ACTIVE_TIMEOUT_MS,
): Promise<boolean> {
  const trimmedSock = sockPath?.trim();
  const trimmedActor = actorId.trim();
  if (!trimmedSock || !trimmedActor) return false;
  const endpoint = isWindowsNamedPipe(trimmedSock)
    ? normalizeWindowsNamedPipe(trimmedSock)
    : trimmedSock;
  if (!isWindowsNamedPipe(endpoint) && !fs.existsSync(endpoint)) {
    return false;
  }
  const boundedTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.floor(timeoutMs), 30_000)
      : DEFAULT_EXECD_BG_ACTIVE_TIMEOUT_MS;
  try {
    const res = await execdRpc<{
      activeCount?: number;
      hasActive?: boolean;
      activeByActor?: Record<string, number>;
      tasks?: unknown[];
    }>(
      endpoint,
      'bg.active',
      { actorId: trimmedActor },
      authToken,
      boundedTimeoutMs,
    );
    if (!res || typeof res !== 'object') return false;
    if (typeof res.hasActive === 'boolean') return res.hasActive;
    if (typeof res.activeCount === 'number') return res.activeCount > 0;
    if (res.activeByActor && typeof res.activeByActor[trimmedActor] === 'number') {
      return res.activeByActor[trimmedActor]! > 0;
    }
    if (Array.isArray(res.tasks)) return res.tasks.length > 0;
    return false;
  } catch {
    return false;
  }
}

export async function cancelExecdActorDelegates(
  sockPath: string | null | undefined,
  authToken: string | undefined,
  actorId: string,
  reason = 'killed',
  timeoutMs = 4_000,
  opts?: { terminal?: boolean },
): Promise<boolean> {
  const trimmedSock = sockPath?.trim();
  if (!trimmedSock || !actorId.trim()) return false;
  try {
    const res = await execdRpc<{ cancelled?: boolean }>(
      trimmedSock,
      'delegate.cancel',
      {
        actorId: actorId.trim(),
        reason,
        ...(opts?.terminal ? { terminal: true } : {}),
      },
      authToken,
      timeoutMs,
    );
    return Boolean(res?.cancelled);
  } catch {
    return false;
  }
}

export type CommandShellSpec = ResolvedShellCommand;
export type ResolveCommandShellOptions = ResolveShellCommandOptions;

export function resolveCommandShellSpec(
  command: string,
  options: ResolveCommandShellOptions = {},
): CommandShellSpec {
  return resolveShellCommand(command, options);
}

export const DEFAULT_STREAM_KILL_ESCALATION_MS = 2_000;

export interface LocalCommandExecutorOptions extends ResolveCommandShellOptions {
  /** Escalation timeout in ms before sending SIGKILL after SIGTERM on aborted/timed-out local commands (default 2000ms). */
  streamKillEscalationMs?: number;
  /** Bounded execution timeout in ms for `exec` in local mode (default 60000ms). */
  execTimeoutMs?: number;
}

export function createLocalCommandExecutor(
  env: NodeJS.ProcessEnv,
  options: LocalCommandExecutorOptions = {},
): CommandExecutor {
  const streamKillEscalationMs =
    typeof options.streamKillEscalationMs === 'number' &&
    Number.isFinite(options.streamKillEscalationMs) &&
    options.streamKillEscalationMs >= 10
      ? Math.floor(options.streamKillEscalationMs)
      : DEFAULT_STREAM_KILL_ESCALATION_MS;
  const defaultExecTimeoutMs =
    typeof options.execTimeoutMs === 'number' &&
    Number.isFinite(options.execTimeoutMs) &&
    options.execTimeoutMs >= 10
      ? Math.min(Math.floor(options.execTimeoutMs), MAX_LOCAL_TIMEOUT_MS)
      : DEFAULT_LOCAL_EXEC_TIMEOUT_MS;
  const spawnManagedLocalChild = (req: CommandExecRequest) => {
    const sanitizedEnv = isolateWorkerInstanceEnv(sanitizeLocalCommandEnv(env));
    const shellSpec = resolveCommandShellSpec(req.command, {
      shell: options.shell,
      platform: options.platform,
      env: sanitizedEnv,
    });
    const useProcessGroup = process.platform !== 'win32';
    const spawnOptions = {
      cwd: req.cwd,
      env: sanitizedEnv,
      detached: useProcessGroup,
      windowsHide: true,
      ...(shellSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    };
    // Gate exec on a pipe: EOF before registration (including Kernel SIGKILL)
    // cannot run user code. exec preserves the recorded PID/PGID and start time.
    const envelopeId = req.registerLocalGroup ? crypto.randomUUID() : undefined;
    const child = envelopeId
      ? spawn('/bin/sh', ['-c', 'read -r go && exec "$@" </dev/null', 'leaf-command', shellSpec.bin, ...shellSpec.args], {
          ...spawnOptions, env: { ...sanitizedEnv, [LEAF_ENVELOPE_ID_ENV]: envelopeId },
        })
      : spawn(shellSpec.bin, [...shellSpec.args], { ...spawnOptions, stdio: ['ignore', 'pipe', 'pipe'] });
    if (req.registerLocalGroup && envelopeId && child.pid && child.stdin) {
      child.stdin.on('error', () => {}); // EPIPE if aborted before exec
      try {
        const unregister = req.registerLocalGroup(child.pid, envelopeId);
        child.once('close', unregister);
        child.stdin.end('go\n');
      } catch (err) {
        child.stdin.destroy();
        throw err;
      }
    }
    let killEscalationTimer: NodeJS.Timeout | null = null;

    const killProcessGroup = (sig: NodeJS.Signals) => {
      if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fallback to direct child signal if process group already exited
        }
      }
      try {
        child.kill(sig);
      } catch {}
    };

    const terminateChild = () => {
      killProcessGroup('SIGTERM');
      if (killEscalationTimer === null) {
        killEscalationTimer = setTimeout(() => {
          killEscalationTimer = null;
          killProcessGroup('SIGKILL');
        }, streamKillEscalationMs);
        killEscalationTimer.unref();
      }
    };

    const onAbort = () => {
      terminateChild();
    };
    if (req.signal?.aborted) onAbort();
    else req.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      if (killEscalationTimer !== null) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
      req.signal?.removeEventListener('abort', onAbort);
    };

    return { child, terminateChild, cleanup };
  };

  return {
    mode: 'local',
    exec(req) {
      if (req.signal?.aborted) {
        return Promise.resolve({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: 'aborted' });
      }
      const effectiveTimeoutMs =
        typeof req.timeoutMs === 'number' &&
        Number.isFinite(req.timeoutMs) &&
        req.timeoutMs >= 10
          ? Math.min(Math.floor(req.timeoutMs), MAX_LOCAL_TIMEOUT_MS)
          : defaultExecTimeoutMs;
      return new Promise<CommandExecOutcome>((resolve) => {
        const { child, terminateChild, cleanup } = spawnManagedLocalChild(req);
        let stdout = '';
        let stderr = '';
        let settled = false;
        let timedOut = false;

        const finish = (outcome: CommandExecOutcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(execTimer);
          cleanup();
          resolve(outcome);
        };

        const execTimer = setTimeout(() => {
          timedOut = true;
          terminateChild();
        }, effectiveTimeoutMs);
        execTimer.unref();

        child.stdout.on('data', (d: Buffer) => {
          if (stdout.length < MAX_CMD_OUTPUT_BYTES) stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d: Buffer) => {
          if (stderr.length < MAX_CMD_OUTPUT_BYTES) stderr += d.toString('utf8');
        });
        child.once('error', (err) => {
          finish({ exitCode: -1, signal: null, stdout, stderr: err.message });
        });
        child.once('close', (code, sig) => {
          if (timedOut) {
            const timeoutMsg = `Command timed out after ${effectiveTimeoutMs}ms`;
            const timeoutStderr = stderr ? `${stderr}\n${timeoutMsg}` : timeoutMsg;
            finish({
              exitCode: code !== null && code !== 0 ? code : null,
              signal: sig ?? 'SIGTERM',
              stdout,
              stderr: timeoutStderr.slice(0, MAX_CMD_OUTPUT_BYTES),
            });
            return;
          }
          finish({ exitCode: code, signal: sig, stdout, stderr });
        });
      });
    },
    execStream(req) {
      if (req.signal?.aborted) {
        return Promise.resolve({ exitCode: null, signal: 'SIGTERM', stderrTail: '' });
      }
      return new Promise<CommandStreamExit>((resolve) => {
        const { child, cleanup } = spawnManagedLocalChild(req);
        let stderrTail = '';
        let settled = false;

        const finish = (outcome: CommandStreamExit) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(outcome);
        };

        child.stdout.on('data', (d: Buffer) => {
          try {
            req.onStdoutChunk(d);
          } catch {}
        });
        child.stderr.on('data', (d: Buffer) => {
          const chunkStr = d.toString('utf8');
          stderrTail = (stderrTail + chunkStr).slice(-MAX_CMD_OUTPUT_BYTES);
          try {
            req.onStderrChunk?.(d);
          } catch {}
        });
        child.once('error', (err) => {
          finish({ exitCode: -1, signal: null, stderrTail: (stderrTail || err.message).slice(-MAX_CMD_OUTPUT_BYTES) });
        });
        child.once('close', (code, sig) => {
          finish({ exitCode: code, signal: sig, stderrTail });
        });
      });
    },
  };
}
