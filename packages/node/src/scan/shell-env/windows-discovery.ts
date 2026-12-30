import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildWindowsGitBashPathCaptureCommand,
  buildWindowsPowerShellEnvCaptureCommand,
  decodeWindowsRegExeOutput,
  expandWindowsEnvVarsExact,
  parseWindowsGitBashPathOutput,
  readEnvVar,
  reapProcessTree,
} from '../../../../platform/src/index.ts';
import {
  CRITICAL_HYDRATED_ENV_KEYS,
  isWslMountPathEntry,
  parseFramedEnvJson,
} from './merge-sanitize.ts';
import {
  MAX_CAPTURE_BYTES,
  REG_QUERY_TIMEOUT_MS,
  WINDOWS_POWERSHELL_CANDIDATES,
  awaitWithinBudget,
  buildProbeChildEnv,
  type HydratedEnvSource,
} from './types.ts';

const execFileAsync = promisify(execFile);

/**
 * Parses `reg.exe query <key>` stdout into a case-preserving key-value map.
 * Supports `REG_SZ` and `REG_EXPAND_SZ` values (which Windows uses for `Path` and user env vars).
 */
export function parseWindowsRegQueryOutput(stdout: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Typical `reg.exe query` row:
    //   Path    REG_EXPAND_SZ    %SystemRoot%\system32;C:\Tools
    const match = /^([^\r\n]+?)\s+(REG_EXPAND_SZ|REG_SZ)\s+(.*)$/i.exec(trimmed);
    if (!match) continue;
    const name = match[1]!.trim();
    const value = match[3]!.trim();
    if (!name || name === '(Default)') continue;
    result[name] = value;
  }
  return result;
}

/**
 * Expands Windows `%VAR%` tokens (up to 4 passes for nested references) using exact Windows
 * `ExpandEnvironmentStrings` semantics (e.g. `100%;%SystemRoot%`) and case-insensitive lookup.
 */
export function expandWindowsEnvVars(
  rawValue: string,
  envLookup: Readonly<Record<string, string | undefined>> | ReadonlyMap<string, string>,
): string {
  return expandWindowsEnvVarsExact(rawValue, envLookup);
}

function readCaseInsensitive(map: Readonly<Record<string, string>>, key: string): string | undefined {
  const lower = key.toLowerCase();
  let matched: string | undefined;
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower) {
      matched = v;
    }
  }
  return matched;
}

