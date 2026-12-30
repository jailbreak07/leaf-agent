// Lightweight local runtime state (`<dataDir>/run/local-inline.json`), startup lock,
// and process verification/probe helpers shared by `local-inline.ts` and `local-lifecycle.ts`.
// Intentionally avoids importing `execd` or `local-worktree-gc` so `leaf up --process-model inline`
// never statically pulls the execd/worktree graph onto the cold-start critical path.

import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { KernelClient } from '../../kernel/src/index.ts';
import {
  isProcessAlive,
  isWindowsNamedPipe,
  normalizeGatewayConnectUrl,
  parseLocalRuntimeRunnersState,
  readProcessIdentity,
  reapProcessTree,
  sweepStaleLauncherControlDirs,
  verifyProcessIdentity,
  withFileLock,
  renameWithRetrySync,
  type LocalRuntimeRunnersState,
  type ProcessIdentity,
} from '../../platform/src/index.ts';
import { UP_VALUE_FLAGS } from './config.ts';
import { listenForLocalShutdown } from './local-shutdown.ts';

const execFile = promisify(execFileCb);

const LOCAL_INLINE_RUNTIME_FILENAME = 'local-inline.json';
export const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
const PROBE_TIMEOUT_RETRY_DELAY_MS = 150;

export interface LocalInlineRuntimeState {
  readonly ownerStartTime?: string;
  readonly shutdownToken?: string;
  readonly instance?: string;
  readonly forced?: boolean;
  readonly children?: readonly ProcessIdentity[];
  readonly pid: number;
  readonly mode: 'local' | 'server';
  readonly processModel: 'inline' | 'multi';
  readonly gatewayUrl: string;
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly stateDbPath: string;
  readonly socketPath: string;
  readonly startedAt: number;
  readonly worktreeGcMounted: boolean;
  readonly runners?: LocalRuntimeRunnersState;
}

export function resolveLocalInlineRuntimeStatePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'run', LOCAL_INLINE_RUNTIME_FILENAME);
}

const runtimePrefix = `.leaf-runtime-${process.getuid?.() ?? 'user'}-`;
export const tempLock = (root: string): string => path.join(root, `${runtimePrefix}cleanup.lock`);

export function createStartupAbortedError(reason?: unknown): Error {
  const sig = typeof reason === 'string' && reason.trim() ? reason.trim() : 'SIGTERM';
  return Object.assign(new Error(`Leaf startup interrupted (${sig})`), {
    code: 'LEAF_STARTUP_ABORTED',
    signal: sig,
  });
}

function readMarkerStartTime(markerDir: string): string | null {
  try {
    const ownerPath = path.join(markerDir, 'owner');
    const st = fs.lstatSync(ownerPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 256) return null;
    const trimmed = fs.readFileSync(ownerPath, 'utf8').trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

function isLiveRuntimeTempMarker(root: string, name: string): boolean {
  if (!name.startsWith(runtimePrefix)) return false;
  const pid = Number(name.slice(runtimePrefix.length).split('-')[0]);
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return false;
  const expectedStartTime = readMarkerStartTime(path.join(root, name));
  if (expectedStartTime) {
    const identity = readProcessIdentity(pid);
    return identity !== null && identity.startTime === expectedStartTime;
  }
  if (process.platform === 'linux' && pid !== process.pid) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0$/, '');
      if (raw) return isLeafRuntimeCommandLine(raw, `/proc/${pid}/cwd`);
    } catch {
      try {
        if (typeof process.geteuid === 'function' && fs.statSync(`/proc/${pid}`).uid !== process.geteuid()) {
          return false;
        }
      } catch {
        return false;
      }
    }
  }
  return true;
}

export function sharedTempInUse(root: string): boolean {
  try {
    return fs.readdirSync(root).some(name => isLiveRuntimeTempMarker(root, name));
  } catch {
    return true;
  }
}

