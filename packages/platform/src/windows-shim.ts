// Windows zero-shell launcher helper for npm/pnpm/yarn/scoop `.cmd`/`.bat` shims and `.ps1` fallbacks.
// Never uses `shell: true` or `cmd.exe /c` on untrusted args; guards Windows 32KB CreateProcess argv limit.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isWindowsAppsPath, isWindowsExecutableFile, lookPath, readPathEnv } from './env-discovery.ts';
import { stripWindowsLongPathPrefix } from './paths.ts';

export const WINDOWS_CMDLINE_SOFT_LIMIT = 32_000;
export const WINDOWS_CMD_EXE_MAX_CHARS = 8_191;
const MAX_SHIM_DEPTH = 3;
const DEFAULT_WINDOWS_PATHEXT = ['.com', '.exe', '.bat', '.cmd'] as const;
const KNOWN_WINDOWS_EXECUTABLE_EXTS = new Set<string>(['.com', '.exe', '.bat', '.cmd', '.ps1']);
const BATCH_INTERNAL_ENV_KEYS = new Set<string>(['dp0', '_prog', 'pathext']);
const CMD_SHIM_META_RE = /[()[\]%!^"`<>&|;, *?]/gu;

export type WindowsLaunchErrorReason =
  | 'not_on_path'
  | 'batch_target_unresolved'
  | 'batch_unsafe_arguments'
  | 'node_unavailable'
  | 'argv_limit_exceeded';

export class WindowsLaunchError extends Error {
  readonly reason: WindowsLaunchErrorReason;
  constructor(reason: WindowsLaunchErrorReason, message: string) {
    super(message);
    this.name = 'WindowsLaunchError';
    this.reason = reason;
  }
}

export interface DirectLaunchSpec {
  bin: string;
  args: string[];
  usedShimResolution: boolean;
  resolvedVia: 'direct' | 'npm-js-shim' | 'exe-shim' | 'ps1-shim' | 'cmd-shim';
  windowsVerbatimArguments?: boolean;
}

export interface ResolveWindowsLaunchOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  allowPs1Fallback?: boolean;
  strictBatchResolution?: boolean;
}

export function estimateWindowsCmdLineChars(command: string, args: readonly string[]): number {
  let total = command.length + 2;
  for (const a of args) {
    total += a.length + 3;
  }
  return total;
}

function escapeCmdShimPass(text: string): string {
  return text.replace(CMD_SHIM_META_RE, '^$&');
}

/**
 * Quotes an argument for the eventual target process's `CommandLineToArgvW` parser
 * and escapes `cmd.exe` metacharacters across both `cmd.exe` passes (outer `/s /c` + batch `%*`).
 */
export function escapeWindowsShimArgument(argument: string): string {
  let quoted = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === '\\') {
      backslashes += 1;
      continue;
    }
    quoted += '\\'.repeat(character === '"' ? backslashes * 2 + 1 : backslashes) + character;
    backslashes = 0;
  }
  quoted += `${'\\'.repeat(backslashes * 2)}"`;
  return escapeCmdShimPass(escapeCmdShimPass(quoted));
}

function hasUnsafeBatchChars(raw: string): boolean {
  return /[&|<>^%\r\n]/.test(raw);
}

function resolveBatchRelativeTarget(batchFile: string, rawTarget: string): string {
  const dir = path.dirname(batchFile);
  const dirPrefix = `${dir}${path.sep}`;
  const replaced = rawTarget
    .replaceAll('\\', path.sep)
    .replace(/%~dp0\\?/gi, () => dirPrefix)
    .replace(/%dp0%\\?/gi, () => dirPrefix);
  return stripWindowsLongPathPrefix(path.resolve(dir, replaced));
}

function readWindowsEnvKey(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const lower = targetKey.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && env[key] !== undefined) {
      return env[key];
    }
  }
  return undefined;
}

function stripOuterQuotes(entry: string): string {
  const trimmed = entry.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

function isAbsoluteSearchDir(entry: string): boolean {
  if (!entry) return false;
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(entry) || /^\\\\[^\\]+\\[^\\]+/.test(entry);
  }
  return path.posix.isAbsolute(entry) || /^[A-Za-z]:[\\/]/.test(entry) || /^\\\\[^\\]+\\[^\\]+/.test(entry);
}

