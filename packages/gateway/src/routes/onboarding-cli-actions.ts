// Owner-only controlled in-app CLI install & login action runner (`POST /api/onboarding/cli-action`,
// `GET /api/onboarding/cli-action/:jobId`, `POST /api/onboarding/cli-action/:jobId/cancel`).
//
// Security invariants (zero command injection):
//   - NEVER accepts arbitrary shell strings from clients; strictly maps `(cliId, action, platform)`
//     to a hardcoded allowlist of official vendor install commands or official CLI login subcommands.
//   - NEVER reads third-party CLI credential files or OS Keychain/Keyring.
//   - All streamed output is ANSI-stripped, length-bounded, and secret-redacted via `redactSecrets()`.
//   - Invalidates in-memory & disk binary-fingerprint caches immediately on successful completion.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cliCatalogIdToShortId,
  isWindowsDriveOrUncPath,
  joinPathForHost,
  lookupBinaryOnPath,
  normalizeCliCatalogId,
  resolvePlatformScanEnv,
  type CanonicalCliCatalogId,
} from '../../../node/src/index.ts';
import {
  isSensitiveLocalCommandEnvKey,
  readEnvVar,
  readPathEnv,
  redactSecrets,
  resolveWindowsDirectLaunch,
  withCliRuntimeOnPath,
} from '../../../platform/src/index.ts';
import {
  cliLoginCommand,
  listCliDescriptors,
} from '@leaf/platform/provider-descriptors';
import { sendError, sendJson } from '../auth.ts';
import { isManagedRuntimeMode } from '../managed-runtime.ts';
import {
  admitAuth,
  admitRoute,
  assertOriginCsrfHeaders,
  readJsonBody,
  safeDecodeURIComponent,
  sendCaughtRouteError,
  type RouteRequest,
} from './context.ts';
import { invalidateCliProbeCacheForCli, resolveSafeOnboardingCwd } from './onboarding-cli-models.ts';
import { invalidateRecentCliScan } from './onboarding-local-tools.ts';

export type CliOnboardingActionKind = 'install' | 'login';
export type CliOnboardingActionStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
export type CliReauthMode = 'device_auth' | 'browser_url' | 'manual_code' | 'terminal_command';
export type ClientLocality = 'local' | 'remote';

export interface CliOnboardingActionJob {
  readonly jobId: string;
  readonly cliId: CanonicalCliCatalogId;
  readonly action: CliOnboardingActionKind;
  readonly status: CliOnboardingActionStatus;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly exitCode: number | null;
  readonly message: string;
  readonly outputTail: readonly string[];
  readonly fallbackCommand: string;
  readonly authUrl: string | null;
  readonly deviceCode: string | null;
  readonly awaitingInput?: boolean;
  readonly loopbackRedirect?: boolean;
  readonly loopbackBlocked?: boolean;
  readonly reauthMode?: CliReauthMode;
  readonly clientLocality?: ClientLocality;
  readonly nodeId?: string;
  readonly slotId?: string;
  readonly authCleared?: boolean;
  readonly slotStatus?: string;
  readonly processesRecycled?: number;
  readonly reauthEpoch?: number;
}

export interface CliOnboardingActionCommandSpec {
  readonly cliId: CanonicalCliCatalogId;
  readonly action: CliOnboardingActionKind;
  readonly displayName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly fallbackCommand: string;
  readonly envAdditions?: Readonly<Record<string, string>>;
  readonly envUnset?: readonly string[];
  readonly acceptsStdinInput?: boolean;
  readonly windowsVerbatimArguments?: boolean;
  readonly timeoutMs: number;
}

export interface CliOnboardingActionRunCallbacks {
  readonly onOutput: (chunk: string) => void;
  readonly onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
}

export interface CliOnboardingActionRunnerHandle {
  readonly cancel: () => void | Promise<void>;
  readonly exited?: Promise<void>;
  readonly submitInput?: (input: string) => boolean;
}

export type GatewayCliOnboardingActionRunner = (
  spec: CliOnboardingActionCommandSpec,
  opts: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly signal: AbortSignal;
  },
  callbacks: CliOnboardingActionRunCallbacks,
) => CliOnboardingActionRunnerHandle | Promise<CliOnboardingActionRunnerHandle>;

export const CLI_INSTALL_ACTION_TIMEOUT_MS = 180_000;
export const CLI_LOGIN_ACTION_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_LINES = 40;
const MAX_OUTPUT_LINE_CHARS = 240;
const MAX_RAW_LINE_BUFFER_CHARS = 4_096;
const MAX_SAFE_AUTH_URL_CHARS = 4_096;
const MAX_ACTION_INPUT_CHARS = 4_096;
const MAX_RETAINED_JOBS = 24;

// Strict allowlist of non-secret OS, proxy, GUI, locale, and package-manager variables
// permitted to pass from Gateway into in-app CLI install/login subprocesses.
const ONBOARDING_ACTION_COMMON_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS',
  'BROWSER',
  'SSH_CONNECTION',
  'SSH_TTY',
  'SSH_CLIENT',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'USERNAME',
  'COMPUTERNAME',
  'PSMODULEPATH',
  'NVM_DIR',
  'NVM_SYMLINK',
  'FNM_DIR',
  'FNM_MULTISHELL_PATH',
  'VOLTA_HOME',
  'PNPM_HOME',
  'BUN_INSTALL',
  'MISE_DATA_DIR',
  'ASDF_DIR',
  'ASDF_DATA_DIR',
  'HOMEBREW_PREFIX',
  'CODEX_INSTALL_DIR',
  'KIMI_INSTALL_DIR',
  'KIMI_CODE_HOME',
  'OAR_PI_AGENT_DIR',
  'PI_CODING_AGENT_DIR',
  'NPM_CONFIG_REGISTRY',
  'NPM_CONFIG_CACHE',
  'NPM_CONFIG_PREFIX',
  'NPM_CONFIG_YES',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
]);

const ONBOARDING_ACTION_LOGIN_ENV_ALLOWLIST = new Set([
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'GEMINI_HOME',
  'GEMINI_CLI_HOME',
  'OPENCODE_CONFIG_DIR',
  'AGY_HOME',
]);

const ONBOARDING_SENSITIVE_ENV_GUARD_RE =
  /(?:^|_)(?:SECRET|TOKEN|API_KEY|KEYS?|PASSWORD|PASSPHRASE|CREDENTIAL|COOKIE)(?:_|$)/i;