// A data directory owns one runtime record, even when two databases have distinct sockets.
// Hold its lock through publication so simultaneous starts cannot both pass the check.
export async function withLocalRuntimeStartup<T extends { exited?: Promise<unknown>; stop(reason: string): Promise<void> }>(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  start: (shutdownToken?: string) => Promise<T>,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  if (opts.signal?.aborted) throw createStartupAbortedError(opts.signal.reason);
  const runDir = path.dirname(resolveLocalInlineRuntimeStatePath(dataDir));
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  return withFileLock(path.join(runDir, 'startup.lock'), async () => {
    if (opts.signal?.aborted) throw createStartupAbortedError(opts.signal.reason);
    const current = readLocalInlineRuntimeState(dataDir);
    if (current && ownerAlive(current) && (
      (await verifyLeafRuntimeProcess(current.pid)).verified ||
      await probeGatewayHealthz(current.gatewayUrl, DEFAULT_PROBE_TIMEOUT_MS) ||
      await probeKernelSocket(current.socketPath, DEFAULT_PROBE_TIMEOUT_MS)
    )) {
      throw new Error(
        `Leaf is already running in ${dataDir} (PID ${current.pid}, ${current.gatewayUrl}, state DB ${current.stateDbPath}). Stop it before starting another instance.`,
      );
    }

    if (current && !ownerAlive(current)) await reapOrphans(current);
    if (opts.signal?.aborted) throw createStartupAbortedError(opts.signal.reason);

    // Register before starting workers. Other data directories sharing this temp root
    // cannot be discovered by looking at the uninstaller's runtime record.
    const root = path.resolve(env.TMPDIR?.trim() || os.tmpdir());
    const marker = await withFileLock(tempLock(root), () => {
      const dir = fs.mkdtempSync(path.join(root, `${runtimePrefix}${process.pid}-`));
      const startTime = readProcessIdentity(process.pid)?.startTime;
      if (startTime) {
        fs.writeFileSync(path.join(dir, 'owner'), `${startTime}\n`, { encoding: 'utf8', mode: 0o600 });
      }
      return dir;
    });
    let control: Awaited<ReturnType<typeof listenForLocalShutdown>> | undefined;
    let sweepTimer: NodeJS.Timeout | undefined;
    const cleanup = async () => {
      clearInterval(sweepTimer);
      try { fs.rmSync(marker, { recursive: true, force: true }); } catch { /* temp root already removed */ }
      await control?.close();
    };
    try {
      if (process.platform === 'win32') control = await listenForLocalShutdown(dataDir);
      const stack = await start(control?.token);
      if (opts.signal?.aborted) {
        await stack.stop(typeof opts.signal.reason === 'string' ? opts.signal.reason : 'SIGTERM').catch(() => {});
        throw createStartupAbortedError(opts.signal.reason);
      }
      // Multi-process startup publishes its PID before all children are ready.
      // Queue an early stop until boot completes so no child starts during drain.
      void control?.requested.then(() => stack.stop('leaf_stop'));
      // Both inline and multi-process stacks can restart without launching
      // another OAR session. Keep maintenance off the ready path.
      const sweep = () => { void sweepStaleLauncherControlDirs(root); };
      sweep();
      sweepTimer = setInterval(sweep, 15 * 60 * 1000);
      sweepTimer.unref();
      void stack.exited?.then(cleanup, cleanup);
      return stack;
    } catch (error) {
      await cleanup();
      throw error;
    }
  });
}

