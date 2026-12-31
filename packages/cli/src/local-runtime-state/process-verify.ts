import { execFile as execFileCb, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isProcessAlive,
  isZombieState,
  readProcessIdentity,
  reapProcessTree,
  verifyProcessIdentity,
  type ProcessIdentity,
} from '../../../platform/src/index.ts';
import { UP_VALUE_FLAGS } from '../config.ts';
import type { LocalInlineRuntimeState } from './state-file.ts';

const execFile = promisify(execFileCb);

function resolveWindowsPowerShellExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const sysRoot = env.SystemRoot?.trim() || env.WINDIR?.trim();
  if (sysRoot && process.platform === 'win32') {
    const candidate = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'powershell.exe';
}

export type InspectProcessCmdlineExecFile = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide?: boolean },
) => Promise<{ stdout: string | Buffer }>;

export async function inspectProcessCmdline(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  opts: { execFileFn?: InspectProcessCmdlineExecFile; preserveArgv?: boolean } = {},
): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const runExecFile: InspectProcessCmdlineExecFile =
    opts.execFileFn ?? ((file, args, options) => execFile(file, args, options));
  if (platform === 'linux') {
    try {
      const raw = await fsp.readFile(`/proc/${pid}/cmdline`, 'utf8');
      const text = opts.preserveArgv ? raw.replace(/\0$/, '') : raw.replace(/\0+/g, ' ').trim();
      return text || null;
    } catch {
      return null;
    }
  }
  if (platform === 'darwin') {
    try {
      // macOS `ps` defaults to an 80-column command field. Runtime entrypoints
      // inside an app bundle (and AppTranslocation paths) routinely exceed that
      // limit, so ask for unlimited width explicitly before validating the leaf
      // instance marker.
      const { stdout } = await runExecFile('ps', ['-ww', '-p', String(pid), '-o', 'command='], {
        timeout: 2_000,
        maxBuffer: 256 * 1024,
      });
      const text = String(stdout ?? '').trim();
      return text || null;
    } catch {
      return null;
    }
  }
  if (platform === 'win32') {
    try {
      const psScript = [
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}";`,
        'if ($p -and $p.CommandLine) { [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($p.CommandLine)) }',
      ].join(' ');
      const { stdout } = await runExecFile(
        resolveWindowsPowerShellExecutable(),
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          timeout: 5_000,
          maxBuffer: 256 * 1024,
          windowsHide: true,
        },
      );
      const raw = String(stdout ?? '').trim();
      if (!raw) return null;
      const decoded = Buffer.from(raw, 'base64').toString('utf8').trim();
      return decoded || null;
    } catch {
      return null;
    }
  }
  return null;
}

const NODE_EXECUTABLE = /(?:^|[/\\])node(?:\.exe|js)?$/i;
const LEAF_ENTRY = /(?:^|[/\\])(?:(?:leaf(?:-agent)?|desktop-runtime)\.mjs|packages[/\\]cli[/\\](?:src|dist)[/\\](?:leaf|supervisor|local-inline)\.[tj]s)$/i;
const NODE_OPTIONS_WITH_VALUE = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions',
  '--env-file', '--env-file-if-exists',
]);