const INTERACTIVE_AUTH_PROMPT_RE =
  /(?:paste\s+(?:the\s+)?(?:authorization\s+)?code|enter\s+(?:the\s+)?(?:authorization\s+)?code|code#state|full\s+url\s+of\s+the\s+page|authorization\s+code.*press\s+enter)/i;

export function sanitizeOnboardingActionEnv(
  rawEnv: NodeJS.ProcessEnv,
  opts: {
    readonly action?: CliOnboardingActionKind;
    readonly envUnset?: readonly string[];
    readonly envAdditions?: Readonly<Record<string, string>>;
  } = {},
): NodeJS.ProcessEnv {
  const unsetUpper = new Set((opts.envUnset ?? []).map((k) => k.trim().toUpperCase()).filter(Boolean));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v !== 'string') continue;
    const upper = k.trim().toUpperCase();
    if (!upper) continue;
    if (unsetUpper.has(upper)) continue;
    // Defense-in-depth: never forward any Leaf control-plane or secret-like key.
    if (
      upper.startsWith('LEAF_') ||
      isSensitiveLocalCommandEnvKey(upper) ||
      ONBOARDING_SENSITIVE_ENV_GUARD_RE.test(upper)
    ) {
      continue;
    }
    const allowed =
      ONBOARDING_ACTION_COMMON_ENV_ALLOWLIST.has(upper) ||
      (opts.action === 'login' && ONBOARDING_ACTION_LOGIN_ENV_ALLOWLIST.has(upper));
    if (!allowed) continue;
    out[k] = v;
  }

  // Remove inherited aliases first so explicit HTTP_PROXY and http_proxy both survive on POSIX.
  if (opts.envAdditions) {
    const additions = Object.entries(opts.envAdditions).filter(([, v]) => typeof v === 'string');
    const replaced = new Set(additions.map(([k]) => k.toUpperCase()));
    for (const key of Object.keys(out)) {
      if (replaced.has(key.toUpperCase())) delete out[key];
    }
    for (const [k, v] of additions) out[k] = v;
  }

  return out;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const HTTPS_URL_RE = /https:\/\/[^\s"'<>()]+/i;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const CALLBACK_PARAM_SECRET_RE =
  /([?&#])(code|access_token|refresh_token|id_token|token|session_token|client_secret|code_verifier)=([^&#\s"'<>]+)/gi;
const LOOPBACK_REDIRECT_PARAM_KEYS = ['redirect_uri', 'redirect_url', 'callback', 'callback_url'] as const;
const SENSITIVE_URL_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'secret',
  'client_secret',
  'password',
  'code_verifier',
]);
const DEVICE_CODE_INLINE_HYPHEN_RE =
  /(?:one[- ]time\s+code|device\s+code|user\s+code|verification\s+code|enter\s+(?:this\s+)?(?:one[- ]time\s+)?code|设备码|验证码|一次性代码)\s*(?:\([^)]*\))?\s*[:：]?\s*[`"'[]?([A-Z0-9]{3,5}-[A-Z0-9]{3,6})[`"'\]]?(?=$|[\s.,;!?)\]])/i;
const DEVICE_CODE_INLINE_PLAIN_RE =
  /(?:[Oo]ne[- ]time\s+[Cc]ode|[Dd]evice\s+[Cc]ode|[Uu]ser\s+[Cc]ode|[Vv]erification\s+[Cc]ode|[Ee]nter\s+(?:this\s+)?(?:one[- ]time\s+)?[Cc]ode|设备码|验证码|一次性代码)\s*[:：]\s*[`"'[]?([A-Z0-9]{6,10})[`"'\]]?(?=$|[\s.,;!?)\]])/;
const KIMI_LOGIN_REJECTED_LINE_RE = /^Login (?:failed|cancelled)[.:]/i;
const DEVICE_CODE_PROMPT_LINE_RE =
  /(?:one[- ]time\s+code|device\s+code|user\s+code|verification\s+code|enter\s+(?:this\s+)?(?:one[- ]time\s+)?code|设备码|验证码|一次性代码)/i;
const STANDALONE_HYPHEN_CODE_RE = /^[`"'\[]?([A-Z0-9]{3,5}-[A-Z0-9]{3,6})[`"'\]]?$/;
const STANDALONE_STRICT_DEVICE_CODE_RE = /^[`"'\[]?([A-Z0-9]{4,5}-[A-Z0-9]{4,5})[`"'\]]?$/;
const NON_DEVICE_CODE_PREFIXES = new Set([
  'HTTP',
  'UTF',
  'SHA',
  'AUTH',
  'RATE',
  'EXIT',
  'CODE',
  'NODE',
  'SLOT',
  'USER',
  'TIME',
  'FAIL',
  'WARN',
  'INFO',
  'TEST',
]);

const CLI_DISPLAY_NAMES: Readonly<Record<CanonicalCliCatalogId, string>> = {
  'cli-claude-code': 'Claude Code',
  'cli-codex': 'Codex CLI',
  'cli-antigravity': 'Antigravity CLI',
  'cli-opencode': 'OpenCode',
  'cli-devin': 'Devin CLI',
  'cli-kimi': 'Kimi Code',
  'cli-pi': 'Pi CLI',
};

const OFFICIAL_POSIX_INSTALL_URLS: Partial<Readonly<Record<CanonicalCliCatalogId, string>>> = {
  'cli-antigravity': 'https://antigravity.google/cli/install.sh',
  'cli-claude-code': 'https://claude.ai/install.sh',
  'cli-opencode': 'https://opencode.ai/install',
  'cli-kimi': 'https://code.kimi.com/kimi-code/install.sh',
};

const OFFICIAL_WIN_INSTALL_URLS: Partial<Readonly<Record<CanonicalCliCatalogId, string>>> = {
  'cli-antigravity': 'https://antigravity.google/cli/install.ps1',
  'cli-claude-code': 'https://claude.ai/install.ps1',
  'cli-kimi': 'https://code.kimi.com/kimi-code/install.ps1',
};

/**
 * Builds a fail-fast POSIX install script that never masks `curl` download failures
 * behind a `| bash` pipeline exiting 0 on empty stdin.
 */
export function buildPosixInstallScript(installUrl: string, useBashPipefail = true): string {
  const header = useBashPipefail ? 'set -euo pipefail' : 'set -eu';
  return [
    header,
    'tmp_script="$(mktemp "${TMPDIR:-/tmp}/leaf-cli-install.XXXXXX")"',
    'trap \'rm -f "$tmp_script"\' EXIT',
    `curl -fsSL --connect-timeout 15 --max-time 120 --retry 1 '${installUrl}' -o "$tmp_script"`,
    'if [ ! -s "$tmp_script" ]; then',
    '  echo "安装脚本下载失败或内容为空，已中止安装。" >&2',
    '  exit 1',
    'fi',
    'if command -v bash >/dev/null 2>&1; then',
    '  bash "$tmp_script"',
    'else',
    '  sh "$tmp_script"',
    'fi',
  ].join('\n');
}

function buildWindowsInstallScript(installUrl: string): string {
  return `$ErrorActionPreference = 'Stop'; $s = irm -TimeoutSec 120 '${installUrl}'; if ([string]::IsNullOrWhiteSpace($s)) { Write-Error '安装脚本下载失败或内容为空'; exit 1 }; iex $s`;
}

function indexCliByCatalogId<V>(
  project: (descriptor: ReturnType<typeof listCliDescriptors<'scan'>>[number]) => V,
): Readonly<Record<CanonicalCliCatalogId, V>> {
  const out = {} as Record<CanonicalCliCatalogId, V>;
  for (const descriptor of listCliDescriptors('scan')) {
    out[descriptor.catalogId] = project(descriptor);
  }
  return Object.freeze(out);
}

const OFFICIAL_LOGIN_ARGS: Readonly<Record<CanonicalCliCatalogId, readonly string[]>> =
  indexCliByCatalogId((descriptor) => descriptor.loginArgs);

const OFFICIAL_LOGIN_DISPLAY: Readonly<Record<CanonicalCliCatalogId, string>> =
  indexCliByCatalogId((descriptor) => cliLoginCommand(descriptor));

export function shouldUseCodexDeviceAuth(opts: {
  readonly deviceAuth?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
} = {}): boolean {
  if (typeof opts.deviceAuth === 'boolean') return opts.deviceAuth;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') return false;
  const env = opts.env ?? process.env;
  const hasDisplay = Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
  return !hasDisplay;
}

export function getCliOnboardingFallbackCommand(
  cliId: CanonicalCliCatalogId,
  action: CliOnboardingActionKind,
  platform: NodeJS.Platform = process.platform,
  opts: {
    readonly deviceAuth?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): string {
  if (action === 'login') {
    if (
      cliId === 'cli-codex' &&
      shouldUseCodexDeviceAuth({ deviceAuth: opts.deviceAuth, platform, env: opts.env })
    ) {
      return 'codex login --device-auth';
    }
    return OFFICIAL_LOGIN_DISPLAY[cliId];
  }
  const isWin = platform === 'win32';
  switch (cliId) {
    case 'cli-antigravity':
      return isWin
        ? 'irm https://antigravity.google/cli/install.ps1 | iex'
        : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
    case 'cli-claude-code':
      return isWin
        ? 'irm https://claude.ai/install.ps1 | iex'
        : 'curl -fsSL https://claude.ai/install.sh | bash';
    case 'cli-codex':
      return 'npm install -g @openai/codex';
    case 'cli-opencode':
      return isWin
        ? 'npm install -g opencode-ai'
        : 'curl -fsSL https://opencode.ai/install | bash';
    case 'cli-devin':
      return 'npm install -g devin';
    case 'cli-kimi':
      return isWin
        ? 'irm https://code.kimi.com/kimi-code/install.ps1 | iex'
        : 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash';
    case 'cli-pi':
      return 'npm install -g @earendil-works/pi-coding-agent';
  }
}

function resolvePosixShellBinary(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (fs.existsSync('/bin/bash')) return '/bin/bash';
  return lookupBinaryOnPath('bash', env, platform) || '/bin/sh';
}

function resolveWindowsPowerShellBinary(env: NodeJS.ProcessEnv): string | null {
  return (
    lookupBinaryOnPath('powershell.exe', env, 'win32') ||
    lookupBinaryOnPath('pwsh.exe', env, 'win32') ||
    null
  );
}

export interface NpmGlobalInstallPrefixPlan {
  readonly npmConfigPrefix: string | null;
  readonly npmConfigCache: string | null;
  readonly binDir: string | null;
  readonly ensureDirs: readonly string[];
}

function isWritableOrCreatableDir(targetDir: string): boolean {
  const resolved = path.resolve(targetDir);
  let cur = resolved;
  for (let depth = 0; depth < 64; depth += 1) {
    let st: fs.Stats;
    try {
      st = fs.statSync(cur);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        try {
          fs.lstatSync(cur);
          // Dangling symlink at `cur` would fail `mkdir` with `EEXIST`.
          return false;
        } catch {
          // Path segment truly absent; walk up to nearest existing ancestor.
        }
        const parent = path.dirname(cur);
        if (!parent || parent === cur) return false;
        cur = parent;
        continue;
      }
      return false;
    }
    if (!st.isDirectory()) return false;
    // Reject 0555/0444 read-only directories even when tests run as uid 0 in containers.
    if ((st.mode & 0o222) === 0) return false;
    try {
      const mask =
        process.platform === 'win32'
          ? fs.constants.W_OK
          : fs.constants.W_OK | fs.constants.X_OK;
      fs.accessSync(cur, mask);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function extractPosixNpmPrefixFromBinaryPath(binOrScriptPath: string): string | null {
  const normalized = path.posix.normalize(binOrScriptPath.trim());
  if (!path.posix.isAbsolute(normalized)) return null;
  const libexecMatch = /^(.*)\/libexec\/lib\/node_modules\/npm\/bin\/[^/]+$/.exec(normalized);
  if (libexecMatch?.[1]) return libexecMatch[1];
  const libMatch = /^(.*)\/lib\/node_modules\/npm\/bin\/[^/]+$/.exec(normalized);
  if (libMatch?.[1]) return libMatch[1];
  const shareMatch = /^(.*)\/share\/(?:nodejs|npm)\/npm\/bin\/[^/]+$/.exec(normalized);
  if (shareMatch?.[1]) return shareMatch[1];
  const parentDir = path.posix.dirname(normalized);
  if (path.posix.basename(parentDir) === 'bin') {
    const root = path.posix.dirname(parentDir);
    return root && root !== '/' ? root : null;
  }
  return null;
}

function inferPosixNpmCandidatePrefixes(npmBin: string): string[] {
  const rawPaths = new Set<string>([npmBin]);
  try {
    rawPaths.add(fs.realpathSync(npmBin));
  } catch {
    // ignore missing realpath on simulated paths
  }
  const siblingNode = path.posix.join(path.posix.dirname(npmBin), 'node');
  try {
    if (fs.existsSync(siblingNode)) {
      rawPaths.add(siblingNode);
      rawPaths.add(fs.realpathSync(siblingNode));
    }
  } catch {
    // ignore inaccessible sibling node
  }

  const prefixes = new Set<string>();
  for (const p of rawPaths) {
    const extracted = extractPosixNpmPrefixFromBinaryPath(p);
    if (extracted && extracted !== '/') {
      prefixes.add(extracted);
    }
  }

  // Account for distro & Homebrew keg builtin `npmrc` prefix redirects.
  for (const prefix of [...prefixes]) {
    if (
      prefix === '/usr' ||
      prefix.startsWith('/usr/local/opt/') ||
      prefix.startsWith('/usr/local/Cellar/')
    ) {
      prefixes.add('/usr/local');
    } else if (
      prefix.startsWith('/opt/homebrew/opt/') ||
      prefix.startsWith('/opt/homebrew/Cellar/')
    ) {
      prefixes.add('/opt/homebrew');
    }
  }

  return [...prefixes];
}

function isPosixNpmPrefixWritable(
  prefixDir: string,
  npmPkg: string,
  shortCliBinName: string,
): boolean {
  const normalized = path.posix.normalize(prefixDir.trim());
  if (!path.posix.isAbsolute(normalized) || normalized === '/') return false;
  try {
    const rootStat = fs.statSync(normalized);
    if (!rootStat.isDirectory()) return false;
    // Never treat world-writable sticky temp dirs (`/tmp`, `/var/tmp`) as a valid global npm prefix.
    if ((rootStat.mode & 0o1000) !== 0) return false;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') return false;
  }

  const pkgSegments = npmPkg.split('/').filter(Boolean);
  const scopeSegment = npmPkg.startsWith('@') && pkgSegments.length >= 2 ? pkgSegments[0]! : null;
  const pkgDir = path.posix.join(normalized, 'lib', 'node_modules', ...pkgSegments);
  const requiredDirs = [
    normalized,
    path.posix.join(normalized, 'bin'),
    path.posix.join(normalized, 'lib'),
    path.posix.join(normalized, 'lib', 'node_modules'),
    ...(scopeSegment ? [path.posix.join(normalized, 'lib', 'node_modules', scopeSegment)] : []),
    pkgDir,
  ];
  for (const dir of requiredDirs) {
    if (!isWritableOrCreatableDir(dir)) return false;
  }

  try {
    const pkgJson = path.posix.join(pkgDir, 'package.json');
    const pkgJsonStat = fs.lstatSync(pkgJson);
    if ((pkgJsonStat.mode & 0o222) === 0) return false;
    fs.accessSync(pkgJson, fs.constants.W_OK);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code && code !== 'ENOENT') return false;
  }

  const binDir = path.posix.join(normalized, 'bin');
  const binTarget = path.posix.join(binDir, shortCliBinName);
  try {
    const targetLstat = fs.lstatSync(binTarget);
    const binStat = fs.statSync(binDir);
    if (
      (binStat.mode & 0o1000) !== 0 &&
      typeof process.getuid === 'function' &&
      targetLstat.uid !== process.getuid() &&
      binStat.uid !== process.getuid()
    ) {
      return false;
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code && code !== 'ENOENT') return false;
  }

  return true;
}

function prependDirToPath(
  rawPath: string,
  dirToPrepend: string,
  platform: NodeJS.Platform,
): string {
  const trimmedDir = dirToPrepend.trim();
  if (!trimmedDir) return rawPath;
  const sep = platform === 'win32' ? ';' : ':';
  const normalizeEntry = (entry: string): string =>
    platform === 'win32'
      ? entry.replace(/[\\/]+$/, '').toLowerCase()
      : entry.replace(/\/+$/, '') || '/';
  const existing = rawPath
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const targetKey = normalizeEntry(trimmedDir);
  const filtered = existing.filter((entry) => normalizeEntry(entry) !== targetKey);
  return [trimmedDir, ...filtered].join(sep);
}

function mergeActionPathValues(
  preferredPath: string | undefined,
  fallbackPath: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  const first = preferredPath?.trim() ?? '';
  const second = fallbackPath?.trim() ?? '';
  if (!first) return second || undefined;
  if (!second) return first;
  const sep = platform === 'win32' ? ';' : ':';
  const normalizeEntry = (entry: string): string =>
    platform === 'win32'
      ? entry.replace(/[\\/]+$/, '').toLowerCase()
      : entry.replace(/\/+$/, '') || '/';
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const rawEntry of [...first.split(sep), ...second.split(sep)]) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const key = normalizeEntry(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged.join(sep);
}

function withConfiguredNpmPrefixBinOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  opts: { readonly includeUserWindowsNpm?: boolean } = {},
): NodeJS.ProcessEnv {
  const extraBins: string[] = [];
  const configuredPrefix = readEnvVar(env, 'NPM_CONFIG_PREFIX', platform)?.trim() || '';
  if (configuredPrefix) {
    if (platform === 'win32') {
      extraBins.push(configuredPrefix);
    } else if (path.posix.isAbsolute(configuredPrefix)) {
      extraBins.push(path.posix.join(configuredPrefix, 'bin'));
    }
  }
  if (platform === 'win32' && opts.includeUserWindowsNpm) {
    const explicitAppData = readEnvVar(env, 'APPDATA', 'win32')?.trim() || '';
    const explicitUserProfile = readEnvVar(env, 'USERPROFILE', 'win32')?.trim() || '';
    const appData =
      explicitAppData ||
      (explicitUserProfile ? joinPathForHost(explicitUserProfile, 'AppData', 'Roaming') : '');
    if (appData) {
      extraBins.push(joinPathForHost(appData, 'npm'));
    }
  }
  if (extraBins.length === 0) return env;

  const sep = platform === 'win32' ? ';' : ':';
  const currentPath =
    platform === 'win32' ? readPathEnv(env, 'win32') : (readEnvVar(env, 'PATH', platform) ?? '');
  const normalizeEntry = (entry: string): string =>
    platform === 'win32'
      ? entry.replace(/[\\/]+$/, '').toLowerCase()
      : entry.replace(/\/+$/, '') || '/';
  const entries = currentPath
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const seen = new Set(entries.map(normalizeEntry));
  let added = false;
  for (const dir of extraBins) {
    const key = normalizeEntry(dir);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    entries.push(dir);
    added = true;
  }
  if (!added) return env;
  if (platform === 'win32') {
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    return { ...env, [pathKey]: entries.join(';') };
  }
  return { ...env, PATH: entries.join(':') };
}

/**
 * Determines whether `npm install -g <npmPkg>` requires a user-writable `npm_config_prefix`
 * override (and `<prefix>/bin` PATH injection on POSIX, or `%APPDATA%\npm` on Windows).
 *
 * - POSIX (`darwin`/`linux`): official `nodejs.org` `.pkg` (`/usr/local/lib/node_modules`) and
 *   system Node (`/opt/node-*`, `/usr/local`, `/usr`) are owned by `root` and fail with `EACCES`
 *   (exit 243) under non-root desktop sessions. When the active/inferred prefix is not writable,
 *   automatically isolates global installs into `~/.npm-global` (`~/.npm-global/bin` is natively
 *   indexed by `resolvePosixStandardCliDirs`, Tauri sidecar PATH enrichment, and Seatbelt/bwrap).
 * - Windows (`win32`): native `npm` already defaults to user-writable `%APPDATA%\npm` with flat
 *   `.cmd`/`.ps1` shims directly in `<prefix>` (no `bin\` subdirectory), so POSIX `~/.local` /
 *   `~/.npm-global` structures are never injected on Windows. Only rescues if an explicit
 *   `NPM_CONFIG_PREFIX` points at an unwritable system directory (e.g. `C:\Program Files\nodejs`).
 */
export function resolveNpmGlobalInstallPrefixPlan(opts: {
  readonly npmBin: string;
  readonly npmPkg: string;
  readonly cliId: CanonicalCliCatalogId;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly includeSystemDirs?: boolean;
}): NpmGlobalInstallPrefixPlan {
  const { npmBin, npmPkg, cliId, env, platform, includeSystemDirs } = opts;
  const shortId = cliCatalogIdToShortId(cliId);

  if (platform === 'win32') {
    const configuredPrefix = readEnvVar(env, 'NPM_CONFIG_PREFIX', 'win32')?.trim() || '';
    const explicitAppData = readEnvVar(env, 'APPDATA', 'win32')?.trim() || '';
    const explicitUserProfile = readEnvVar(env, 'USERPROFILE', 'win32')?.trim() || '';
    const appData =
      explicitAppData ||
      (explicitUserProfile
        ? joinPathForHost(explicitUserProfile, 'AppData', 'Roaming')
        : includeSystemDirs !== false && process.platform === 'win32'
          ? path.win32.join(os.homedir(), 'AppData', 'Roaming')
          : '');
    const userWinNpmDir = appData ? joinPathForHost(appData, 'npm') : '';

    if (configuredPrefix) {
      const canProbeLocalFs =
        process.platform === 'win32' ||
        (!isWindowsDriveOrUncPath(configuredPrefix) && path.isAbsolute(configuredPrefix));
      if (canProbeLocalFs && !isWritableOrCreatableDir(configuredPrefix)) {
        if (userWinNpmDir) {
          return {
            npmConfigPrefix: userWinNpmDir,
            npmConfigCache: null,
            binDir: userWinNpmDir,
            ensureDirs: [userWinNpmDir],
          };
        }
      }
      return {
        npmConfigPrefix: null,
        npmConfigCache: null,
        binDir: configuredPrefix,
        ensureDirs: canProbeLocalFs ? [configuredPrefix] : [],
      };
    }

    return {
      npmConfigPrefix: null,
      npmConfigCache: null,
      binDir: null,
      ensureDirs: process.platform === 'win32' && userWinNpmDir ? [userWinNpmDir] : [],
    };
  }

  // POSIX (`darwin` / `linux` / etc.)
  const explicitHome = readEnvVar(env, 'HOME', platform)?.trim() || '';
  const posixHome =
    explicitHome ||
    (includeSystemDirs !== false && platform === process.platform ? os.homedir() : '');
  const userPrefix =
    posixHome && path.posix.isAbsolute(posixHome) ? path.posix.join(posixHome, '.npm-global') : '';
  const userBinDir = userPrefix ? path.posix.join(userPrefix, 'bin') : '';

  let fallbackCacheDir: string | null = null;
  const explicitCache = readEnvVar(env, 'NPM_CONFIG_CACHE', platform)?.trim() || '';
  if (!explicitCache && posixHome && userPrefix && (platform === process.platform || fs.existsSync(posixHome))) {
    const defaultCacheDir = path.posix.join(posixHome, '.npm');
    if (
      !isWritableOrCreatableDir(defaultCacheDir) ||
      !isWritableOrCreatableDir(path.posix.join(defaultCacheDir, '_cacache'))
    ) {
      fallbackCacheDir = path.posix.join(userPrefix, '.npm-cache');
    }
  }

  const configuredPrefix = readEnvVar(env, 'NPM_CONFIG_PREFIX', platform)?.trim() || '';
  if (configuredPrefix && path.posix.isAbsolute(configuredPrefix)) {
    const canProbeConfigured =
      platform === process.platform ||
      fs.existsSync(configuredPrefix) ||
      (posixHome !== '' && fs.existsSync(posixHome));
    const isKnownReadOnlySystemPrefix =
      configuredPrefix === '/' ||
      configuredPrefix === '/usr' ||
      configuredPrefix === '/usr/local' ||
      configuredPrefix.startsWith('/opt/');
    const configuredWritable = canProbeConfigured
      ? isPosixNpmPrefixWritable(configuredPrefix, npmPkg, shortId)
      : !isKnownReadOnlySystemPrefix;
    if (configuredWritable) {
      const configuredBin = path.posix.join(configuredPrefix, 'bin');
      return {
        npmConfigPrefix: configuredPrefix,
        npmConfigCache: fallbackCacheDir,
        binDir: configuredBin,
        ensureDirs: [
          configuredPrefix,
          configuredBin,
          path.posix.join(configuredPrefix, 'lib', 'node_modules'),
          ...(fallbackCacheDir ? [fallbackCacheDir] : []),
        ],
      };
    }
  } else if (!configuredPrefix) {
    const candidates = inferPosixNpmCandidatePrefixes(npmBin);
    const canProbeCandidates =
      candidates.length > 0 &&
      (platform === process.platform || candidates.some((cand) => fs.existsSync(cand)));
    const defaultWritable =
      canProbeCandidates &&
      candidates.every((cand) => isPosixNpmPrefixWritable(cand, npmPkg, shortId));
    if (defaultWritable) {
      return {
        npmConfigPrefix: null,
        npmConfigCache: fallbackCacheDir,
        binDir: null,
        ensureDirs: fallbackCacheDir ? [fallbackCacheDir] : [],
      };
    }
  }

  if (!userPrefix || !userBinDir) {
    return {
      npmConfigPrefix: null,
      npmConfigCache: fallbackCacheDir,
      binDir: null,
      ensureDirs: fallbackCacheDir ? [fallbackCacheDir] : [],
    };
  }

  return {
    npmConfigPrefix: userPrefix,
    npmConfigCache: fallbackCacheDir,
    binDir: userBinDir,
    ensureDirs: [
      userPrefix,
      userBinDir,
      path.posix.join(userPrefix, 'lib', 'node_modules'),
      ...(fallbackCacheDir ? [fallbackCacheDir] : []),
    ],
  };
}

function ensureDirectoriesBestEffort(dirs: readonly string[]): void {
  for (const dir of dirs) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    try {
      fs.mkdirSync(trimmed, { recursive: true });
    } catch {
      // Best-effort pre-creation; subprocess will surface actionable errors if filesystem is unusable.
    }
  }
}

export function resolveCliOnboardingActionSpec(
  cliId: CanonicalCliCatalogId,
  action: CliOnboardingActionKind,
  opts: {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly includeSystemDirs?: boolean;
    readonly deviceAuth?: boolean;
    readonly clientLocality?: ClientLocality;
    readonly envAdditions?: Readonly<Record<string, string>>;
    readonly envUnset?: readonly string[];
  } = {},
):
  | { readonly ok: true; readonly spec: CliOnboardingActionCommandSpec }
  | {
      readonly ok: false;
      readonly error: string;
      readonly fallbackCommand: string;
      readonly reauthMode?: CliReauthMode;
    } {
  const platform = opts.platform ?? process.platform;
  const rawEnv = opts.env ?? process.env;
  const baseScanEnv =
    opts.includeSystemDirs === false
      ? platform === 'win32'
        ? withConfiguredNpmPrefixBinOnPath(rawEnv, 'win32', { includeUserWindowsNpm: true })
        : resolvePlatformScanEnv(rawEnv, undefined, platform, { includeSystemDirs: false })
      : resolvePlatformScanEnv(rawEnv, undefined, platform);
  const scanEnv = withConfiguredNpmPrefixBinOnPath(baseScanEnv, platform);
  const displayName = CLI_DISPLAY_NAMES[cliId];
  const useCodexDeviceAuth =
    action === 'login' &&
    cliId === 'cli-codex' &&
    (typeof opts.deviceAuth === 'boolean'
      ? opts.deviceAuth
      : opts.clientLocality === 'remote' || shouldUseCodexDeviceAuth({ platform, env: rawEnv }));
  const fallbackCommand = getCliOnboardingFallbackCommand(cliId, action, platform, {
    deviceAuth: useCodexDeviceAuth,
    env: rawEnv,
  });

  if (action === 'install') {
    const isWin = platform === 'win32';
    const npmPkg =
      cliId === 'cli-codex'
        ? '@openai/codex'
        : cliId === 'cli-devin'
          ? 'devin'
          : cliId === 'cli-pi'
            ? '@earendil-works/pi-coding-agent'
            : cliId === 'cli-opencode' && isWin
              ? 'opencode-ai'
              : null;

    if (npmPkg) {
      const npmBin = lookupBinaryOnPath('npm', scanEnv, platform);
      if (!npmBin) {
        const brewBin = !isWin ? lookupBinaryOnPath('brew', scanEnv, platform) : null;
        const missingNpmFallback =
          platform === 'win32'
            ? 'winget install OpenJS.NodeJS.LTS'
            : brewBin
              ? 'brew install node'
              : platform === 'darwin'
                ? 'open https://nodejs.org/'
                : 'xdg-open https://nodejs.org/';
        return {
          ok: false,
          error:
            cliId === 'cli-codex'
              ? `未在本机检测到全局 npm（Leaf 内置 Node 运行时不含 npm），无法在应用内安装 ${displayName}。可先从 https://nodejs.org/ 安装官方 Node.js LTS（附带 npm）后点击「重试」（Leaf 会自动安装到当前用户目录，无需 sudo），或直接改用无需 npm 的「一键安装 Claude Code」/「Antigravity CLI」/「自定义 API」。`
              : `未在本机检测到全局 npm（Leaf 内置 Node 运行时不含 npm），无法在应用内安装 ${displayName}。请先从 https://nodejs.org/ 安装官方 Node.js LTS（附带 npm）后点击「重试」（自动安装到当前用户目录，无需 sudo），或改用无需 npm 的 Claude Code / 自定义 API。`,
          fallbackCommand: missingNpmFallback,
        };
      }
      const effectivePrefixEnv: NodeJS.ProcessEnv = opts.envAdditions
        ? { ...scanEnv, ...opts.envAdditions }
        : scanEnv;
      const prefixPlan = resolveNpmGlobalInstallPrefixPlan({
        npmBin,
        npmPkg,
        cliId,
        env: effectivePrefixEnv,
        platform,
        includeSystemDirs: opts.includeSystemDirs,
      });
      const posixHomeForEnsure = !isWin ? (readEnvVar(effectivePrefixEnv, 'HOME', platform)?.trim() || '') : '';
      if (
        prefixPlan.ensureDirs.length > 0 &&
        (platform === process.platform || (posixHomeForEnsure !== '' && fs.existsSync(posixHomeForEnsure)))
      ) {
        ensureDirectoriesBestEffort(prefixPlan.ensureDirs);
      }

      const currentScanPath = isWin
        ? readPathEnv(scanEnv, 'win32')
        : (readEnvVar(scanEnv, 'PATH', platform) ?? '');
      const npmEnvAdditions: Record<string, string> = {
        CODEX_NON_INTERACTIVE: '1',
        npm_config_yes: 'true',
        ...(opts.envAdditions ?? {}),
        ...(prefixPlan.npmConfigPrefix ? { npm_config_prefix: prefixPlan.npmConfigPrefix } : {}),
        ...(prefixPlan.npmConfigCache ? { npm_config_cache: prefixPlan.npmConfigCache } : {}),
        ...(prefixPlan.binDir
          ? { PATH: prependDirToPath(currentScanPath, prefixPlan.binDir, platform) }
          : {}),
      };

      const launch =
        platform === 'win32'
          ? resolveWindowsDirectLaunch(npmBin, ['install', '-g', npmPkg], {
              platform,
              env: scanEnv,
              allowPs1Fallback: true,
            })
          : { bin: npmBin, args: ['install', '-g', npmPkg] };
      return {
        ok: true,
        spec: {
          cliId,
          action,
          displayName,
          command: launch.bin,
          args: launch.args,
          fallbackCommand,
          envAdditions: npmEnvAdditions,
          ...('windowsVerbatimArguments' in launch && launch.windowsVerbatimArguments !== undefined
            ? { windowsVerbatimArguments: launch.windowsVerbatimArguments }
            : {}),
          timeoutMs: CLI_INSTALL_ACTION_TIMEOUT_MS,
        },
      };
    }

    if (isWin) {
      const psBin = resolveWindowsPowerShellBinary(scanEnv);
      if (!psBin) {
        return {
          ok: false,
          error: `未检测到 PowerShell，无法在应用内安装 ${displayName}，请手动打开终端执行安装命令。`,
          fallbackCommand,
        };
      }
      const winInstallUrl = OFFICIAL_WIN_INSTALL_URLS[cliId];
      const winCommand = winInstallUrl ? buildWindowsInstallScript(winInstallUrl) : fallbackCommand;
      return {
        ok: true,
        spec: {
          cliId,
          action,
          displayName,
          command: psBin,
          args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', winCommand],
          fallbackCommand,
          envAdditions: {
            AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
          },
          timeoutMs: CLI_INSTALL_ACTION_TIMEOUT_MS,
        },
      };
    }

    const shellBin = resolvePosixShellBinary(scanEnv, platform);
    const posixInstallUrl = OFFICIAL_POSIX_INSTALL_URLS[cliId];
    const isBash = path.basename(shellBin).toLowerCase() === 'bash';
    const posixCommand = posixInstallUrl
      ? buildPosixInstallScript(posixInstallUrl, isBash)
      : isBash
        ? `set -euo pipefail\n${fallbackCommand}`
        : `set -eu\n${fallbackCommand}`;
    return {
      ok: true,
      spec: {
        cliId,
        action,
        displayName,
        command: shellBin,
        args: ['-c', posixCommand],
        fallbackCommand,
        envAdditions: {
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        },
        timeoutMs: CLI_INSTALL_ACTION_TIMEOUT_MS,
      },
    };
  }

  // action === 'login': strictly official CLI login subcommand
  const shortId = cliCatalogIdToShortId(cliId);
  const binaryPath = lookupBinaryOnPath(shortId, scanEnv, platform);
  if (!binaryPath) {
    return {
      ok: false,
      error: `未在本机找到 ${displayName} 可执行文件，请先点击「一键安装」或在终端安装后再登录。`,
      fallbackCommand,
    };
  }

  // OpenCode `opencode auth login` launches an interactive full-screen TUI provider selector
  // that cannot operate in a non-TTY background subprocess and would otherwise hang until the
  // 180s timeout. Fail fast with explicit interactive terminal guidance.
  if (cliId === 'cli-opencode') {
    return {
      ok: false,
      error:
        'OpenCode 登录（opencode auth login）需要交互式终端选择模型服务商并输入凭据，暂不支持在后台无终端模式下直接运行。请复制下方命令在本机终端中完成登录，完成后返回点击「重新扫描」。',
      fallbackCommand,
      reauthMode: 'terminal_command',
    };
  }

  // Pi CLI refuses plain non-PTY pipes (`pi auth login` requires a PTY plus an explicit
  // provider such as `google-ai-ultra`, while general setups authenticate per-provider via
  // interactive `pi` `/login` or provider API keys). Fail fast with explicit terminal guidance.
  if (cliId === 'cli-pi') {
    return {
      ok: false,
      error:
        'Pi CLI 登录需要交互式终端（PTY）并选择或指定模型服务商（非终端管道会被 Pi 拒绝），暂不支持在后台无终端模式下直接运行。请在本机终端运行 `pi auth login google-ai-ultra`（或启动 `pi` 后执行 `/login` / 配置对应服务商 API Key），完成后返回点击「重新扫描」。',
      fallbackCommand,
      reauthMode: 'terminal_command',
    };
  }

  const loginArgs = useCodexDeviceAuth ? ['login', '--device-auth'] : [...OFFICIAL_LOGIN_ARGS[cliId]];
  if (cliId === 'cli-antigravity') {
    const loginEnv = sanitizeOnboardingActionEnv(scanEnv, { action, envUnset: opts.envUnset, envAdditions: opts.envAdditions });
    const geminiDir = readEnvVar(loginEnv, 'GEMINI_HOME', platform);
    if (geminiDir) loginArgs.push('--gemini-dir', geminiDir);
  }
  let launchBin = binaryPath;
  let launchArgs = loginArgs;
  let windowsVerbatimArguments: boolean | undefined;
  if (platform === 'win32') {
    try {
      const resolved = resolveWindowsDirectLaunch(binaryPath, loginArgs, {
        platform,
        env: scanEnv,
        allowPs1Fallback: true,
      });
      launchBin = resolved.bin;
      launchArgs = resolved.args;
      windowsVerbatimArguments = resolved.windowsVerbatimArguments;
    } catch {
      return {
        ok: false,
        error: `无法直接拉起 ${displayName} 登录命令，请复制下方命令在终端运行。`,
        fallbackCommand,
      };
    }
  }

  const mergedEnvAdditions: Record<string, string> = {
    ...(cliId === 'cli-antigravity' ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {}),
    ...(opts.clientLocality === 'remote' ? { BROWSER: 'true' } : {}),
    ...(opts.envAdditions ?? {}),
  };
  // Enable piped stdin for CLIs that may prompt for an authorization code / callback URL
  // on stdin (especially in headless Linux or browser-mode onboarding).
  const acceptsStdinInput =
    cliId === 'cli-antigravity' || cliId === 'cli-claude-code' || cliId === 'cli-devin';

  return {
    ok: true,
    spec: {
      cliId,
      action,
      displayName,
      command: launchBin,
      args: launchArgs,
      fallbackCommand,
      ...(Object.keys(mergedEnvAdditions).length > 0 ? { envAdditions: mergedEnvAdditions } : {}),
      ...(opts.envUnset && opts.envUnset.length > 0 ? { envUnset: [...opts.envUnset] } : {}),
      ...(acceptsStdinInput ? { acceptsStdinInput: true } : {}),
      ...(windowsVerbatimArguments !== undefined
        ? { windowsVerbatimArguments }
        : {}),
      timeoutMs: CLI_LOGIN_ACTION_TIMEOUT_MS,
    },
  };
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '127.0.0.1' ||
    h.startsWith('127.') ||
    h === '::1' ||
    h === '0:0:0:0:0:0:0:1'
  );
}

/**
 * Returns true if an OAuth authorization URL redirects back to a loopback address
 * (`localhost`, `127.0.0.1`, `[::1]`) or points directly at loopback.
 */
export function isLoopbackRedirectAuthUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (isLoopbackHostname(parsed.hostname)) return true;
    for (const key of LOOPBACK_REDIRECT_PARAM_KEYS) {
      const val = parsed.searchParams.get(key);
      if (!val) continue;
      try {
        const redir = new URL(val);
        if (isLoopbackHostname(redir.hostname)) return true;
      } catch {
        if (/^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:\/|$)/i.test(val)) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function sanitizeActionOutputLines(rawChunk: string): string[] {
  const cleaned = redactSecrets(rawChunk.replace(ANSI_ESCAPE_RE, '').replace(/\r/g, '\n'))
    .replace(CALLBACK_PARAM_SECRET_RE, '$1$2=[REDACTED]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]');
  const out: string[] = [];
  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    out.push(line.length > MAX_OUTPUT_LINE_CHARS ? `${line.slice(0, MAX_OUTPUT_LINE_CHARS - 1)}…` : line);
  }
  return out;
}

export function extractSafeAuthUrl(lines: readonly string[]): string | null {
  for (const line of lines) {
    const cleaned = line.replace(ANSI_ESCAPE_RE, '');
    const match = HTTPS_URL_RE.exec(cleaned);
    if (!match) continue;
    const candidate = match[0]!.replace(/[.,;:!?)\]]+$/, '');
    if (candidate.length > MAX_SAFE_AUTH_URL_CHARS || candidate.endsWith('…')) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password) {
        for (const key of [...parsed.searchParams.keys()]) {
          if (SENSITIVE_URL_QUERY_KEYS.has(key.toLowerCase())) {
            parsed.searchParams.delete(key);
          }
        }
        const serialized = parsed.toString();
        if (serialized.length <= MAX_SAFE_AUTH_URL_CHARS) {
          return serialized;
        }
      }
    } catch {
      // ignore malformed URL
    }
  }
  return null;
}

