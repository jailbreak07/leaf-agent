// Passive read-only probes for Coding CLIs, local models, and host readiness.
// Thin public export layer over cohesive submodules under `./local-probes/`.
// Strictly NEVER reads, copies, or parses third-party OAuth/Cookie/Keychain credential files or queries macOS Keychain.
// CLI authentication status is determined ONLY via official CLI
// read-only status subcommands (returning `unknown` honestly when unavailable, deferring to on-demand official CLI verification).

export {
  OFFICIAL_CLI_AUTH_STATUS_COMMANDS,
  detectCliAuthEnvVar,
  detectLocalCliAuthEnvVar,
  isBlankLocalCliProfile,
  isInvalidCliAuthStatusOutput,
  parseAgyModelsOutput,
  parseOfficialCliAuthStatusOutput,
  parsePiModelsOutput,
  resolveCliAuthProbeTimeoutMs,
  summarizeCliProbeCrashStderr,
} from './local-probes/cli-auth-parser.ts';

export {
  probeOfficialCliAuthStatus,
  probeOfficialCliAuthStatusAsync,
} from './local-probes/cli-auth-probe.ts';

export {
  resolveCodingCliBinaryPath,
  resolveExplicitCodingCliBinOverride,
  scanCodingClis,
  scanCodingClisAsync,
} from './local-probes/coding-cli-scan.ts';

export {
  filterChatCapableModels,
  isNonChatUtilityModel,
  scanDesktopCapabilities,
  scanLocalModels,
} from './local-probes/local-models-and-desktop.ts';
