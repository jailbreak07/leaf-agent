// Bounded user environment hydration for GUI-launched desktop hosts (POSIX login shell + Windows Registry/Profiles).
//
// Design & security invariants:
//   - POSIX (macOS / Linux): runs a lightweight built-in bounded `-i -l -c` (or `-Login -Command` for `pwsh`)
//     UUID-framed login-shell capture directly (zero cold-start `@botiverse/oar` top-level import), supporting
//     POSIX shells (with `DEBUG`-trap clearing), `fish`, Nushell (`nu`), and `pwsh`, ANSI escape stripping,
//     SIGTERM-grace process group reaping (preventing `pyenv` lock leaks from immediate SIGKILL), 2 MiB output
//     ceiling, stderr silently drained (never logged/retained), macOS `launchctl getenv PATH` fallback, and
//     background self-healing retries for slow profiles / sleep-wake recovery.
//   - Windows (`win32`): reads `HKLM\...\Environment` and `HKCU\Environment` via `reg.exe query` with
//     OEMCP/GBK-safe byte decoding (avoiding UTF-8 mojibake on CJK usernames), restores PowerShell `$PROFILE`
//     (`fnm`/`mise`/`conda`) via UTF-8 stdout and Git Bash (`cygpath -wp`) PATH, expands `%VAR%` references,
//     merges PATH with priority `Profile > Registry > Inherited`, and filters WSL `/mnt/[a-z]/` pollution.
//   - Critical non-PATH variables (proxies, custom CA certs, CLI home overrides) are hydrated only when
//     missing/empty in `baseEnv` so explicit caller overrides are never clobbered.
//   - Never mutates caller's `baseEnv` and never includes secret values in error messages.

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AMBIENT_PROVIDER_API_KEYS,
  CLAUDE_PARENT_SESSION_MARKER_KEYS,
  LEAF_SHELL_PATH_PROBE_ENV,
  buildPosixShellInvocation,
  buildWindowsGitBashPathCaptureCommand,
  buildWindowsPowerShellEnvCaptureCommand,
  clearEnvDiscoveryCache,
  decodeWindowsRegExeOutput,
  expandWindowsEnvVarsExact,
  isSecretKeyName,
  isSensitiveLocalCommandEnvKey,
  parseWindowsGitBashPathOutput,
  readEnvVar,
  readPathEnv,
  reapProcessTree,
  resolveEnvWithSystemProxyFallback,
  stripAnsiEscapeSequences,
} from '../../../platform/src/index.ts';
import { resolvePosixStandardCliDirs } from './platform-paths.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_HYDRATION_TIMEOUT_MS = 10_000;
const MIN_HYDRATION_TIMEOUT_MS = 50;
const MAX_HYDRATION_TIMEOUT_MS = 120_000;
const DEFAULT_TERMINATE_GRACE_MS = 1_500;
const LAUNCHCTL_TIMEOUT_MS = 2_000;
const LAUNCHCTL_RESERVE_MAX_MS = 500;
const REG_QUERY_TIMEOUT_MS = 3_000;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;
const DEFAULT_NEGATIVE_CACHE_TTL_MS = 15_000;
const DEFAULT_BACKGROUND_RETRY_DELAY_MS = 30_000;
const DEFAULT_BACKGROUND_RETRY_MAX_ATTEMPTS = 10;
const DEFAULT_BACKGROUND_RETRY_TIMEOUT_MS = 120_000;
const DEFAULT_BACKGROUND_RETRY_TERMINATE_GRACE_MS = 10_000;

const WSL_MOUNT_PATH_RE = /^\/mnt\/[a-z](?:\/|$)/i;
const WINDOWS_POWERSHELL_CANDIDATES = ['pwsh.exe', 'powershell.exe'] as const;

// Snapshot the initial launch PATH before any in-process hydration mutates `process.env`,
// so later probes / background retries evaluate user profiles against a clean launch PATH.
const INITIAL_LAUNCH_PATH_KEY =
  process.platform === 'win32' && process.env.Path !== undefined ? 'Path' : 'PATH';
const INITIAL_LAUNCH_PATH = process.env[INITIAL_LAUNCH_PATH_KEY] ?? null;

export const CRITICAL_HYDRATED_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'CODEX_INSTALL_DIR',
  'AGY_HOME',
  'GEMINI_HOME',
  'SSH_AUTH_SOCK',
  'HOMEBREW_PREFIX',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'LANG',
  'LC_CTYPE',
  'LC_ALL',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NVM_SYMLINK',
  'PNPM_HOME',
  'PNPM_STORE_DIR',
  'NPM_CONFIG_CACHE',
  'NPM_CONFIG_PREFIX',
  'YARN_CACHE_FOLDER',
  'COREPACK_HOME',
  'NODE_COMPILE_CACHE',
  'VOLTA_HOME',
  'BUN_INSTALL',
  'BUN_INSTALL_CACHE_DIR',
  'DENO_DIR',
  'FNM_DIR',
  'FNM_MULTISHELL_PATH',
  'MISE_DATA_DIR',
  'CONDA_PREFIX',
  'NVM_DIR',
  'ASDF_DIR',
  'ASDF_DATA_DIR',
  'SCOOP',
  'SCOOP_GLOBAL',
  'CARGO_HOME',
  'CARGO_TARGET_DIR',
  'RUSTUP_HOME',
  'GOPATH',
  'GOMODCACHE',
  'GOCACHE',
  'UV_CACHE_DIR',
  'UV_PYTHON_INSTALL_DIR',
  'PIP_CACHE_DIR',
  'VIRTUAL_ENV',
  'POETRY_CACHE_DIR',
  'PYENV_ROOT',
  'JAVA_HOME',
  'GRADLE_USER_HOME',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'KUBECONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_SSH_COMMAND',
  'GNUPGHOME',
  'LEAF_DATA_DIR',
  'LEAF_CONFIG_DIR',
  'LEAF_WORKTREE_BASE_DIR',
  'KIMI_INSTALL_DIR',
  'KIMI_CODE_HOME',
  'OPENCODE_CONFIG_DIR',
  'OAR_PI_AGENT_DIR',
  'PI_CODING_AGENT_DIR',
  'GEMINI_CLI_HOME',
] as const;

const CRITICAL_HYDRATED_KEY_CANONICAL_BY_LOWER = (() => {
  const map = new Map<string, string>();
  for (const k of CRITICAL_HYDRATED_ENV_KEYS) {
    const lower = k.toLowerCase();
    // Preserve first occurrence (e.g. `HTTP_PROXY` ahead of `http_proxy`) for case-insensitive Windows merges.
    if (!map.has(lower)) map.set(lower, k);
  }
  return map;
})();

const VOLATILE_SHELL_ENV_EXACT = new Set([
  'PWD',
  'OLDPWD',
  'SHLVL',
  'PS1',
  'PS2',
  'PS3',
  'PS4',
  'PROMPT',
  'PROMPT2',
  'RPROMPT',
  'RPS1',
  '_',
  'IFS',
  'RANDOM',
  'LINENO',
  'SECONDS',
  'EPOCHSECONDS',
  'EPOCHREALTIME',
  'HISTCMD',
  'HISTFILE',
  'HISTSIZE',
  'SAVEHIST',
  'TERM_SESSION_ID',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'SHELL_SESSION_ID',
  'APPLE_PUBSUB_SOCKET_RENDER',
  'SECURITYSESSIONID',
  'COMMAND_MODE',
  'XPC_FLAGS',
  'XPC_SERVICE_NAME',
  '__CF_USER_TEXT_ENCODING',
  '__CFBUNDLEIDENTIFIER',
  'LS_COLORS',
  'LSCOLORS',
  'GREP_OPTIONS',
  'LEAF_SHELL_PATH_PROBE',
  'LEAF_ENV_HYDRATED',
  'ELECTRON_RUN_AS_NODE',
  'NODE_CHANNEL_FD',
  'NODE_CHANNEL_SERIALIZATION_MODE',
  'TMUX',
  'STY',
  'WINDOW',
  'STARSHIP_SHELL',
  ...CLAUDE_PARENT_SESSION_MARKER_KEYS,
]);

