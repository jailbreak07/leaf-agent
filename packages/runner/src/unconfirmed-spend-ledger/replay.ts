// Production replayer for durable unconfirmed-spend ledger records against Kernel.

import type { BoundaryRequest } from '../../../kernel/src/index.ts';
import { ProtocolError, type BoundaryClient } from '../boundary-client.ts';
import { errorMessage } from '../runner-primitives.ts';
import {
  normLedgerEpoch,
  resolveUnconfirmedSpendLedgerDbEpochInfo,
  resolveUnconfirmedSpendLedgerLocation,
} from './location-and-epoch.ts';
import {
  buildReplayIdempotencyKey,
  buildUsageWatermarkMessages,
  collectEntrySessionWatermarks,
  commitSpendReconciliationWithLkgFallback,
} from './schema-and-watermarks.ts';
import {
  resolveFsOps,
  unlinkSettledFileStrict,
  type ReplayUnconfirmedSpendResult,
  type SpendLedgerFsHooks,
  type UnconfirmedSpendLedgerTarget,
} from './storage.ts';
import { quarantineRecordAtomically, scanActiveLedgerDir } from './store-ops.ts';

const inFlightReplayByPath = new Map<string, Promise<ReplayUnconfirmedSpendResult>>();

/**
 * Replays pending durable unconfirmed-spend ledger files against Kernel using
 * `spendReconciliationOnly: true` (idempotent `provider_spend_accounting` deduplication +
 * `reservationId` settlement).
 * - Confirmed records are individually unlinked + dir-fsynced (never touching concurrent files).
 * - `ACTOR_NOT_FOUND` records are atomically quarantined to `<ledgerDir>/quarantine/` (NEVER deleted).
 */
