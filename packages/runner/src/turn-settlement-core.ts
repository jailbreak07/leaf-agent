// Unified turn settlement state machine SSOT facade:
// Converges API runner-loop, API retry settlement, and Harness native/delegate finalization
// onto cohesive, invariant-enforcing settlement primitives.

export {
  buildUsageWatermarkMessages,
  commitSpendReconciliationWithLkgFallback,
} from './unconfirmed-spend-ledger.ts';
export {
  TERMINAL_ACTOR_STATUSES,
  flushSpendReconciliationFallback,
  formatSpendSummaryTag,
  hasAccountableUsage,
  markUnconfirmedFailureSettlement,
  readWorkspaceDbEpoch,
  type SpendReconciliationFallbackOptions,
  type SpendReconciliationFallbackResult,
} from './turn-settlement-core/spend-fallback.ts';
export {
  commitBoundaryWithConflictRecovery,
  verifyAllCompactsSincePreBoundaryAreSelf,
  type ActorVersionConflictAdjustment,
  type CommitBoundaryCompactContext,
  type CommitBoundaryRecoveryResult,
  type CommitBoundaryWithConflictRecoveryOptions,
  type ContextGenerationConflictDisposition,
} from './turn-settlement-core/boundary-commit.ts';
export {
  computeTurnRetryAndDrainDisposition,
  type TurnRetryAndDrainDisposition,
  type TurnRetryAndDrainDispositionInput,
} from './turn-settlement-core/retry-disposition.ts';
export {
  settleApiTurnRetryFailure,
  type BuildApiStopHistory,
} from './turn-settlement-core/api-retry-settlement.ts';
