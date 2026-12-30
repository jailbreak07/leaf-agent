// Single Source of Truth (SSoT) for turn-target routing, CLI driver-family parsing,
// delegate syntax validation, release SHA resolution, and the internal release canary actor ID.
// Pure, zero external dependencies (Node 24 stdlib only) — shared by @leaf/platform,
// @leaf/harness, @leaf/kernel, @leaf/runner, @leaf/cli, and release scripts.

export {
  CANONICAL_CLI_FAMILIES,
  DEFAULT_AGY_TOOL_MODEL,
  RELEASE_CANARY_ACTOR_ID,
  canonicalCliModelPrefix,
  canonicalCliToRuntimeMode,
  defaultOfficialApiModel,
  extractApiModelFromDelegatePrefix,
  formatApiWorkerModel,
  inferHarnessCli,
  isCanonicalCliFamily,
  isDefaultWorkerModel,
  parseApiTargetSpec,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  resolveDelegateModelFromRolePolicy,
  stripCliModelPrefix,
  validateDelegateModelSyntax,
  type CanonicalApiProviderKind,
  type CanonicalCliFamily,
  type DelegateModelValidationResult,
  type ParsedApiTargetSpec,
  type ParsedCliModelPrefix,
  type ParsedDelegateModel,
  type TurnRuntimeMode,
  type TurnTransportKind,
} from './turn-target/model-specs.ts';
export {
  desktopRootCliModel,
  hasDesktopRuntimeSettings,
  normalizeTurnRuntimeMode,
  parseTestForceDriver,
  resolveSettingsRuntimeMode,
  type ParsedTestForceDriver,
} from './turn-target/runtime-mode.ts';
export {
  resolveTurnExecutionPlan,
  type ResolveTurnExecutionPlanInput,
  type TurnExecutionPlan,
} from './turn-target/execution-plan.ts';
export {
  DEFAULT_CANONICAL_ENGINE_KEY,
  areEngineKeysEquivalent,
  canonicalCliEngineAliases,
  normalizeCanonicalEngineKey,
  resolveActorCanonicalEngineKey,
  turnBillingMode,
  type ResolveActorCanonicalEngineKeyOptions,
} from './turn-target/engine-and-billing.ts';
export { resolveCurrentReleaseSha } from './turn-target/release-sha.ts';
