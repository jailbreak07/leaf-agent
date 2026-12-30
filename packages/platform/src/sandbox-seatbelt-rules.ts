// Shared pure path validation, glob-to-POSIX-ERE compilation, outbound TCP target resolution,
// and Scheme escaping helpers for macOS Seatbelt (.sb / SBPL version 1) profiles.
// Single source of truth consumed by both @leaf/execd and @leaf/harness (OAR standalone Seatbelt).

export {
  ALLOWED_SEATBELT_TEMP_PREFIXES,
  DEFAULT_MAC_DENY_READ_PATHS,
  MACOS_CLI_APP_READ_SUBPATHS,
  MACOS_HOME_RUNTIME_CARVEOUT_ENTRIES,
  MACOS_HOME_RUNTIME_READ_SUBPATHS,
  MACOS_PROTECTED_USER_PATHS,
  OAR_LAUNCHER_CTRL_DIR_PREFIX,
  SCHEME_FORBIDDEN_PATH_RE,
  SEATBELT_ALLOWED_MACH_SERVICES,
  SEATBELT_ASCII_CONTROL_RE,
  SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
  SEATBELT_PROFILE_DIR_PREFIX,
  SYSTEM_READ_LITERALS,
  SYSTEM_READ_SUBPATHS,
  SeatbeltProfileError,
  assertSafeAbsolutePosixPath,
  escapeSeatbeltString,
  expandAndValidateSeatbeltPath,
  formatSeatbeltRegexLiteral,
  hasSeatbeltTraversalSegment,
  isSeatbeltPosixSubpath,
  normalizeDarwinAliasPath,
  type SeatbeltProfileErrorCode,
} from './sandbox-seatbelt-rules/primitives.ts';

export {
  collectDenyEntryFilters,
  compileSeatbeltDenyEntry,
  formatDenyFilterLines,
  resolveSeatbeltOutboundTcpTargets,
} from './sandbox-seatbelt-rules/rule-compiler.ts';

export {
  buildMacosReadDenySubpathExemptions,
  collectLeafAppRuntimeReadSubpaths,
  collectMacosHomeRuntimeReadSubpaths,
  collectMacosTargetBinReadOnlyPaths,
} from './sandbox-seatbelt-rules/runtime-paths.ts';

export {
  extractOarRpcDirectoryPaths,
  extractOarTempFilePaths,
  hasOarRpcPipe,
  injectReadOnlyPathsIntoSeatbeltProfile,
  injectRoPathsIntoExistingSeatbelt,
  injectRwPathsIntoExistingSeatbelt,
  injectWritablePathsIntoSeatbeltProfile,
} from './sandbox-seatbelt-rules/oar-injection.ts';
