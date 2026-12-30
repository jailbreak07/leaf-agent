import { spawn } from 'node:child_process';
import {
  HARDENED_GIT_DEFAULT_MAX_BYTES, HARDENED_GIT_DEFAULT_TIMEOUT_MS, HARDENED_GIT_MAX_CONCURRENCY,
  HARDENED_GIT_PREFIX_ARGS, buildSafeGitEnv, resolveTrustedGitBinary,
} from './core.ts';

export interface SafeGitRunResult {
  ok: boolean;
  stdout: Buffer;
  timedOut: boolean;
  truncatedBytes: boolean;
  truncatedLines: boolean;
  exitCode: number | null;
}

export interface GitDriverNeutralization {
  safeToRun: boolean;
  configArgs: string[];
  skipReason?: 'unsafe-driver' | 'config-error';
}

let activeGitSpawns = 0;
const gitSpawnWaitQueue: Array<() => void> = [];

function acquireGitSpawnSlot(): Promise<void> {
  if (activeGitSpawns < HARDENED_GIT_MAX_CONCURRENCY) {
    activeGitSpawns += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    gitSpawnWaitQueue.push(resolve);
  });
}

function releaseGitSpawnSlot(): void {
  const next = gitSpawnWaitQueue.shift();
  if (next) {
    next();
    return;
  }
  if (activeGitSpawns > 0) {
    activeGitSpawns -= 1;
  }
}

export async function spawnHardenedGitRaw(
  cwd: string,
  args: readonly string[],
  opts: {
    timeoutMs?: number;
    maxBytes?: number;
    maxLines?: number;
    extraConfigArgs?: readonly string[];
  } = {},
): Promise<SafeGitRunResult> {
  const timeoutMs = opts.timeoutMs ?? HARDENED_GIT_DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? HARDENED_GIT_DEFAULT_MAX_BYTES;
  const maxLines = opts.maxLines;
  const extraConfigArgs = opts.extraConfigArgs ?? [];

  await acquireGitSpawnSlot();

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let truncatedBytes = false;
    let truncatedLines = false;
    let totalBytes = 0;
    let totalLines = 0;
    const chunks: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      releaseGitSpawnSlot();
      const stdout = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
      resolve({
        ok: !timedOut && exitCode === 0,
        stdout,
        timedOut,
        truncatedBytes,
        truncatedLines,
        exitCode,
      });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        resolveTrustedGitBinary(),
        [...HARDENED_GIT_PREFIX_ARGS, ...extraConfigArgs, '-C', cwd, ...args],
        {
          cwd,
          env: buildSafeGitEnv(),
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        },
      );
    } catch {
      finish(null);
      return;
    }

    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    };

    timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled || truncatedBytes || truncatedLines) return;
      let slice = chunk;

      if (maxLines !== undefined) {
        let idx = 0;
        while (idx < slice.length) {
          const nl = slice.indexOf(0x0a, idx);
          if (nl === -1) break;
          totalLines += 1;
          if (totalLines >= maxLines) {
            slice = slice.subarray(0, nl + 1);
            truncatedLines = true;
            break;
          }
          idx = nl + 1;
        }
      }

      if (totalBytes + slice.length > maxBytes) {
        const remaining = Math.max(0, maxBytes - totalBytes);
        slice = slice.subarray(0, remaining);
        truncatedBytes = true;
      }

      if (slice.length > 0) {
        chunks.push(slice);
        totalBytes += slice.length;
      }

      if (truncatedBytes || truncatedLines) {
        killChild();
      }
    });

    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}
