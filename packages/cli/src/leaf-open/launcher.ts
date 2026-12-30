import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { lookPath } from '../../../platform/src/index.ts';
import { errorMessage, nonEmptyString } from '../cli-output.ts';
import { isLeafDesktopCommandLine } from '../local-lifecycle.ts';
import type { OpenLaunchOutcome, OpenLaunchRequest } from './args.ts';

const execFileAsync = promisify(execFile);

const LAUNCHER_TIMEOUT_MS = 5_000;
const DETACHED_LAUNCH_GRACE_MS = 250;

export function isHeadlessLinuxEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (platform !== 'linux') return false;
  return !nonEmptyString(env.DISPLAY) && !nonEmptyString(env.WAYLAND_DISPLAY);
}

export function resolveRunningDesktopBinary(desktopPid: number, platform: NodeJS.Platform): string | null {
  if (platform !== 'linux' || !Number.isInteger(desktopPid) || desktopPid <= 0) return null;
  try {
    const exePath = fs.readlinkSync(`/proc/${desktopPid}/exe`);
    if (!exePath || exePath.endsWith(' (deleted)')) return null;
    if (!isLeafDesktopCommandLine(exePath)) return null;
    return fs.statSync(exePath).isFile() ? exePath : null;
  } catch {
    return null;
  }
}

export function buildSystemOpenCommand(
  targetUrl: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  lookPathFn: (bin: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null = lookPath,
): { ok: true; command: string; args: readonly string[] } | { ok: false; headless: boolean; reason: string } {
  if (platform === 'darwin') {
    return { ok: true, command: 'open', args: [targetUrl] };
  }
  if (platform === 'win32') {
    // Pass argv directly to rundll32 (shell: false) instead of `cmd /c start` to prevent command injection.
    return { ok: true, command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', targetUrl] };
  }
  if (platform === 'linux') {
    if (isHeadlessLinuxEnv(env, platform)) {
      return { ok: false, headless: true, reason: 'no DISPLAY or WAYLAND_DISPLAY in environment' };
    }
    const opener = lookPathFn('xdg-open', env, platform);
    if (!opener) {
      return { ok: false, headless: true, reason: 'xdg-open not found on PATH' };
    }
    return { ok: true, command: opener, args: [targetUrl] };
  }
  return { ok: false, headless: true, reason: `unsupported platform "${platform}"` };
}

export async function launchWithArgv(req: OpenLaunchRequest): Promise<OpenLaunchOutcome> {
  if (req.platform === 'linux') {
    // On Linux, `xdg-open` and Desktop binaries may stay open or exit immediately; wait a short
    // grace window for immediate spawn/exit errors, then detach cleanly so the CLI never hangs.
    return await new Promise<OpenLaunchOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: OpenLaunchOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(outcome);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(req.command, [...req.args], {
          detached: true,
          stdio: 'ignore',
          shell: false,
          windowsHide: true,
        });
      } catch (err: unknown) {
        finish({ ok: false, reason: errorMessage(err) });
        return;
      }
      child.once('error', (err: NodeJS.ErrnoException) => {
        finish({ ok: false, headless: err.code === 'ENOENT', reason: errorMessage(err) });
      });
      child.once('exit', (code) => {
        if (code === 0) {
          finish({ ok: true });
        } else {
          finish({ ok: false, reason: `${path.basename(req.command)} exited with code ${code ?? 'unknown'}` });
        }
      });
      const timer = setTimeout(() => {
        child.unref();
        finish({ ok: true });
      }, DETACHED_LAUNCH_GRACE_MS);
      timer.unref?.();
    });
  }

  try {
    await execFileAsync(req.command, [...req.args], {
      timeout: LAUNCHER_TIMEOUT_MS,
      windowsHide: true,
    });
    return { ok: true };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { ok: false, headless: code === 'ENOENT', reason: errorMessage(err) };
  }
}

export function buildLaunchCandidates(opts: {
  readonly desktopAlive: boolean;
  readonly desktopPid: number | null;
  readonly deepLink: string | null;
  readonly consoleUrl: string | null;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly lookPathFn: (bin: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  readonly resolveDesktopBinaryFn: (desktopPid: number, platform: NodeJS.Platform) => string | null;
}): { readonly launchCandidates: OpenLaunchRequest[]; readonly headlessReason?: string } {
  const { desktopAlive, desktopPid, deepLink, consoleUrl, platform, env, lookPathFn, resolveDesktopBinaryFn } = opts;
  const launchCandidates: OpenLaunchRequest[] = [];
  let headlessReason: string | undefined;

  if (isHeadlessLinuxEnv(env, platform)) {
    headlessReason = 'no DISPLAY or WAYLAND_DISPLAY in environment';
  } else {
    if (desktopAlive && deepLink) {
      const desktopBin = desktopPid !== null ? resolveDesktopBinaryFn(desktopPid, platform) : null;
      if (desktopBin) {
        launchCandidates.push({
          kind: 'desktop',
          command: desktopBin,
          args: [deepLink],
          targetUrl: deepLink,
          platform,
        });
      }
      const deepLinkCmd = buildSystemOpenCommand(deepLink, platform, env, lookPathFn);
      if (deepLinkCmd.ok) {
        launchCandidates.push({
          kind: 'desktop',
          command: deepLinkCmd.command,
          args: deepLinkCmd.args,
          targetUrl: deepLink,
          platform,
        });
      } else if (!headlessReason) {
        headlessReason = deepLinkCmd.reason;
      }
    }

    if (consoleUrl) {
      const browserCmd = buildSystemOpenCommand(consoleUrl, platform, env, lookPathFn);
      if (browserCmd.ok) {
        launchCandidates.push({
          kind: 'browser',
          command: browserCmd.command,
          args: browserCmd.args,
          targetUrl: consoleUrl,
          platform,
        });
      } else if (!headlessReason) {
        headlessReason = browserCmd.reason;
      }
    }
  }

  return { launchCandidates, ...(headlessReason !== undefined ? { headlessReason } : {}) };
}