export function isBareWindowsExecutable(program: string): boolean {
  return (
    program.length > 0 &&
    !program.includes('/') &&
    !program.includes('\\') &&
    !program.includes(':') &&
    !program.includes('\0')
  );
}

function windowsSystem32Dir(env: NodeJS.ProcessEnv = process.env): string {
  const rawRoot = stripOuterQuotes(readWindowsEnvKey(env, 'SystemRoot') ?? readWindowsEnvKey(env, 'WINDIR') ?? '');
  const systemRoot = (rawRoot || 'C:\\Windows').replace(/[\\/]+$/, '');
  return path.win32.join(systemRoot, 'System32');
}

export function windowsSystem32Binary(program: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(windowsSystem32Dir(env), program);
}

function parseWindowsPathext(env: NodeJS.ProcessEnv): string[] {
  const raw = readWindowsEnvKey(env, 'PATHEXT');
  const parsed = raw
    ? raw
        .split(';')
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.startsWith('.') && e.length > 1)
    : [];
  const exts: string[] = [];
  const seen = new Set<string>();
  for (const ext of parsed.length > 0 ? parsed : DEFAULT_WINDOWS_PATHEXT) {
    if (seen.has(ext)) continue;
    seen.add(ext);
    exts.push(ext);
  }
  if (!seen.has('.ps1')) {
    exts.push('.ps1');
  }
  return exts;
}