function isPlausibleDeviceCode(candidate: string, strictStandalone: boolean): boolean {
  const code = candidate.trim().toUpperCase();
  if (!code || code.length < 6 || code.length > 14) return false;
  if (code.includes('REDACTED')) return false;
  const parts = code.split('-');
  if (parts.length === 2) {
    if (NON_DEVICE_CODE_PREFIXES.has(parts[0]!) || NON_DEVICE_CODE_PREFIXES.has(parts[1]!)) {
      return false;
    }
    if (strictStandalone && !/\d/.test(code) && parts[0]!.length !== parts[1]!.length) {
      return false;
    }
    return true;
  }
  // Unhyphenated code must contain at least one digit to avoid matching plain words
  return /[A-Z]/.test(code) && /\d/.test(code);
}

/**
 * Extracts a one-time OAuth device authorization code (RFC 8628, e.g. `ABCD-12345`)
 * from ANSI-stripped, secret-redacted CLI output lines without ever returning secrets.
 */
export function extractSafeDeviceCode(lines: readonly string[]): string | null {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (HTTPS_URL_RE.test(line)) continue;
    const inlineHyphen = DEVICE_CODE_INLINE_HYPHEN_RE.exec(line);
    if (inlineHyphen?.[1] && isPlausibleDeviceCode(inlineHyphen[1], false)) {
      return inlineHyphen[1].toUpperCase();
    }
    const inlinePlain = DEVICE_CODE_INLINE_PLAIN_RE.exec(line);
    if (inlinePlain?.[1] && isPlausibleDeviceCode(inlinePlain[1], false)) {
      return inlinePlain[1].toUpperCase();
    }
    if (i > 0 && DEVICE_CODE_PROMPT_LINE_RE.test(lines[i - 1]!)) {
      const nextMatch = STANDALONE_HYPHEN_CODE_RE.exec(line.trim());
      if (nextMatch?.[1] && isPlausibleDeviceCode(nextMatch[1], false)) {
        return nextMatch[1].toUpperCase();
      }
    }
  }
  for (const line of lines) {
    if (HTTPS_URL_RE.test(line)) continue;
    const standalone = STANDALONE_STRICT_DEVICE_CODE_RE.exec(line.trim());
    if (standalone?.[1] && isPlausibleDeviceCode(standalone[1], true)) {
      return standalone[1].toUpperCase();
    }
  }
  return null;
}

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
        const installedBin = lookupBinaryOnPath(shortId, postInstallScanEnv, hostPlatform);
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

