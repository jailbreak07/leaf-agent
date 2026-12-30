// Cross-platform path and environment helpers for passive local capability discovery.
// Handles Windows case-insensitive env vars, drive-letter normalization, UTF-8 BOM stripping,
// and simulated win32 path construction on POSIX hosts.

export {
  isWindowsAppsPath,
  isWindowsExecutableFile,
  readEnvVar as getEnvVar,
} from '../../../platform/src/index.ts';

export {
  DEFAULT_WIN32_PATHEXT,
  ensureWindowsPathextWithPs1,
  extractCrossPlatformBasename,
  isWindowsDriveOrUncPath,
  joinPathForHost,
  normalizePathKey,
  normalizeWindowsDriveLetter,
  parseStrictLoopbackBaseUrl,
  readJsonCapped,
  resolveHomeDir,
  resolveLoopbackBaseUrl,
  resolvePlatformUserDirs,
  stripUtf8Bom,
  watchFilenameKey,
  type PlatformUserDirs,
} from './platform-paths/host-paths.ts';

export {
  findMacosClaudeDesktopCliDirs,
  findWindowsCodexDesktopBinDirs,
  findWindowsCodexMsixBinDirs,
} from './platform-paths/desktop-app-bins.ts';

export {
  findAsdfNodeBinDirs,
  findFnmVersionedBinDirs,
  findMiseNodeBinDirs,
  findNvmBinDirs,
  findWindowsFnmVersionedBinDirs,
  findWindowsMiseNodeBinDirs,
} from './platform-paths/version-manager-bins.ts';

export {
  resolvePlatformScanEnv,
  resolvePosixStandardCliDirs,
  resolveWindowsStandardCliDirs,
  shouldScanSystemDirs,
  type ResolvePlatformScanEnvOptions,
} from './platform-paths/scan-env.ts';

export {
  discoverOllamaCliBinary,
  lookupBinaryOnPath,
  type WindowsExecutableFsOps,
} from './platform-paths/binary-lookup.ts';