const VOLATILE_SHELL_ENV_PREFIXES = [
  'ITERM_',
  'LEAF_ROOT_TOKEN',
  'TMUX_',
  'BASH_FUNC_',
  'ZSH_',
  'OMZ_',
  'POWERLEVEL9K_',
  'P9K_',
  'VSCODE_',
  'WT_',
  'KONSOLE_',
  'GHOSTTY_',
  'KITTY_',
  'WEZTERM_',
] as const;

function isBlockedHydratedEnvKey(key: string): boolean {
  if (!key || key.includes('\0') || key.includes('=') || /\s/.test(key)) return true;
  const upper = key.toUpperCase();
  if (upper === 'PATH') return true;
  if (VOLATILE_SHELL_ENV_EXACT.has(upper)) return true;
  if (VOLATILE_SHELL_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (isSensitiveLocalCommandEnvKey(key) || isSecretKeyName(key)) return true;
  return false;
}

export type HydratedEnvSource =
  | 'oar_shell'
  | 'posix_shell'
  | 'macos_launchctl'
  | 'windows_registry'
  | 'windows_profile'
  | 'cache'
  | 'fallback';

export interface HydratedEnvironmentResult {
  readonly env: NodeJS.ProcessEnv;
  readonly hydrated: boolean;
  readonly source: HydratedEnvSource;
  readonly appliedKeys: readonly string[];
}

interface BackgroundRetryOptions {
  readonly delayMs?: number;
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
  readonly terminateGraceMs?: number;
  readonly onHydrated?: (result: HydratedEnvironmentResult) => void;
}

type SystemProxyFallbackOptions = NonNullable<Parameters<typeof resolveEnvWithSystemProxyFallback>[1]>;

export interface MacosPathHelperFilesOptions {
  /** Test seam: override `/etc/paths` file path when resolving macOS `path_helper` defaults. */
  readonly etcPathsFile?: string;
  /** Test seam: override `/etc/paths.d` directory path when resolving macOS `path_helper` defaults. */
  readonly etcPathsDir?: string;
  /** Test seam: override `includeSystemDirs` when probing standard macOS CLI fallback directories. */
  readonly includeSystemDirs?: boolean;
}

export interface HydrateUserEnvironmentOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly terminateGraceMs?: number;
  readonly bypassCache?: boolean;
  readonly cacheTtlMs?: number;
  readonly negativeCacheTtlMs?: number;
  readonly now?: () => number;
  /** Optional Windows OEM code page override (e.g. `'936'`) for deterministic decoding tests. */
  readonly oemCodePage?: string | number | null;
  /** Background self-healing retry settings for slow POSIX profiles (`false` disables retries). */
  readonly backgroundRetry?: false | BackgroundRetryOptions;
  /** Test seam: override `@botiverse/oar` `userShellEnvironment` invocation. */
  readonly oarShellCapture?: (opts: { timeoutMs: number }) => Promise<{
    env: Record<string, string | null>;
  }>;
  /** Test seam: override fallback POSIX login-shell capture. */
  readonly posixShellCapture?: (opts: {
    shell: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    terminateGraceMs: number;
    platform?: NodeJS.Platform;
    macosPathFiles?: MacosPathHelperFilesOptions;
  }) => Promise<Record<string, string> | null>;
  /** Test seam: override macOS `launchctl getenv PATH`. */
  readonly launchctlPathProbe?: (timeoutMs: number) => Promise<string | null>;
  /** Test seam: override macOS `/etc/paths` and `/etc/paths.d` sources. */
  readonly macosPathFiles?: MacosPathHelperFilesOptions;
  /** Test seam: override macOS `scutil --proxy` execution when falling back to OS system proxy. */
  readonly scutilRunner?: SystemProxyFallbackOptions['scutilRunner'];
  /** Test seam: override Windows `reg.exe query <key>` execution (accepts decoded string or raw Buffer). */
  readonly regQueryRunner?: (keyPath: string, timeoutMs: number) => Promise<Buffer | string | null>;
  /** Test seam: override Windows PowerShell `$PROFILE` env capture. */
  readonly windowsPowerShellCapture?: (opts: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  }) => Promise<Record<string, string> | null>;
  /** Test seam: override Git Bash (`cygpath -wp`) PATH capture. */
  readonly windowsGitBashCapture?: (opts: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  }) => Promise<string[] | null>;
}

interface CacheEntry {
  readonly expiresAt: number;
  readonly capturedEnv: Record<string, string> | null;
  readonly source: HydratedEnvSource;
  readonly rank: number;
  readonly negative: boolean;
}

interface ProbeOutcome {
  /** Complete shell capture used by the caller that initiated hydration. */
  readonly capturedEnv: Record<string, string> | null;
  /** Redacted snapshot safe to retain in the process cache. */
  readonly cacheableEnv?: Record<string, string> | null;
  readonly source: HydratedEnvSource;
}

interface BackgroundRetryState {
  timer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  attempts: number;
}

type BudgetOutcome<T> =
  | { readonly status: 'resolved'; readonly value: T }
  | { readonly status: 'rejected'; readonly error: unknown }
  | { readonly status: 'timed_out' };

const hydrationCache = new Map<string, CacheEntry>();
const inFlightHydrations = new Map<string, Promise<ProbeOutcome>>();
const backgroundRetries = new Map<string, BackgroundRetryState>();
type HydrationListener = (
  result: HydratedEnvironmentResult, cacheKey: string, captured: Record<string, string>,
) => void;
const hydrationListeners = new Set<HydrationListener>();

function sourceRank(source: HydratedEnvSource): number {
  switch (source) {
    case 'oar_shell':
    case 'posix_shell':
    case 'windows_profile':
      return 2;
    case 'macos_launchctl':
    case 'windows_registry':
      return 1;
    default:
      return 0;
  }
}

export function onShellEnvHydrated(
  listener: (result: HydratedEnvironmentResult) => void,
  scope?: { baseEnv: NodeJS.ProcessEnv; platform: NodeJS.Platform },
): () => void {
  const scopeKey = scope && buildHydrationCacheKey(scope.platform, scope.baseEnv);
  const subscription: HydrationListener = (result, key, captured) => {
    if (!scope) return listener(result);
    if (key !== scopeKey) return;
    // A retry may be shared by callers with different credentials or inherited PATHs.
    const merged = mergeHydratedEnvironment(scope.baseEnv, captured, scope.platform, { allowSecrets: true });
    listener({ ...result, ...merged });
  };
  hydrationListeners.add(subscription);
  return () => {
    hydrationListeners.delete(subscription);
  };
}

function cancelBackgroundRetry(cacheKey: string): void {
  const existing = backgroundRetries.get(cacheKey);
  if (!existing) return;
  existing.cancelled = true;
  if (existing.timer !== null) {
    clearTimeout(existing.timer);
    existing.timer = null;
  }
  backgroundRetries.delete(cacheKey);
}

export function stopBackgroundShellEnvRetries(): void {
  for (const state of backgroundRetries.values()) {
    state.cancelled = true;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }
  backgroundRetries.clear();
}

export function clearShellEnvHydrationCacheForTests(): void {
  stopBackgroundShellEnvRetries();
  hydrationCache.clear();
  inFlightHydrations.clear();
  hydrationListeners.clear();
  clearEnvDiscoveryCache();
}