type InternalJobPhase = 'running' | 'finalizing' | 'settled';
type TerminalCliOnboardingActionStatus = Exclude<CliOnboardingActionStatus, 'running'>;

interface InternalJobState {
  job: CliOnboardingActionJob;
  phase: InternalJobPhase;
  terminalStatus: TerminalCliOnboardingActionStatus | null;
  controller: AbortController;
  handle: CliOnboardingActionRunnerHandle | null;
  starting: boolean;
  startCompletePromise: Promise<void> | null;
  acceptsStdinInput: boolean;
  settledFired: boolean;
  onSettled?: () => void | Promise<void>;
  pendingFinalize: Promise<void> | null;
}

const DEFAULT_JOB_BUCKET = {};
const jobsByContext = new WeakMap<object, Map<string, InternalJobState>>();

function isPromiseLike<T = unknown>(value: unknown): value is PromiseLike<T> {
  return Boolean(
    value &&
      (typeof value === 'object' || typeof value === 'function') &&
      typeof (value as PromiseLike<T>).then === 'function',
  );
}

function getJobStore(bucket: object): Map<string, InternalJobState> {
  let map = jobsByContext.get(bucket);
  if (!map) {
    map = new Map<string, InternalJobState>();
    jobsByContext.set(bucket, map);
  }
  return map;
}

