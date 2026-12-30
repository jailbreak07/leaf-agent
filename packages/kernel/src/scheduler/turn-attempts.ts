// Durable TurnAttempt persistence, immutable inbox-batch claiming, and Kernel-owned
// retry projection. `messages_meta.meta.turnRetry` is strictly a write-only
// audit view; `turn_attempts` + `turn_attempt_inbox` are the SINGLE authoritative execution ledger.

export {
  DEFAULT_TURN_ATTEMPT_INBOX_BATCH_LIMIT,
  DEFAULT_TURN_ATTEMPT_MAX_ATTEMPTS,
  SHUTDOWN_INTERRUPTION_REASONS,
  STOP_ROUTING_COLUMNS,
  TASK_DIRECTORY_INPUT_SQL,
  isShutdownInterruption,
  isValidExecutionIdentity,
  isValidLeaseEpoch,
  isValidTurnId,
  type ClaimTurnAttemptInput,
  type ClaimTurnAttemptResult,
  type ClaimedInputRoute,
  type KernelPriorTurnRetry,
  type KernelSeqPriorRetry,
  type PerSeqSettlementErrorMeta,
  type RecoverableKernelRestartRemoteAttempt,
  type TurnAttemptRecord,
  type TurnAttemptSettlementInput,
  type TurnAttemptStatus,
} from './turn-attempts/types.ts';
export {
  emitUndrainedClaimReceiptSyncInTx,
  recordInboxTakeInTx,
  restoreInterruptedTakesInTx,
} from './turn-attempts/inbox-takes-and-receipts.ts';
export { findPriorAttemptsBySeqInDb } from './turn-attempts/retry-history.ts';
export {
  findRecoverableKernelRestartRemoteAttemptInDb,
  isRecoverableRemoteCompletionInterruption,
  remoteReceiptClaimInTx,
} from './turn-attempts/remote-recovery.ts';
export {
  claimTurnAttemptInTx,
  getRunningTurnAttemptInDb,
} from './turn-attempts/claim.ts';
export {
  assertRunningTurnAttemptInTx,
  recordTurnAttemptBoundaryProgressInTx,
  settleRunningTurnAttemptOnReleaseInTx,
} from './turn-attempts/settlement.ts';
