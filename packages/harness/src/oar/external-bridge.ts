// Production bridge from @leaf/harness onto upstream `@botiverse/oar` (^0.153.0, Apache-2.0),
// wrapped zero-fork in @leaf/platform ProcessEnvelope, OS read-only sandboxing, and ACP NDJSON filter.
// Zero top-level static import of `@botiverse/oar` and zero top-level await (keeps ctx-bundle 0 KB heavier).

export {
  adaptExternalOarSession,
  createSecretScrubber,
  type AdaptExternalOarSessionOptions,
  type ExternalOarControlResult,
  type ExternalOarSession,
  type SecretScrubber,
} from './oar-record-adapter.ts';
export {
  isWindowsExecutableFile,
  probeExternalOarInstallation,
  resolveExternalOarBin,
  resolveExternalOarRuntime,
  tryLoadExternalOar,
  type ExternalOarInstallation,
  type ExternalOarLoader,
  type ExternalOarModule,
  type ExternalOarRuntime,
  type WindowsExecutableFsOps,
} from './external-bridge/runtime.ts';
export {
  clearCodexCapabilityProbeCacheForTests,
  probeCodexMultiAgentV2Support,
} from './external-bridge/codex-capabilities.ts';
export { buildTombstoneEnvOverlay } from './external-bridge/environment.ts';
export { normalizeOarEffort, normalizeOarModelName } from './external-bridge/session-options.ts';
export {
  EXTERNAL_OAR_DISPOSE_TEARDOWN_MARGIN_MS,
  computeExternalOarDisposeBudgetMs,
  openExternalOarSession,
  type OpenExternalOarSessionParams,
} from './external-bridge/open-session.ts';