function pruneFinishedJobs(store: Map<string, InternalJobState>): void {
  if (store.size <= MAX_RETAINED_JOBS) return;
  const finished = [...store.entries()].filter(([, rec]) => rec.phase === 'settled');
  while (store.size > MAX_RETAINED_JOBS && finished.length > 0) {
    const oldest = finished.shift();
    if (oldest) store.delete(oldest[0]);
  }
}

function safeInvokeOnSettled(fn: (() => void | Promise<void>) | undefined): Promise<void> | void {
  if (!fn) return;
  try {
    const res = fn();
    if (isPromiseLike<void>(res)) {
      return Promise.resolve(res).catch(() => undefined);
    }
  } catch {
    // ignore cleanup hook failure
  }
}

function invokeSettledOnce(rec: InternalJobState): Promise<void> | void {
  if (rec.settledFired) return;
  rec.settledFired = true;
  return safeInvokeOnSettled(rec.onSettled);
}

function cancelInternalJobRecord(rec: InternalJobState): void {
  // Single atomic terminal-state guard: once onFinish or a prior cancel
  // has claimed the transition out of 'running', never overwrite the terminal state.
  if (rec.phase !== 'running') return;
  rec.phase = 'finalizing';
  rec.terminalStatus = 'cancelled';
  const doneIso = new Date().toISOString();
  rec.job = {
    ...rec.job,
    status: 'cancelled',
    updatedAt: doneIso,
    finishedAt: doneIso,
    ...(rec.acceptsStdinInput ? { awaitingInput: false } : {}),
    message: '已取消当前操作，可随时重试或复制下方命令在终端执行。',
  };

  rec.controller.abort();

  // If runner() is still starting asynchronously, wait until it yields a handle
  // (or throws), cancel the handle, and wait for its process to exit BEFORE settling.
  if (rec.starting && rec.startCompletePromise) {
    rec.pendingFinalize = rec.startCompletePromise
      .catch(() => undefined)
      .then(async () => {
        const cancelRes = rec.handle?.cancel();
        const waitForExit = rec.handle?.exited ?? (isPromiseLike<void>(cancelRes) ? cancelRes : null);
        if (waitForExit) {
          await Promise.resolve(waitForExit).catch(() => undefined);
        }
        await invokeSettledOnce(rec);
      })
      .finally(() => {
        rec.phase = 'settled';
        rec.pendingFinalize = null;
      });
    return;
  }

  const cancelRes = rec.handle?.cancel();
  const waitForExit = rec.handle?.exited ?? (isPromiseLike<void>(cancelRes) ? cancelRes : null);
  if (waitForExit) {
    // Wait until the login subprocess actually exits before releasing onSettled.
    rec.pendingFinalize = Promise.resolve(waitForExit)
      .catch(() => undefined)
      .then(() => invokeSettledOnce(rec))
      .finally(() => {
        rec.phase = 'settled';
        rec.pendingFinalize = null;
      });
    return;
  }

  // Synchronous stub handle (no child-exit promise): settle immediately once.
  const settledRes = invokeSettledOnce(rec);
  if (settledRes) {
    rec.pendingFinalize = settledRes.finally(() => {
      rec.phase = 'settled';
      rec.pendingFinalize = null;
    });
  } else {
    rec.phase = 'settled';
  }
}

