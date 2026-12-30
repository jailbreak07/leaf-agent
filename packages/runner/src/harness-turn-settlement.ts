// Cohesive prompt-assembly, model-prefix stripping, context-token calculation,
// and fatal/rate-limit health settlement facade for harness-turn-runner.ts.

export { resolveWorkerPromptMetadata } from './harness-session-continuity.ts';
export {
  EMPTY_WORLD_DIGEST,
  computeHarnessTurnContextTokens,
  createInjectedWorldCache,
  readPriorInjectedWorldFromStore,
  stripNativeEngineModelPrefix,
  type InjectedWorldState,
  type PersistedWorldSnapshotMeta,
  type PriorWorldStoreLookup,
  type TurnInjectedWorldResult,
} from './harness-turn-settlement/prompt-state.ts';
export { buildHarnessTurnPrompts } from './harness-turn-settlement/prompt-assembly.ts';
export {
  SINGLE_RUNTIME_AUTH_RETRY_AFTER_MS,
  buildReauthCommandHint,
  buildRuntimeAuthRequiredAlert,
  resolveRuntimeAuthImpactTier,
  settleModelUnavailableLease,
  settleSlotAuthExpiredLease,
  toLocalRuntimeConfig,
  type RuntimeAuthImpactTier,
} from './harness-turn-settlement/auth-lease-settlement.ts';
export { settleHarnessTurnHealth } from './harness-turn-settlement/health-settlement.ts';
export {
  settlePreAcquireAllAuthRequiredTurn,
  type PreAcquireAllAuthRequiredResult,
} from './harness-turn-settlement/pre-acquire-auth.ts';
