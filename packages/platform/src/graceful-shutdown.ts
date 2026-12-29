// Cross-platform graceful shutdown channel:
// - POSIX: listens to SIGTERM and SIGINT.
// - All platforms (crucial on Windows where SIGTERM calls TerminateProcess): listens on stdin
//   for NDJSON `{"cmd":"shutdown","reason":"..."}\n` (and optional EOF when LEAF_SHUTDOWN_ON_STDIN_EOF=1)
//   so child processes can cleanly flush SQLite WAL and close handles before exiting.

import type { ChildProcess } from 'node:child_process';
import { createUtf8LineDecoder } from './stream-lines.ts';

export interface GracefulShutdownStdin {
  isTTY?: boolean;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  off(event: 'end', listener: () => void): unknown;
  off(event: 'error', listener: (err: Error) => void): unknown;
  unref?: () => void;
}

export interface GracefulShutdownProcess {
  on(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
  off(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
  stdin?: GracefulShutdownStdin | null;
}

export interface GracefulShutdownOptions {
  /** Also trigger shutdown on stdin EOF (default: `env.LEAF_SHUTDOWN_ON_STDIN_EOF === '1'`). */
  shutdownOnStdinEof?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Optional process-like signal/stdin target (defaults to global `process`; injectable for tests). */
  proc?: GracefulShutdownProcess;
}

export function installGracefulShutdownListener(
  onShutdown: (reason: string) => void | Promise<void>,
  opts: GracefulShutdownOptions = {},
): () => void {
  const proc: GracefulShutdownProcess = opts.proc ?? process;
  const env = opts.env ?? process.env;
  const onEof = opts.shutdownOnStdinEof ?? env.LEAF_SHUTDOWN_ON_STDIN_EOF === '1';
  let triggered = false;

  const fire = (reason: string) => {
    if (triggered) return;
    triggered = true;
    void onShutdown(reason);
  };

  const onSigTerm = () => fire('SIGTERM');
  const onSigInt = () => fire('SIGINT');
  proc.on('SIGTERM', onSigTerm);
  proc.on('SIGINT', onSigInt);

  let cleanupStdin: (() => void) | null = null;
  const stdin = proc.stdin;
  if (stdin && !stdin.isTTY) {
    const decoder = createUtf8LineDecoder(
      (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed) as { cmd?: unknown; reason?: unknown };
          if (parsed && parsed.cmd === 'shutdown') {
            const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
              ? parsed.reason.trim()
              : 'stdin_shutdown';
            fire(reason);
          }
        } catch {
          // Ignore non-JSON stdin traffic
        }
      },
      { maxLineBytes: 64 * 1024 },
    );

    const onData = (chunk: Buffer | string) => {
      decoder.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    };
    const onEnd = () => {
      decoder.flush();
      if (onEof) fire('stdin_eof');
    };
    const onErr = () => {
      // Non-fatal
    };

    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onErr);
    stdin.unref?.();

    cleanupStdin = () => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onErr);
    };
  }

  return () => {
    proc.off('SIGTERM', onSigTerm);
    proc.off('SIGINT', onSigInt);
    cleanupStdin?.();
  };
}

/**
 * Requests graceful shutdown of a managed child process across POSIX and Windows.
 * Writes `{"cmd":"shutdown"}\n` to piped stdin when available and also sends `SIGTERM` on POSIX.
 */
export function sendGracefulShutdown(child: ChildProcess, reason = 'supervisor_shutdown'): void {
  if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
    try {
      child.stdin.write(`${JSON.stringify({ cmd: 'shutdown', reason })}\n`);
      child.stdin.end();
    } catch {
      // Fall through to signal fallback
    }
  }
  if (process.platform !== 'win32') {
    try {
      child.kill('SIGTERM');
    } catch {
      // Already exited
    }
  }
}
