import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildCleanGitEnv,
  lookPath,
  normalizeGatewayConnectUrl,
  redactSecrets,
  readInstanceRootTokenSecret,
  resolveConfiguredPath,
  resolveDefaultLocalDataDir,
  resolveSafeWorkspaceDir,
  safeRealpathOrResolve,
} from '../../platform/src/index.ts';
import { mintRootToken } from '../../kernel/src/index.ts';
import {
  cliErrorWriter,
  DATA_DIR_HELP,
  errorMessage,
  nonEmptyString,
  parseStrictUint,
} from './cli-output.ts';
import { inspectLocalRuntime, isLeafDesktopCommandLine } from './local-lifecycle.ts';
import { probeGatewayHealthzDetails } from './local-runtime-state.ts';

const execFileAsync = promisify(execFile);

const GIT_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_OPEN_TIMEOUT_MS = 1_500;
const MAX_OPEN_TIMEOUT_MS = 15_000;
const LAUNCHER_TIMEOUT_MS = 5_000;
const DETACHED_LAUNCH_GRACE_MS = 250;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_DEEP_LINK_WORKSPACE_LEN = 512;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export const LEAF_OPEN_HELP = `leaf open — Open or focus Leaf Agent workbench for a local project directory

Usage:
  leaf open [dir] [options]

Arguments:
  dir                    Project or repository directory to open (default: current directory)

Options:
  --print-url            Print the resolved Console URL without launching a browser or app
  --dry-run              Preview the resolved workspace and launch target without opening
  --data-dir <dir>       Leaf data directory (${DATA_DIR_HELP})
  --gateway-url <url>    Gateway base URL (default: running local Gateway or LEAF_GATEWAY_URL)
  --timeout-ms <ms>      Runtime & health probe timeout in ms (50–15000, default: 1500)
  --json                 Emit machine-readable JSON output
  -h, --help             Show this help
`;

export interface OpenWorkspaceInfo {
  readonly workspaceDir: string;
  readonly cwd: string;
  readonly relativeCwd?: string;
  readonly isGitRepo: boolean;
  readonly gitBranch?: string;
}

export interface OpenLaunchRequest {
  readonly kind: 'desktop' | 'browser';
  readonly command: string;
  readonly args: readonly string[];
  readonly targetUrl: string;
  readonly platform: NodeJS.Platform;
}

export interface OpenLaunchOutcome {
  readonly ok: boolean;
  readonly headless?: boolean;
  readonly reason?: string;
}

export interface LeafOpenReport {
  readonly schemaVersion: 1;
  readonly ok: true;
  readonly action: 'opened' | 'printed' | 'dry_run' | 'headless_fallback';
  readonly workspaceDir: string;
  readonly cwd: string;
  readonly relativeCwd?: string;
  readonly isGitRepo: boolean;
  readonly gitBranch?: string;
  readonly dataDir: string;
  readonly gatewayUrl: string | null;
  readonly gatewayReachable: boolean;
  readonly desktopAlive: boolean;
  readonly url: string | null;
  readonly deepLink: string | null;
  readonly launcher: {
    readonly kind: 'desktop' | 'browser' | 'none';
    readonly command?: string;
    readonly args?: readonly string[];
    readonly reason?: string;
  };
}

export interface RunLeafOpenCliOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly probeGateway?: (gatewayUrl: string, timeoutMs: number) => Promise<{ ok: boolean; detail?: string }>;
  readonly inspectRuntime?: typeof inspectLocalRuntime;
  readonly resolveDesktopBinary?: (desktopPid: number, platform: NodeJS.Platform) => string | null;
  readonly launchTarget?: (req: OpenLaunchRequest) => Promise<OpenLaunchOutcome>;
  readonly lookPathFn?: (bin: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  readonly bindWorkspace?: (gatewayUrl: string, workspaceDir: string, dataDir: string, env: NodeJS.ProcessEnv) => Promise<void>;
}

interface ParsedOpenArgs {
  readonly help: boolean;
  readonly asJson: boolean;
  readonly printUrl: boolean;
  readonly dryRun: boolean;
  readonly targetDir?: string;
  readonly dataDir?: string;
  readonly gatewayUrl?: string;
  readonly timeoutMs: number;
}

class OpenUsageError extends Error {
  readonly exitCode = 2;
}

class OpenRuntimeError extends Error {
  readonly exitCode = 1;
}

const VALUE_FLAGS = new Set(['data-dir', 'gateway-url', 'url', 'timeout-ms']);

