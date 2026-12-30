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

export type {
  HydrateUserEnvironmentOptions,
  HydratedEnvSource,
  HydratedEnvironmentResult,
  MacosPathHelperFilesOptions,
} from './shell-env/types.ts';
export {
  CRITICAL_HYDRATED_ENV_KEYS,
  isWslMountPathEntry,
  mergeHydratedEnvironment,
  parseFramedEnvJson,
} from './shell-env/merge-sanitize.ts';
export {
  DEFAULT_MACOS_PATH_HELPER_DIRS,
  readMacosPathHelperDirs,
  resolveMacosFallbackPath,
  restoreMacosZshenvPathPriority,
} from './shell-env/macos-paths.ts';
export { runFallbackPosixShellCapture } from './shell-env/posix-probe.ts';
export {
  buildWindowsPowerShellProfileCaptureArgs,
  combineWindowsCapturedEnvs,
  expandWindowsEnvVars,
  parseWindowsRegQueryOutput,
} from './shell-env/windows-discovery.ts';
export {
  clearShellEnvHydrationCacheForTests,
  getShellEnvHydrationCacheSnapshotForTests,
  hydrateProcessEnvIfNeeded,
  hydrateUserEnvironment,
  onShellEnvHydrated,
  stopBackgroundShellEnvRetries,
} from './shell-env/hydrate.ts';