export function clearCliOnboardingActionsForTests(bucket: object = DEFAULT_JOB_BUCKET): void {
  const map = jobsByContext.get(bucket);
  if (!map) return;
  for (const rec of map.values()) {
    if (rec.phase === 'running') {
      cancelInternalJobRecord(rec);
    }
  }
  map.clear();
}

export function findActiveCliOnboardingActionJob(
  ctx: RouteRequest['ctx'],
  key: {
    readonly cliId: CanonicalCliCatalogId;
    readonly action: CliOnboardingActionKind;
    readonly nodeId?: string;
    readonly slotId?: string;
  },
): CliOnboardingActionJob | null {
  const store = getJobStore(ctx.store ?? DEFAULT_JOB_BUCKET);
  for (const rec of store.values()) {
    if (
      rec.job.cliId === key.cliId &&
      rec.job.action === key.action &&
      rec.job.nodeId === key.nodeId &&
      rec.job.slotId === key.slotId &&
      rec.phase === 'running' &&
      rec.job.status === 'running'
    ) {
      return rec.job;
    }
  }
  return null;
}

export type CliOnboardingPostSuccessOutcome = {
  readonly authCleared?: boolean;
  readonly slotStatus?: string;
  readonly processesRecycled?: number;
  readonly reauthEpoch?: number;
  readonly messageSuffix?: string;
};

export interface StartCliOnboardingActionJobOptions {
  readonly ctx: RouteRequest['ctx'];
  readonly cliId: CanonicalCliCatalogId;
  readonly action: CliOnboardingActionKind;
  readonly workspaceDir?: string;
  readonly deviceAuth?: boolean;
  readonly clientLocality?: ClientLocality;
  readonly reauthMode?: CliReauthMode;
  readonly nodeId?: string;
  readonly slotId?: string;
  readonly envAdditions?: Readonly<Record<string, string>>;
  readonly envUnset?: readonly string[];
  readonly onSucceeded?: () =>
    | CliOnboardingPostSuccessOutcome
    | void
    | Promise<CliOnboardingPostSuccessOutcome | void>;
  readonly onSettled?: () => void | Promise<void>;
}

