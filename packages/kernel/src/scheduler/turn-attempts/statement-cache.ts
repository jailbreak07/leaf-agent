// Per-DatabaseSync prepared statement cache for TurnAttempt operations with
// automatic re-preparation if the underlying SQLite statement was finalized.

import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite';

export interface CachedStatementHandle {
  get(...params: SQLInputValue[]): Record<string, SQLOutputValue> | undefined;
  all(...params: SQLInputValue[]): Record<string, SQLOutputValue>[];
  run(...params: SQLInputValue[]): ReturnType<StatementSync['run']>;
}

export interface TurnAttemptsStmtCache {
  recordInboxTake?: CachedStatementHandle;
  restoreInterruptedTakes?: CachedStatementHandle;
  findPriorAttempts?: CachedStatementHandle;
  findPriorAttemptsExcluding?: CachedStatementHandle;
  remoteReceiptLatest?: CachedStatementHandle;
  remoteReceiptInbox?: CachedStatementHandle;
  findRecoverableActor?: CachedStatementHandle;
  findRecoverableLatest?: CachedStatementHandle;
  findRecoverableInbox?: CachedStatementHandle;
  claimExistingAttempt?: CachedStatementHandle;
  claimExistingChildren?: CachedStatementHandle;
  claimExistingRoutes?: CachedStatementHandle;
  claimPriorRunning?: CachedStatementHandle;
  claimInterruptTa?: CachedStatementHandle;
  claimInterruptTai?: CachedStatementHandle;
  claimSuperTa?: CachedStatementHandle;
  claimSuperTai?: CachedStatementHandle;
  claimSelectDueInbox?: CachedStatementHandle;
  claimSelectExplicitInbox?: CachedStatementHandle;
  claimInsertAttempt?: CachedStatementHandle;
  claimInsertInbox?: CachedStatementHandle;
  getRunningAttempt?: CachedStatementHandle;
  getRunningChildren?: CachedStatementHandle;
  assertRunningAttempt?: CachedStatementHandle;
  progressSelectAttempt?: CachedStatementHandle;
  progressSettleAttempt?: CachedStatementHandle;
  progressSettlePerSeq?: CachedStatementHandle;
  progressMarkDrainedTerminal?: CachedStatementHandle;
  progressSettleRemaining?: CachedStatementHandle;
  progressUpdateNonTerminal?: CachedStatementHandle;
  progressMarkDrainedNonTerminal?: CachedStatementHandle;
  releaseSelectByIdentity?: CachedStatementHandle;
  releaseSelectAllRunning?: CachedStatementHandle;
  releaseUpdateTa?: CachedStatementHandle;
  releaseUpdateTai?: CachedStatementHandle;
  receiptSyncRows?: CachedStatementHandle;
  receiptSyncInsert?: CachedStatementHandle;
}

const stmtCacheByDb = new WeakMap<DatabaseSync, TurnAttemptsStmtCache>();

function isFinalizedStatementError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const message = typeof (err as { message?: unknown }).message === 'string'
    ? (err as { message: string }).message
    : '';
  return code === 'ERR_INVALID_STATE' && /finalized|not open/i.test(message);
}

function getStmtCache(raw: DatabaseSync): TurnAttemptsStmtCache {
  let cache = stmtCacheByDb.get(raw);
  if (!cache) {
    cache = {};
    stmtCacheByDb.set(raw, cache);
  }
  return cache;
}

export function cachedStmt(
  raw: DatabaseSync,
  key: keyof TurnAttemptsStmtCache,
  sql: string,
): CachedStatementHandle {
  const cache = getStmtCache(raw);
  let handle = cache[key];
  if (!handle) {
    let stmt = raw.prepare(sql);
    const reprepare = (): StatementSync => {
      stmtCacheByDb.delete(raw);
      stmt = raw.prepare(sql);
      getStmtCache(raw)[key] = handle!;
      return stmt;
    };
    handle = {
      get(...params: SQLInputValue[]) {
        try {
          return stmt.get(...params) as Record<string, SQLOutputValue> | undefined;
        } catch (err) {
          if (isFinalizedStatementError(err) && raw.isOpen) {
            return reprepare().get(...params) as Record<string, SQLOutputValue> | undefined;
          }
          throw err;
        }
      },
      all(...params: SQLInputValue[]) {
        try {
          return stmt.all(...params) as Record<string, SQLOutputValue>[];
        } catch (err) {
          if (isFinalizedStatementError(err) && raw.isOpen) {
            return reprepare().all(...params) as Record<string, SQLOutputValue>[];
          }
          throw err;
        }
      },
      run(...params: SQLInputValue[]) {
        try {
          return stmt.run(...params);
        } catch (err) {
          if (isFinalizedStatementError(err) && raw.isOpen) {
            return reprepare().run(...params);
          }
          throw err;
        }
      },
    };
    cache[key] = handle;
  }
  return handle;
}
