// Canonical cross-platform shell command resolver shared across @leaf/execd and @leaf/kernel.
// Uses Node.js `windowsVerbatimArguments: true` with quoted `/d /s /c "${command}"` for `cmd.exe`
// so libuv does not corrupt inner double quotes with `\"`.

import path from 'node:path';
import { lookPath, readEnvVar } from './env-discovery.ts';

export interface ResolveShellCommandOptions {
  readonly shell?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ResolvedShellCommand {
  readonly bin: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: boolean;
}

// Windows PowerShell can otherwise write OEM bytes into execd's UTF-8 pipes.
// Under GUI hosts with CREATE_NO_WINDOW (no console handle), setting [Console]::OutputEncoding
// or [Console]::InputEncoding throws IOException ("The handle is invalid"), so set $OutputEncoding
// independently and guard each Console encoding assignment in its own try/catch.
// Keep the script verbatim in the same argv entry. Never translate && or ||
// or switch dialects based on text that could be inside a string or comment.
function powerShellCommand(bin: string, command: string, _legacy: boolean): ResolvedShellCommand {
  const script = 'try { [Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); } catch { $OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { [Console]::OutputEncoding = $OutputEncoding } catch {}; try { [Console]::InputEncoding = $OutputEncoding } catch {} }\n' + command;
  return { bin, args: ['-NoProfile', '-NonInteractive', '-Command', script] };
}

export function resolveShellCommand(
  command: string,
  options: ResolveShellCommandOptions = {},
): ResolvedShellCommand {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const explicitShell = options.shell?.trim();

  if (platform === 'win32') {
    if (explicitShell) {
      const base = path.win32.basename(explicitShell).toLowerCase();
      if (base === 'pwsh' || base === 'pwsh.exe') {
        return powerShellCommand(explicitShell, command, false);
      }
      if (base === 'powershell' || base === 'powershell.exe') {
        return powerShellCommand(explicitShell, command, true);
      }
      if (base === 'cmd' || base === 'cmd.exe') {
        return { bin: explicitShell, args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true };
      }
      return { bin: explicitShell, args: ['-c', command] };
    }
    const pwsh = lookPath('pwsh.exe', { env, platform: 'win32' });
    if (pwsh) {
      return powerShellCommand(pwsh, command, false);
    }
    const powershell = lookPath('powershell.exe', { env, platform: 'win32' });
    if (powershell) {
      return powerShellCommand(powershell, command, true);
    }
    const comSpec = readEnvVar(env, 'ComSpec', 'win32')?.trim() || 'cmd.exe';
    return { bin: comSpec, args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true };
  }

  return {
    bin: explicitShell || '/bin/sh',
    args: ['-c', command],
  };
}