export async function startCliOnboardingActionJob(
  opts: StartCliOnboardingActionJobOptions,
): Promise<CliOnboardingActionJob> {
  const { ctx, cliId, action, nodeId, slotId } = opts;
  if (ctx.cliEnvironmentReady) await ctx.cliEnvironmentReady;
  const bucket: object = ctx.store ?? DEFAULT_JOB_BUCKET;
  const store = getJobStore(bucket);

  // Dedup: return existing active job for the same (cliId, action, nodeId, slotId).
  // Release this caller's onSettled resource immediately since no new job adopts it.
  const existingActive = findActiveCliOnboardingActionJob(ctx, { cliId, action, nodeId, slotId });
  if (existingActive) {
    await safeInvokeOnSettled(opts.onSettled);
    return existingActive;
  }

  const rawEnv = ctx.env ?? process.env;
  const sanitizedBaseEnv = sanitizeOnboardingActionEnv(rawEnv, {
    action,
    envUnset: opts.envUnset,
  });
  const resolved = resolveCliOnboardingActionSpec(cliId, action, {
    env: sanitizedBaseEnv,
    platform: process.platform,
    deviceAuth: opts.deviceAuth,
    clientLocality: opts.clientLocality,
    envAdditions: opts.envAdditions,
    envUnset: opts.envUnset,
  });
  const nowIso = new Date().toISOString();

  if (!resolved.ok) {
    await safeInvokeOnSettled(opts.onSettled);
    return {
      jobId: `cli-act-${crypto.randomUUID().slice(0, 12)}`,
      cliId,
      action,
      status: 'failed',
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAt: nowIso,
      exitCode: null,
      message: resolved.error,
      outputTail: [],
      fallbackCommand: resolved.fallbackCommand,
      authUrl: null,
      deviceCode: null,
      ...(resolved.reauthMode ?? opts.reauthMode
        ? { reauthMode: resolved.reauthMode ?? opts.reauthMode }
        : {}),
      ...(opts.clientLocality ? { clientLocality: opts.clientLocality } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(slotId ? { slotId } : {}),
    };
  }

  const spec = resolved.spec;
  const isDeviceAuth =
    action === 'login' && (spec.args.includes('--device-auth') || cliId === 'cli-kimi');
  const jobId = `cli-act-${crypto.randomUUID().slice(0, 12)}`;
  const controller = new AbortController();
  const initialJob: CliOnboardingActionJob = {
    jobId,
    cliId,
    action,
    status: 'running',
    startedAt: nowIso,
    updatedAt: nowIso,
    finishedAt: null,
    exitCode: null,
    message:
      action === 'install'
        ? `正在应用内安装 ${spec.displayName}…`
        : isDeviceAuth
          ? `正在启动 ${spec.displayName} 设备码登录流程，请打开授权链接并输入验证码…`
          : spec.acceptsStdinInput
            ? cliId === 'cli-antigravity'
              ? `正在启动 ${spec.displayName} 登录流程，生成链接后请打开完成授权并粘贴回填授权码…`
              : `正在启动 ${spec.displayName} 登录流程（如弹出浏览器请完成授权；若无头环境未弹出浏览器，可打开生成的链接并粘贴回填授权码）…`
            : `正在启动 ${spec.displayName} 登录流程（如弹出浏览器请完成授权）…`,
    outputTail: [],
    fallbackCommand: spec.fallbackCommand,
    authUrl: null,
    deviceCode: null,
    ...(spec.acceptsStdinInput ? { awaitingInput: false } : {}),
    ...(opts.reauthMode ? { reauthMode: opts.reauthMode } : isDeviceAuth ? { reauthMode: 'device_auth' as const } : {}),
    ...(opts.clientLocality ? { clientLocality: opts.clientLocality } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(slotId ? { slotId } : {}),
  };
  let resolveStartComplete!: () => void;
  const startCompletePromise = new Promise<void>((resolve) => {
    resolveStartComplete = resolve;
  });
  const record: InternalJobState = {
    job: initialJob,
    phase: 'running',
    terminalStatus: null,
    controller,
    handle: null,
    starting: true,
    startCompletePromise,
    acceptsStdinInput: spec.acceptsStdinInput === true,
    settledFired: false,
    onSettled: opts.onSettled,
    pendingFinalize: null,
  };
  store.set(jobId, record);
  pruneFinishedJobs(store);

  const runner = ctx.runCliOnboardingAction ?? defaultCliOnboardingActionRunner;
  const scanEnv = sanitizeOnboardingActionEnv(
    resolvePlatformScanEnv(sanitizedBaseEnv, undefined, process.platform),
    {
      action,
      envUnset: opts.envUnset,
    },
  );
  const cwd = resolveSafeOnboardingCwd(opts.workspaceDir, scanEnv);

  let rawLineBuffer = '';
  let authUrlLocked = false;
  let loopbackBlocked = false;
  let kimiLoginRejected = false;

  let handle: CliOnboardingActionRunnerHandle;
  try {
    handle = await runner(
      spec,
      { cwd, env: scanEnv, signal: controller.signal },
      {
        onOutput: (chunk) => {
          if (record.phase !== 'running') return;
          // Extract OAuth URL from untruncated, ANSI-stripped, line-reassembled chunks
          // BEFORE truncating outputTail lines to MAX_OUTPUT_LINE_CHARS.
          const strippedChunk = chunk.replace(ANSI_ESCAPE_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
          const combined = rawLineBuffer + strippedChunk;
          const parts = combined.split('\n');
          const trailing = parts.pop() ?? '';
          rawLineBuffer =
            trailing.length > MAX_RAW_LINE_BUFFER_CHARS
              ? trailing.slice(-MAX_RAW_LINE_BUFFER_CHARS)
              : trailing;

          let nextAuthUrl = record.job.authUrl;
          if (!authUrlLocked) {
            const completeUrl = extractSafeAuthUrl(parts);
            if (completeUrl) {
              nextAuthUrl = completeUrl;
              authUrlLocked = true;
            } else {
              const partialUrl = extractSafeAuthUrl([trailing]);
              if (partialUrl) {
                nextAuthUrl = partialUrl;
              }
            }
          }

          const newLines = sanitizeActionOutputLines(chunk);
          if (cliId === 'cli-kimi' && action === 'login' && newLines.some((line) => KIMI_LOGIN_REJECTED_LINE_RE.test(line))) {
            kimiLoginRejected = true;
          }
          const merged = newLines.length > 0 ? [...record.job.outputTail, ...newLines] : [...record.job.outputTail];
          const tail = merged.length > MAX_OUTPUT_LINES ? merged.slice(-MAX_OUTPUT_LINES) : merged;
          const detectedCode = record.job.deviceCode ?? extractSafeDeviceCode(tail);

          const detectedLoopback = Boolean(nextAuthUrl && isLoopbackRedirectAuthUrl(nextAuthUrl));
          if (detectedLoopback && record.job.clientLocality === 'remote' && !record.acceptsStdinInput) {
            // Hard intercept pure loopback dead link in remote mode when CLI does not accept stdin paste.
            loopbackBlocked = true;
            record.job = {
              ...record.job,
              updatedAt: new Date().toISOString(),
              authUrl: null,
              loopbackRedirect: true,
              loopbackBlocked: true,
              reauthMode: 'terminal_command',
              message: `检测到纯本机回环回调链接（localhost/127.0.0.1），远端浏览器无法直达且 ${spec.displayName} 暂不支持手动粘贴回执；已自动拦截死链，请复制下方终端命令在目标机器执行。`,
              outputTail: tail,
            };
            controller.abort();
            return;
          }

          const promptDetected =
            record.acceptsStdinInput &&
            (INTERACTIVE_AUTH_PROMPT_RE.test(strippedChunk) ||
              INTERACTIVE_AUTH_PROMPT_RE.test(parts.join('\n')) ||
              INTERACTIVE_AUTH_PROMPT_RE.test(trailing));
          const expectManualPaste =
            record.job.reauthMode === 'manual_code' ||
            cliId === 'cli-antigravity' ||
            (detectedLoopback && record.job.clientLocality === 'remote');
          const shouldAwaitInput =
            record.acceptsStdinInput &&
            (record.job.awaitingInput === true || promptDetected || (expectManualPaste && Boolean(nextAuthUrl)));
          const nextLoopbackRedirect = record.job.loopbackRedirect === true || detectedLoopback;
          const nextReauthMode: CliReauthMode | undefined =
            detectedLoopback && record.acceptsStdinInput && record.job.clientLocality === 'remote'
              ? 'manual_code'
              : record.job.reauthMode;

          if (
            newLines.length === 0 &&
            nextAuthUrl === record.job.authUrl &&
            detectedCode === record.job.deviceCode &&
            shouldAwaitInput === (record.job.awaitingInput === true) &&
            nextLoopbackRedirect === (record.job.loopbackRedirect === true) &&
            nextReauthMode === record.job.reauthMode
          ) {
            return;
          }

          const nextMessage =
            shouldAwaitInput && record.job.awaitingInput !== true
              ? detectedLoopback
                ? `请打开授权链接完成 ${spec.displayName} 登录；若浏览器跳转 localhost/127.0.0.1 显示无法访问属正常现象，请直接复制地址栏完整回调 URL 或授权码粘贴提交。`
                : `请打开下方授权链接完成 ${spec.displayName} 登录，并将授权码或跳转后的完整 URL 粘贴回填提交。`
              : record.job.message;

          record.job = {
            ...record.job,
            updatedAt: new Date().toISOString(),
            message: nextMessage,
            outputTail: tail,
            ...(nextAuthUrl ? { authUrl: nextAuthUrl } : {}),
            ...(detectedCode ? { deviceCode: detectedCode } : {}),
            ...(record.acceptsStdinInput ? { awaitingInput: shouldAwaitInput } : {}),
            ...(nextLoopbackRedirect ? { loopbackRedirect: true } : {}),
            ...(nextReauthMode ? { reauthMode: nextReauthMode } : {}),
          };
        },
        onFinish: (outcome) => {
          // Single atomic terminal-state guard: ignore late outcomes once
          // cancel or a prior finish has already claimed the transition out of 'running'.
          if (record.phase !== 'running') return;
          record.phase = 'finalizing';
          const nextStatus: TerminalCliOnboardingActionStatus = loopbackBlocked
            ? 'failed'
            : controller.signal.aborted
              ? 'cancelled'
              : outcome.ok && !kimiLoginRejected
                ? 'succeeded'
                : 'failed';
          record.terminalStatus = nextStatus;

          const commitFinalJob = (postSuccess: CliOnboardingPostSuccessOutcome | null) => {
            const doneIso = new Date().toISOString();
            const baseMessage = loopbackBlocked
              ? record.job.message
              : kimiLoginRejected
                ? `${spec.displayName} 登录未完成或已取消，请查看日志后重试，或复制下方命令在终端完成登录。`
                : outcome.message ||
                (nextStatus === 'succeeded'
                  ? `${spec.displayName}${action === 'install' ? '安装' : '登录'}完成`
                  : nextStatus === 'cancelled'
                    ? '已取消当前操作'
                    : `${spec.displayName}${action === 'install' ? '安装' : '登录'}失败`);
            const finalMessage = postSuccess?.messageSuffix
              ? `${baseMessage}${postSuccess.messageSuffix}`
              : baseMessage;
            record.job = {
              ...record.job,
              status: nextStatus,
              updatedAt: doneIso,
              finishedAt: doneIso,
              exitCode: outcome.exitCode,
              ...(loopbackBlocked ? { authUrl: null, loopbackRedirect: true, loopbackBlocked: true, reauthMode: 'terminal_command' as const } : {}),
              ...(record.acceptsStdinInput ? { awaitingInput: false } : {}),
              message: redactSecrets(finalMessage)
                .replace(CALLBACK_PARAM_SECRET_RE, '$1$2=[REDACTED]')
                .replace(EMAIL_RE, '[REDACTED_EMAIL]'),
              ...(postSuccess?.authCleared !== undefined ? { authCleared: postSuccess.authCleared } : {}),
              ...(postSuccess?.slotStatus !== undefined ? { slotStatus: postSuccess.slotStatus } : {}),
              ...(postSuccess?.processesRecycled !== undefined ? { processesRecycled: postSuccess.processesRecycled } : {}),
              ...(postSuccess?.reauthEpoch !== undefined ? { reauthEpoch: postSuccess.reauthEpoch } : {}),
            };
          };

          if (nextStatus === 'succeeded') {
            invalidateCliProbeCacheForCli(cliId, {
              prober: ctx.probeCliModels,
              env: ctx.env,
            });
            invalidateRecentCliScan(ctx.store, cliId);
          }

          // Ordering invariant: ALWAYS commit the terminal job status BEFORE
          // releasing onSettled (slot credential lock), so no concurrent waiter can
          // acquire the lock and still observe this job as 'running'.
          const finishAndSettle = (postSuccess: CliOnboardingPostSuccessOutcome | null) => {
            try {
              commitFinalJob(postSuccess);
            } finally {
              const settledRes = invokeSettledOnce(record);
              if (settledRes) {
                record.pendingFinalize = settledRes.finally(() => {
                  record.phase = 'settled';
                  record.pendingFinalize = null;
                });
              } else {
                record.phase = 'settled';
              }
            }
          };

          if (nextStatus === 'succeeded' && opts.onSucceeded) {
            try {
              const hookRes = opts.onSucceeded();
              if (isPromiseLike<CliOnboardingPostSuccessOutcome | void>(hookRes)) {
                record.pendingFinalize = (async () => {
                  let postSuccess: CliOnboardingPostSuccessOutcome | null = null;
                  try {
                    const resolvedHook = await hookRes;
                    if (resolvedHook) postSuccess = resolvedHook;
                  } catch {
                    postSuccess = { authCleared: false };
                  }
                  try {
                    commitFinalJob(postSuccess);
                  } finally {
                    await invokeSettledOnce(record);
                  }
                })().finally(() => {
                  record.phase = 'settled';
                  record.pendingFinalize = null;
                });
                return;
              }
              finishAndSettle(hookRes ?? null);
              return;
            } catch {
              finishAndSettle({ authCleared: false });
              return;
            }
          }

          finishAndSettle(null);
        },
      },
    );
  } catch (err) {
    record.starting = false;
    if (record.phase === 'running') {
      record.phase = 'finalizing';
      record.terminalStatus = 'failed';
    }
    store.delete(jobId);
    try {
      await invokeSettledOnce(record);
    } finally {
      record.phase = 'settled';
      resolveStartComplete();
    }
    throw err;
  }
  record.handle = handle;
  record.starting = false;
  resolveStartComplete();
  if (record.pendingFinalize && record.job.status !== 'running') {
    await record.pendingFinalize;
  }
  return record.job;
}

export async function getCliOnboardingActionJobAsync(
  ctx: RouteRequest['ctx'],
  jobId: string,
): Promise<CliOnboardingActionJob | null> {
  const store = getJobStore(ctx.store ?? DEFAULT_JOB_BUCKET);
  const rec = store.get(jobId);
  if (!rec) return null;
  if (rec.pendingFinalize) {
    await rec.pendingFinalize;
  }
  return rec.job;
}

export type SubmitCliOnboardingActionInputResult =
  | { readonly ok: true; readonly job: CliOnboardingActionJob }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly error: string };

export function submitCliOnboardingActionInput(
  ctx: RouteRequest['ctx'],
  jobId: string,
  rawInput: string,
): SubmitCliOnboardingActionInputResult {
  const store = getJobStore(ctx.store ?? DEFAULT_JOB_BUCKET);
  const rec = store.get(jobId);
  if (!rec) {
    return { ok: false, status: 404, code: 'NOT_FOUND', error: `Unknown CLI onboarding action job: ${jobId}` };
  }
  if (rec.phase !== 'running' || rec.job.status !== 'running') {
    return {
      ok: false,
      status: 409,
      code: 'JOB_NOT_RUNNING',
      error: `CLI onboarding action job "${jobId}" is no longer running (status: ${rec.terminalStatus ?? rec.job.status})`,
    };
  }
  if (!rec.acceptsStdinInput || typeof rec.handle?.submitInput !== 'function') {
    return {
      ok: false,
      status: 400,
      code: 'INPUT_UNSUPPORTED',
      error: `CLI onboarding action job "${jobId}" does not accept interactive input`,
    };
  }
  const cleaned = rawInput.trim();
  if (!cleaned || cleaned.length > MAX_ACTION_INPUT_CHARS || /[\r\n\0]/.test(cleaned)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_INPUT',
      error: 'Authorization code or callback URL must be a single non-empty line (<= 4096 chars)',
    };
  }
  const accepted = rec.handle.submitInput(cleaned);
  if (!accepted) {
    return {
      ok: false,
      status: 409,
      code: 'INPUT_NOT_ACCEPTED',
      error: 'Interactive login process is no longer accepting stdin input',
    };
  }
  rec.job = {
    ...rec.job,
    updatedAt: new Date().toISOString(),
    awaitingInput: false,
    message: '已提交授权码，正在等待 CLI 完成登录验证…',
  };
  return { ok: true, job: rec.job };
}

export async function cancelCliOnboardingActionJobAsync(
  ctx: RouteRequest['ctx'],
  jobId: string,
): Promise<CliOnboardingActionJob | null> {
  const store = getJobStore(ctx.store ?? DEFAULT_JOB_BUCKET);
  const rec = store.get(jobId);
  if (!rec) return null;
  cancelInternalJobRecord(rec);
  if (rec.pendingFinalize) {
    await rec.pendingFinalize;
  }
  return rec.job;
}

export async function handleOnboardingCliActionRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, pathname } = r;

  if (
    isManagedRuntimeMode(ctx.env ?? process.env) &&
    (pathname === '/api/onboarding/cli-action' || pathname.startsWith('/api/onboarding/cli-action/'))
  ) {
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    const msg = '托管在线工作台不支持修改服务端 CLI 安装或登录状态';
    sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
    return true;
  }

  // 1. POST /api/onboarding/cli-action
  if (pathname === '/api/onboarding/cli-action') {
    if (!admitRoute(r, ['POST'], 'owner')) return true;

    try {
      const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 16 * 1024));
      const cliId = normalizeCliCatalogId(typeof body.cliId === 'string' ? body.cliId : '');
      const action = body.action === 'install' || body.action === 'login' ? body.action : null;
      if (!cliId || !action) {
        sendError(
          res,
          400,
          'BAD_REQUEST',
          'Invalid cliId or action (expected cliId in cli-claude-code|cli-codex|cli-antigravity|cli-opencode|cli-devin|cli-kimi|cli-pi and action in install|login)',
        );
        return true;
      }

      const job = await startCliOnboardingActionJob({
        ctx,
        cliId,
        action,
        workspaceDir: typeof body.workspaceDir === 'string' ? body.workspaceDir : undefined,
        deviceAuth: typeof body.deviceAuth === 'boolean' ? body.deviceAuth : undefined,
        clientLocality:
          body.clientLocality === 'remote' || body.clientLocality === 'local' ? body.clientLocality : undefined,
      });

      sendJson(res, 200, { ok: true, job });
      return true;
    } catch (err: unknown) {
      return sendCaughtRouteError(res, err, 'CLI_ACTION_ERROR', {
        formatMessage: (e) => redactSecrets(e instanceof Error ? e.message : String(e)),
      });
    }
  }

  return handleCliActionJobRoutes(r);
}

