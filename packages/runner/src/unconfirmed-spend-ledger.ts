// Durable directory-of-atomic-files reconciliation ledger + production replayer for billable
// provider spend whose Kernel `boundary.commit` checkpoint AND fallback commits were all rejected.

export {
  setUnconfirmedSpendLedgerFsHooksForTest,
  type CorruptSpendLedgerFile,
  type InspectedUnconfirmedSpendLedger,
  type QuarantinedSpendLedgerEntry,
  type RecordUnconfirmedSpendResult,
  type ReplayUnconfirmedSpendResult,
  type SpendLedgerFsHooks,
  type UnconfirmedSpendLedgerEntry,
  type UnconfirmedSpendLedgerTarget,
  type UnconfirmedSpendSessionWatermark,
} from './unconfirmed-spend-ledger/storage.ts';
export {
  resolveUnconfirmedSpendLedgerDbEpoch,
  resolveUnconfirmedSpendLedgerPath,
} from './unconfirmed-spend-ledger/location-and-epoch.ts';
export {
  buildUsageWatermarkMessages,
  commitSpendReconciliationWithLkgFallback,
  isSpendReconciliationWatermarkRejectedError,
} from './unconfirmed-spend-ledger/schema-and-watermarks.ts';
export {
  hasPendingUnconfirmedSpendLedger,
  inspectUnconfirmedSpendLedger,
  readUnconfirmedSpendLedger,
  recordUnconfirmedSpendLedger,
} from './unconfirmed-spend-ledger/store-ops.ts';
export { replayUnconfirmedSpendLedger } from './unconfirmed-spend-ledger/replay.ts';
