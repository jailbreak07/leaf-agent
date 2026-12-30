import {
  readEnvVar,
  resolveEnvWithSystemProxyFallback,
} from '../../../../platform/src/index.ts';
import { resolveMacosFallbackPath, runLaunchctlGetPath } from './macos-paths.ts';
import { pickHydratedCacheableEnv } from './merge-sanitize.ts';
import { runFallbackPosixShellCapture } from './posix-probe.ts';
import {
  LAUNCHCTL_RESERVE_MAX_MS,
  LAUNCHCTL_TIMEOUT_MS,
  REG_QUERY_TIMEOUT_MS,
  awaitWithinBudget,
  isTimeoutLikeError,
  type BudgetOutcome,
  type HydrateUserEnvironmentOptions,
  type HydratedEnvSource,
  type ProbeOutcome,
} from './types.ts';
import {
  combineWindowsCapturedEnvs,
  hydrateWindowsRegistryEnv,
  runWindowsGitBashPathCapture,
  runWindowsPowerShellProfileCapture,
  runWindowsRegQuery,
} from './windows-discovery.ts';

export async function probeUserEnvironmentWithinDeadline(opts: {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly timeoutMs: number;
  readonly terminateGraceMs: number;
  readonly now: () => number;
  readonly oemCodePage?: string | number | null;
  readonly oarShellCapture?: HydrateUserEnvironmentOptions['oarShellCapture'];
  readonly posixShellCapture?: HydrateUserEnvironmentOptions['posixShellCapture'];
  readonly launchctlPathProbe?: HydrateUserEnvironmentOptions['launchctlPathProbe'];
  readonly macosPathFiles?: HydrateUserEnvironmentOptions['macosPathFiles'];
  readonly regQueryRunner?: HydrateUserEnvironmentOptions['regQueryRunner'];
  readonly windowsPowerShellCapture?: HydrateUserEnvironmentOptions['windowsPowerShellCapture'];
  readonly windowsGitBashCapture?: HydrateUserEnvironmentOptions['windowsGitBashCapture'];
}): Promise<ProbeOutcome> {
  const { baseEnv, platform, timeoutMs, terminateGraceMs, now } = opts;
  const deadlineMs = now() + timeoutMs;
  const remainingBudgetMs = (): number => Math.max(0, deadlineMs - now());

  let captured: Record<string, string> | null = null;
  let source: HydratedEnvSource = 'fallback';

  if (platform === 'win32') {
    const hasAnyWindowsSeam = Boolean(
      opts.regQueryRunner || opts.windowsPowerShellCapture || opts.windowsGitBashCapture,
    );
    const shouldRunReg =
      Boolean(opts.regQueryRunner) || (!hasAnyWindowsSeam && process.platform === 'win32');
    const shouldRunPs =
      Boolean(opts.windowsPowerShellCapture) || (!hasAnyWindowsSeam && process.platform === 'win32');
    const shouldRunGitBash =
      Boolean(opts.windowsGitBashCapture) || (!hasAnyWindowsSeam && process.platform === 'win32');

    const budget = remainingBudgetMs();
    if (budget > 0) {
      const regPromise = shouldRunReg
        ? hydrateWindowsRegistryEnv(
            baseEnv,
            remainingBudgetMs,
            opts.regQueryRunner ?? runWindowsRegQuery,
            opts.oemCodePage,
          ).catch(() => null)
        : Promise.resolve(null);

      const psRunner =
        opts.windowsPowerShellCapture ??
        ((p) => runWindowsPowerShellProfileCapture({ ...p, oemCodePage: opts.oemCodePage }));
      const psPromise = shouldRunPs
        ? awaitWithinBudget(
            Promise.resolve().then(() => psRunner({ env: baseEnv, timeoutMs: remainingBudgetMs() })),
            budget,
          ).then((res) => (res.status === 'resolved' ? res.value : null))
        : Promise.resolve(null);

      const gitBashRunner =
        opts.windowsGitBashCapture ??
        ((p) => runWindowsGitBashPathCapture({ ...p, oemCodePage: opts.oemCodePage }));
      const gitBashPromise = shouldRunGitBash
        ? awaitWithinBudget(
            Promise.resolve().then(() => gitBashRunner({ env: baseEnv, timeoutMs: remainingBudgetMs() })),
            budget,
          ).then((res) => (res.status === 'resolved' ? res.value : null))
        : Promise.resolve(null);

      const [regEnv, psEnv, gitBashSegments] = await Promise.all([
        regPromise,
        psPromise,
        gitBashPromise,
      ]);
      const combined = combineWindowsCapturedEnvs(psEnv, gitBashSegments, regEnv, baseEnv);
      captured = combined.captured;
      source = combined.source;
    }
  } else {
    // On macOS, reserve a small bounded slice for `launchctl getenv PATH` so a hung login shell
    // still falls back within the shared deadline without exceeding `timeoutMs`.
    const launchctlReserveMs =
      platform === 'darwin' ? Math.min(LAUNCHCTL_RESERVE_MAX_MS, Math.floor(timeoutMs * 0.2)) : 0;
    let shellStepTimedOut = false;

    const applyOarOutcome = (
      outcome: BudgetOutcome<{ env: Record<string, string | null> }>,
    ): void => {
      if (outcome.status === 'resolved') {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(outcome.value.env)) {
          if (typeof v === 'string') clean[k] = v;
        }
        if (Object.keys(clean).length > 0) {
          captured = clean;
          source = 'oar_shell';
        }
      } else if (outcome.status === 'timed_out' || isTimeoutLikeError(outcome.error)) {
        shellStepTimedOut = true;
      }
    };

    // 1. Optional test/caller seam for custom OAR-shaped shell capture.
    // Default POSIX path skips importing `@botiverse/oar` (which pulls 400+ files on cold start)
    // and goes directly to the built-in bounded login-shell capture below.
    if (opts.oarShellCapture) {
      const stepBudget = Math.max(0, remainingBudgetMs() - launchctlReserveMs);
      if (stepBudget > 0) {
        applyOarOutcome(
          await awaitWithinBudget(
            Promise.resolve().then(() => opts.oarShellCapture!({ timeoutMs: stepBudget })),
            stepBudget,
          ),
        );
      }
    }

    // 2. Built-in bounded POSIX / Fish / Nushell / PowerShell login shell capture with SIGTERM grace
    // Skip when Step 1 seam already timed out on the user's login shell or shared budget is exhausted.
    if (!captured && !shellStepTimedOut) {
      const stepBudget = Math.max(0, remainingBudgetMs() - launchctlReserveMs);
      if (stepBudget > 0) {
        const shell =
          readEnvVar(baseEnv, 'SHELL', platform)?.trim() ||
          (platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
        const runner = opts.posixShellCapture ?? runFallbackPosixShellCapture;
        const outcome = await awaitWithinBudget(
          Promise.resolve().then(() =>
            runner({
              shell,
              env: baseEnv,
              timeoutMs: stepBudget,
              terminateGraceMs,
              platform,
              macosPathFiles: opts.macosPathFiles,
            }),
          ),
          stepBudget,
        );
        if (outcome.status === 'resolved' && outcome.value && Object.keys(outcome.value).length > 0) {
          captured = outcome.value;
          source = 'posix_shell';
        }
      }
    }

    // 3. macOS fallback: `launchctl getenv PATH` + `/etc/paths(.d)` & existing user/Homebrew CLI dirs
    // (strictly bounded by remaining shared deadline)
    if (!captured && platform === 'darwin') {
      const stepBudget = Math.min(remainingBudgetMs(), LAUNCHCTL_TIMEOUT_MS);
      if (stepBudget > 0) {
        const hasCustomLaunchctlSeam = Boolean(opts.launchctlPathProbe);
        const launchctlRunner =
          opts.launchctlPathProbe ??
          ((budgetMs: number) => runLaunchctlGetPath(budgetMs, baseEnv, opts.macosPathFiles));
        const outcome = await awaitWithinBudget(
          Promise.resolve().then(() => launchctlRunner(stepBudget)),
          stepBudget,
        );
        if (outcome.status === 'resolved' && outcome.value !== null) {
          const trimmed = outcome.value.trim();
          const resolvedPath =
            trimmed ||
            (hasCustomLaunchctlSeam
              ? resolveMacosFallbackPath(baseEnv, opts.macosPathFiles)
              : null);
          if (resolvedPath) {
            captured = { PATH: resolvedPath };
            source = 'macos_launchctl';
          }
        }
      }
    }
  }

  return {
    capturedEnv: captured,
    cacheableEnv: captured ? pickHydratedCacheableEnv(captured, platform) : null,
    source: captured ? source : 'fallback',
  };
}

