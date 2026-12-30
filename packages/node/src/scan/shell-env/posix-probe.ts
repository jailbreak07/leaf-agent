import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  LEAF_SHELL_PATH_PROBE_ENV,
  buildPosixShellInvocation,
  reapProcessTree,
} from '../../../../platform/src/index.ts';
import { restoreMacosZshenvPathPriority } from './macos-paths.ts';
import {
  createMarkerHitCounter,
  parseFramedEnvJson,
  parseFramedRawValue,
} from './merge-sanitize.ts';
import {
  DEFAULT_TERMINATE_GRACE_MS,
  MAX_CAPTURE_BYTES,
  awaitWithinBudget,
  buildProbeChildEnv,
  type MacosPathHelperFilesOptions,
} from './types.ts';

const POSIX_PROBE_EXIT_DRAIN_MS = 50;

function startMacosZshenvPathProbe(opts: {
  readonly shell: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly terminateGraceMs: number;
  readonly reapProcess?: (pid: number | undefined, graceMs: number) => () => void;
}): { readonly promise: Promise<string | null>; readonly abort: () => void } {
  const marker = `__LEAF_ZPATH_${randomUUID().replaceAll('-', '')}__`;
  const mid = Math.floor(marker.length / 2);
  const partA = `'${marker.slice(0, mid)}'`;
  const partB = `'${marker.slice(mid)}'`;
  const cmd = `__lp_a=${partA}; __lp_b=${partB}; printf '%s%s%s' "$__lp_a$__lp_b" "$PATH" "$__lp_a$__lp_b"`;

  let abortFn = () => {};
  const promise = new Promise<string | null>((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const countMarkerHits = createMarkerHitCounter(marker);
    let cancelReap: (() => void) | null = null;
    let exitDrainTimer: NodeJS.Timeout | null = null;
    let child: ReturnType<typeof spawn>;

    try {
      child = spawn(opts.shell, ['-c', cmd], {
        env: opts.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }

    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    const closePipes = () => {
      child.stdout?.removeAllListeners('data');
      child.stderr?.removeAllListeners('data');
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const terminateGroupGracefully = () => {
      if (opts.reapProcess) {
        cancelReap = opts.reapProcess(child.pid, opts.terminateGraceMs);
      } else {
        cancelReap = reapProcessTree(child.pid, {
          graceMs: opts.terminateGraceMs,
          detached: process.platform !== 'win32',
        });
      }
      const drainTimer = setTimeout(closePipes, opts.terminateGraceMs);
      drainTimer.unref?.();
      child.once('exit', () => {
        clearTimeout(drainTimer);
        closePipes();
        cancelReap?.();
        cancelReap = null;
      });
    };

    const finish = (value: string | null, shouldTerminate: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitDrainTimer) {
        clearTimeout(exitDrainTimer);
        exitDrainTimer = null;
      }
      if (shouldTerminate) {
        terminateGroupGracefully();
      } else {
        closePipes();
        child.unref?.();
      }
      resolve(value);
    };

    abortFn = () => finish(null, true);
    const timer = setTimeout(() => finish(null, true), opts.timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_CAPTURE_BYTES) {
        finish(null, true);
        return;
      }
      chunks.push(chunk);
      if (countMarkerHits(chunk) >= 2) {
        const parsed = parseFramedRawValue(Buffer.concat(chunks).toString('utf8'), marker);
        if (parsed !== null) {
          finish(parsed, false);
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_CAPTURE_BYTES) {
        finish(null, true);
      }
    });

    child.once('error', () => {
      cancelReap?.();
      cancelReap = null;
      finish(null, false);
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      if (code !== 0 || signal !== null) {
        finish(null, false);
        return;
      }
      exitDrainTimer = setTimeout(() => {
        const raw = Buffer.concat(chunks).toString('utf8');
        finish(parseFramedRawValue(raw, marker), false);
      }, POSIX_PROBE_EXIT_DRAIN_MS);
      exitDrainTimer.unref?.();
    });
    child.once('close', (code, signal) => {
      cancelReap?.();
      cancelReap = null;
      if (code !== 0 || signal !== null) {
        finish(null, false);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      finish(parseFramedRawValue(raw, marker), false);
    });
  });

  return { promise, abort: () => abortFn() };
}

export async function runFallbackPosixShellCapture(opts: {
  readonly shell: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly terminateGraceMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly macosPathFiles?: MacosPathHelperFilesOptions;
  /** Test seam: override process-tree reaping when a probe times out. */
  readonly reapProcess?: (pid: number | undefined, graceMs: number) => () => void;
}): Promise<Record<string, string> | null> {
  const startedAt = Date.now();
  const marker = `__LEAF_ENV_${randomUUID().replaceAll('-', '')}__`;
  const mid = Math.floor(marker.length / 2);
  // Concatenate marker at runtime so even `set -x` / `DEBUG`-trap command echoes never emit the literal marker.
  const script = `const m=${JSON.stringify(marker.slice(0, mid))}+${JSON.stringify(marker.slice(mid))};process.stdout.write(m+JSON.stringify(process.env)+m)`;
  const invocation = buildPosixShellInvocation(opts.shell, process.execPath, ['-e', script]);
  const effectivePlatform =
    opts.platform ?? (process.platform === 'win32' ? 'linux' : process.platform);
  const probeEnv = buildProbeChildEnv(opts.env, effectivePlatform);
  const needsElectronNodeMode = typeof process.versions.electron === 'string';
  if (needsElectronNodeMode) {
    probeEnv.ELECTRON_RUN_AS_NODE = '1';
  }
  const terminateGraceMs = Math.max(50, opts.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS);
  const shellBase = path.posix
    .basename(opts.shell.replaceAll('\\', '/'))
    .toLowerCase()
    .replace(/\.exe$/, '');
  const initialPath = typeof probeEnv.PATH === 'string' ? probeEnv.PATH : '';
  const zshenvProbe =
    effectivePlatform === 'darwin' && shellBase === 'zsh'
      ? startMacosZshenvPathProbe({
          shell: opts.shell,
          env: probeEnv,
          timeoutMs: opts.timeoutMs,
          terminateGraceMs,
          reapProcess: opts.reapProcess,
        })
      : null;

  const normalizeCapturedEnv = (
    parsed: Record<string, string> | null,
  ): Record<string, string> | null => {
    if (!parsed) return null;
    if (opts.env[LEAF_SHELL_PATH_PROBE_ENV] === undefined) {
      delete parsed[LEAF_SHELL_PATH_PROBE_ENV];
    }
    if (needsElectronNodeMode) {
      if (opts.env.ELECTRON_RUN_AS_NODE === undefined) {
        delete parsed.ELECTRON_RUN_AS_NODE;
      } else {
        parsed.ELECTRON_RUN_AS_NODE = opts.env.ELECTRON_RUN_AS_NODE;
      }
    }
    return parsed;
  };

  const captured = await new Promise<Record<string, string> | null>((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const countMarkerHits = createMarkerHitCounter(marker);
    let cancelReap: (() => void) | null = null;
    let exitDrainTimer: NodeJS.Timeout | null = null;
    let child: ReturnType<typeof spawn>;

    try {
      child = spawn(opts.shell, invocation.args, {
        env: probeEnv,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      zshenvProbe?.abort();
      resolve(null);
      return;
    }

    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    const closePipes = () => {
      child.stdout?.removeAllListeners('data');
      child.stderr?.removeAllListeners('data');
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const terminateGroupGracefully = () => {
      // Always send SIGTERM first with a grace window before SIGKILL so tools like `pyenv`
      // can execute their exit trap and release rehash locks instead of leaving stale locks.
      if (opts.reapProcess) {
        cancelReap = opts.reapProcess(child.pid, terminateGraceMs);
      } else {
        cancelReap = reapProcessTree(child.pid, {
          graceMs: terminateGraceMs,
          detached: process.platform !== 'win32',
        });
      }
      // Keep draining during cleanup. Closing either pipe can SIGPIPE a shell
      // writing diagnostics before it runs its TERM trap.
      const drainTimer = setTimeout(closePipes, terminateGraceMs);
      drainTimer.unref();
      child.once('exit', () => {
        clearTimeout(drainTimer);
        closePipes();
        cancelReap?.();
        cancelReap = null;
      });
    };

    const finish = (value: Record<string, string> | null, shouldTerminate: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitDrainTimer) {
        clearTimeout(exitDrainTimer);
        exitDrainTimer = null;
      }
      if (value === null) {
        zshenvProbe?.abort();
      }
      if (shouldTerminate) {
        terminateGroupGracefully();
      } else {
        closePipes();
        child.unref?.();
      }
      resolve(value);
    };

    const timer = setTimeout(() => finish(null, true), opts.timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_CAPTURE_BYTES) {
        finish(null, true);
        return;
      }
      chunks.push(chunk);
      if (countMarkerHits(chunk) >= 2) {
        const parsed = normalizeCapturedEnv(
          parseFramedEnvJson(Buffer.concat(chunks).toString('utf8'), marker),
        );
        if (parsed !== null) {
          finish(parsed, false);
        }
      }
    });

    // Silently drain stderr without retaining profile diagnostics (which may contain secrets).
    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_CAPTURE_BYTES) {
        finish(null, true);
      }
    });

    child.once('error', () => {
      cancelReap?.();
      cancelReap = null;
      finish(null, false);
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      if (code !== 0 || signal !== null) {
        finish(null, false);
        return;
      }
      exitDrainTimer = setTimeout(() => {
        const raw = Buffer.concat(chunks).toString('utf8');
        finish(normalizeCapturedEnv(parseFramedEnvJson(raw, marker)), false);
      }, POSIX_PROBE_EXIT_DRAIN_MS);
      exitDrainTimer.unref?.();
    });
    child.once('close', (code, signal) => {
      cancelReap?.();
      cancelReap = null;
      if (code !== 0 || signal !== null) {
        finish(null, false);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      finish(normalizeCapturedEnv(parseFramedEnvJson(raw, marker)), false);
    });
  });

  if (!captured) {
    zshenvProbe?.abort();
    return null;
  }

  if (zshenvProbe && typeof captured.PATH === 'string') {
    const remainingMs = Math.max(0, opts.timeoutMs - (Date.now() - startedAt));
    const zshenvOutcome = await awaitWithinBudget(zshenvProbe.promise, remainingMs, () =>
      zshenvProbe.abort(),
    );
    if (zshenvOutcome.status === 'resolved' && typeof zshenvOutcome.value === 'string') {
      captured.PATH = restoreMacosZshenvPathPriority({
        loginPath: captured.PATH,
        zshenvPath: zshenvOutcome.value,
        initialPath,
        macosPathFiles: opts.macosPathFiles,
      });
    }
  } else {
    zshenvProbe?.abort();
  }

  return captured;
}