export function writeLocalInlineRuntimeState(
  dataDir: string,
  state: LocalInlineRuntimeState,
): string {
  const statePath = resolveLocalInlineRuntimeStatePath(dataDir);
  const runDir = path.dirname(statePath);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${statePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameWithRetrySync(tmpPath, statePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  return statePath;
}

export function readLocalInlineRuntimeState(dataDir: string): LocalInlineRuntimeState | null {
  const statePath = resolveLocalInlineRuntimeStatePath(dataDir);
  try {
    const st = fs.lstatSync(statePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (
      typeof raw.pid !== 'number' ||
      !Number.isInteger(raw.pid) ||
      raw.pid <= 1 || raw.pid > 0x7fffffff ||
      typeof raw.gatewayUrl !== 'string' ||
      typeof raw.port !== 'number' ||
      !Number.isInteger(raw.port) ||
      typeof raw.dataDir !== 'string' ||
      typeof raw.socketPath !== 'string'
    ) {
      return null;
    }
    const runners = parseLocalRuntimeRunnersState(raw.runners);
    return {
      pid: raw.pid,
      ...(typeof raw.shutdownToken === 'string' && /^[a-f0-9]{64}$/.test(raw.shutdownToken) &&
        { shutdownToken: raw.shutdownToken }),
      ...(typeof raw.ownerStartTime === 'string' && { ownerStartTime: raw.ownerStartTime }),
      ...(raw.processModel === 'multi' && typeof raw.instance === 'string' &&
        /^[a-f0-9-]{36}$/.test(raw.instance) && Array.isArray(raw.children) && {
          instance: raw.instance,
          ...(raw.forced === true && { forced: true }),
          children: raw.children.filter(child => child && Number.isSafeInteger(child.pid) &&
            child.pid > 1 && child.pid <= 0x7fffffff && child.ppid === raw.pid &&
            typeof child.startTime === 'string' && child.startTime),
        }),
      mode: raw.mode === 'server' ? 'server' : 'local',
      processModel: raw.processModel === 'multi' ? 'multi' : 'inline',
      gatewayUrl: normalizeGatewayConnectUrl(raw.gatewayUrl),
      host: typeof raw.host === 'string' ? raw.host : '127.0.0.1',
      port: raw.port,
      dataDir: raw.dataDir,
      stateDbPath:
        typeof raw.stateDbPath === 'string'
          ? raw.stateDbPath
          : path.join(raw.dataDir, 'state.db'),
      socketPath: raw.socketPath,
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
      worktreeGcMounted: raw.worktreeGcMounted === true,
      ...(runners ? { runners } : {}),
    };
  } catch {
    return null;
  }
}

export function removeLocalInlineRuntimeState(
  dataDir: string,
  expectedPid?: number,
): boolean {
  const statePath = resolveLocalInlineRuntimeStatePath(dataDir);
  try {
    const st = fs.lstatSync(statePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (expectedPid !== undefined) {
      const current = readLocalInlineRuntimeState(dataDir);
      if (current && current.pid !== expectedPid) return false;
    }
    fs.unlinkSync(statePath);
    return true;
  } catch {
    return false;
  }
}

function isTimeoutLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; cause?: unknown };
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  if (e.code === 'ABORT_ERR' || e.code === 'ETIMEDOUT') return true;
  if (e.cause && e.cause !== err) return isTimeoutLikeError(e.cause);
  return false;
}

async function probeKernelSocketOnce(
  socketPath: string,
  timeoutMs: number,
  opts?: { authToken?: string | null; env?: NodeJS.ProcessEnv },
): Promise<'ok' | 'timeout' | 'failed'> {
  if (!isWindowsNamedPipe(socketPath) && !fs.existsSync(socketPath)) {
    return 'failed';
  }
  const client = new KernelClient(socketPath, opts);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const outcome = await Promise.race<'ok' | 'timeout' | 'failed'>([
      (async (): Promise<'ok' | 'failed'> => {
        await client.connect();
        try {
          const pong = (await client.request({ op: 'ping' } as never)) as { ts?: unknown };
          return typeof pong?.ts === 'number' ? 'ok' : 'failed';
        } catch (err) {
          // An authenticated kernel socket rejects unauthenticated ping with UNAUTHORIZED;
          // receiving a protocol-level kernel rejection still proves the kernel is alive.
          const e = err as { code?: unknown; kernelRejected?: unknown } | null;
          if (e?.code === 'UNAUTHORIZED' && e?.kernelRejected === true) {
            return 'ok';
          }
          return 'failed';
        }
      })(),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), Math.max(100, timeoutMs));
        timer.unref?.();
      }),
    ]);
    return outcome;
  } catch {
    return 'failed';
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

export async function probeKernelSocket(
  socketPath: string,
  timeoutMs: number,
  opts?: {
    authToken?: string | null;
    env?: NodeJS.ProcessEnv;
    retryOnTimeout?: boolean;
    retryDelayMs?: number;
  },
): Promise<boolean> {
  const first = await probeKernelSocketOnce(socketPath, timeoutMs, opts);
  if (first === 'ok') return true;
  if (first === 'timeout' && opts?.retryOnTimeout) {
    const delayMs = Math.max(0, opts.retryDelayMs ?? PROBE_TIMEOUT_RETRY_DELAY_MS);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    return (await probeKernelSocketOnce(socketPath, timeoutMs, opts)) === 'ok';
  }
  return false;
}

export function resolveHealthzProbeUrl(gatewayUrl: string): string {
  return `${normalizeGatewayConnectUrl(gatewayUrl.trim()).replace(/\/+$/, '')}/healthz`;
}

export interface GatewayHealthzProbeDetails {
  readonly ok: boolean;
  readonly status?: string;
  readonly degraded?: boolean;
  readonly runners?: LocalRuntimeRunnersState;
}

async function probeGatewayHealthzDetailsOnce(
  gatewayUrl: string,
  timeoutMs: number,
): Promise<{ details: GatewayHealthzProbeDetails; timedOut: boolean }> {
  try {
    const healthUrl = resolveHealthzProbeUrl(gatewayUrl);
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(Math.max(150, timeoutMs)) });
    if (!res.ok) return { details: { ok: false }, timedOut: false };
    const body = (await res.json()) as {
      ok?: unknown;
      status?: unknown;
      degraded?: unknown;
      runners?: unknown;
    };
    const ok = body.ok === true;
    const status = typeof body.status === 'string' && body.status.trim() ? body.status.trim() : undefined;
    const runners = parseLocalRuntimeRunnersState(body.runners);
    const degraded =
      body.degraded === true ||
      (status !== undefined && status.toLowerCase() !== 'ok') ||
      Boolean(runners?.degraded);
    return {
      details: {
        ok,
        ...(status !== undefined ? { status } : {}),
        ...(degraded ? { degraded: true } : {}),
        ...(runners ? { runners } : {}),
      },
      timedOut: false,
    };
  } catch (err) {
    return { details: { ok: false }, timedOut: isTimeoutLikeError(err) };
  }
}

