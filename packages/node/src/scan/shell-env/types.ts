import {
  LEAF_SHELL_PATH_PROBE_ENV,
  readEnvVar,
  resolveEnvWithSystemProxyFallback,
} from '../../../../platform/src/index.ts';

export const DEFAULT_HYDRATION_TIMEOUT_MS = 10_000;
export const MIN_HYDRATION_TIMEOUT_MS = 50;
export const MAX_HYDRATION_TIMEOUT_MS = 120_000;
export const DEFAULT_TERMINATE_GRACE_MS = 1_500;
export const LAUNCHCTL_TIMEOUT_MS = 2_000;
export const LAUNCHCTL_RESERVE_MAX_MS = 500;
export const REG_QUERY_TIMEOUT_MS = 3_000;
export const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;
export const DEFAULT_NEGATIVE_CACHE_TTL_MS = 15_000;
export const DEFAULT_BACKGROUND_RETRY_DELAY_MS = 30_000;
export const DEFAULT_BACKGROUND_RETRY_MAX_ATTEMPTS = 10;
export const DEFAULT_BACKGROUND_RETRY_TIMEOUT_MS = 120_000;
export const DEFAULT_BACKGROUND_RETRY_TERMINATE_GRACE_MS = 10_000;

export const WSL_MOUNT_PATH_RE = /^\/mnt\/[a-z](?:\/|$)/i;
export const WINDOWS_POWERSHELL_CANDIDATES = ['pwsh.exe', 'powershell.exe'] as const;

// Snapshot the initial launch PATH before any in-process hydration mutates `process.env`,
// so later probes / background retries evaluate user profiles against a clean launch PATH.
export const INITIAL_LAUNCH_PATH_KEY =
  process.platform === 'win32' && process.env.Path !== undefined ? 'Path' : 'PATH';
export const INITIAL_LAUNCH_PATH = process.env[INITIAL_LAUNCH_PATH_KEY] ?? null;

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

export interface BackgroundRetryOptions {
  readonly delayMs?: number;
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
  readonly terminateGraceMs?: number;
  readonly onHydrated?: (result: HydratedEnvironmentResult) => void;
}

export type SystemProxyFallbackOptions = NonNullable<
  Parameters<typeof resolveEnvWithSystemProxyFallback>[1]
>;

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

export interface CacheEntry {
  readonly expiresAt: number;
  readonly capturedEnv: Record<string, string> | null;
  readonly source: HydratedEnvSource;
  readonly rank: number;
  readonly negative: boolean;
}

export interface ProbeOutcome {
  /** Complete shell capture used by the caller that initiated hydration. */
  readonly capturedEnv: Record<string, string> | null;
  /** Redacted snapshot safe to retain in the process cache. */
  readonly cacheableEnv?: Record<string, string> | null;
  readonly source: HydratedEnvSource;
}

export interface BackgroundRetryState {
  timer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  attempts: number;
}

export type BudgetOutcome<T> =
  | { readonly status: 'resolved'; readonly value: T }
  | { readonly status: 'rejected'; readonly error: unknown }
  | { readonly status: 'timed_out' };

export type HydrationListener = (
  result: HydratedEnvironmentResult,
  cacheKey: string,
  captured: Record<string, string>,
) => void;

export function sourceRank(source: HydratedEnvSource): number {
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

export async function awaitWithinBudget<T>(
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

export function isTimeoutLikeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  return /timed?[\s_-]*out|abort/i.test(err.message);
}

export function buildHydrationCacheKey(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  const home =
    platform === 'win32'
      ? readEnvVar(env, 'USERPROFILE', 'win32')?.trim() || ''
      : readEnvVar(env, 'HOME', platform)?.trim() || '';
  const shell = readEnvVar(env, 'SHELL', platform)?.trim() || '';
  const zdotdir = readEnvVar(env, 'ZDOTDIR', platform)?.trim() || '';
  return `${platform}|${home}|${shell}|${zdotdir}`;
}

export function buildProbeChildEnv(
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
