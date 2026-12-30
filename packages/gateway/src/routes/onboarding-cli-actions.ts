// Owner-only controlled in-app CLI install & login action runner (`POST /api/onboarding/cli-action`,
// `GET /api/onboarding/cli-action/:jobId`, `POST /api/onboarding/cli-action/:jobId/cancel`).
//
// Security invariants (zero command injection):
//   - NEVER accepts arbitrary shell strings from clients; strictly maps `(cliId, action, platform)`
//     to a hardcoded allowlist of official vendor install commands or official CLI login subcommands.
//   - NEVER reads third-party CLI credential files or OS Keychain/Keyring.
//   - All streamed output is ANSI-stripped, length-bounded, and secret-redacted via `redactSecrets()`.
//   - Invalidates in-memory & disk binary-fingerprint caches immediately on successful completion.

export {
  CLI_INSTALL_ACTION_TIMEOUT_MS,
  CLI_LOGIN_ACTION_TIMEOUT_MS,
  type CliOnboardingActionCommandSpec,
  type CliOnboardingActionJob,
  type CliOnboardingActionKind,
  type CliOnboardingActionRunCallbacks,
  type CliOnboardingActionRunnerHandle,
  type CliOnboardingActionStatus,
  type CliOnboardingPostSuccessOutcome,
  type CliReauthMode,
  type ClientLocality,
  type GatewayCliOnboardingActionRunner,
  type NpmGlobalInstallPrefixPlan,
  type StartCliOnboardingActionJobOptions,
  type SubmitCliOnboardingActionInputResult,
} from './onboarding-cli-actions/types.ts';
export { sanitizeOnboardingActionEnv } from './onboarding-cli-actions/env.ts';
export { resolveNpmGlobalInstallPrefixPlan } from './onboarding-cli-actions/npm-prefix.ts';
export {
  buildPosixInstallScript,
  getCliOnboardingFallbackCommand,
  resolveCliOnboardingActionSpec,
  shouldUseCodexDeviceAuth,
} from './onboarding-cli-actions/command-spec.ts';
export {
  extractSafeAuthUrl,
  extractSafeDeviceCode,
  isLoopbackRedirectAuthUrl,
  sanitizeActionOutputLines,
} from './onboarding-cli-actions/output-parser.ts';
export { defaultCliOnboardingActionRunner } from './onboarding-cli-actions/process-runner.ts';
export {
  cancelCliOnboardingActionJobAsync,
  clearCliOnboardingActionsForTests,
  findActiveCliOnboardingActionJob,
  getCliOnboardingActionJobAsync,
  submitCliOnboardingActionInput,
} from './onboarding-cli-actions/job-store.ts';
export { startCliOnboardingActionJob } from './onboarding-cli-actions/job-runner.ts';
export {
  handleCliActionJobRoutes,
  handleOnboardingCliActionRoutes,
} from './onboarding-cli-actions/routes.ts';