export async function probeGatewayHealthzDetails(
  gatewayUrl: string,
  timeoutMs: number,
  opts?: { retryOnTimeout?: boolean; retryDelayMs?: number },
): Promise<GatewayHealthzProbeDetails> {
  const first = await probeGatewayHealthzDetailsOnce(gatewayUrl, timeoutMs);
  if (first.details.ok || !first.timedOut || !opts?.retryOnTimeout) {
    return first.details;
  }
  const delayMs = Math.max(0, opts.retryDelayMs ?? PROBE_TIMEOUT_RETRY_DELAY_MS);
  if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  return (await probeGatewayHealthzDetailsOnce(gatewayUrl, timeoutMs)).details;
}

export async function probeGatewayHealthz(gatewayUrl: string, timeoutMs: number): Promise<boolean> {
  return (await probeGatewayHealthzDetails(gatewayUrl, timeoutMs)).ok;
}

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

export function ownerAlive(
  state: LocalInlineRuntimeState,
  opts: {
    platform?: NodeJS.Platform;
    readIdentity?: (pid: number) => ProcessIdentity | null;
  } = {},
): boolean {
  if (!isProcessAlive(state.pid)) return false;
  if (!state.ownerStartTime) return true;
  const identity = opts.readIdentity
    ? opts.readIdentity(state.pid)
    : readProcessIdentity(state.pid, opts.platform ? { platform: opts.platform } : undefined);
  return identity !== null && identity.startTime === state.ownerStartTime;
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

export async function waitForPidExit(pid: number, timeoutMs: number, startTime?: string): Promise<boolean> {
  const exited = () => {
    if (!isProcessAlive(pid)) return true;
    const identity = startTime && readProcessIdentity(pid);
    return Boolean(identity && identity.startTime !== startTime);
  };
  const deadline = Date.now() + Math.max(50, timeoutMs);
  while (Date.now() < deadline) {
    if (exited()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return exited();
}
