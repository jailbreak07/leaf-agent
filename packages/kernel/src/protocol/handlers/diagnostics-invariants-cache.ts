// Bounded per-DB B-tree header-index & sparse C-bitmask cache for diagnostic invariants & friction.
// Re-exports cohesive domain modules under `./diagnostics-invariants-cache/`.

export {
  MAX_OWNERSHIP_HOPS,
  NON_FAULT_ABORT_REASONS,
  NON_FAULT_ABORT_REASONS_SQL,
  SUBTREE_CTE,
  isDbInTransaction,
  isReadOnlyQueryOnlyDb,
  type InvariantSignalTuple,
  type MessageMetaHeaderTuple,
} from './diagnostics-invariants-cache/sql-and-statements.ts';
export {
  captureMessagesMetaSyncHint,
  createWriteDeltaState,
  syncMessagesMetaRowCache,
  type MessagesMetaSyncHint,
  type MessagesMetaWriteDeltaState,
  type WriteDeltaSyncResult,
} from './diagnostics-invariants-cache/write-delta-sync.ts';
export {
  scanGlobalMessageMetaHeaders,
  scanInvariantSignalRows,
} from './diagnostics-invariants-cache/global-scans.ts';
export {
  aggregateStormFromSignals,
  aggregateTelemetryFromSignals,
  fetchFrictionMetaByRowIds,
  type StormActorSummary,
  type TelemetryActorSummary,
} from './diagnostics-invariants-cache/friction-and-aggregates.ts';
