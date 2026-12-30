// Cross-platform CLI, shell, output, and system proxy discovery barrel.
export {
  LEAF_SHELL_PATH_PROBE_ENV,
  WINDOWS_OEM_CODE_PAGE_ENCODINGS,
  isWindowsAppsPath,
  isWindowsExecutableFile,
  DEFAULT_DISCOVERABLE_HARNESSES,
  readEnvVar,
  readPathEnv,
  lookPath,
  isNativeExecutable,
  withCliRuntimeOnPath,
  buildPosixShellInvocation,
} from './env-discovery/core.ts';
export type {
  WindowsOutputEncodingMode,
  WindowsExecutableFsOps,
  DiscoveredHarness,
  LookPathOptions,
  PosixShellFamily,
  PosixShellInvocation,
} from './env-discovery/core.ts';
export {
  stripAnsiEscapeSequences,
  textDecoderForWindowsOemCodePage,
  parseWindowsOemCodePageRegOutput,
  queryWindowsOemCodePage,
  decodeWindowsSubprocessOutput,
  decodeWindowsRegExeOutput,
  expandWindowsEnvVarsExact,
  buildWindowsPowerShellEnvCaptureCommand,
  buildWindowsGitBashPathCaptureCommand,
  parseWindowsGitBashPathOutput,
  formatEnvCaptureFrame,
  parseEnvCaptureFrame,
  runPrintEnvSubcommand,
  clearEnvDiscoveryCache,
} from './env-discovery/output.ts';
export type { SystemProxyDiscoveryResult, DiscoverSystemProxyOptions } from './env-discovery/proxy.ts';
export {
  hasExplicitProxyEnv,
  parseMacOsScutilProxyOutput,
  parseWindowsInternetSettingsProxyOutput,
  discoverSystemProxy,
  resolveEnvWithSystemProxyFallback,
} from './env-discovery/proxy.ts';
export type { ShellEnvCaptureOptions } from './env-discovery/shell.ts';
export { resolveShellEnvProbeTmpBase, capturePosixLoginShellEnv, discoverCliHarnesses } from './env-discovery/shell.ts';