export async function runWindowsRegQuery(keyPath: string, timeoutMs: number): Promise<Buffer | null> {
  try {
    const { stdout } = await execFileAsync('reg.exe', ['query', keyPath], {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'buffer',
      maxBuffer: 512 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

async function decodeWindowsRegValue(
  raw: Buffer | string | null,
  oemCodePage?: string | number | null,
): Promise<string | null> {
  if (raw === null) return null;
  if (typeof raw === 'string') return raw;
  if (raw.length === 0) return null;
  return await decodeWindowsRegExeOutput(raw, {
    oemCodePage,
    platform: 'win32',
    encodingMode: 'oem',
  });
}

export async function hydrateWindowsRegistryEnv(
  baseEnv: NodeJS.ProcessEnv,
  remainingBudgetMs: () => number,
  regQueryRunner: (keyPath: string, timeoutMs: number) => Promise<Buffer | string | null>,
  oemCodePage?: string | number | null,
): Promise<Record<string, string> | null> {
  const budget = remainingBudgetMs();
  if (budget <= 0) return null;
  const perCallTimeout = Math.min(budget, REG_QUERY_TIMEOUT_MS);
  const queryOutcome = await awaitWithinBudget(
    Promise.all([
      regQueryRunner('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', perCallTimeout).catch(
        () => null,
      ),
      regQueryRunner('HKCU\\Environment', perCallTimeout).catch(() => null),
    ]),
    budget,
  );
  if (queryOutcome.status !== 'resolved') return null;
  const [hklmRaw, hkcuRaw] = queryOutcome.value;
  const [hklmText, hkcuText] = await Promise.all([
    decodeWindowsRegValue(hklmRaw, oemCodePage),
    decodeWindowsRegValue(hkcuRaw, oemCodePage),
  ]);
  if (!hklmText && !hkcuText) return null;

  const hklmMap = hklmText ? parseWindowsRegQueryOutput(hklmText) : {};
  const hkcuMap = hkcuText ? parseWindowsRegQueryOutput(hkcuText) : {};
  if (Object.keys(hklmMap).length === 0 && Object.keys(hkcuMap).length === 0) return null;

  // Build case-insensitive lookup table for %VAR% expansion: strictly baseEnv < HKLM < HKCU
  const expansionLookup = new Map<string, string>();
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === 'string') {
      expansionLookup.set(k.toLowerCase(), v);
    }
  }
  for (const [k, v] of Object.entries(hklmMap)) {
    if (!/^path$/i.test(k)) expansionLookup.set(k.toLowerCase(), v);
  }
  for (const [k, v] of Object.entries(hkcuMap)) {
    if (!/^path$/i.test(k)) expansionLookup.set(k.toLowerCase(), v);
  }

  // Non-PATH variables: case-insensitive merge where HKCU strictly overrides HKLM
  const combinedByLower = new Map<string, { key: string; value: string }>();
  for (const [k, v] of Object.entries(hklmMap)) {
    if (/^path$/i.test(k)) continue;
    combinedByLower.set(k.toLowerCase(), {
      key: k,
      value: expandWindowsEnvVars(v, expansionLookup),
    });
  }
  for (const [k, v] of Object.entries(hkcuMap)) {
    if (/^path$/i.test(k)) continue;
    combinedByLower.set(k.toLowerCase(), {
      key: k,
      value: expandWindowsEnvVars(v, expansionLookup),
    });
  }

  const combined: Record<string, string> = {};
  for (const { key, value } of combinedByLower.values()) {
    combined[key] = value;
  }

  // Path: HKCU user PATH + HKLM system PATH (preserving user-scoped tool precedence)
  const hkcuPathRaw = readCaseInsensitive(hkcuMap, 'Path') ?? '';
  const hklmPathRaw = readCaseInsensitive(hklmMap, 'Path') ?? '';
  const expandedUserPath = hkcuPathRaw ? expandWindowsEnvVars(hkcuPathRaw, expansionLookup) : '';
  const expandedSysPath = hklmPathRaw ? expandWindowsEnvVars(hklmPathRaw, expansionLookup) : '';
  const pathParts = [...expandedUserPath.split(';'), ...expandedSysPath.split(';')]
    .map((p) => p.trim())
    .filter((p) => Boolean(p) && !isWslMountPathEntry(p));
  if (pathParts.length > 0) {
    combined.PATH = pathParts.join(';');
  }

  return combined;
}

async function spawnWindowsCaptureBuffer(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<Buffer | null> {
  return await new Promise<Buffer | null>((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let child: ReturnType<typeof spawn>;

    try {
      // `detached: false` + `windowsHide: true` prevents Windows from flashing a console window.
      child = spawn(executable, [...args], {
        env,
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }

    const finish = (value: Buffer | null, killChild: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killChild) {
        reapProcessTree(child.pid, { graceMs: 500, detached: false });
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(value);
    };

    const timer = setTimeout(() => finish(null, true), timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_CAPTURE_BYTES) {
        finish(null, true);
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_CAPTURE_BYTES) {
        finish(null, true);
      }
    });

    child.once('error', () => finish(null, false));
    child.once('close', (code, signal) => {
      if (code !== 0 || signal !== null) {
        finish(null, false);
        return;
      }
      finish(Buffer.concat(chunks), false);
    });
  });
}

export function buildWindowsPowerShellProfileCaptureArgs(command: string): string[] {
  // Deliberately omit `-NoProfile` so user `$PROFILE` hooks (`fnm env`, `mise activate`, `conda`) run.
  // Pass `-ExecutionPolicy Bypass` so Windows PowerShell 5.1 default `Restricted` / corporate
  // `AllSigned` policies do not silently skip `$PROFILE` while exiting 0 and caching truncated PATH.
  return ['-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command];
}

export async function runWindowsPowerShellProfileCapture(opts: {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly oemCodePage?: string | number | null;
}): Promise<Record<string, string> | null> {
  const marker = `__LEAF_PS_${randomUUID().replaceAll('-', '')}__`;
  const command = buildWindowsPowerShellEnvCaptureCommand(marker, CRITICAL_HYDRATED_ENV_KEYS);
  const args = buildWindowsPowerShellProfileCaptureArgs(command);
  const probeEnv = buildProbeChildEnv(opts.env, 'win32');
  const deadline = Date.now() + opts.timeoutMs;

  for (const candidate of WINDOWS_POWERSHELL_CANDIDATES) {
    const remaining = Math.max(0, deadline - Date.now());
    if (remaining <= 0) return null;
    const rawBuf = await spawnWindowsCaptureBuffer(candidate, args, probeEnv, remaining);
    if (!rawBuf || rawBuf.length === 0) continue;
    const decoded = await decodeWindowsRegExeOutput(rawBuf, {
      oemCodePage: opts.oemCodePage,
      platform: 'win32',
    });
    const parsed = parseFramedEnvJson(decoded, marker);
    if (parsed && Object.keys(parsed).length > 0) {
      return parsed;
    }
  }
  return null;
}

function resolveWindowsGitBashExecutable(baseEnv: NodeJS.ProcessEnv): string | null {
  const candidates: string[] = [];
  const configuredShell = readEnvVar(baseEnv, 'SHELL', 'win32')?.trim();
  if (configuredShell) {
    const base = path.win32.basename(configuredShell).toLowerCase();
    const isWslSystem32Bash = /\\windows\\system32\\bash\.exe$/i.test(configuredShell);
    if ((base === 'bash.exe' || base === 'sh.exe' || base === 'zsh.exe') && !isWslSystem32Bash) {
      candidates.push(configuredShell);
    }
  }
  const programFiles = readEnvVar(baseEnv, 'ProgramFiles', 'win32')?.trim() || 'C:\\Program Files';
  const programFilesX86 = readEnvVar(baseEnv, 'ProgramFiles(x86)', 'win32')?.trim();
  const localAppData = readEnvVar(baseEnv, 'LOCALAPPDATA', 'win32')?.trim();
  candidates.push(path.win32.join(programFiles, 'Git', 'bin', 'bash.exe'));
  if (programFilesX86) {
    candidates.push(path.win32.join(programFilesX86, 'Git', 'bin', 'bash.exe'));
  }
  if (localAppData) {
    candidates.push(path.win32.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'));
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // continue searching
    }
  }
  return null;
}

export async function runWindowsGitBashPathCapture(opts: {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly oemCodePage?: string | number | null;
}): Promise<string[] | null> {
  const gitBash = resolveWindowsGitBashExecutable(opts.env);
  if (!gitBash) return null;
  const marker = `__LEAF_GB_${randomUUID().replaceAll('-', '')}__`;
  const command = buildWindowsGitBashPathCaptureCommand(marker);
  const probeEnv = buildProbeChildEnv(opts.env, 'win32');
  const rawBuf = await spawnWindowsCaptureBuffer(gitBash, ['-i', '-l', '-c', command], probeEnv, opts.timeoutMs);
  if (!rawBuf || rawBuf.length === 0) return null;
  const decoded = await decodeWindowsRegExeOutput(rawBuf, {
    oemCodePage: opts.oemCodePage,
    platform: 'win32',
  });
  const segments = parseWindowsGitBashPathOutput(decoded, marker);
  return segments.length > 0 ? segments : null;
}

export function combineWindowsCapturedEnvs(
  psEnv: Record<string, string> | null,
  gitBashSegments: readonly string[] | null,
  regEnv: Record<string, string> | null,
  baseEnv?: NodeJS.ProcessEnv,
): { captured: Record<string, string> | null; source: HydratedEnvSource } {
  const hasProfile = Boolean(
    (psEnv && Object.keys(psEnv).length > 0) || (gitBashSegments && gitBashSegments.length > 0),
  );
  const hasRegistry = Boolean(regEnv && Object.keys(regEnv).length > 0);
  if (!hasProfile && !hasRegistry) {
    return { captured: null, source: 'fallback' };
  }

  const combinedByLower = new Map<string, { key: string; value: string }>();
  // Registry non-PATH vars first, then PowerShell `$PROFILE` Process/User/Machine vars override.
  for (const sourceMap of [regEnv, psEnv]) {
    if (!sourceMap) continue;
    for (const [k, v] of Object.entries(sourceMap)) {
      if (/^path$/i.test(k) || !v) continue;
      combinedByLower.set(k.toLowerCase(), { key: k, value: v });
    }
  }

  // Build merged `%VAR%` lookup (`baseEnv` < `regEnv` < `psEnv`) and resolve nested `%VAR%`
  // references before expanding `REG_EXPAND_SZ` PATH segments.
  const expandLookup = new Map<string, string>();
  if (baseEnv) {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (typeof v === 'string' && v.length > 0 && !/^path$/i.test(k)) {
        expandLookup.set(k.toLowerCase(), v);
      }
    }
  }
  for (const [lowerKey, { value }] of combinedByLower.entries()) {
    expandLookup.set(lowerKey, value);
  }
  for (let pass = 0; pass < 2; pass += 1) {
    for (const [lowerKey, val] of expandLookup.entries()) {
      if (val.includes('%')) {
        expandLookup.set(lowerKey, expandWindowsEnvVarsExact(val, expandLookup));
      }
    }
  }

  const combined: Record<string, string> = {};
  for (const [lowerKey, { key, value }] of combinedByLower.entries()) {
    combined[key] = value.includes('%')
      ? expandWindowsEnvVarsExact(value, expandLookup)
      : (expandLookup.get(lowerKey) ?? value);
  }

  // PATH priority: PowerShell `$PROFILE` > Git Bash (`cygpath -wp`) > Registry (HKCU > HKLM)
  const rawSegments: string[] = [];
  const psPath = psEnv ? readCaseInsensitive(psEnv, 'PATH') : undefined;
  if (psPath) rawSegments.push(...expandWindowsEnvVarsExact(psPath, expandLookup).split(';'));
  if (gitBashSegments && gitBashSegments.length > 0) {
    for (const seg of gitBashSegments) {
      rawSegments.push(...expandWindowsEnvVarsExact(seg, expandLookup).split(';'));
    }
  }
  const regPath = regEnv ? readCaseInsensitive(regEnv, 'PATH') : undefined;
  if (regPath) rawSegments.push(...expandWindowsEnvVarsExact(regPath, expandLookup).split(';'));

  const seen = new Set<string>();
  const dedupedPath: string[] = [];
  for (const entry of rawSegments) {
    const trimmed = entry.trim().replace(/^"|"$/g, '');
    if (!trimmed || isWslMountPathEntry(trimmed)) continue;
    const norm = trimmed.replace(/[\\/]+$/, '').toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    dedupedPath.push(trimmed);
  }
  if (dedupedPath.length > 0) {
    combined.PATH = dedupedPath.join(';');
  }

  if (Object.keys(combined).length === 0) {
    return { captured: null, source: 'fallback' };
  }
  return {
    captured: combined,
    source: hasProfile ? 'windows_profile' : 'windows_registry',
  };
}