export function isLeafRuntimeCommandLine(cmdline: string, processCwd?: string): boolean {
  // Linux provides exact argument boundaries. ps and Windows may quote paths,
  // and macOS ps also prints unquoted app bundle paths containing spaces.
  const exact = cmdline.includes('\0');
  const args = exact ? cmdline.split('\0') : cmdline.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const unquote = (arg: string) => exact ? arg : arg.replace(/^(["'])(.*)\1$/, '$2');
  let i = 0;
  function readPath(expected: RegExp): string {
    let token = args[i++] ?? '';
    if (exact || !/^(?:[a-z]:)?[/\\]/i.test(token)) return unquote(token);
    while (!expected.test(token) && args[i]) {
      if (/^(?:up$|[-"'/\\]|[a-z]:[/\\])/i.test(args[i]!)) break;
      token += ' ' + args[i++];
    }
    return token;
  }
  if (!NODE_EXECUTABLE.test(readPath(NODE_EXECUTABLE))) return false;
  while (args[i] && unquote(args[i]!).startsWith('-')) {
    const flag = unquote(args[i++]!);
    if (flag === '--') break;
    if (/^(?:-|-[epc]|--(?:eval|print|check|test|run)(?:=.*)?)$/.test(flag)) return false;
    if (NODE_OPTIONS_WITH_VALUE.has(flag)) i++;
  }

  // Only the entry script identifies the runtime. Later arguments can name
  // Leaf files even when Node is running an unrelated program.
  const script = readPath(/\.[cm]?[jt]s$/i);
  // Leaf accepts options before the verb. Don't mistake an option value
  // (e.g. --data-dir up) or another command's argument for the verb.
  while (args[i] && unquote(args[i]!).startsWith('--')) {
    const flag = unquote(args[i++]!);
    if (flag === '--') break;
    const eq = flag.indexOf('=');
    const key = flag.slice(2, eq < 0 ? undefined : eq);
    if (key === 'json') continue;
    if (!UP_VALUE_FLAGS.has(key)) return false;
    const value = eq < 0 ? unquote(args[i++] ?? '') : flag.slice(eq + 1);
    if (!value.trim() || (eq < 0 && value.startsWith('-'))) return false;
  }
  const defaultUp = i === args.length && /(?:^|[/\\])leaf-agent(?:\.mjs)?$/i.test(script);
  if (!defaultUp && unquote(args[i] ?? '') !== 'up') return false;
  if (LEAF_ENTRY.test(script)) return true;
  try {
    // Resolve a relative node_modules/.bin launcher only against the target's
    // cwd, never the directory where the user happened to run leaf stop.
    let entry = script;
    if (!path.isAbsolute(entry)) {
      if (!processCwd || !/(?:^|\/)leaf(?:-agent)?$/.test(entry)) return false;
      entry = path.resolve(fs.realpathSync(processCwd), entry);
    }
    return /[/\\]bin[/\\](?:leaf(?:-agent)?|desktop-runtime)\.mjs$/.test(fs.realpathSync(entry));
  } catch {
    return false;
  }
}

export async function verifyLeafRuntimeProcess(
  pid: number,
  opts: {
    platform?: NodeJS.Platform;
    inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
  } = {},
): Promise<{ verified: boolean; cmdline: string | null; reason?: string }> {
  const platform = opts.platform ?? process.platform;
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return { verified: false, cmdline: null, reason: `Invalid target PID ${pid}` };
  }
  if (!isProcessAlive(pid)) {
    return { verified: false, cmdline: null, reason: `Process ${pid} is not running` };
  }
  const raw = opts.inspectCmdline
    ? await opts.inspectCmdline(pid, platform)
    : await inspectProcessCmdline(pid, platform, { preserveArgv: true });
  if (raw !== null) {
    const cmdline = raw.replaceAll('\0', ' ');
    const processCwd = platform === 'linux' && raw.includes('\0') ? `/proc/${pid}/cwd` : undefined;
    if (isLeafRuntimeCommandLine(raw, processCwd)) {
      return { verified: true, cmdline };
    }
    return {
      verified: false,
      cmdline,
      reason: `PID ${pid} command line (${cmdline.slice(0, 120)}) does not look like a Leaf Agent runtime`,
    };
  }
  return {
    verified: false,
    cmdline: null,
    reason: `Unable to verify PID ${pid} command line safely`,
  };
}

const LEAF_DESKTOP_EXECUTABLE =
  /(?:^|[/\\])leaf-desktop(?:\.exe)?$|[/\\]Leaf Agent\.app[/\\]Contents[/\\]MacOS[/\\](?:leaf-desktop|Leaf Agent)$|[/\\]Leaf Agent[/\\]Leaf Agent\.exe$/i;

export function isLeafDesktopCommandLine(cmdline: string): boolean {
  const exact = cmdline.includes('\0');
  const args = exact ? cmdline.split('\0') : cmdline.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  if (args.length === 0) return false;
  const unquote = (arg: string) => (exact ? arg : arg.replace(/^(["'])(.*)\1$/, '$2'));
  let token = args[0] ?? '';
  if (exact || !/^(?:[a-z]:)?[/\\]/i.test(token)) {
    return LEAF_DESKTOP_EXECUTABLE.test(unquote(token));
  }
  // Unquoted absolute paths (e.g. macOS `ps` or Windows without quotes) may contain spaces.
  let i = 1;
  while (!LEAF_DESKTOP_EXECUTABLE.test(token) && i < args.length) {
    if (/\.(?:exe|com|bat|cmd|sh|py|mjs|cjs|js)$/i.test(token)) break;
    if (/(?:^|\/)s?bin\/[^/]+$/i.test(token)) break;
    const next = args[i]!;
    if (/^(?:[-"'/\\]|[a-z]:[/\\])/i.test(next)) break;
    token += ' ' + next;
    i++;
  }
  return LEAF_DESKTOP_EXECUTABLE.test(token);
}

export async function verifyLeafDesktopProcess(
  pid: number,
  opts: {
    platform?: NodeJS.Platform;
    inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
  } = {},
): Promise<{ verified: boolean; cmdline: string | null; reason?: string }> {
  const platform = opts.platform ?? process.platform;
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return { verified: false, cmdline: null, reason: `Invalid target desktop PID ${pid}` };
  }
  if (!isProcessAlive(pid)) {
    return { verified: false, cmdline: null, reason: `Desktop process ${pid} is not running` };
  }
  const raw = opts.inspectCmdline
    ? await opts.inspectCmdline(pid, platform)
    : await inspectProcessCmdline(pid, platform, { preserveArgv: true });
  if (raw !== null) {
    const cmdline = raw.replaceAll('\0', ' ');
    if (isLeafDesktopCommandLine(raw)) {
      return { verified: true, cmdline };
    }
    return {
      verified: false,
      cmdline,
      reason: `PID ${pid} command line (${cmdline.slice(0, 120)}) does not look like Leaf Agent Desktop`,
    };
  }
  return {
    verified: false,
    cmdline: null,
    reason: `Unable to verify desktop PID ${pid} command line safely`,
  };
}

function resolvePosixPsExecutable(): string {
  for (const candidate of ['/bin/ps', '/usr/bin/ps']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'ps';
}

export function isPosixZombieStatOutput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const firstToken = trimmed.split(/\s+/)[0] ?? '';
  return isZombieState(firstToken) || trimmed.toLowerCase().includes('<defunct>');
}

function readPosixPsStat(pid: number): string | null {
  try {
    const res = spawnSync(resolvePosixPsExecutable(), ['-p', String(pid), '-o', 'stat='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 2_000,
    });
    return res.status === 0 && typeof res.stdout === 'string' ? res.stdout : null;
  } catch {
    return null;
  }
}

export function ownerAlive(
  state: LocalInlineRuntimeState,
  opts: {
    platform?: NodeJS.Platform;
    readIdentity?: (pid: number) => ProcessIdentity | null;
    probePsStat?: (pid: number) => string | null;
  } = {},
): boolean {
  if (!isProcessAlive(state.pid)) return false;
  const platform = opts.platform ?? process.platform;
  if (!state.ownerStartTime) {
    if (platform !== 'win32') {
      const identity = opts.readIdentity
        ? opts.readIdentity(state.pid)
        : readProcessIdentity(state.pid, { platform });
      if (identity && isZombieState(identity.state)) return false;
      if ((!identity || !identity.state) && (!opts.readIdentity || opts.probePsStat)) {
        const statOut = opts.probePsStat ? opts.probePsStat(state.pid) : readPosixPsStat(state.pid);
        if (statOut !== null && isPosixZombieStatOutput(statOut)) return false;
      }
    }
    return true;
  }
  const identity = opts.readIdentity
    ? opts.readIdentity(state.pid)
    : readProcessIdentity(state.pid, opts.platform ? { platform: opts.platform } : undefined);
  return identity !== null && !isZombieState(identity.state) && identity.startTime === state.ownerStartTime;
}

export async function reapOrphans(state: LocalInlineRuntimeState): Promise<boolean> {
  if (!state.instance || !state.children?.length) return false;
  let stopped = false;
  for (const child of [...state.children].reverse()) {
    const current = readProcessIdentity(child.pid);
    if (!current && isProcessAlive(child.pid)) throw new Error(`Cannot identify PID ${child.pid}`);
    if (!verifyProcessIdentity(child, current)) continue;
    const command = await inspectProcessCmdline(child.pid);
    if (!command?.endsWith(` --leaf-instance=${state.instance}`)) {
      if (!isProcessAlive(child.pid)) continue;
      throw new Error(`Cannot verify Leaf instance for PID ${child.pid}`);
    }
    const cancel = reapProcessTree(child.pid, {
      expectedStartTime: child.startTime,
      detached: child.pgid === child.pid && current?.pgid === child.pid,
      graceMs: 1000,
    });
    try {
      if (!await waitForPidExit(child.pid, 3000, child.startTime)) throw new Error(`Failed to stop Leaf child ${child.pid}`);
      stopped = true;
    } finally {
      cancel();
    }
  }
  return stopped;
}

export interface WaitForPidExitOptions {
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  readIdentity?: (pid: number) => ProcessIdentity | null;
  probePsStat?: (pid: number) => string | null;
}

export async function waitForPidExit(
  pid: number,
  timeoutMs: number,
  startTime?: string,
  opts: WaitForPidExitOptions = {},
): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  const checkAlive = opts.isAlive ?? isProcessAlive;
  const readIdent =
    opts.readIdentity ?? ((targetPid: number) => readProcessIdentity(targetPid, { platform }));
  const exited = () => {
    if (!checkAlive(pid)) return true;
    if (platform !== 'win32' || startTime) {
      const identity = readIdent(pid);
      if (identity && isZombieState(identity.state)) return true;
      if (startTime && identity && identity.startTime !== startTime) return true;
      if (platform !== 'win32' && (!identity || !identity.state)) {
        const statOut = opts.probePsStat ? opts.probePsStat(pid) : readPosixPsStat(pid);
        if (statOut !== null && isPosixZombieStatOutput(statOut)) return true;
      }
    }
    return false;
  };
  const deadline = Date.now() + Math.max(50, timeoutMs);
  while (Date.now() < deadline) {
    if (exited()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return exited();
}