export async function applySystemProxyFallbackIfNeeded(params: {
  readonly merged: { env: NodeJS.ProcessEnv; appliedKeys: string[] };
  readonly platform: NodeJS.Platform;
  readonly budgetMs: number;
  readonly bypassCache?: boolean;
  readonly oemCodePage?: string | number | null;
  readonly oarShellCapture?: HydrateUserEnvironmentOptions['oarShellCapture'];
  readonly posixShellCapture?: HydrateUserEnvironmentOptions['posixShellCapture'];
  readonly launchctlPathProbe?: HydrateUserEnvironmentOptions['launchctlPathProbe'];
  readonly macosPathFiles?: HydrateUserEnvironmentOptions['macosPathFiles'];
  readonly scutilRunner?: HydrateUserEnvironmentOptions['scutilRunner'];
  readonly regQueryRunner?: HydrateUserEnvironmentOptions['regQueryRunner'];
  readonly windowsPowerShellCapture?: HydrateUserEnvironmentOptions['windowsPowerShellCapture'];
  readonly windowsGitBashCapture?: HydrateUserEnvironmentOptions['windowsGitBashCapture'];
}): Promise<{ env: NodeJS.ProcessEnv; appliedKeys: string[] }> {
  const { merged, platform, budgetMs } = params;
  if (budgetMs <= 0) return merged;

  let shouldProbeSystemProxy = false;
  if (platform === 'darwin') {
    const hasPosixCaptureSeam = Boolean(
      params.oarShellCapture ||
        params.posixShellCapture ||
        params.launchctlPathProbe ||
        params.macosPathFiles,
    );
    shouldProbeSystemProxy =
      Boolean(params.scutilRunner) || (!hasPosixCaptureSeam && process.platform === 'darwin');
  } else if (platform === 'win32') {
    const hasWindowsCaptureSeam = Boolean(
      params.regQueryRunner || params.windowsPowerShellCapture || params.windowsGitBashCapture,
    );
    shouldProbeSystemProxy =
      Boolean(params.regQueryRunner) || (!hasWindowsCaptureSeam && process.platform === 'win32');
  }
  if (!shouldProbeSystemProxy) return merged;

  const outcome = await awaitWithinBudget(
    resolveEnvWithSystemProxyFallback(merged.env, {
      platform,
      timeoutMs: Math.min(budgetMs, REG_QUERY_TIMEOUT_MS),
      bypassCache: Boolean(params.bypassCache),
      ...(params.scutilRunner ? { scutilRunner: params.scutilRunner } : {}),
      ...(params.regQueryRunner ? { regQueryRunner: params.regQueryRunner } : {}),
      ...(params.oemCodePage !== undefined ? { oemCodePage: params.oemCodePage } : {}),
    }),
    budgetMs,
  );
  if (outcome.status !== 'resolved' || outcome.value === merged.env) {
    return merged;
  }

  const nextEnv = outcome.value;
  const appliedSet = new Set(merged.appliedKeys);
  const nextApplied = [...merged.appliedKeys];
  for (const [k, v] of Object.entries(nextEnv)) {
    if (typeof v === 'string' && v !== merged.env[k] && !appliedSet.has(k)) {
      appliedSet.add(k);
      nextApplied.push(k);
    }
  }
  return { env: nextEnv, appliedKeys: nextApplied };
}