function parseOpenArgs(argv: readonly string[]): ParsedOpenArgs {
  let help = false;
  let asJson = false;
  let printUrl = false;
  let dryRun = false;
  let dataDir: string | undefined;
  let gatewayUrl: string | undefined;
  let timeoutMs = DEFAULT_OPEN_TIMEOUT_MS;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--json') {
      asJson = true;
      continue;
    }
    if (arg === '--print-url') {
      printUrl = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg.startsWith('--') && arg.length > 2) {
      const eqIdx = arg.indexOf('=');
      const key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
      if (!VALUE_FLAGS.has(key)) {
        throw new OpenUsageError(`Unknown option for "leaf open": --${key}. Run \`leaf open --help\` for usage.`);
      }
      let value: string;
      if (eqIdx >= 0) {
        value = arg.slice(eqIdx + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new OpenUsageError(`Missing value for --${key}`);
        }
        value = next;
        i += 1;
      }
      const trimmed = value.trim();
      if (!trimmed) {
        throw new OpenUsageError(`Empty value for --${key}`);
      }
      if (key === 'data-dir') {
        dataDir = trimmed;
      } else if (key === 'gateway-url' || key === 'url') {
        if (gatewayUrl && gatewayUrl !== trimmed) {
          throw new OpenUsageError('Cannot specify conflicting --gateway-url and --url');
        }
        gatewayUrl = trimmed;
      } else if (key === 'timeout-ms') {
        const parsed = parseStrictUint(trimmed, 50, MAX_OPEN_TIMEOUT_MS);
        if (parsed === null) {
          throw new OpenUsageError(
            `Invalid --timeout-ms "${value}" (expected integer between 50 and ${MAX_OPEN_TIMEOUT_MS})`,
          );
        }
        timeoutMs = parsed;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      throw new OpenUsageError(`Unknown option for "leaf open": ${arg}. Run \`leaf open --help\` for usage.`);
    }
    positionals.push(arg);
  }

  if (!help && positionals.length > 1) {
    throw new OpenUsageError(`Unexpected extra argument for "leaf open": ${positionals[1]}. Run \`leaf open --help\` for usage.`);
  }

  return {
    help,
    asJson,
    printUrl,
    dryRun,
    ...(positionals[0] !== undefined ? { targetDir: positionals[0] } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(gatewayUrl !== undefined ? { gatewayUrl } : {}),
    timeoutMs,
  };
}

function validateGatewayBaseUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new OpenUsageError(`Invalid ${label} "${redactSecrets(raw)}" (expected http:// or https:// URL)`);
  }
  const normalized = normalizeGatewayConnectUrl(trimmed);
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new OpenUsageError(`Invalid ${label} "${redactSecrets(raw)}" (expected http:// or https:// URL)`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OpenUsageError(`${label} protocol must be http: or https: (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new OpenUsageError(`${label} must not embed credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new OpenUsageError(`${label} must not include query strings or URL fragments`);
  }
  return normalized.replace(/\/+$/, '');
}

export async function resolveOpenWorkspace(
  rawDir: string | undefined,
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; dataDir?: string } = {},
): Promise<OpenWorkspaceInfo> {
  const baseCwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const resolved = path.resolve(baseCwd, rawDir ?? '.');

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new OpenUsageError(`Directory does not exist: ${resolved}`);
    }
    throw new OpenUsageError(`Cannot access directory "${resolved}": ${code ?? errorMessage(err)}`);
  }
  if (!stat.isDirectory()) {
    throw new OpenUsageError(`Path is not a directory: ${resolved}`);
  }

  const validateWorkspace = (candidate: string): string => {
    if (!opts.dataDir) return candidate;
    const home = env.HOME?.trim() || env.USERPROFILE?.trim() || process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || path.dirname(candidate);
    const safe = resolveSafeWorkspaceDir(candidate, {
      home,
      protectedDirs: [path.resolve(opts.dataDir)],
      forbiddenSubtreeDirs: [path.resolve(opts.dataDir)],
    }, { ensureExists: false, resolveCanonical: true });
    if (!safe) throw new OpenUsageError(`Workspace directory is not allowed: ${candidate}`);
    return safe;
  };
  // Validate the user-supplied path before realpath resolution as well as the Git root below.
  // This prevents a symlink located under Leaf's protected data directory from escaping into a
  // seemingly harmless external project.
  validateWorkspace(resolved);

  const canonicalCwd = fs.realpathSync(resolved);
  const gitEnv = buildCleanGitEnv(env, { stripLeafEnv: true });

  let repoRoot: string | null = null;
  let gitBranch: string | undefined;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: canonicalCwd,
      env: gitEnv,
      timeout: GIT_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
    });
    const top = stdout.trim();
    if (top) {
      repoRoot = safeRealpathOrResolve(top);
    }
  } catch {
    repoRoot = null;
  }

  if (repoRoot) {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoRoot,
        env: gitEnv,
        timeout: GIT_PROBE_TIMEOUT_MS,
        encoding: 'utf8',
      });
      const branch = stdout.trim();
      if (branch && branch !== 'HEAD') gitBranch = branch;
    } catch {
      // Detached or unborn HEAD: omit branch name.
    }
    const rel = path.relative(repoRoot, canonicalCwd).replaceAll('\\', '/');
    const relativeCwd = rel && rel !== '.' && !rel.startsWith('..') ? rel : undefined;
    return {
      workspaceDir: validateWorkspace(repoRoot),
      cwd: canonicalCwd,
      ...(relativeCwd ? { relativeCwd } : {}),
      isGitRepo: true,
      ...(gitBranch ? { gitBranch } : {}),
    };
  }

  return {
    workspaceDir: validateWorkspace(canonicalCwd),
    cwd: canonicalCwd,
    isGitRepo: false,
  };
}