export function replayUnconfirmedSpendLedger(
  client: Pick<BoundaryClient, 'commitBoundary' | 'isConnected'>,
  target: string | UnconfirmedSpendLedgerTarget,
  opts?: { emit?: (event: Record<string, unknown>) => void; fsHooks?: SpendLedgerFsHooks },
): Promise<ReplayUnconfirmedSpendResult> {
  const location = resolveUnconfirmedSpendLedgerLocation(target);
  const { ledgerDir } = location;
  const existing = inFlightReplayByPath.get(ledgerDir);
  if (existing) return existing;

  const ops = resolveFsOps(opts?.fsHooks);

  const safeEmit = (ev: Record<string, unknown>): void => {
    try {
      opts?.emit?.(ev);
    } catch {
      // Isolate observer emit failures from financial reconciliation state.
    }
  };

  const task = (async (): Promise<ReplayUnconfirmedSpendResult> => {
    const active = scanActiveLedgerDir(ledgerDir, ops);
    if (active.readError) {
      safeEmit({
        event: 'runner.unconfirmed_spend_ledger_read_error',
        ledgerDir,
        error: active.readError,
      });
      return {
        filePath: ledgerDir,
        ledgerDir,
        totalRead: 0,
        settled: 0,
        quarantined: 0,
        remaining: 0,
        corruptPreserved: 0,
        errors: [`readdir:${ledgerDir}:${active.readError}`],
      };
    }
    if (active.corruptFiles.length > 0) {
      safeEmit({
        event: 'runner.unconfirmed_spend_ledger_corrupt_files',
        ledgerDir,
        count: active.corruptFiles.length,
        files: active.corruptFiles.map((c) => ({ fileName: c.fileName, reason: c.reason })),
      });
    }
    if (active.records.length === 0) {
      return {
        filePath: ledgerDir,
        ledgerDir,
        totalRead: 0,
        settled: 0,
        quarantined: 0,
        remaining: 0,
        corruptPreserved: active.corruptFiles.length,
        errors: [],
      };
    }
    if (!client.isConnected()) {
      return {
        filePath: ledgerDir,
        ledgerDir,
        totalRead: active.records.length,
        settled: 0,
        quarantined: 0,
        remaining: active.records.length,
        corruptPreserved: active.corruptFiles.length,
        errors: ['client_not_connected'],
      };
    }

    let settled = 0;
    let quarantined = 0;
    const errors: string[] = [];

    for (const record of active.records) {
      if (!client.isConnected()) {
        errors.push('client_disconnected_mid_replay');
        break;
      }
      const { entry } = record;
      // A reset/restore rotates kernel_meta.db_epoch while retaining the shared
      // sidecar directory.  Never send a record from the discarded generation to
      // the new database.  Re-read immediately before each RPC so a reset queued
      // between two records cannot make the next record cross generations.
      const currentEpochInfo = resolveUnconfirmedSpendLedgerDbEpochInfo(target);
      const currentDbEpoch = currentEpochInfo.epoch;
      const legacyEpochReset =
        !entry.dbEpoch &&
        currentEpochInfo.updatedAt !== undefined &&
        typeof entry.recordedAt === 'number' &&
        Number.isFinite(entry.recordedAt) &&
        entry.recordedAt < currentEpochInfo.updatedAt;
      if ((currentDbEpoch && entry.dbEpoch && entry.dbEpoch !== currentDbEpoch) || legacyEpochReset) {
        try {
          unlinkSettledFileStrict(ledgerDir, record.filePath, ops);
          safeEmit({
            event: 'runner.unconfirmed_spend_stale_epoch_dropped',
            actorId: entry.actorId,
            turnId: entry.turnId,
            totalCostCents: entry.totalCostCents,
            recordDbEpoch: entry.dbEpoch ?? null,
            currentDbEpoch: currentDbEpoch ?? null,
            ...(legacyEpochReset ? { legacyEpochReset: true } : {}),
          });
        } catch (fsErr) {
          errors.push(`stale_epoch_unlink:${record.fileName}:${errorMessage(fsErr)}`);
        }
        continue;
      }
      const hasValidExecId =
        typeof entry.turnId === 'string' &&
        entry.turnId.trim().length > 0 &&
        typeof entry.leaseEpoch === 'number' &&
        Number.isInteger(entry.leaseEpoch) &&
        entry.leaseEpoch > 0;
      // Revisit older API reconciliations that may have an integer debit but
      // no dated usage. The kernel still deduplicates the original call IDs.
      const legacyApi = entry.source === 'api' && entry.spendItems.some(item => !item.apiUsage);
      const idempotencyKey = buildReplayIdempotencyKey(entry) + (legacyApi ? ':api-history' : '');
      const entryWatermarks = collectEntrySessionWatermarks(entry);
      const watermarkMessages =
        entryWatermarks.length > 0
          ? buildUsageWatermarkMessages({
              sessionId: entry.sessionId || 'replay',
              turnId: entry.turnId,
              leaseEpoch: entry.leaseEpoch,
              watermarks: entryWatermarks,
            })
          : undefined;
      const baseSpendCommitPayload: BoundaryRequest = {
        actorId: entry.actorId,
        ...(hasValidExecId ? { turnId: entry.turnId, leaseEpoch: entry.leaseEpoch } : {}),
        idempotencyKey,
        spendReconciliationOnly: true,
        ...(entry.reservationId ? { reservationId: entry.reservationId } : {}),
        ...(entry.source === 'api' ? { apiRecordedAt: entry.recordedAt ?? 0 } : {}),
        actualCostCents: entry.totalCostCents,
        spendItems: [...entry.spendItems],
      };

      let rpcError: unknown = null;
      let rpcSucceeded = false;
      try {
        await commitSpendReconciliationWithLkgFallback({
          client,
          payload: baseSpendCommitPayload,
          watermarkMessages,
        });
        rpcSucceeded = true;
      } catch (err) {
        rpcError = err;
      }

      if (rpcSucceeded) {
        let unlinked = false;
        try {
          unlinkSettledFileStrict(ledgerDir, record.filePath, ops);
          unlinked = true;
        } catch (fsErr) {
          const msg = errorMessage(fsErr);
          errors.push(`unlink_sync:${record.fileName}:${msg}`);
        }
        if (unlinked) {
          settled += 1;
          safeEmit({
            event: 'runner.unconfirmed_spend_replayed',
            actorId: entry.actorId,
            turnId: entry.turnId,
            reservationId: entry.reservationId ?? null,
            totalCostCents: entry.totalCostCents,
            accountingIds: entry.spendItems.map((s) => s.accountingId),
          });
        }
        continue;
      }

      // The epoch can rotate after the runner's pre-RPC probe. Kernel checks
      // the same marker inside its serialized commit transaction, so treat a
      // raced mismatch like the pre-RPC stale record and retire the sidecar
      // without sending the old charge into the new workspace.
      if (rpcError instanceof ProtocolError && rpcError.code === 'DB_EPOCH_MISMATCH') {
        // The Kernel's serialized transaction is authoritative. In particular,
        // `target` may be a ledger directory and therefore cannot be probed back
        // to a SQLite path. Re-probing that target used to return `undefined`,
        // leaving the file in place and causing every replay to repeat forever.
        const verdict =
          rpcError.data && typeof rpcError.data === 'object' && !Array.isArray(rpcError.data)
            ? rpcError.data as { expectedDbEpoch?: unknown; currentDbEpoch?: unknown }
            : undefined;
        const expectedDbEpoch = normLedgerEpoch(verdict?.expectedDbEpoch);
        const verdictCurrentDbEpoch = normLedgerEpoch(verdict?.currentDbEpoch);
        try {
          unlinkSettledFileStrict(ledgerDir, record.filePath, ops);
          safeEmit({
            event: 'runner.unconfirmed_spend_stale_epoch_dropped',
            actorId: entry.actorId,
            turnId: entry.turnId,
            totalCostCents: entry.totalCostCents,
            recordDbEpoch: entry.dbEpoch ?? expectedDbEpoch ?? null,
            currentDbEpoch: verdictCurrentDbEpoch ?? currentDbEpoch ?? null,
            source: 'kernel_verdict',
          });
        } catch (fsErr) {
          errors.push(`stale_epoch_unlink:${record.fileName}:${errorMessage(fsErr)}`);
        }
        continue;
      }

      if (
        rpcError instanceof ProtocolError &&
        (rpcError.code === 'ACTOR_NOT_FOUND' || rpcError.code === 'ACCOUNTING_ID_CONFLICT')
      ) {
        // NEVER delete an unreconcilable or conflicting
        // financial record; atomically quarantine it with full spend metadata + reason for
        // administrative reconciliation (durably syncing quarantine dir ancestry before unlink).
        const quarantineReason = rpcError.code;
        let quarantinePath: string | null = null;
        try {
          quarantinePath = quarantineRecordAtomically(location, record, quarantineReason, ops);
          quarantined += 1;
        } catch (qErr) {
          const msg = errorMessage(qErr);
          errors.push(`quarantine:${entry.actorId}:${entry.turnId}:${msg}`);
        }
        if (quarantinePath !== null) {
          safeEmit({
            event: 'runner.unconfirmed_spend_quarantined',
            actorId: entry.actorId,
            turnId: entry.turnId,
            reservationId: entry.reservationId ?? null,
            totalCostCents: entry.totalCostCents,
            reason: quarantineReason,
            quarantinePath,
          });
        }
        continue;
      }
      const msg = errorMessage(rpcError);
      errors.push(`${entry.actorId}:${entry.turnId}:${msg}`);
      if (rpcError instanceof ProtocolError && rpcError.code === 'CLOSED') {
        break;
      }
    }

    const after = scanActiveLedgerDir(ledgerDir, ops);
    if (after.readError) {
      errors.push(`readdir:${ledgerDir}:${after.readError}`);
    }
    const remaining = after.readError
      ? Math.max(0, active.records.length - settled - quarantined)
      : after.records.length;
    const corruptPreserved = after.readError ? active.corruptFiles.length : after.corruptFiles.length;
    return {
      filePath: ledgerDir,
      ledgerDir,
      totalRead: active.records.length,
      settled,
      quarantined,
      remaining,
      corruptPreserved,
      errors,
    };
  })();

  inFlightReplayByPath.set(ledgerDir, task);
  return task.finally(() => {
    if (inFlightReplayByPath.get(ledgerDir) === task) {
      inFlightReplayByPath.delete(ledgerDir);
    }
  });
}