// Both route families address the same jobs. Preserve the pool's Allow header and error redaction.
export async function handleCliActionJobRoutes(
  r: RouteRequest,
  poolError?: (res: RouteRequest['res'], err: unknown, code: string) => true,
): Promise<boolean> {
  const { ctx, req, res, pathname } = r;
  const options = { sendAllow: !!poolError };
  const sendActionJobOrNotFound = (jobId: string, job: unknown): true => {
    if (!job) {
      sendError(res, 404, 'NOT_FOUND', `Unknown ${poolError ? 'runtime reauth' : 'CLI onboarding action'} job: ${jobId}`);
      return true;
    }
    sendJson(res, 200, { ok: true, job });
    return true;
  };

  // 2. GET /api/onboarding/cli-action/:jobId
  const statusMatch = /^\/api\/onboarding\/cli-action\/([^/]+)$/.exec(pathname);
  const statusAlias = /^\/api\/runtime-pools\/reauth\/([^/]+)$/.exec(pathname);
  if (statusMatch || statusAlias) {
    if (!admitRoute(r, ['GET'], 'owner', options)) return true;
    const jobId = safeDecodeURIComponent((statusMatch ?? statusAlias)![1]!);
    return sendActionJobOrNotFound(jobId, await getCliOnboardingActionJobAsync(ctx, jobId));
  }

  // 3. POST /api/onboarding/cli-action/:jobId/input (interactive auth code / callback URL submission)
  const inputMatch = /^\/api\/onboarding\/cli-action\/([^/]+)\/input$/.exec(pathname);
  const inputAlias = /^\/api\/runtime-pools\/reauth\/([^/]+)\/input$/.exec(pathname);
  if (inputMatch || inputAlias) {
    if (!admitRoute(r, ['POST'], 'owner', options)) return true;
    try {
      const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 16 * 1024));
      const rawInput =
        typeof body.input === 'string' ? body.input : typeof body.code === 'string' ? body.code : '';
      const jobId = safeDecodeURIComponent((inputMatch ?? inputAlias)![1]!);
      const result = submitCliOnboardingActionInput(ctx, jobId, rawInput);
      if (!result.ok) {
        sendError(res, result.status, result.code, result.error);
        return true;
      }
      sendJson(res, 200, { ok: true, job: result.job });
      return true;
    } catch (err: unknown) {
      if (poolError) return poolError(res, err, 'BAD_REQUEST');
      return sendCaughtRouteError(res, err, 'CLI_ACTION_INPUT_ERROR', {
        defaultStatus: 400,
        formatMessage: (e) => redactSecrets(e instanceof Error ? e.message : String(e)),
      });
    }
  }

  // 4. POST /api/onboarding/cli-action/:jobId/cancel
  const cancelMatch = /^\/api\/onboarding\/cli-action\/([^/]+)\/cancel$/.exec(pathname);
  const cancelAlias = /^\/api\/runtime-pools\/reauth\/([^/]+)\/cancel$/.exec(pathname);
  if (cancelMatch || cancelAlias) {
    if (!admitRoute(r, ['POST'], 'owner', options)) return true;
    try {
      assertOriginCsrfHeaders(req);
    } catch (err: unknown) {
      if (poolError) return poolError(res, err, 'CSRF_ORIGIN_DENIED');
      return sendCaughtRouteError(res, err, 'CSRF_ORIGIN_DENIED', {
        defaultStatus: 403,
        formatMessage: (e) => (e instanceof Error ? e.message : 'CSRF rejected'),
      });
    }
    const jobId = safeDecodeURIComponent((cancelMatch ?? cancelAlias)![1]!);
    return sendActionJobOrNotFound(jobId, await cancelCliOnboardingActionJobAsync(ctx, jobId));
  }

  return false;
}
