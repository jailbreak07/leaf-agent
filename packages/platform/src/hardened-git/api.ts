import { spawnSync } from 'node:child_process';
import {
  HARDENED_GIT_DEFAULT_MAX_BYTES, HARDENED_GIT_DEFAULT_TIMEOUT_MS, HARDENED_GIT_PREFIX_ARGS,
  buildSafeGitEnv, buildTrustedGitLfsConfigArgs, repoUsesGitLfsSync,
  resolveTrustedGitBinary,
} from './core.ts';
import { GIT_DRIVER_CONFIG_QUERY_ARGS, collectNeutralizedGitDriverArgs, parseDriverConfigResult } from './cache.ts';
import { spawnHardenedGitRaw } from './runner.ts';
import type { SafeGitRunResult } from './runner.ts';

function needsDriverNeutralization(args: readonly string[], explicit?: boolean): boolean {
  // Both commands can consult repository-defined drivers even for read-only probes.
  return explicit === true || args[0] === 'status' || args[0] === 'diff';
}

function failedGitRun(timedOut = false): SafeGitRunResult {
  return {
    ok: false, stdout: Buffer.alloc(0), timedOut,
    truncatedBytes: false, truncatedLines: false, exitCode: null,
  };
}

/** For synchronous callers only. The config check and command share one timeout budget. */
export function runHardenedGitSync(
  cwd: string,
  args: readonly string[],
  opts: {
    timeoutMs?: number;
    maxBytes?: number;
    neutralizeDrivers?: boolean;
    allowTrustedGitLfs?: boolean;
    lfsEnv?: NodeJS.ProcessEnv;
  } = {},
): SafeGitRunResult {
  const deadline = performance.now() + (opts.timeoutMs ?? HARDENED_GIT_DEFAULT_TIMEOUT_MS);
  const run = (cmd: readonly string[], maxBuffer: number, extraConfigArgs: string[] = []): SafeGitRunResult => {
    const timeout = Math.floor(deadline - performance.now());
    if (timeout < 1) return failedGitRun(true);
    const result = spawnSync(resolveTrustedGitBinary(), [...HARDENED_GIT_PREFIX_ARGS, ...extraConfigArgs, '-C', cwd, ...cmd], {
      env: buildSafeGitEnv(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      timeout, killSignal: 'SIGKILL', maxBuffer,
    });
    const error = (result.error as NodeJS.ErrnoException | undefined)?.code;
    return {
      ok: !result.error && result.status === 0,
      stdout: result.stdout ?? Buffer.alloc(0),
      timedOut: error === 'ETIMEDOUT',
      truncatedBytes: error === 'ENOBUFS',
      truncatedLines: false,
      exitCode: result.error ? null : result.status,
    };
  };
  let extraConfigArgs: string[] = [];
  if (needsDriverNeutralization(args, opts.neutralizeDrivers)) {
    const probe = run(GIT_DRIVER_CONFIG_QUERY_ARGS, 256 * 1024);
    const neutralized = parseDriverConfigResult(probe);
    if (!neutralized.safeToRun) return failedGitRun(probe.timedOut);
    if (opts.allowTrustedGitLfs && repoUsesGitLfsSync(cwd)) {
      const trustedLfsArgs = buildTrustedGitLfsConfigArgs(process.platform, opts.lfsEnv ?? process.env);
      extraConfigArgs = trustedLfsArgs.length > 0
        ? [...neutralized.configArgs, ...trustedLfsArgs]
        : neutralized.configArgs;
    } else {
      extraConfigArgs = neutralized.configArgs;
    }
  }
  return run(args, opts.maxBytes ?? HARDENED_GIT_DEFAULT_MAX_BYTES, extraConfigArgs);
}

export async function runHardenedGit(
  cwd: string,
  args: readonly string[],
  opts: {
    timeoutMs?: number;
    maxBytes?: number;
    maxLines?: number;
    neutralizeDrivers?: boolean;
    allowTrustedGitLfs?: boolean;
    lfsEnv?: NodeJS.ProcessEnv;
    configTimeoutMs?: number;
  } = {},
): Promise<SafeGitRunResult> {
  let extraConfigArgs: readonly string[] = [];
  if (needsDriverNeutralization(args, opts.neutralizeDrivers)) {
    const neutralized = await collectNeutralizedGitDriverArgs(cwd, {
      timeoutMs: opts.configTimeoutMs ?? opts.timeoutMs,
    });
    if (!neutralized.safeToRun) return failedGitRun();
    if (opts.allowTrustedGitLfs && repoUsesGitLfsSync(cwd)) {
      const trustedLfsArgs = buildTrustedGitLfsConfigArgs(process.platform, opts.lfsEnv ?? process.env);
      extraConfigArgs = trustedLfsArgs.length > 0
        ? [...neutralized.configArgs, ...trustedLfsArgs]
        : neutralized.configArgs;
    } else {
      extraConfigArgs = neutralized.configArgs;
    }
  }
  return spawnHardenedGitRaw(cwd, args, { ...opts, extraConfigArgs });
}