function resolveWindowsBareExecutable(program: string, env: NodeJS.ProcessEnv): string | null {
  if (!isBareWindowsExecutable(program)) return null;
  const exts = parseWindowsPathext(env);
  const lower = program.toLowerCase();
  const hasKnownExt =
    [...KNOWN_WINDOWS_EXECUTABLE_EXTS].some((ext) => lower.endsWith(ext)) ||
    exts.some((ext) => lower.endsWith(ext));
  const candidates = hasKnownExt ? [program] : exts.map((ext) => `${program}${ext}`);
  const hostJoin = process.platform === 'win32' ? path.win32.join : path.join;

  const pathValue = readPathEnv(env, 'win32');
  for (const rawEntry of pathValue.split(';')) {
    const dir = stripOuterQuotes(rawEntry);
    // Strictly skip empty and relative entries (e.g. '.') so cwd is never searched.
    if (!isAbsoluteSearchDir(dir)) continue;
    for (const name of candidates) {
      const candidate = stripWindowsLongPathPrefix(hostJoin(dir, name));
      if (isWindowsExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  const sys32 = windowsSystem32Dir(env);
  for (const name of candidates) {
    const candidate = stripWindowsLongPathPrefix(path.win32.join(sys32, name));
    if (isWindowsExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolveNodeExecutable(batchDir: string, env: NodeJS.ProcessEnv): string {
  // Packaged desktop resources use runtime/bin/{ctx,leaf}.cmd next to the
  // bundled runtime/node/node.exe. It must win over a stale host Node on PATH.
  const bundledNode = path.join(batchDir, '..', 'node', 'node.exe');
  if (isWindowsExecutableFile(bundledNode)) return bundledNode;
  const siblingNode = path.join(batchDir, 'node.exe');
  if (isWindowsExecutableFile(siblingNode)) return siblingNode;
  const onPath = resolveWindowsBareExecutable('node.exe', env);
  if (onPath) return onPath;
  if (process.execPath) return process.execPath;
  throw new WindowsLaunchError('node_unavailable', 'Unable to locate node.exe for Windows JS shim');
}

type BatchShimHop =
  | { kind: 'js'; target: string; nodeExe: string; nodeArgs: string[]; extraArgs: string[] }
  | { kind: 'exe'; target: string; extraArgs: string[] }
  | { kind: 'cmd'; target: string; extraArgs: string[] };

const STATIC_BATCH_SET_RE = /^\s*@?set\s+(?:"(\w+)=([^"]*)"|(\w+)=([^&|<>^\r\n]*))\s*$/i;
const STATIC_BATCH_LAUNCH_RE =
  /(?:^|[&|])\s*@?(?:call\s+)?(?:(?:"([^"]+)"|(node(?:\.exe)?))\s+(?:(--[A-Za-z0-9][A-Za-z0-9._:=,-]*(?:\s+--[A-Za-z0-9][A-Za-z0-9._:=,-]*)*)\s+)?)?"([^"]+)"(?:\s+(--[A-Za-z0-9][A-Za-z0-9._:=,-]*(?:\s+--[A-Za-z0-9][A-Za-z0-9._:=,-]*)*))?\s+%\*\s*$/i;

function splitStaticBatchFlags(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.trim().split(/\s+/).filter(Boolean);
}

function resolveBatchInterpreterExecutable(
  batchFile: string,
  expandedInterpreter: string,
  env: NodeJS.ProcessEnv,
): string | null {
  if (!expandedInterpreter || hasUnsafeBatchChars(expandedInterpreter.replace(/^%~dp0|^%dp0%/i, ''))) {
    return null;
  }
  if (isBareWindowsExecutable(expandedInterpreter)) {
    const found = resolveWindowsBareExecutable(expandedInterpreter, env);
    return found && /\.(?:exe|com)$/i.test(found) ? found : null;
  }
  const candidate = resolveBatchRelativeTarget(batchFile, expandedInterpreter);
  return /\.(?:exe|com)$/i.test(candidate) && isWindowsExecutableFile(candidate) ? candidate : null;
}

function parseBatchShimHop(
  batchFile: string,
  content: string,
  env: NodeJS.ProcessEnv,
): BatchShimHop | null {
  if (!/%\*/.test(content)) return null;

  const referencedKeys = new Set<string>();
  for (const match of content.matchAll(/%(\w+)%/g)) {
    if (match[1]) referencedKeys.add(match[1].toLowerCase());
  }
  const unconsumedEnvKeys = new Set<string>();
  for (const match of content.matchAll(/(?:^|[&|(\s])@?set\s+(?:"(\w+)=([^"\r\n]*)"|(\w+)=([^&|<>^)\r\n]*))/gim)) {
    const key = (match[1] ?? match[3] ?? '').toLowerCase();
    const rawVal = (match[2] ?? match[4] ?? '').trim();
    if (!key || BATCH_INTERNAL_ENV_KEYS.has(key)) continue;
    if (rawVal.length > 0 && !referencedKeys.has(key)) {
      unconsumedEnvKeys.add(key);
    }
  }

  // Expand only static SET assignments. Never run FOR /F (npm prefix discovery)
  // or substitute arbitrary environment variables. Keep npm's bundled CLI when
  // the optional prefix override depends on command output.
  const vars = new Map<string, string>();
  const expand = (value: string): string => {
    // Bound nested substitutions before allocating the expanded string.
    let remaining = WINDOWS_CMDLINE_SOFT_LIMIT - value.length;
    const expanded = value.replace(/%(\w+)%/g, (token, key: string) => {
      const replacement = vars.get(key.toLowerCase()) ?? token;
      remaining -= Math.max(0, replacement.length - token.length);
      return remaining < 0 ? '' : replacement;
    });
    return remaining < 0 ? '' : expanded;
  };
  for (const line of content.split(/\r?\n/)) {
    const assignment = STATIC_BATCH_SET_RE.exec(line);
    if (assignment) {
      const key = (assignment[1] ?? assignment[3]!).toLowerCase();
      const rawValue = assignment[2] !== undefined ? assignment[2] : stripOuterQuotes(assignment[4]!);
      const value = expand(rawValue);
      if (!value) {
        vars.delete(key);
        unconsumedEnvKeys.delete(key);
      } else if (!value.replace(/%~dp0|%dp0%/gi, '').includes('%')) {
        vars.set(key, value);
      }
      continue;
    }

    // Select the forwarded operand, never a quoted helper in a SET or IF.
    const launch = STATIC_BATCH_LAUNCH_RE.exec(line);
    if (!launch) continue;
    const raw = expand(launch[4]!);
    if (!raw || hasUnsafeBatchChars(raw.replace(/^%~dp0|^%dp0%/i, ''))) continue;
    const target = resolveBatchRelativeTarget(batchFile, raw);
    if (!isWindowsExecutableFile(target)) continue;

    const interpreter = launch[1] ?? launch[2];
    const nodeArgs = splitStaticBatchFlags(launch[3]);
    const extraArgs = splitStaticBatchFlags(launch[5]);
    if (!interpreter && /\.(exe|com)$/i.test(raw) && !/[\\/]node\.exe$/i.test(raw)) {
      if (unconsumedEnvKeys.size > 0) return null;
      return { kind: 'exe', target, extraArgs };
    }
    if (!interpreter && /^%(?:~dp0|dp0%)/i.test(raw) && /\.(cmd|bat)$/i.test(raw)) {
      return { kind: 'cmd', target, extraArgs };
    }
    const expandedInterpreter = interpreter ? expand(interpreter) : '';
    const isLeafNodeBin = /^%leaf_node_bin%$/i.test(expandedInterpreter);
    const explicitLeafNodeBin = isLeafNodeBin ? env.LEAF_NODE_BIN?.trim() : undefined;
    const node = Boolean(
      interpreter &&
        (/(?:^|[\\/])node(?:\.exe)?$|^%_prog%$/i.test(expandedInterpreter) ||
          (isLeafNodeBin && (!explicitLeafNodeBin || /(?:^|[\\/])node(?:\.exe)?$/i.test(explicitLeafNodeBin)))),
    );
    if ((!interpreter || node) && (/\.[cm]?js$/i.test(raw) || (node && !path.extname(target)))) {
      const nodeExe =
        explicitLeafNodeBin && isWindowsExecutableFile(explicitLeafNodeBin)
          ? explicitLeafNodeBin
          : resolveNodeExecutable(path.dirname(batchFile), env);
      return {
        kind: 'js',
        target,
        nodeExe,
        nodeArgs: node ? nodeArgs : [],
        extraArgs,
      };
    }
    if (interpreter && !node) {
      if (unconsumedEnvKeys.size > 0) return null;
      const interpreterExe = resolveBatchInterpreterExecutable(batchFile, expandedInterpreter, env);
      if (interpreterExe) {
        return {
          kind: 'exe',
          target: interpreterExe,
          extraArgs: [...nodeArgs, target, ...extraArgs],
        };
      }
      return null;
    }
  }

  return null;
}

/**
 * Resolves Windows `.cmd`/`.bat` shims directly to `node.exe <script>` or `.exe` without `cmd.exe`.
 * On POSIX, passes `{ bin, args }` through untouched.
 */
export function resolveWindowsDirectLaunch(
  bin: string,
  args: readonly string[],
  platformOrOpts: NodeJS.Platform | ResolveWindowsLaunchOptions = process.platform,
): DirectLaunchSpec {
  const opts: ResolveWindowsLaunchOptions =
    typeof platformOrOpts === 'string' ? { platform: platformOrOpts } : platformOrOpts;
  const plat = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;

  if (plat !== 'win32') {
    return { bin, args: [...args], usedShimResolution: false, resolvedVia: 'direct' };
  }

  const checkArgvLimit = (command: string, finalArgs: string[]): void => {
    if (estimateWindowsCmdLineChars(command, finalArgs) > WINDOWS_CMDLINE_SOFT_LIMIT) {
      throw new WindowsLaunchError(
        'argv_limit_exceeded',
        `Windows command line exceeds ${WINDOWS_CMDLINE_SOFT_LIMIT} chars; pass large prompts via stdin instead of argv`,
      );
    }
  };

  const launchPowerShell = (script: string, passArgs: readonly string[] = args): DirectLaunchSpec => {
    const pwsh =
      resolveWindowsBareExecutable('pwsh.exe', env) ??
      resolveWindowsBareExecutable('powershell.exe', env) ??
      path.win32.join(windowsSystem32Dir(env), 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const finalArgs = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      ...passArgs,
    ];
    checkArgvLimit(pwsh, finalArgs);
    return { bin: pwsh, args: finalArgs, usedShimResolution: true, resolvedVia: 'ps1-shim' };
  };

  let currentBin = stripWindowsLongPathPrefix(bin);
  let lower = currentBin.toLowerCase();
  let bareMissing = false;
  if (isBareWindowsExecutable(currentBin)) {
    const resolvedOnPath = resolveWindowsBareExecutable(currentBin, env);
    if (resolvedOnPath) {
      currentBin = stripWindowsLongPathPrefix(resolvedOnPath);
      lower = currentBin.toLowerCase();
    } else if (opts.strictBatchResolution) {
      throw new WindowsLaunchError('not_on_path', `Command not found on Windows PATH: ${bin}`);
    } else {
      // Never pass a bare command name to libuv/CreateProcessW on Windows:
      // Windows searches cwd before PATH for bare names, enabling repo-planted binary hijacks.
      currentBin = windowsSystem32Binary(currentBin, env);
      lower = currentBin.toLowerCase();
      bareMissing = true;
    }
  }
  if (!bareMissing && lower.endsWith('.ps1')) return launchPowerShell(currentBin);
  if (bareMissing || (!lower.endsWith('.cmd') && !lower.endsWith('.bat'))) {
    const finalArgs = [...args];
    checkArgvLimit(currentBin, finalArgs);
    return { bin: currentBin, args: finalArgs, usedShimResolution: false, resolvedVia: 'direct' };
  }

  let forwardedArgs = [...args];
  const visited = new Set<string>();
  for (let depth = 0; depth < MAX_SHIM_DEPTH; depth += 1) {
    const canonical = currentBin.toLowerCase();
    if (visited.has(canonical)) break;
    visited.add(canonical);

    let content: string;
    try {
      content = fs.readFileSync(currentBin, 'utf8');
    } catch {
      break;
    }

    const hop = parseBatchShimHop(currentBin, content, env);
    if (!hop) break;
    if (hop.kind === 'js') {
      const finalArgs = [...hop.nodeArgs, hop.target, ...hop.extraArgs, ...forwardedArgs];
      checkArgvLimit(hop.nodeExe, finalArgs);
      return { bin: hop.nodeExe, args: finalArgs, usedShimResolution: true, resolvedVia: 'npm-js-shim' };
    }
    if (hop.kind === 'exe') {
      const finalArgs = [...hop.extraArgs, ...forwardedArgs];
      checkArgvLimit(hop.target, finalArgs);
      return { bin: hop.target, args: finalArgs, usedShimResolution: true, resolvedVia: 'exe-shim' };
    }
    if (hop.extraArgs.length > 0) {
      forwardedArgs = [...hop.extraArgs, ...forwardedArgs];
    }
    currentBin = hop.target;
  }

  if (opts.allowPs1Fallback !== false) {
    const siblingPs1 = currentBin.replace(/\.(?:cmd|bat)$/i, '.ps1');
    if (isWindowsExecutableFile(siblingPs1)) return launchPowerShell(siblingPs1, forwardedArgs);
  }

  if (opts.strictBatchResolution) {
    throw new WindowsLaunchError(
      'batch_target_unresolved',
      `Refusing to invoke unresolved Windows batch shim via cmd.exe: ${bin}`,
    );
  }

  if (
    /[\r\n\0]/.test(currentBin) ||
    forwardedArgs.some((argument) => argument.includes('\r') || argument.includes('\n') || argument.includes('\0'))
  ) {
    throw new WindowsLaunchError(
      'batch_unsafe_arguments',
      `Refusing to invoke unresolved Windows batch shim via cmd.exe with CR, LF, or NUL in path or arguments: ${bin}`,
    );
  }

  const rawComSpec = stripOuterQuotes(readWindowsEnvKey(env, 'COMSPEC') ?? '');
  const cmdExe = isAbsoluteSearchDir(rawComSpec)
    ? stripWindowsLongPathPrefix(rawComSpec)
    : windowsSystem32Binary('cmd.exe', env);
  // The shim path is parsed once by cmd.exe; forwarded arguments are parsed twice (outer cmd /c + batch %*).
  const escapedLine = [
    escapeCmdShimPass(`"${currentBin}"`),
    ...forwardedArgs.map((argument) => escapeWindowsShimArgument(argument)),
  ].join(' ');
  const shellArgs = ['/d', '/s', '/c', `"${escapedLine}"`];
  if (`"${cmdExe}" ${shellArgs.join(' ')}`.length > WINDOWS_CMD_EXE_MAX_CHARS) {
    throw new WindowsLaunchError(
      'argv_limit_exceeded',
      `Windows cmd.exe shim command line exceeds ${WINDOWS_CMD_EXE_MAX_CHARS} chars after escaping; pass large prompts via stdin instead of argv`,
    );
  }
  return {
    bin: cmdExe,
    args: shellArgs,
    usedShimResolution: true,
    resolvedVia: 'cmd-shim',
    windowsVerbatimArguments: true,
  };
}

/**
 * OAR probes accept one command, with no argument prefix. Its PATH lookup
 * misses WindowsApps reparse points and its spawn path cannot execute PS1.
 * Expose only these entries as a temporary npm-style shim that OAR resolves
 * to the current Node executable. Keep OAR's vendor/version checks intact.
 */
export async function prepareWindowsOarProbe(
  runtimeId: string,
  env: NodeJS.ProcessEnv,
  opts: { platform?: NodeJS.Platform; binaryPath?: string; candidate?: string | null } = {},
) {
  if ((opts.platform ?? process.platform) !== 'win32') return null;
  const name = runtimeId === 'antigravity' ? 'agy' : runtimeId;
  if (!/^[a-z0-9-]+$/i.test(name)) return null;
  const key = `OAR_${runtimeId.toUpperCase()}_BIN`;
  const pinned = opts.binaryPath || readWindowsEnvKey(env, key);
  const binaryPath = pinned
    ? lookPath(pinned, { env, platform: 'win32' }) ?? pinned
    : opts.candidate ?? lookPath(name, { env, platform: 'win32' });
  if (!binaryPath || !(/\.ps1$/i.test(binaryPath) ||
    (isWindowsAppsPath(binaryPath) && /\.exe$/i.test(binaryPath)))) return null;

  const { bin, args } = resolveWindowsDirectLaunch(binaryPath, [], { env, platform: 'win32' });
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'leaf-cli-probe-'));
  const cleanup = () => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  try {
    const command = path.join(dir, name + '.cmd');
    const probeScript = path.join(dir, 'probe.cjs');
    // F-04: Never copy or hard-link unsigned `node.exe` into `%TEMP%` (which triggers Defender /
    // Huorong / 360 Trojan-dropper heuristics) and avoid `%~dp0` batch OEM/ANSI codepage
    // corruption under non-ASCII `%TEMP%` (`C:\Users\<CJK>\AppData\Local\Temp`):
    // - `@botiverse/oar` `parseWindowsShim` recognizes `"%~dp0probe.cjs"` in pure JS and spawns
    //   `node` directly via `CreateProcessW` without ever invoking `cmd.exe`.
    // - Any direct `cmd.exe` caller resolves pure-ASCII `%LEAF_OAR_PROBE_NODE%` and
    //   `%LEAF_OAR_PROBE_SCRIPT%` from the Unicode process environment block.
    await fs.promises.writeFile(
      command,
      '@if defined LEAF_OAR_PROBE_NODE ("%LEAF_OAR_PROBE_NODE%" "%LEAF_OAR_PROBE_SCRIPT%" %*) else (node "%~dp0probe.cjs" %*)\r\n',
    );
    await fs.promises.writeFile(path.join(dir, 'target.json'), JSON.stringify({ bin, args }));
    await fs.promises.writeFile(probeScript, `
const { bin, args } = require('./target.json');
const child = require('node:child_process').spawn(bin, [...args, ...process.argv.slice(2)], {
  stdio: 'inherit', windowsHide: true,
});
child.on('exit', code => { process.exitCode = code ?? 1; });
`);
    const nodeDir = path.dirname(process.execPath);
    const existingPath = readPathEnv(env, 'win32');
    const hasNodeDir = existingPath
      .split(';')
      .map((entry) => entry.trim().replace(/[\\/]+$/, '').toLowerCase())
      .includes(nodeDir.replace(/[\\/]+$/, '').toLowerCase());
    const pathWithNode = hasNodeDir
      ? existingPath
      : existingPath
        ? `${existingPath};${nodeDir}`
        : nodeDir;
    const baseInstallEnv: Record<string, string> = {
      LEAF_OAR_PROBE_NODE: process.execPath,
      LEAF_OAR_PROBE_SCRIPT: probeScript,
      ...(pathWithNode ? { PATH: pathWithNode } : {}),
    };
    // Standalone Pi resolves by command name only. Other runtimes accept
    // a pin and keep `nodeDir` appended as fallback for direct `node` spawn.
    const installEnv: Record<string, string> = runtimeId === 'pi'
      ? {
          ...baseInstallEnv,
          PATH: pathWithNode ? `${dir};${pathWithNode}` : dir,
          PATHEXT: '.CMD;' + (readWindowsEnvKey(env, 'PATHEXT') ?? '.EXE;.BAT;.COM'),
        }
      : { ...baseInstallEnv, [key]: command };
    return { binaryPath, command, installEnv, [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