export function getShellEnvHydrationCacheSnapshotForTests(): Array<{
  readonly cacheKey: string;
  readonly keys: readonly string[];
  readonly negative: boolean;
  readonly source: HydratedEnvSource;
  readonly expiresAt: number;
}> {
  return [...hydrationCache.entries()].map(([cacheKey, entry]) => ({
    cacheKey,
    keys: entry.capturedEnv ? Object.keys(entry.capturedEnv) : [],
    negative: entry.negative,
    source: entry.source,
    expiresAt: entry.expiresAt,
  }));
}

async function awaitWithinBudget<T>(
  promise: Promise<T>,
  budgetMs: number,
  onTimeout?: () => void,
): Promise<BudgetOutcome<T>> {
  if (budgetMs <= 0) {
    promise.catch(() => {});
    try {
      onTimeout?.();
    } catch {
      // ignore abort callback failures
    }
    return { status: 'timed_out' };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = promise.then(
    (value): BudgetOutcome<T> => ({ status: 'resolved', value }),
    (error): BudgetOutcome<T> => ({ status: 'rejected', error }),
  );
  try {
    return await Promise.race([
      settled,
      new Promise<BudgetOutcome<T>>((resolve) => {
        timer = setTimeout(() => {
          try {
            onTimeout?.();
          } catch {
            // ignore abort callback failures
          }
          resolve({ status: 'timed_out' });
        }, budgetMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isTimeoutLikeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  return /timed?[\s_-]*out|abort/i.test(err.message);
}

/**
 * Keeps `PATH` and all non-sensitive, non-volatile developer environment variables from a
 * captured environment while excluding host secrets (API keys / tokens / passwords) and
 * transient interactive shell state so secrets are never retained in memory cache.
 */
function pickHydratedCacheableEnv(
  captured: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const isWin = platform === 'win32';
  const filtered: Record<string, string> = {};

  if (isWin) {
    const pathVal = readPathEnv(captured, 'win32');
    if (pathVal && !pathVal.includes('\0')) {
      filtered.PATH = pathVal;
    }
    const addedLower = new Set<string>(['path']);
    for (const [k, v] of Object.entries(captured)) {
      if (typeof v !== 'string' || !k || k.includes('\0') || v.includes('\0')) continue;
      if (isBlockedHydratedEnvKey(k)) continue;
      const lower = k.toLowerCase();
      if (addedLower.has(lower)) continue;
      const canonical = CRITICAL_HYDRATED_KEY_CANONICAL_BY_LOWER.get(lower) ?? k;
      filtered[canonical] = v;
      addedLower.add(lower);
    }
  } else {
    if (typeof captured.PATH === 'string' && !captured.PATH.includes('\0')) {
      filtered.PATH = captured.PATH;
    }
    for (const [k, v] of Object.entries(captured)) {
      if (typeof v !== 'string' || !k || k.includes('\0') || v.includes('\0')) continue;
      if (isBlockedHydratedEnvKey(k)) continue;
      filtered[k] = v;
    }
  }

  return filtered;
}

export function isWslMountPathEntry(entry: string): boolean {
  return WSL_MOUNT_PATH_RE.test(entry.trim());
}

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

function buildProbeChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv, [LEAF_SHELL_PATH_PROBE_ENV]: '1' };
  // Restore clean launch PATH when re-probing an already-hydrated `process.env`,
  // preventing nvm/conda/rc profiles from seeing seeded PATH entries.
  if (
    baseEnv === process.env &&
    INITIAL_LAUNCH_PATH !== null &&
    baseEnv.LEAF_ENV_HYDRATED === '1'
  ) {
    if (platform === 'win32') {
      for (const k of Object.keys(next)) {
        if (/^path$/i.test(k) && k !== INITIAL_LAUNCH_PATH_KEY) {
          delete next[k];
        }
      }
    }
    next[INITIAL_LAUNCH_PATH_KEY] = INITIAL_LAUNCH_PATH;
  }
  return next;
}

/**
 * Merges a captured user environment (login shell or Windows Registry/Profile) onto `baseEnv`.
 *
 * Priority rules:
 *   - `PATH`: Hydrated PATH entries FIRST, followed by inherited `baseEnv` PATH entries (deduplicated,
 *     with WSL `/mnt/[a-z]/` entries stripped from hydrated PATH).
 *   - Critical non-PATH variables (`CRITICAL_HYDRATED_ENV_KEYS`): populated from hydrated env ONLY when
 *     absent or empty in `baseEnv` (never clobbers explicit caller overrides).
 *   - macOS locale: defaults `LC_CTYPE` to `en_US.UTF-8` when both `LANG` and `LC_CTYPE` are unset.
 */
export function mergeHydratedEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  hydratedEnv: Readonly<Record<string, string | null | undefined>>,
  platform: NodeJS.Platform,
  opts: { readonly allowSecrets?: boolean } = {},
): { env: NodeJS.ProcessEnv; appliedKeys: string[] } {
  const isWin = platform === 'win32';
  const sep = isWin ? ';' : ':';
  const normalizePathEntry = (dir: string): string =>
    isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/';

  const hydratedStrings: Record<string, string> = {};
  for (const [k, v] of Object.entries(hydratedEnv)) {
    if (typeof v === 'string' && !k.includes('\0') && !v.includes('\0')) {
      hydratedStrings[k] = v;
    }
  }

  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  const appliedKeys: string[] = [];

  // 1. Merge PATH: hydrated > inherited (deduplicated; strip WSL /mnt/<drive>/ from hydrated PATH)
  const hydratedPathRaw = readPathEnv(hydratedStrings, platform);
  const inheritedPathRaw = readPathEnv(baseEnv, platform);

  const hydratedParts = hydratedPathRaw
    .split(sep)
    .map((entry) => entry.trim())
    .filter((entry) => Boolean(entry) && !isWslMountPathEntry(entry));
  const inheritedParts = inheritedPathRaw
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (hydratedParts.length > 0) {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const part of [...hydratedParts, ...inheritedParts]) {
      const key = normalizePathEntry(part);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(part);
    }
    let removedAltPathKey = false;
    if (isWin) {
      for (const k of Object.keys(nextEnv)) {
        if (/^path$/i.test(k) && k !== 'PATH') {
          delete nextEnv[k];
          removedAltPathKey = true;
        }
      }
    }
    const mergedPath = merged.join(sep);
    if (mergedPath !== inheritedPathRaw || removedAltPathKey || !Object.hasOwn(nextEnv, 'PATH')) {
      nextEnv.PATH = mergedPath;
      if (mergedPath !== inheritedPathRaw) {
        appliedKeys.push('PATH');
      }
    }
  }

  // 2. Hydrate profile variables when absent or empty in baseEnv. Provider API keys are
  // accepted for the live process only, and never enter the cache snapshot.
  const appliedLower = new Set<string>();
  for (const [rawKey, rawVal] of Object.entries(hydratedStrings)) {
    // Shell profiles are the user's explicit source of API keys and other credentials.
    // Apply them to the live startup environment, while cache snapshots remain redacted.
    // Sensitive local-command control variables stay blocked in every mode.
    const isSecret = isSecretKeyName(rawKey);
    // Provider API keys are needed by the discovered CLIs. Leaf control-plane tokens,
    // passwords, and passphrases remain blocked even when they are secret-shaped names.
    const upperRawKey = rawKey.toUpperCase();
    const isProviderApiKey = /(?:^|_)API_KEY$/i.test(rawKey) || AMBIENT_PROVIDER_API_KEYS.has(upperRawKey);
    const isVolatile = VOLATILE_SHELL_ENV_EXACT.has(upperRawKey) ||
      VOLATILE_SHELL_ENV_PREFIXES.some((prefix) => upperRawKey.startsWith(prefix));
    const allowProfileSecret = opts.allowSecrets && isSecret && isProviderApiKey && !isVolatile;
    if (isSensitiveLocalCommandEnvKey(rawKey) && !allowProfileSecret) continue;
    if (isBlockedHydratedEnvKey(rawKey) && !allowProfileSecret) continue;
    const key = isWin
      ? (CRITICAL_HYDRATED_KEY_CANONICAL_BY_LOWER.get(rawKey.toLowerCase()) ?? rawKey)
      : rawKey;
    if (isWin) {
      const lower = key.toLowerCase();
      if (appliedLower.has(lower)) continue;
      appliedLower.add(lower);
    }
    const existing = readEnvVar(nextEnv, key, platform)?.trim();
    if (existing) continue;
    const candidate = rawVal.trim();
    if (!candidate) continue;
    nextEnv[key] = candidate;
    appliedKeys.push(key);
  }

  // 3. Ensure macOS GUI sessions have a valid UTF-8 locale when both LANG and LC_CTYPE are absent
  if (platform === 'darwin') {
    const lang = readEnvVar(nextEnv, 'LANG', 'darwin')?.trim();
    const lcCtype = readEnvVar(nextEnv, 'LC_CTYPE', 'darwin')?.trim();
    if (!lang && !lcCtype) {
      nextEnv.LC_CTYPE = 'en_US.UTF-8';
      appliedKeys.push('LC_CTYPE');
    }
  }

  return { env: nextEnv, appliedKeys };
}

/**
 * Extracts a framed JSON environment object delimited by `marker`, stripping ANSI escape
 * sequences first and scanning from the last framed slice backwards so earlier banner or
 * `DEBUG`-trap noise cannot tear or poison the capture.
 */
export function parseFramedEnvJson(output: string, marker: string): Record<string, string> | null {
  if (!marker) return null;
  const cleaned = stripAnsiEscapeSequences(output);
  const pieces = cleaned.split(marker);
  if (pieces.length < 3) return null;

  for (let i = pieces.length - 2; i >= 1; i -= 1) {
    const candidate = (pieces[i] ?? '').trim();
    if (!candidate.startsWith('{') || !candidate.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const out: Record<string, string> = {};
      let valid = true;
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (!k || k.includes('=') || k.includes('\0') || typeof v !== 'string' || v.includes('\0')) {
          valid = false;
          break;
        }
        out[k] = v;
      }
      if (valid) return out;
    } catch {
      // Try earlier framed candidate if this slice was non-JSON noise
    }
  }
  return null;
}

export const DEFAULT_MACOS_PATH_HELPER_DIRS = [
  '/usr/local/bin',
  '/System/Cryptexes/App/usr/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
] as const;

function normalizePosixPathDir(dir: string): string {
  return dir.replace(/\/+$/, '') || '/';
}

function splitColonPathEntries(raw: string): string[] {
  return raw
    .split(':')
    .map((entry) => entry.trim())
    .filter((entry) => Boolean(entry) && !entry.includes('\0') && !isWslMountPathEntry(entry));
}

function appendMacosPathsFileLines(filePath: string, out: string[], seen: Set<string>): void {
  let content: string;
  try {
    if (!fs.statSync(filePath).isFile()) return;
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.includes('\0') || !line.startsWith('/') || isWslMountPathEntry(line)) continue;
    const norm = normalizePosixPathDir(line);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(line);
  }
}

/**
 * Reads `/etc/paths` followed by lexicographically sorted files in `/etc/paths.d`
 * matching macOS `/usr/libexec/path_helper` enumeration order.
 */
export function readMacosPathHelperDirs(opts?: MacosPathHelperFilesOptions): string[] {
  const etcPathsFile =
    opts?.etcPathsFile ?? (process.platform === 'darwin' ? '/etc/paths' : undefined);
  const etcPathsDir =
    opts?.etcPathsDir ?? (process.platform === 'darwin' ? '/etc/paths.d' : undefined);
  const out: string[] = [];
  const seen = new Set<string>();

  if (etcPathsFile) {
    appendMacosPathsFileLines(etcPathsFile, out, seen);
  }
  if (etcPathsDir) {
    let names: string[] = [];
    try {
      names = fs
        .readdirSync(etcPathsDir)
        .filter((name) => !name.startsWith('.'))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch {
      names = [];
    }
    for (const name of names) {
      appendMacosPathsFileLines(path.join(etcPathsDir, name), out, seen);
    }
  }

  return out;
}

/**
 * Restores user `~/.zshenv` prepended `PATH` entries ahead of macOS `/etc/zprofile`
 * (`path_helper -s`) system defaults while keeping `~/.zprofile` / `~/.zshrc` / `~/.zlogin`
 * entries at the front and explicitly appended `~/.zshenv` entries at the tail.
 */
export function restoreMacosZshenvPathPriority(params: {
  readonly loginPath: string;
  readonly zshenvPath: string;
  readonly initialPath?: string;
  readonly macosPathFiles?: MacosPathHelperFilesOptions;
}): string {
  const loginParts = splitColonPathEntries(params.loginPath);
  const zshenvParts = splitColonPathEntries(params.zshenvPath);
  if (loginParts.length === 0 || zshenvParts.length === 0) {
    return params.loginPath;
  }

  const pathHelperSet = new Set<string>(
    [...DEFAULT_MACOS_PATH_HELPER_DIRS, ...readMacosPathHelperDirs(params.macosPathFiles)].map(
      normalizePosixPathDir,
    ),
  );
  const initialParts = splitColonPathEntries(params.initialPath ?? '');
  const initialSystemAnchor = new Set<string>();
  for (const part of initialParts) {
    const norm = normalizePosixPathDir(part);
    if (pathHelperSet.has(norm)) {
      initialSystemAnchor.add(norm);
    }
  }
  const anchorSet = initialSystemAnchor.size > 0 ? initialSystemAnchor : pathHelperSet;

  const zshenvPrepended: string[] = [];
  const seenPrepended = new Set<string>();
  for (const part of zshenvParts) {
    const norm = normalizePosixPathDir(part);
    if (anchorSet.has(norm)) break;
    if (!seenPrepended.has(norm)) {
      seenPrepended.add(norm);
      zshenvPrepended.push(part);
    }
  }
  if (zshenvPrepended.length === 0) {
    return params.loginPath;
  }

  const firstSystemIdx = loginParts.findIndex((part) =>
    pathHelperSet.has(normalizePosixPathDir(part)),
  );
  if (firstSystemIdx === -1) {
    return params.loginPath;
  }

  const loginSet = new Set<string>(loginParts.map(normalizePosixPathDir));
  const reordered: string[] = [];
  const emitted = new Set<string>();

  for (const part of loginParts.slice(0, firstSystemIdx)) {
    const norm = normalizePosixPathDir(part);
    if (!emitted.has(norm)) {
      emitted.add(norm);
      reordered.push(part);
    }
  }
  for (const part of zshenvPrepended) {
    const norm = normalizePosixPathDir(part);
    if (loginSet.has(norm) && !emitted.has(norm)) {
      emitted.add(norm);
      reordered.push(part);
    }
  }
  for (const part of loginParts.slice(firstSystemIdx)) {
    const norm = normalizePosixPathDir(part);
    if (!emitted.has(norm)) {
      emitted.add(norm);
      reordered.push(part);
    }
  }

  return reordered.join(':');
}

const POSIX_PROBE_EXIT_DRAIN_MS = 50;

function createMarkerHitCounter(marker: string): (chunk: Buffer) => number {
  const markerBuf = Buffer.from(marker, 'utf8');
  const keepLen = Math.max(0, markerBuf.length - 1);
  let overlap: Buffer = Buffer.alloc(0);
  let hits = 0;

  return (chunk: Buffer): number => {
    if (chunk.length === 0 || markerBuf.length === 0) return hits;
    const scan = overlap.length > 0 ? Buffer.concat([overlap, chunk]) : chunk;
    let pos = 0;
    while (pos <= scan.length - markerBuf.length) {
      const idx = scan.indexOf(markerBuf, pos);
      if (idx === -1) break;
      hits += 1;
      pos = idx + markerBuf.length;
    }
    const tailStart = Math.max(pos, scan.length - keepLen);
    overlap = tailStart < scan.length ? Buffer.from(scan.subarray(tailStart)) : Buffer.alloc(0);
    return hits;
  };
}

function parseFramedRawValue(output: string, marker: string): string | null {
  if (!marker) return null;
  const cleaned = stripAnsiEscapeSequences(output);
  const pieces = cleaned.split(marker);
  if (pieces.length < 3) return null;
  const candidate = pieces[pieces.length - 2] ?? '';
  return candidate.includes('\0') ? null : candidate;
}

function startMacosZshenvPathProbe(opts: {
  readonly shell: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly terminateGraceMs: number;
  readonly reapProcess?: (pid: number | undefined, graceMs: number) => () => void;
}): { readonly promise: Promise<string | null>; readonly abort: () => void } {
  const marker = `__LEAF_ZPATH_${randomUUID().replaceAll('-', '')}__`;
  const mid = Math.floor(marker.length / 2);
  const partA = `'${marker.slice(0, mid)}'`;
  const partB = `'${marker.slice(mid)}'`;
  const cmd = `__lp_a=${partA}; __lp_b=${partB}; printf '%s%s%s' "$__lp_a$__lp_b" "$PATH" "$__lp_a$__lp_b"`;

  let abortFn = () => {};
  const promise = new Promise<string | null>((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const countMarkerHits = createMarkerHitCounter(marker);
    let cancelReap: (() => void) | null = null;
    let exitDrainTimer: NodeJS.Timeout | null = null;
    let child: ReturnType<typeof spawn>;

    try {
      child = spawn(opts.shell, ['-c', cmd], {
        env: opts.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }

    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    const closePipes = () => {
      child.stdout?.removeAllListeners('data');
      child.stderr?.removeAllListeners('data');
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const terminateGroupGracefully = () => {
      if (opts.reapProcess) {
        cancelReap = opts.reapProcess(child.pid, opts.terminateGraceMs);
      } else {
        cancelReap = reapProcessTree(child.pid, {
          graceMs: opts.terminateGraceMs,
          detached: process.platform !== 'win32',
        });
      }
      const drainTimer = setTimeout(closePipes, opts.terminateGraceMs);
      drainTimer.unref?.();
      child.once('exit', () => {
        clearTimeout(drainTimer);
        closePipes();
        cancelReap?.();
        cancelReap = null;
      });
    };

    const finish = (value: string | null, shouldTerminate: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitDrainTimer) {
        clearTimeout(exitDrainTimer);
        exitDrainTimer = null;
      }
      if (shouldTerminate) {
        terminateGroupGracefully();
      } else {
        closePipes();
        child.unref?.();
      }
      resolve(value);
    };

    abortFn = () => finish(null, true);
    const timer = setTimeout(() => finish(null, true), opts.timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_CAPTURE_BYTES) {
        finish(null, true);
        return;
      }
      chunks.push(chunk);
      if (countMarkerHits(chunk) >= 2) {
        const parsed = parseFramedRawValue(Buffer.concat(chunks).toString('utf8'), marker);
        if (parsed !== null) {
          finish(parsed, false);
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_CAPTURE_BYTES) {
        finish(null, true);
      }
    });

    child.once('error', () => {
      cancelReap?.();
      cancelReap = null;
      finish(null, false);
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      if (code !== 0 || signal !== null) {
        finish(null, false);
        return;
      }
      exitDrainTimer = setTimeout(() => {
        const raw = Buffer.concat(chunks).toString('utf8');
        finish(parseFramedRawValue(raw, marker), false);
      }, POSIX_PROBE_EXIT_DRAIN_MS);
      exitDrainTimer.unref?.();
    });
    child.once('close', (code, signal) => {
      cancelReap?.();
      cancelReap = null;
      if (code !== 0 || signal !== null) {
        finish(null, false);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      finish(parseFramedRawValue(raw, marker), false);
    });
  });

  return { promise, abort: () => abortFn() };
}

export async function runFallbackPosixShellCapture(opts: {
  readonly shell: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly terminateGraceMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly macosPathFiles?: MacosPathHelperFilesOptions;
  /** Test seam: override process-tree reaping when a probe times out. */
  readonly reapProcess?: (pid: number | undefined, graceMs: number) => () => void;
}): Promise<Record<string, string> | null> {
  const startedAt = Date.now();
  const marker = `__LEAF_ENV_${randomUUID().replaceAll('-', '')}__`;
  const mid = Math.floor(marker.length / 2);
  // Concatenate marker at runtime so even `set -x` / `DEBUG`-trap command echoes never emit the literal marker.
  const script = `const m=${JSON.stringify(marker.slice(0, mid))}+${JSON.stringify(marker.slice(mid))};process.stdout.write(m+JSON.stringify(process.env)+m)`;
  const invocation = buildPosixShellInvocation(opts.shell, process.execPath, ['-e', script]);
  const effectivePlatform =
    opts.platform ?? (process.platform === 'win32' ? 'linux' : process.platform);
  const probeEnv = buildProbeChildEnv(opts.env, effectivePlatform);
  const needsElectronNodeMode = typeof process.versions.electron === 'string';
  if (needsElectronNodeMode) {
    probeEnv.ELECTRON_RUN_AS_NODE = '1';
  }
  const terminateGraceMs = Math.max(50, opts.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS);
  const shellBase = path.posix
    .basename(opts.shell.replaceAll('\\', '/'))
    .toLowerCase()
    .replace(/\.exe$/, '');
  const initialPath = typeof probeEnv.PATH === 'string' ? probeEnv.PATH : '';
  const zshenvProbe =
    effectivePlatform === 'darwin' && shellBase === 'zsh'
      ? startMacosZshenvPathProbe({
          shell: opts.shell,
          env: probeEnv,
          timeoutMs: opts.timeoutMs,
          terminateGraceMs,
          reapProcess: opts.reapProcess,
        })
      : null;

  const normalizeCapturedEnv = (
    parsed: Record<string, string> | null,
  ): Record<string, string> | null => {
    if (!parsed) return null;
    if (opts.env[LEAF_SHELL_PATH_PROBE_ENV] === undefined) {
      delete parsed[LEAF_SHELL_PATH_PROBE_ENV];
    }
    if (needsElectronNodeMode) {
      if (opts.env.ELECTRON_RUN_AS_NODE === undefined) {
        delete parsed.ELECTRON_RUN_AS_NODE;
      } else {
        parsed.ELECTRON_RUN_AS_NODE = opts.env.ELECTRON_RUN_AS_NODE;
      }
    }
    return parsed;
  };

  const captured = await new Promise<Record<string, string> | null>((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const countMarkerHits = createMarkerHitCounter(marker);
    let cancelReap: (() => void) | null = null;
    let exitDrainTimer: NodeJS.Timeout | null = null;
    let child: ReturnType<typeof spawn>;

    try {
      child = spawn(opts.shell, invocation.args, {
        env: probeEnv,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      zshenvProbe?.abort();
      resolve(null);
      return;
    }

    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    const closePipes = () => {
      child.stdout?.removeAllListeners('data');
      child.stderr?.removeAllListeners('data');
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const terminateGroupGracefully = () => {
      // Always send SIGTERM first with a grace window before SIGKILL so tools like `pyenv`
      // can execute their exit trap and release rehash locks instead of leaving stale locks.
      if (opts.reapProcess) {
        cancelReap = opts.reapProcess(child.pid, terminateGraceMs);
      } else {
        cancelReap = reapProcessTree(child.pid, {
          graceMs: terminateGraceMs,
          detached: process.platform !== 'win32',
        });
      }
      // Keep draining during cleanup. Closing either pipe can SIGPIPE a shell
      // writing diagnostics before it runs its TERM trap.
      const drainTimer = setTimeout(closePipes, terminateGraceMs);
      drainTimer.unref();
      child.once('exit', () => {
        clearTimeout(drainTimer);
        closePipes();
        cancelReap?.();
        cancelReap = null;
      });
    };

    const finish = (value: Record<string, string> | null, shouldTerminate: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitDrainTimer) {
        clearTimeout(exitDrainTimer);
        exitDrainTimer = null;
      }
      if (value === null) {
        zshenvProbe?.abort();
      }
      if (shouldTerminate) {
        terminateGroupGracefully();
      } else {
        closePipes();
        child.unref?.();
      }
      resolve(value);
    };

    const timer = setTimeout(() => finish(null, true), opts.timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_CAPTURE_BYTES) {
        finish(null, true);
        return;
      }
      chunks.push(chunk);
      if (countMarkerHits(chunk) >= 2) {
        const parsed = normalizeCapturedEnv(
          parseFramedEnvJson(Buffer.concat(chunks).toString('utf8'), marker),
        );
        if (parsed !== null) {
          finish(parsed, false);
        }
      }
    });

    // Silently drain stderr without retaining profile diagnostics (which may contain secrets).
    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_CAPTURE_BYTES) {
        finish(null, true);
      }
    });

    child.once('error', () => {
      cancelReap?.();
      cancelReap = null;
      finish(null, false);
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      if (code !== 0 || signal !== null) {
        finish(null, false);
        return;
      }
      exitDrainTimer = setTimeout(() => {
        const raw = Buffer.concat(chunks).toString('utf8');
        finish(normalizeCapturedEnv(parseFramedEnvJson(raw, marker)), false);
      }, POSIX_PROBE_EXIT_DRAIN_MS);
      exitDrainTimer.unref?.();
    });
    child.once('close', (code, signal) => {
      cancelReap?.();
      cancelReap = null;
      if (code !== 0 || signal !== null) {
        finish(null, false);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      finish(normalizeCapturedEnv(parseFramedEnvJson(raw, marker)), false);
    });
  });

  if (!captured) {
    zshenvProbe?.abort();
    return null;
  }

  if (zshenvProbe && typeof captured.PATH === 'string') {
    const remainingMs = Math.max(0, opts.timeoutMs - (Date.now() - startedAt));
    const zshenvOutcome = await awaitWithinBudget(zshenvProbe.promise, remainingMs, () =>
      zshenvProbe.abort(),
    );
    if (zshenvOutcome.status === 'resolved' && typeof zshenvOutcome.value === 'string') {
      captured.PATH = restoreMacosZshenvPathPriority({
        loginPath: captured.PATH,
        zshenvPath: zshenvOutcome.value,
        initialPath,
        macosPathFiles: opts.macosPathFiles,
      });
    }
  } else {
    zshenvProbe?.abort();
  }

  return captured;
}

function isExistingDirectorySync(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Shell-free macOS fallback `PATH` builder when both login-shell capture and
 * `/bin/launchctl getenv PATH` fail or return empty `""` (default on modern macOS).
 * Combines existing user/Homebrew/version-manager CLI directories on disk ahead of
 * `/etc/paths` and `/etc/paths.d/*`.
 */
export function resolveMacosFallbackPath(
  baseEnv: NodeJS.ProcessEnv,
  macosPathFiles?: MacosPathHelperFilesOptions,
): string | null {
  const includeSystemDirs =
    macosPathFiles?.includeSystemDirs ?? (process.platform === 'darwin');
  const standardCandidates = resolvePosixStandardCliDirs(baseEnv, undefined, 'darwin', {
    includeSystemDirs,
  }).filter((dir) => Boolean(dir) && !dir.includes('\0') && isExistingDirectorySync(dir));
  const pathHelperDirs = readMacosPathHelperDirs(macosPathFiles);

  const merged: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...standardCandidates, ...pathHelperDirs]) {
    const trimmed = dir.trim();
    if (!trimmed || trimmed.includes('\0') || isWslMountPathEntry(trimmed)) continue;
    const norm = normalizePosixPathDir(trimmed);
    if (seen.has(norm)) continue;
    seen.add(norm);
    merged.push(trimmed);
  }
  return merged.length > 0 ? merged.join(':') : null;
}

async function runLaunchctlGetPath(
  timeoutMs: number,
  baseEnv: NodeJS.ProcessEnv = process.env,
  macosPathFiles?: MacosPathHelperFilesOptions,
): Promise<string | null> {
  let launchctlPath = '';
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('/bin/launchctl', ['getenv', 'PATH'], {
        timeout: timeoutMs,
        encoding: 'utf8',
      });
      launchctlPath = stdout.trim();
    } catch {
      launchctlPath = '';
    }
  }

  const fallbackPath = resolveMacosFallbackPath(baseEnv, macosPathFiles);
  if (!launchctlPath) {
    return fallbackPath;
  }
  if (!fallbackPath) {
    return launchctlPath;
  }

  const merged: string[] = [];
  const seen = new Set<string>();
  for (const part of [
    ...splitColonPathEntries(launchctlPath),
    ...splitColonPathEntries(fallbackPath),
  ]) {
    const norm = normalizePosixPathDir(part);
    if (seen.has(norm)) continue;
    seen.add(norm);
    merged.push(part);
  }
  return merged.length > 0 ? merged.join(':') : null;
}