export function buildConsoleOpenUrl(gatewayUrl: string, workspaceDir: string): string {
  const base = `${gatewayUrl.replace(/\/+$/, '')}/`;
  const url = new URL('/', base);
  url.searchParams.set('workspace', workspaceDir);
  return url.toString();
}

/**
 * Builds a `leaf://open?workspace=...` deep link matching the strict validator in
 * `apps/desktop/src-tauri/src/lib.rs` (`parse_and_validate_leaf_deep_link`).
 * Returns `null` when the workspace path cannot satisfy the deep-link safety bounds.
 */
export function buildDesktopOpenDeepLink(workspaceDir: string): string | null {
  if (!workspaceDir || workspaceDir.length > MAX_DEEP_LINK_WORKSPACE_LEN || CONTROL_CHAR_RE.test(workspaceDir)) {
    return null;
  }
  const lower = workspaceDir.trimStart().toLowerCase();
  if (
    lower.startsWith('//') ||
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('file:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('blob:')
  ) {
    return null;
  }
  const url = new URL('leaf://open');
  url.searchParams.set('workspace', workspaceDir);
  const rendered = url.toString();
  return rendered.length <= 2048 ? rendered : null;
}

function isLoopbackGatewayUrl(raw: string): URL | null {
  try {
    const parsed = new URL(normalizeGatewayConnectUrl(raw));
    const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
    if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(host) || parsed.username || parsed.password ||
        parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Binds a local CLI-selected workspace before opening the Console. This is deliberately limited
 * to loopback HTTP and the same root capability used by `leaf settings`, so a copied URL cannot
 * make a remote Gateway switch its workspace.
 */
async function bindWorkspaceViaGateway(
  gatewayUrl: string,
  workspaceDir: string,
  dataDir: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const target = isLoopbackGatewayUrl(gatewayUrl);
  if (!target) return;
  const explicitToken = env.LEAF_ROOT_TOKEN?.trim();
  const secret = explicitToken
    ? null
    : env.LEAF_ROOT_TOKEN_SECRET?.trim() || readInstanceRootTokenSecret(dataDir);
  const token = explicitToken || (secret ? mintRootToken('root', secret, { actorKind: 'root', ttlMs: 60_000 }) : null);
  const body = JSON.stringify({ settings: { workspaceDir } });
  await new Promise<void>((resolve, reject) => {
    const req = http.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 80,
      path: '/api/settings',
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        ...(token ? { 'x-leaf-root-token': token } : {}),
      },
      signal: AbortSignal.timeout(5_000),
      agent: false,
    }, (res) => {
      let response = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { response += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode === 200) {
          resolve();
          return;
        }
        const err = new Error(`Gateway returned HTTP ${res.statusCode ?? 0} while binding workspace`);
        (err as Error & { statusCode?: number }).statusCode = res.statusCode;
        (err as Error & { detail?: string }).detail = response.slice(0, 240);
        reject(err);
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function isHeadlessLinuxEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (platform !== 'linux') return false;
  return !nonEmptyString(env.DISPLAY) && !nonEmptyString(env.WAYLAND_DISPLAY);
}

function resolveRunningDesktopBinary(desktopPid: number, platform: NodeJS.Platform): string | null {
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

async function launchWithArgv(req: OpenLaunchRequest): Promise<OpenLaunchOutcome> {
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

function formatOpenHuman(report: LeafOpenReport): string {
  const gitNote = report.isGitRepo
    ? report.relativeCwd
      ? ` (Git root from ${report.relativeCwd})`
      : ' (Git root)'
    : '';
  if (report.action === 'printed') {
    return `${report.url ?? report.deepLink ?? ''}\n`;
  }
  if (report.action === 'dry_run') {
    const lines = [
      `Dry run — Leaf workbench target for ${report.workspaceDir}${gitNote}`,
      ...(report.url ? [`  URL: ${report.url}`] : []),
      ...(report.desktopAlive && report.deepLink ? [`  Deep link: ${report.deepLink}`] : []),
      `  Launcher: ${report.launcher.kind}${report.launcher.command ? ` (${report.launcher.command})` : ''}${report.launcher.reason ? ` — ${report.launcher.reason}` : ''}`,
    ];
    return `${lines.join('\n')}\n`;
  }
  if (report.action === 'headless_fallback') {
    const lines = [
      `No GUI launcher available (${report.launcher.reason ?? 'headless environment'}). Open this URL in your browser:`,
      `  ${report.url ?? report.deepLink ?? ''}`,
    ];
    return `${lines.join('\n')}\n`;
  }
  const via = report.launcher.kind === 'desktop' ? 'Leaf Desktop' : 'Leaf workbench';
  const lines = [
    `Opened ${via} for ${report.workspaceDir}${gitNote}`,
    ...(report.url ? [`  URL: ${report.url}`] : []),
  ];
  return `${lines.join('\n')}\n`;
}

export async function runLeafOpenCli(
  argv: readonly string[],
  io: RunLeafOpenCliOptions = {},
): Promise<number> {
  const stdout = io.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = cliErrorWriter([...argv], io.stderr);
  const env = io.env ?? process.env;
  const platform = io.platform ?? process.platform;
  const lookPathFn = io.lookPathFn ?? lookPath;
  const inspectRuntimeFn = io.inspectRuntime ?? inspectLocalRuntime;
  const probeGatewayFn: (gatewayUrl: string, timeoutMs: number) => Promise<{ ok: boolean; detail?: string }> =
    io.probeGateway ??
    (async (url: string, timeoutMs: number) => {
      const res = await probeGatewayHealthzDetails(url, timeoutMs);
      return { ok: res.ok };
    });
  const resolveDesktopBinaryFn = io.resolveDesktopBinary ?? resolveRunningDesktopBinary;
  const launchTargetFn = io.launchTarget ?? launchWithArgv;

  let parsed: ParsedOpenArgs;
  try {
    parsed = parseOpenArgs(argv);
  } catch (err: unknown) {
    stderr(`leaf open: ${redactSecrets(errorMessage(err))}\n`);
    return err instanceof OpenUsageError ? err.exitCode : 2;
  }

  if (parsed.help) {
    stdout(LEAF_OPEN_HELP);
    return 0;
  }

  const hasExplicitDataDir = Boolean(parsed.dataDir);
  const dataDir = parsed.dataDir
    ? resolveConfiguredPath(parsed.dataDir, platform)
    : resolveDefaultLocalDataDir({
        env,
        platform,
        ...(io.homeDir ? { homeDir: io.homeDir } : {}),
      });

  let workspace: OpenWorkspaceInfo;
  try {
    workspace = await resolveOpenWorkspace(parsed.targetDir, { cwd: io.cwd, env, dataDir });
  } catch (err: unknown) {
    stderr(`leaf open: ${redactSecrets(errorMessage(err))}\n`);
    return err instanceof OpenUsageError ? err.exitCode : 2;
  }

  const nonInteractivePreview = parsed.printUrl || parsed.dryRun;

  let gatewayUrl: string | null = null;
  let gatewayReachable = false;
  let desktopAlive = false;
  let desktopPid: number | null = null;

  try {
    const envGatewayUrl = !hasExplicitDataDir
      ? nonEmptyString(env.LEAF_GATEWAY_URL) ?? nonEmptyString(env.LEAF_GATEWAY_BASE_URL)
      : undefined;

    if (parsed.gatewayUrl || envGatewayUrl) {
      const label = parsed.gatewayUrl ? '--gateway-url' : 'LEAF_GATEWAY_URL';
      gatewayUrl = validateGatewayBaseUrl(parsed.gatewayUrl ?? envGatewayUrl!, label);
      if (nonInteractivePreview) {
        gatewayReachable = false;
      } else {
        const probe = await probeGatewayFn(gatewayUrl, parsed.timeoutMs);
        gatewayReachable = probe.ok;
        if (!gatewayReachable) {
          throw new OpenRuntimeError(
            `Leaf Gateway at ${redactSecrets(gatewayUrl)} is not reachable${probe.detail ? ` (${probe.detail})` : ''}. Start Leaf with \`leaf up\` or check ${label}.`,
          );
        }
      }
    } else {
      const runtime = await inspectRuntimeFn({
        dataDir,
        hasExplicitDataDir,
        env,
        timeoutMs: parsed.timeoutMs,
        platform,
      });
      desktopAlive = runtime.desktopAlive;
      desktopPid = runtime.desktopPid;
      gatewayUrl = runtime.gatewayUrl ? normalizeGatewayConnectUrl(runtime.gatewayUrl).replace(/\/+$/, '') : null;

      if (gatewayUrl) {
        const probe = await probeGatewayFn(gatewayUrl, parsed.timeoutMs);
        gatewayReachable = probe.ok;
      }
      const runtimeReachable =
        gatewayReachable ||
        desktopAlive ||
        Boolean(gatewayUrl && (runtime.pidAlive || runtime.kernelReachable));

      if (!runtimeReachable) {
        throw new OpenRuntimeError(
          `No running Leaf Gateway or Desktop app found for data dir "${dataDir}". Start Leaf with \`leaf up\` (or launch Leaf Desktop), or pass --gateway-url <http(s)://...>.`,
        );
      }
    }
  } catch (err: unknown) {
    stderr(`leaf open: ${redactSecrets(errorMessage(err))}\n`);
    return err instanceof OpenUsageError ? err.exitCode : err instanceof OpenRuntimeError ? err.exitCode : 1;
  }

  const consoleUrl = gatewayUrl ? buildConsoleOpenUrl(gatewayUrl, workspace.workspaceDir) : null;
  const deepLink = buildDesktopOpenDeepLink(workspace.workspaceDir);

  if (!consoleUrl && !(desktopAlive && deepLink)) {
    stderr(`leaf open: Unable to construct workbench URL for "${workspace.workspaceDir}".\n`);
    return 1;
  }

  const buildReport = (
    action: LeafOpenReport['action'],
    launcher: LeafOpenReport['launcher'],
  ): LeafOpenReport => ({
    schemaVersion: 1,
    ok: true,
    action,
    workspaceDir: workspace.workspaceDir,
    cwd: workspace.cwd,
    ...(workspace.relativeCwd ? { relativeCwd: workspace.relativeCwd } : {}),
    isGitRepo: workspace.isGitRepo,
    ...(workspace.gitBranch ? { gitBranch: workspace.gitBranch } : {}),
    dataDir,
    gatewayUrl,
    gatewayReachable,
    desktopAlive,
    url: consoleUrl,
    deepLink,
    launcher,
  });

  if (parsed.printUrl) {
    const report = buildReport('printed', { kind: 'none', reason: 'suppressed by --print-url' });
    stdout(parsed.asJson ? `${JSON.stringify(report, null, 2)}\n` : formatOpenHuman(report));
    return 0;
  }

  // The CLI is the trusted local binding path. Browser URLs and desktop deep links remain
  // navigation-only, while this request persists the selected workspace before launch.
  if (gatewayUrl && gatewayReachable && !parsed.dryRun) {
    try {
      await (io.bindWorkspace ?? bindWorkspaceViaGateway)(gatewayUrl, workspace.workspaceDir, dataDir, env);
    } catch (err: unknown) {
      stderr(`leaf open: Unable to bind workspace: ${redactSecrets(errorMessage(err))}\n`);
      return 1;
    }
  }

  // Build ordered launch candidates (Desktop focus via single-instance/deep-link first when active,
  // then OS browser launcher for the Console URL).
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

  if (parsed.dryRun) {
    const primary = launchCandidates[0];
    const report = buildReport(
      'dry_run',
      primary
        ? { kind: primary.kind, command: primary.command, args: primary.args }
        : { kind: 'none', reason: headlessReason ?? 'no GUI launcher available' },
    );
    stdout(parsed.asJson ? `${JSON.stringify(report, null, 2)}\n` : formatOpenHuman(report));
    return 0;
  }

  let lastReason = headlessReason;
  for (const candidate of launchCandidates) {
    const outcome = await launchTargetFn(candidate);
    if (outcome.ok) {
      const report = buildReport('opened', {
        kind: candidate.kind,
        command: candidate.command,
        args: candidate.args,
      });
      stdout(parsed.asJson ? `${JSON.stringify(report, null, 2)}\n` : formatOpenHuman(report));
      return 0;
    }
    lastReason = outcome.reason ?? lastReason;
  }

  const report = buildReport('headless_fallback', {
    kind: 'none',
    reason: lastReason ?? 'no GUI launcher available',
  });
  stdout(parsed.asJson ? `${JSON.stringify(report, null, 2)}\n` : formatOpenHuman(report));
  return 0;
}
