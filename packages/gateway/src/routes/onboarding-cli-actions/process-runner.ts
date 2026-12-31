import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  cliCatalogIdToShortId,
  resolveCodingCliBinaryPath,
  resolvePlatformScanEnv,
} from '../../../../node/src/index.ts';
import {
  readEnvVar,
  readPathEnv,
  redactSecrets,
  withCliRuntimeOnPath,
} from '../../../../platform/src/index.ts';
import {
  ensureDirectoriesBestEffort,
  mergeActionPathValues,
  prependDirToPath,
  sanitizeOnboardingActionEnv,
} from './env.ts';
import {
  MAX_ACTION_INPUT_CHARS,
  type CliOnboardingActionCommandSpec,
  type CliOnboardingActionRunCallbacks,
  type CliOnboardingActionRunnerHandle,
} from './types.ts';

export function defaultCliOnboardingActionRunner(
  spec: CliOnboardingActionCommandSpec,
  opts: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly signal: AbortSignal;
  },
  callbacks: CliOnboardingActionRunCallbacks,
): CliOnboardingActionRunnerHandle {
  const hostPlatform = process.platform;
  const baseSanitizedEnv: NodeJS.ProcessEnv = sanitizeOnboardingActionEnv(opts.env, {
    action: spec.action,
    envUnset: spec.envUnset,
  });
  const sanitizedEnv: NodeJS.ProcessEnv = sanitizeOnboardingActionEnv(opts.env, {
    action: spec.action,
    envUnset: spec.envUnset,
    envAdditions: spec.envAdditions,
  });

  // Preserve entries from `opts.env.PATH` when `spec.envAdditions` also carries an enriched `PATH`.
  const additionsPath = spec.envAdditions
    ? (hostPlatform === 'win32'
        ? readPathEnv(spec.envAdditions as NodeJS.ProcessEnv, 'win32')
        : (readEnvVar(spec.envAdditions as NodeJS.ProcessEnv, 'PATH', hostPlatform) ?? ''))
    : '';
  const basePath =
    hostPlatform === 'win32'
      ? readPathEnv(baseSanitizedEnv, 'win32')
      : (readEnvVar(baseSanitizedEnv, 'PATH', hostPlatform) ?? '');
  const mergedRunnerPath = mergeActionPathValues(additionsPath, basePath, hostPlatform);
  if (mergedRunnerPath) {
    const pathKey =
      hostPlatform === 'win32'
        ? (Object.keys(sanitizedEnv).find((k) => k.toLowerCase() === 'path') ?? 'PATH')
        : 'PATH';
    sanitizedEnv[pathKey] = mergedRunnerPath;
  }

  // Ensure any active `npm_config_prefix` / `npm_config_cache` directories exist and `<prefix>/bin`
  // (POSIX) or `<prefix>` (Windows) is on PATH before spawning `npm install -g`.
  const activeNpmPrefix = readEnvVar(sanitizedEnv, 'NPM_CONFIG_PREFIX', hostPlatform)?.trim() || '';
  const activeNpmCache = readEnvVar(sanitizedEnv, 'NPM_CONFIG_CACHE', hostPlatform)?.trim() || '';
  let activeNpmPrefixBinDir = '';
  if (activeNpmPrefix) {
    if (hostPlatform === 'win32') {
      activeNpmPrefixBinDir = activeNpmPrefix;
      ensureDirectoriesBestEffort([activeNpmPrefix]);
    } else if (path.posix.isAbsolute(activeNpmPrefix)) {
      activeNpmPrefixBinDir = path.posix.join(activeNpmPrefix, 'bin');
      ensureDirectoriesBestEffort([
        activeNpmPrefix,
        activeNpmPrefixBinDir,
        path.posix.join(activeNpmPrefix, 'lib', 'node_modules'),
      ]);
    }
    if (activeNpmPrefixBinDir) {
      const pathKey =
        hostPlatform === 'win32'
          ? (Object.keys(sanitizedEnv).find((k) => k.toLowerCase() === 'path') ?? 'PATH')
          : 'PATH';
      const curPath =
        hostPlatform === 'win32'
          ? readPathEnv(sanitizedEnv, 'win32')
          : (readEnvVar(sanitizedEnv, 'PATH', hostPlatform) ?? '');
      sanitizedEnv[pathKey] = prependDirToPath(curPath, activeNpmPrefixBinDir, hostPlatform);
    }
  }
  if (activeNpmCache) {
    ensureDirectoriesBestEffort([activeNpmCache]);
  }

  const childEnv: NodeJS.ProcessEnv = withCliRuntimeOnPath(spec.command, sanitizedEnv, {
    platform: hostPlatform,
  });

  let settled = false;
  let childExited = false;
  let terminating = false;
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  let resolveExited!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });

  let child: ReturnType<typeof spawn> | null = null;

  const clearTimers = () => {
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (closeFallbackTimer) {
      clearTimeout(closeFallbackTimer);
      closeFallbackTimer = null;
    }
  };

  const closeChildStdin = () => {
    try {
      if (child?.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    } catch {
      // ignore stdin close errors
    }
  };

  const isChildStillAlive = (): boolean =>
    Boolean(child && !childExited && child.exitCode === null && child.signalCode === null);

  const finish = (outcome: { ok: boolean; exitCode: number | null; message?: string }) => {
    if (settled) return;
    settled = true;
    childExited = true;
    clearTimers();
    opts.signal.removeEventListener('abort', onAbort);
    closeChildStdin();
    try {
      callbacks.onFinish(outcome);
    } finally {
      resolveExited();
    }
  };

  const completeFromExit = (code: number | null) => {
    if (opts.signal.aborted) {
      finish({ ok: false, exitCode: code, message: '已取消当前操作' });
      return;
    }
    if (timedOut) {
      finish({
        ok: false,
        exitCode: code,
        message:
          spec.action === 'install'
            ? `${spec.displayName} 安装超时，请检查网络后重试，或复制下方命令在终端执行。`
            : `${spec.displayName} 登录等待超时，若浏览器未弹出或被拦截，请打开上方链接或复制下方命令在终端完成登录。`,
      });
      return;
    }
    if (code === 0) {
      if (spec.action === 'install') {
        const shortId = cliCatalogIdToShortId(spec.cliId);
        let postInstallScanEnv = resolvePlatformScanEnv(childEnv, undefined, hostPlatform);
        if (activeNpmPrefixBinDir) {
          const pathKey =
            hostPlatform === 'win32'
              ? (Object.keys(postInstallScanEnv).find((k) => k.toLowerCase() === 'path') ?? 'PATH')
              : 'PATH';
          const curPath =
            hostPlatform === 'win32'
              ? readPathEnv(postInstallScanEnv, 'win32')
              : (readEnvVar(postInstallScanEnv, 'PATH', hostPlatform) ?? '');
          postInstallScanEnv = {
            ...postInstallScanEnv,
            [pathKey]: prependDirToPath(curPath, activeNpmPrefixBinDir, hostPlatform),
          };
        }
        const installedBin = resolveCodingCliBinaryPath(shortId, postInstallScanEnv, hostPlatform);
        if (!installedBin) {
          finish({
            ok: false,
            exitCode: 0,
            message: `${spec.displayName} 安装脚本已结束，但仍未在本机检测到可执行文件（${shortId}）。可能是下载失败或安装未生效，请查看日志或复制下方命令在终端手动安装。`,
          });
          return;
        }
      }
      finish({
        ok: true,
        exitCode: 0,
        message:
          spec.action === 'install'
            ? `${spec.displayName} 安装完成，正在自动刷新扫描与模型列表…`
            : `${spec.displayName} 登录完成，正在自动刷新模型列表…`,
      });
      return;
    }
    finish({
      ok: false,
      exitCode: code,
      message:
        spec.action === 'install'
          ? `${spec.displayName} 安装失败（退出码 ${code ?? '未知'}），可能是脚本下载失败或网络受限，请查看日志或复制下方命令在终端执行。`
          : `${spec.displayName} 登录未完成（退出码 ${code ?? '未知'}），请查看日志或复制下方命令在终端完成登录。`,
    });
  };

  const scheduleCloseFallbackAfterExit = (code: number | null) => {
    if (settled || closeFallbackTimer) return;
    closeFallbackTimer = setTimeout(() => {
      closeFallbackTimer = null;
      if (settled) return;
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
        // ignore stdio destroy errors
      }
      completeFromExit(code);
    }, 50);
    closeFallbackTimer.unref?.();
  };

  const terminateChild = () => {
    closeChildStdin();
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (!isChildStillAlive()) {
      if (childExited && !settled) {
        scheduleCloseFallbackAfterExit(child?.exitCode ?? null);
      }
      return;
    }
    if (terminating) return;
    terminating = true;
    try {
      child!.kill('SIGTERM');
    } catch {
      // ignore kill error
    }
    killTimer = setTimeout(() => {
      killTimer = null;
      if (isChildStillAlive()) {
        try {
          child!.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 2_000);
    killTimer.unref?.();
  };

  function onAbort() {
    terminateChild();
  }

  if (opts.signal.aborted) {
    finish({ ok: false, exitCode: null, message: '已取消当前操作' });
    return {
      cancel: () => exited,
      exited,
    };
  }

  try {
    child = spawn(spec.command, [...spec.args], {
      cwd: opts.cwd,
      env: childEnv,
      stdio: [spec.acceptsStdinInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments),
    });
  } catch (err: unknown) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    finish({
      ok: false,
      exitCode: null,
      message: `无法启动 ${spec.displayName} ${spec.action === 'install' ? '安装' : '登录'}进程（${msg}），请复制下方命令在终端执行。`,
    });
    return {
      cancel: () => exited,
      exited,
    };
  }

  child.stdin?.on('error', () => {
    // Ignore EPIPE / broken pipe if child exits before consuming stdin
  });

  opts.signal.addEventListener('abort', onAbort, { once: true });

  // Timeout terminates the child process and waits for actual process exit before
  // invoking finish() so callers holding credential locks never release them while
  // the timed-out login subprocess is still running.
  timeoutTimer = setTimeout(() => {
    timeoutTimer = null;
    if (settled) return;
    timedOut = true;
    terminateChild();
  }, spec.timeoutMs);
  timeoutTimer.unref?.();

  child.stdout?.on('data', (chunk: Buffer | string) => {
    if (settled || timedOut || opts.signal.aborted) return;
    callbacks.onOutput(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    if (settled || timedOut || opts.signal.aborted) return;
    callbacks.onOutput(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  });
  child.on('error', (err: Error) => {
    finish({
      ok: false,
      exitCode: null,
      message: `${spec.displayName} ${spec.action === 'install' ? '安装' : '登录'}进程启动失败（${redactSecrets(err.message)}），请复制下方命令在终端执行。`,
    });
  });
  child.on('exit', (code) => {
    childExited = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if ((terminating || timedOut || opts.signal.aborted) && !settled) {
      scheduleCloseFallbackAfterExit(code);
    }
  });
  child.on('close', (code) => {
    completeFromExit(code);
  });

  const handle: CliOnboardingActionRunnerHandle = {
    cancel: () => {
      terminateChild();
      return exited;
    },
    exited,
    ...(spec.acceptsStdinInput
      ? {
          submitInput: (rawInput: string): boolean => {
            if (settled || timedOut || terminating || opts.signal.aborted || !isChildStillAlive()) {
              return false;
            }
            const stdin = child?.stdin;
            if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
            const cleaned = rawInput.trim();
            if (!cleaned || cleaned.length > MAX_ACTION_INPUT_CHARS || /[\r\n\0]/.test(cleaned)) {
              return false;
            }
            try {
              stdin.write(`${cleaned}\n`);
              return true;
            } catch {
              return false;
            }
          },
        }
      : {}),
  };
  return handle;
}