async function runWindowsRegQuery(keyPath: string, timeoutMs: number): Promise<Buffer | null> {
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

async function hydrateWindowsRegistryEnv(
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
  // F-08: Pass `-ExecutionPolicy Bypass` so Windows PowerShell 5.1 default `Restricted` / corporate
  // `AllSigned` policies do not silently skip `$PROFILE` while exiting 0 and caching truncated PATH.
  return ['-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command];
}

async function runWindowsPowerShellProfileCapture(opts: {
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

async function runWindowsGitBashPathCapture(opts: {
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
  // references before expanding `REG_EXPAND_SZ` PATH segments (F-08).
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
    combined[key] = value.includes('%') ? expandWindowsEnvVarsExact(value, expandLookup) : (expandLookup.get(lowerKey) ?? value);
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

function buildHydrationCacheKey(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  const home =
    platform === 'win32'
      ? readEnvVar(env, 'USERPROFILE', 'win32')?.trim() || ''
      : readEnvVar(env, 'HOME', platform)?.trim() || '';
  const shell = readEnvVar(env, 'SHELL', platform)?.trim() || '';
  const zdotdir = readEnvVar(env, 'ZDOTDIR', platform)?.trim() || '';
  return `${platform}|${home}|${shell}|${zdotdir}`;
}

async function probeUserEnvironmentWithinDeadline(opts: {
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

      const psRunner = opts.windowsPowerShellCapture ?? ((p) =>
        runWindowsPowerShellProfileCapture({ ...p, oemCodePage: opts.oemCodePage }));
      const psPromise = shouldRunPs
        ? awaitWithinBudget(
            Promise.resolve().then(() => psRunner({ env: baseEnv, timeoutMs: remainingBudgetMs() })),
            budget,
          ).then((res) => (res.status === 'resolved' ? res.value : null))
        : Promise.resolve(null);

      const gitBashRunner = opts.windowsGitBashCapture ?? ((p) =>
        runWindowsGitBashPathCapture({ ...p, oemCodePage: opts.oemCodePage }));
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

function storeHydrationCacheEntry(
  cacheKey: string,
  outcome: ProbeOutcome,
  currentNow: number,
  ttlMs: number,
  negativeTtlMs: number,
): void {
  const nextRank = outcome.capturedEnv !== null ? sourceRank(outcome.source) : 0;
  const existing = hydrationCache.get(cacheKey);
  // Higher-rank capture (e.g. full login shell) is never clobbered by a lower-rank fallback while valid.
  if (existing && existing.expiresAt > currentNow && existing.rank > nextRank) {
    return;
  }
  if (outcome.capturedEnv !== null) {
    hydrationCache.set(cacheKey, {
      expiresAt: currentNow + ttlMs,
      // Probe outcomes always provide cacheableEnv. Keep a redacted empty fallback for
      // defensive callers that construct a legacy outcome without it.
      capturedEnv: outcome.cacheableEnv ?? {},
      source: outcome.source,
      rank: nextRank,
      negative: false,
    });
  } else {
    hydrationCache.set(cacheKey, {
      expiresAt: currentNow + negativeTtlMs,
      capturedEnv: null,
      source: 'fallback',
      rank: 0,
      negative: true,
    });
  }
}

function notifyHydrationListeners(
  cacheKey: string,
  captured: Record<string, string>,
  result: HydratedEnvironmentResult,
  onHydrated?: (result: HydratedEnvironmentResult) => void,
): void {
  if (onHydrated) {
    try {
      onHydrated(result);
    } catch {
      // Ignore listener errors
    }
  }
  for (const listener of hydrationListeners) {
    try {
      listener(result, cacheKey, captured);
    } catch {
      // Ignore listener errors
    }
  }
}

async function applySystemProxyFallbackIfNeeded(params: {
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

function scheduleBackgroundRetryIfNeeded(params: {
  readonly cacheKey: string;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly now: () => number;
  readonly ttlMs: number;
  readonly negativeTtlMs: number;
  readonly useCache: boolean;
  readonly retryOpts: BackgroundRetryOptions;
  readonly oarShellCapture?: HydrateUserEnvironmentOptions['oarShellCapture'];
  readonly posixShellCapture?: HydrateUserEnvironmentOptions['posixShellCapture'];
  readonly launchctlPathProbe?: HydrateUserEnvironmentOptions['launchctlPathProbe'];
  readonly macosPathFiles?: HydrateUserEnvironmentOptions['macosPathFiles'];
  readonly scutilRunner?: HydrateUserEnvironmentOptions['scutilRunner'];
}): void {
  const { cacheKey, baseEnv, platform, now, ttlMs, negativeTtlMs, useCache, retryOpts } = params;
  if (platform === 'win32') return;
  if (backgroundRetries.has(cacheKey)) return;

  const delayMs = Math.max(10, retryOpts.delayMs ?? DEFAULT_BACKGROUND_RETRY_DELAY_MS);
  const maxAttempts = Math.max(1, Math.min(20, retryOpts.maxAttempts ?? DEFAULT_BACKGROUND_RETRY_MAX_ATTEMPTS));
  const retryTimeoutMs = Math.max(
    MIN_HYDRATION_TIMEOUT_MS,
    Math.min(MAX_HYDRATION_TIMEOUT_MS, retryOpts.timeoutMs ?? DEFAULT_BACKGROUND_RETRY_TIMEOUT_MS),
  );
  const retryGraceMs = Math.max(
    50,
    retryOpts.terminateGraceMs ?? DEFAULT_BACKGROUND_RETRY_TERMINATE_GRACE_MS,
  );

  const state: BackgroundRetryState = { timer: null, cancelled: false, attempts: 0 };
  backgroundRetries.set(cacheKey, state);

  const scheduleNext = () => {
    if (state.cancelled || state.attempts >= maxAttempts) {
      if (backgroundRetries.get(cacheKey) === state) {
        backgroundRetries.delete(cacheKey);
      }
      return;
    }
    state.timer = setTimeout(async () => {
      state.timer = null;
      if (state.cancelled) return;
      state.attempts += 1;

      const attemptStartedAt = now();
      const outcome = await probeUserEnvironmentWithinDeadline({
        baseEnv,
        platform,
        timeoutMs: retryTimeoutMs,
        terminateGraceMs: retryGraceMs,
        now,
        oarShellCapture: params.oarShellCapture,
        posixShellCapture: params.posixShellCapture,
        launchctlPathProbe: params.launchctlPathProbe,
        macosPathFiles: params.macosPathFiles,
      });

      if (state.cancelled) return;

      const rank = outcome.capturedEnv !== null ? sourceRank(outcome.source) : 0;
      if (rank >= 2 && outcome.capturedEnv !== null) {
        if (useCache) {
          storeHydrationCacheEntry(cacheKey, outcome, now(), ttlMs, negativeTtlMs);
        }
        if (backgroundRetries.get(cacheKey) === state) {
          backgroundRetries.delete(cacheKey);
        }
        const merged = await applySystemProxyFallbackIfNeeded({
          merged: mergeHydratedEnvironment(baseEnv, outcome.capturedEnv, platform, { allowSecrets: true }),
          platform,
          budgetMs: Math.max(0, attemptStartedAt + retryTimeoutMs - now()),
          oarShellCapture: params.oarShellCapture,
          posixShellCapture: params.posixShellCapture,
          launchctlPathProbe: params.launchctlPathProbe,
          macosPathFiles: params.macosPathFiles,
          scutilRunner: params.scutilRunner,
        });
        if (state.cancelled) return;
        notifyHydrationListeners(
          cacheKey, outcome.capturedEnv,
          {
            env: merged.env,
            hydrated: true,
            source: outcome.source,
            appliedKeys: merged.appliedKeys,
          },
          retryOpts.onHydrated,
        );
        return;
      }

      scheduleNext();
    }, delayMs);
    state.timer.unref?.();
  };

  scheduleNext();
}

/**
 * Captures the user's real login shell (POSIX / Fish / Nushell) or Registry + Profile (Windows)
 * environment once with a single shared deadline (`<= timeoutMs`), singleflight deduplication,
 * rank-ordered caching, background self-healing retries for slow profiles, and minimal key
 * retention (`PATH` + `CRITICAL_HYDRATED_ENV_KEYS`).
 * Never throws; on timeout or failure returns `baseEnv` (with macOS UTF-8 locale fallback if needed).
 */
export async function hydrateUserEnvironment(
  opts: HydrateUserEnvironmentOptions = {},
): Promise<HydratedEnvironmentResult> {
  const baseEnv = opts.baseEnv ?? process.env;
  const platform = opts.platform ?? process.platform;
  const timeoutMs = Math.max(
    MIN_HYDRATION_TIMEOUT_MS,
    Math.min(MAX_HYDRATION_TIMEOUT_MS, opts.timeoutMs ?? DEFAULT_HYDRATION_TIMEOUT_MS),
  );
  const terminateGraceMs = Math.max(50, opts.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS);
  const now = opts.now ?? Date.now;
  const startedAtMs = now();
  const remainingBudgetMs = (): number => Math.max(0, startedAtMs + timeoutMs - now());
  const ttlMs = Math.max(0, opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  const negativeTtlMs = Math.max(0, opts.negativeCacheTtlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS);
  const cacheKey = buildHydrationCacheKey(platform, baseEnv);

  const hasCustomSeam = Boolean(
    opts.oarShellCapture ||
      opts.posixShellCapture ||
      opts.launchctlPathProbe ||
      opts.macosPathFiles ||
      opts.scutilRunner ||
      opts.regQueryRunner ||
      opts.windowsPowerShellCapture ||
      opts.windowsGitBashCapture,
  );
  // Explicit `bypassCache: false` opts into cache + singleflight even with test seams.
  const useCache = opts.bypassCache === false ? true : !opts.bypassCache && !hasCustomSeam;

  const finalizeMerged = (captured: Readonly<Record<string, string>>) =>
    applySystemProxyFallbackIfNeeded({
      merged: mergeHydratedEnvironment(baseEnv, captured, platform, { allowSecrets: true }),
      platform,
      budgetMs: remainingBudgetMs(),
      bypassCache: opts.bypassCache,
      oemCodePage: opts.oemCodePage,
      oarShellCapture: opts.oarShellCapture,
      posixShellCapture: opts.posixShellCapture,
      launchctlPathProbe: opts.launchctlPathProbe,
      macosPathFiles: opts.macosPathFiles,
      scutilRunner: opts.scutilRunner,
      regQueryRunner: opts.regQueryRunner,
      windowsPowerShellCapture: opts.windowsPowerShellCapture,
      windowsGitBashCapture: opts.windowsGitBashCapture,
    });

  if (useCache) {
    const cached = hydrationCache.get(cacheKey);
    if (cached && cached.expiresAt > now()) {
      if (cached.negative || cached.capturedEnv === null) {
        const merged = await finalizeMerged({});
        return {
          env: merged.env,
          hydrated: false,
          source: 'fallback',
          appliedKeys: merged.appliedKeys,
        };
      }
      const merged = await finalizeMerged(cached.capturedEnv);
      return {
        env: merged.env,
        hydrated: true,
        source: 'cache',
        appliedKeys: merged.appliedKeys,
      };
    }

    const existingInFlight = inFlightHydrations.get(cacheKey);
    if (existingInFlight) {
      const joined = await awaitWithinBudget(existingInFlight, timeoutMs);
      const outcome: ProbeOutcome =
        joined.status === 'resolved'
          ? joined.value
          : { capturedEnv: null, source: 'fallback' };
      const merged = await finalizeMerged(outcome.capturedEnv ?? {});
      return {
        env: merged.env,
        hydrated: outcome.capturedEnv !== null,
        source: outcome.source,
        appliedKeys: merged.appliedKeys,
      };
    }
  }

  const probePromise = probeUserEnvironmentWithinDeadline({
    baseEnv,
    platform,
    timeoutMs,
    terminateGraceMs,
    now,
    oemCodePage: opts.oemCodePage,
    oarShellCapture: opts.oarShellCapture,
    posixShellCapture: opts.posixShellCapture,
    launchctlPathProbe: opts.launchctlPathProbe,
    macosPathFiles: opts.macosPathFiles,
    regQueryRunner: opts.regQueryRunner,
    windowsPowerShellCapture: opts.windowsPowerShellCapture,
    windowsGitBashCapture: opts.windowsGitBashCapture,
  });

  if (useCache) {
    inFlightHydrations.set(cacheKey, probePromise);
  }

  let outcome: ProbeOutcome;
  try {
    outcome = await probePromise;
    if (useCache) {
      storeHydrationCacheEntry(cacheKey, outcome, now(), ttlMs, negativeTtlMs);
    }
  } finally {
    if (useCache && inFlightHydrations.get(cacheKey) === probePromise) {
      inFlightHydrations.delete(cacheKey);
    }
  }

  // Cancel any pending background retry once a full-rank capture succeeds; otherwise arm
  // background self-healing retries when POSIX login-shell hydration failed or degraded.
  const outcomeRank = outcome.capturedEnv !== null ? sourceRank(outcome.source) : 0;
  if (outcomeRank >= 2) {
    cancelBackgroundRetry(cacheKey);
  }
  const shouldScheduleRetry =
    platform !== 'win32' &&
    outcomeRank < 2 &&
    opts.backgroundRetry !== false &&
    (useCache || typeof opts.backgroundRetry === 'object');
  if (shouldScheduleRetry) {
    scheduleBackgroundRetryIfNeeded({
      cacheKey,
      baseEnv,
      platform,
      now,
      ttlMs,
      negativeTtlMs,
      useCache,
      retryOpts: typeof opts.backgroundRetry === 'object' ? opts.backgroundRetry : {},
      oarShellCapture: opts.oarShellCapture,
      posixShellCapture: opts.posixShellCapture,
      launchctlPathProbe: opts.launchctlPathProbe,
      macosPathFiles: opts.macosPathFiles,
      scutilRunner: opts.scutilRunner,
    });
  }

  const merged = await finalizeMerged(outcome.capturedEnv ?? {});
  return {
    env: merged.env,
    hydrated: outcome.capturedEnv !== null,
    source: outcome.source,
    appliedKeys: merged.appliedKeys,
  };
}

/**
 * Convenience helper for CLI/sidecar startup entrypoints: resolves the hydrated environment
 * unless explicitly skipped (`opts.skip`, `LEAF_SKIP_SHELL_ENV_HYDRATE=1`, or
 * `LEAF_SKIP_SHELL_ENV_HYDRATION=1`). A completed `LEAF_ENV_HYDRATED=1` capture still runs the
 * platform proxy fallback without repeating login-shell hydration.
 */
export async function hydrateProcessEnvIfNeeded(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: Omit<HydrateUserEnvironmentOptions, 'baseEnv'> & {
    skip?: boolean;
    recovery?: { signal: AbortSignal; apply: (env: NodeJS.ProcessEnv) => void };
  } = {},
): Promise<NodeJS.ProcessEnv> {
  if (opts.skip === true || baseEnv.LEAF_SKIP_SHELL_ENV_HYDRATE === '1' || baseEnv.LEAF_SKIP_SHELL_ENV_HYDRATION === '1') {
    return baseEnv;
  }
  const { recovery, skip: _skip, ...options } = opts;
  const platform = options.platform ?? process.platform;
  // Rust performs a bounded login-shell probe before creating the WebView and marks the
  // environment as hydrated. That marker means the shell capture is complete, but it must not
  // suppress the platform proxy fallback. GUI macOS sessions commonly keep proxy settings in
  // scutil and leave HTTP_PROXY/HTTPS_PROXY unset in the login shell.
  if (baseEnv.LEAF_ENV_HYDRATED === '1') {
    const merged = await applySystemProxyFallbackIfNeeded({
      merged: { env: { ...baseEnv }, appliedKeys: [] },
      platform,
      budgetMs: options.timeoutMs ?? DEFAULT_HYDRATION_TIMEOUT_MS,
      bypassCache: options.bypassCache,
      oemCodePage: options.oemCodePage,
      oarShellCapture: options.oarShellCapture,
      posixShellCapture: options.posixShellCapture,
      launchctlPathProbe: options.launchctlPathProbe,
      macosPathFiles: options.macosPathFiles,
      scutilRunner: options.scutilRunner,
      regQueryRunner: options.regQueryRunner,
      windowsPowerShellCapture: options.windowsPowerShellCapture,
      windowsGitBashCapture: options.windowsGitBashCapture,
    });
    return merged.env === baseEnv ? baseEnv : { ...merged.env, LEAF_ENV_HYDRATED: '1' };
  }
  const result = await hydrateUserEnvironment({ ...options, baseEnv });
  // This also covers callers that joined a cached fallback or a shared probe.
  const mayRetry = platform !== 'win32' && options.backgroundRetry !== false &&
    (sourceRank(result.source) < 2 && result.source !== 'cache' ||
      backgroundRetries.has(buildHydrationCacheKey(platform, baseEnv)));
  if (recovery && !recovery.signal.aborted && mayRetry) {
    const unsubscribe = onShellEnvHydrated(
      ({ env }) => recovery.apply({ ...env, LEAF_ENV_HYDRATED: '1' }),
      { baseEnv, platform },
    );
    recovery.signal.addEventListener('abort', unsubscribe, { once: true });
  }
  if (!result.hydrated) {
    // Only filling default macOS LC_CTYPE on a timed-out/empty probe must never
    // poison LEAF_ENV_HYDRATED=1 and permanently short-circuit future probes.
    return result.appliedKeys.length === 0 ? baseEnv : result.env;
  }
  if (platform !== 'win32' && result.source === 'macos_launchctl') {
    // Degraded launchctl PATH-only fallback still arms background login-shell retry;
    // leave LEAF_ENV_HYDRATED unset until full shell hydration succeeds.
    return result.env;
  }
  return {
    ...result.env,
    LEAF_ENV_HYDRATED: '1',
  };
}
