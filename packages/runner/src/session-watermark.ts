// Cross-process persisted session watermark reader & turn-attempt ownership verifier
// for multi-runner warm-handle fencing.
//
// Multiple independent `leaf-runner` processes can compete for the same actor's turns while each
// retains a resident CLI child process (`PersistentCliSessionHandle` or execd persistent pool).
// Before reusing a warm handle, each Runner compares the handle's last-committed SQLite watermark
// against the current persisted watermark in `state.db`. Any divergence (or unreadable/unverifiable
// state) fails closed, forcing warm-handle eviction and a clean disk `--resume <sessionId>` cold
// continuation.

import type { ReadOnlyLocalStore } from './store-ro.ts';

export interface ResolvePersistedSessionWatermarkOptions {
  /**
   * Pre-turn check (`beginTurn`): consider only `turn_attempts.lease_epoch` strictly less than
   * the current turn's `leaseEpoch` so the in-flight attempt acquired by Kernel is excluded.
   */
  readonly beforeLeaseEpochExclusive?: number | null;
  /**
   * Post-commit recording (`onCommitted`): consider `turn_attempts.lease_epoch` up to and
   * including the committed turn's `leaseEpoch`.
   */
  readonly maxLeaseEpochInclusive?: number | null;
  /**
   * When `true` (persistent warm-handle / delegate RPC mode), refuse `store.messages` fallback
   * when `store.db` is absent and fail closed with `status: 'unverifiable'`.
   */
  readonly requirePersistedDb?: boolean;
}

export type PersistedSessionWatermarkStatus = 'ok' | 'empty' | 'unverifiable';

export interface PersistedSessionWatermarkResult {
  readonly status: PersistedSessionWatermarkStatus;
  /** Deterministic watermark string when status is `'ok'` or `'empty'`; `null` when `'unverifiable'`. */
  readonly watermark: string | null;
  readonly reason?: string;
}

export interface TurnAttemptOwnershipCheckResult {
  readonly owned: boolean;
  readonly reason?:
    | 'attempt_not_found'
    | 'attempt_not_running'
    | 'higher_lease_epoch_exists'
    | 'unverifiable';
  readonly attemptStatus?: string | null;
  readonly maxLeaseEpoch?: number | null;
}

export interface EmptyReleaseWatermarkAdvance {
  readonly expectedPreviousWatermark: string;
  readonly nextWatermark: string;
}

interface SqlitePreparedLike {
  get(...params: unknown[]): unknown;
}

interface SqliteDbLike {
  prepare(sql: string): SqlitePreparedLike;
}

type WatermarkStmtKey =
  | 'latestMsg'
  | 'maxEpochAll'
  | 'maxEpochBefore'
  | 'maxEpochUpTo'
  | 'attemptOwnership';

const stmtCache = new WeakMap<object, Partial<Record<WatermarkStmtKey, SqlitePreparedLike>>>();

const SQL_LATEST_MSG = `SELECT rowid, id, turn_id
 FROM messages_meta
 WHERE actor_id = ? AND (turn_id IS NOT NULL OR kind IN ('assistant', 'delegate', 'compact'))
 ORDER BY created_at DESC, rowid DESC
 LIMIT 1`;

const SQL_MAX_EPOCH_ALL = `SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch
 FROM turn_attempts
 WHERE actor_id = ?`;

const SQL_MAX_EPOCH_BEFORE = `SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch
 FROM turn_attempts
 WHERE actor_id = ? AND lease_epoch < ?`;

const SQL_MAX_EPOCH_UP_TO = `SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch
 FROM turn_attempts
 WHERE actor_id = ? AND lease_epoch <= ?`;

const SQL_ATTEMPT_OWNERSHIP = `SELECT
   (SELECT status FROM turn_attempts WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ? LIMIT 1) AS attempt_status,
   COALESCE((SELECT MAX(lease_epoch) FROM turn_attempts WHERE actor_id = ?), 0) AS max_epoch`;

/**
 * Prepares and caches a SQLite statement ONLY on success.
 * Failed `prepare()` calls are NEVER cached so transient errors or schema readiness issues
 * can recover on subsequent calls while failing closed in the meantime.
 */
function getPreparedStatement(db: SqliteDbLike, key: WatermarkStmtKey, sql: string): SqlitePreparedLike {
  let bucket = stmtCache.get(db);
  const existing = bucket?.[key];
  if (existing) return existing;
  const prepared = db.prepare(sql);
  if (!bucket) {
    bucket = {};
    stmtCache.set(db, bucket);
  }
  bucket[key] = prepared;
  return prepared;
}

/** Evicts a cached prepared statement after a runtime `.get()` error so dead/closed handles never linger. */
function evictPreparedStatement(db: SqliteDbLike, key: WatermarkStmtKey): void {
  const bucket = stmtCache.get(db);
  if (bucket && key in bucket) {
    delete bucket[key];
  }
}

function normEpoch(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

function getSqliteDb(store: { readonly db?: unknown } | null | undefined): SqliteDbLike | null {
  return store?.db && typeof (store.db as Partial<SqliteDbLike>).prepare === 'function'
    ? (store.db as SqliteDbLike)
    : null;
}

function readMessageWatermarkFromStoreFallback(
  store: Pick<ReadOnlyLocalStore, 'messages'> | null | undefined,
  actorId: string,
): string | null {
  const messagesApi = store?.messages;
  if (!messagesApi) return null;
  try {
    if (typeof messagesApi.listRecentByActor === 'function') {
      const recent = messagesApi.listRecentByActor(actorId, { limit: 16 });
      const match = recent.find(
        (m) => m.turnId != null || m.kind === 'assistant' || m.kind === 'delegate' || m.kind === 'compact',
      );
      return match ? `${match.id}:${match.turnId ?? ''}` : '0';
    }
    if (typeof messagesApi.listByActor === 'function') {
      const all = messagesApi.listByActor(actorId);
      for (let i = all.length - 1; i >= 0; i -= 1) {
        const m = all[i];
        if (m && (m.turnId != null || m.kind === 'assistant' || m.kind === 'delegate' || m.kind === 'compact')) {
          return `${m.id}:${m.turnId ?? ''}`;
        }
      }
      return '0';
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Reads the deterministic persisted SQLite watermark for `actorId` distinguishing:
 * - `'ok'`: both `turn_attempts` and `messages_meta` queries succeeded with persisted state;
 * - `'empty'`: both queries succeeded cleanly with 0 rows (`v1|e=0|m=0`);
 * - `'unverifiable'`: store/db missing or any prepare/query threw (callers MUST fail closed
 *   and refuse warm reuse).
 */
export function readPersistedSessionWatermark(
  store: (Pick<ReadOnlyLocalStore, 'messages'> & { readonly db?: unknown }) | null | undefined,
  actorId: string,
  opts?: ResolvePersistedSessionWatermarkOptions,
): PersistedSessionWatermarkResult {
  const cleanActorId = typeof actorId === 'string' ? actorId.trim() : '';
  if (!cleanActorId || !store) {
    return { status: 'unverifiable', watermark: null, reason: 'missing_store_or_actor' };
  }

  const beforeExclusive = normEpoch(opts?.beforeLeaseEpochExclusive);
  const maxInclusive = normEpoch(opts?.maxLeaseEpochInclusive);
  const db = getSqliteDb(store);

  if (db) {
    let msgPart: string;
    try {
      const stmt = getPreparedStatement(db, 'latestMsg', SQL_LATEST_MSG);
      const row = stmt.get(cleanActorId) as
        | { rowid?: number | bigint; id?: string; turn_id?: string | null }
        | undefined;
      msgPart = row && typeof row.id === 'string'
        ? `${String(row.rowid ?? 0)}:${row.id}:${row.turn_id ?? ''}`
        : '0';
    } catch {
      evictPreparedStatement(db, 'latestMsg');
      return { status: 'unverifiable', watermark: null, reason: 'messages_meta_read_failed' };
    }

    let epochNum: number;
    const epochKey: WatermarkStmtKey =
      beforeExclusive !== null
        ? 'maxEpochBefore'
        : maxInclusive !== null
          ? 'maxEpochUpTo'
          : 'maxEpochAll';
    try {
      let row: { max_epoch?: number | bigint } | undefined;
      if (beforeExclusive !== null) {
        const stmt = getPreparedStatement(db, 'maxEpochBefore', SQL_MAX_EPOCH_BEFORE);
        row = stmt.get(cleanActorId, beforeExclusive) as { max_epoch?: number | bigint } | undefined;
      } else if (maxInclusive !== null) {
        const stmt = getPreparedStatement(db, 'maxEpochUpTo', SQL_MAX_EPOCH_UP_TO);
        row = stmt.get(cleanActorId, maxInclusive) as { max_epoch?: number | bigint } | undefined;
      } else {
        const stmt = getPreparedStatement(db, 'maxEpochAll', SQL_MAX_EPOCH_ALL);
        row = stmt.get(cleanActorId) as { max_epoch?: number | bigint } | undefined;
      }
      epochNum = Number(row?.max_epoch ?? 0);
      if (!Number.isFinite(epochNum) || epochNum < 0) {
        return { status: 'unverifiable', watermark: null, reason: 'invalid_epoch_value' };
      }
      epochNum = Math.floor(epochNum);
    } catch {
      evictPreparedStatement(db, epochKey);
      return { status: 'unverifiable', watermark: null, reason: 'turn_attempts_read_failed' };
    }

    const watermark = `v1|e=${epochNum}|m=${msgPart}`;
    return {
      status: epochNum === 0 && msgPart === '0' ? 'empty' : 'ok',
      watermark,
    };
  }

  // Without a SQLite handle, persistent-mode or lease-epoch fencing cannot be verified — fail closed.
  if (beforeExclusive !== null || maxInclusive !== null || opts?.requirePersistedDb === true) {
    return { status: 'unverifiable', watermark: null, reason: 'missing_db_for_lease_epoch' };
  }

  const msgFallback = readMessageWatermarkFromStoreFallback(store, cleanActorId);
  if (msgFallback === null) {
    return { status: 'unverifiable', watermark: null, reason: 'store_messages_read_failed' };
  }
  return {
    status: msgFallback === '0' ? 'empty' : 'ok',
    watermark: `v1|e=0|m=${msgFallback}`,
  };
}

/**
 * Verifies right before dispatching a prompt that `(actorId, turnId, leaseEpoch)` is still the
 * latest active (`status = 'running'` and no higher `lease_epoch`) attempt in SQLite.
 * Prevents a paused/superseded Runner from dispatching into a warm handle or cold-resuming.
 */
export function verifyActiveTurnAttemptOwnership(
  store: { readonly db?: unknown } | null | undefined,
  actorId: string,
  turnId: string,
  leaseEpoch: number | null | undefined,
): TurnAttemptOwnershipCheckResult {
  if (leaseEpoch === undefined || leaseEpoch === null) {
    return { owned: true };
  }
  const cleanActorId = typeof actorId === 'string' ? actorId.trim() : '';
  const cleanTurnId = typeof turnId === 'string' ? turnId.trim() : '';
  const epoch = normEpoch(leaseEpoch);
  if (!cleanActorId || !cleanTurnId || epoch === null) {
    return { owned: false, reason: 'unverifiable' };
  }
  const db = getSqliteDb(store);
  if (!db) {
    return { owned: false, reason: 'unverifiable' };
  }
  try {
    const stmt = getPreparedStatement(db, 'attemptOwnership', SQL_ATTEMPT_OWNERSHIP);
    const row = stmt.get(cleanActorId, cleanTurnId, epoch, cleanActorId) as
      | { attempt_status?: string | null; max_epoch?: number | bigint }
      | undefined;
    const maxEpoch = Number(row?.max_epoch ?? 0);
    if (!Number.isFinite(maxEpoch) || maxEpoch < 0) {
      return { owned: false, reason: 'unverifiable' };
    }
    const cleanMaxEpoch = Math.floor(maxEpoch);
    const attemptStatus = typeof row?.attempt_status === 'string' ? row.attempt_status : null;
    if (attemptStatus === null) {
      return {
        owned: false,
        reason: cleanMaxEpoch > epoch ? 'higher_lease_epoch_exists' : 'attempt_not_found',
        attemptStatus: null,
        maxLeaseEpoch: cleanMaxEpoch,
      };
    }
    if (attemptStatus !== 'running') {
      return {
        owned: false,
        reason: 'attempt_not_running',
        attemptStatus,
        maxLeaseEpoch: cleanMaxEpoch,
      };
    }
    if (cleanMaxEpoch > epoch) {
      return {
        owned: false,
        reason: 'higher_lease_epoch_exists',
        attemptStatus,
        maxLeaseEpoch: cleanMaxEpoch,
      };
    }
    return {
      owned: true,
      attemptStatus: 'running',
      maxLeaseEpoch: cleanMaxEpoch,
    };
  } catch {
    evictPreparedStatement(db, 'attemptOwnership');
    return { owned: false, reason: 'unverifiable' };
  }
}

/**
 * Computes a CAS watermark advance `(expectedPreviousWatermark -> nextWatermark)` ONLY when this
 * Runner can prove that `(actorId, turnId, leaseEpoch)` was released cleanly with zero CLI touch,
 * no higher lease epoch intervened, and no new messages/compacts were persisted in the meantime.
 */
export function resolveSafeEmptyReleaseWatermarkAdvance(
  store: (Pick<ReadOnlyLocalStore, 'messages'> & { readonly db?: unknown }) | null | undefined,
  actorId: string,
  turnId: string,
  leaseEpoch: number | null | undefined,
): EmptyReleaseWatermarkAdvance | null {
  const cleanActorId = typeof actorId === 'string' ? actorId.trim() : '';
  const cleanTurnId = typeof turnId === 'string' ? turnId.trim() : '';
  const epoch = normEpoch(leaseEpoch);
  if (!cleanActorId || !cleanTurnId || epoch === null) return null;
  const db = getSqliteDb(store);
  if (!db) return null;
  try {
    const stmt = getPreparedStatement(db, 'attemptOwnership', SQL_ATTEMPT_OWNERSHIP);
    const row = stmt.get(cleanActorId, cleanTurnId, epoch, cleanActorId) as
      | { attempt_status?: string | null; max_epoch?: number | bigint }
      | undefined;
    const maxEpoch = Number(row?.max_epoch ?? 0);
    if (!Number.isFinite(maxEpoch) || Math.floor(maxEpoch) !== epoch) return null;
    if (row?.attempt_status !== 'released') return null;

    const prev = readPersistedSessionWatermark(store, cleanActorId, { beforeLeaseEpochExclusive: epoch });
    const next = readPersistedSessionWatermark(store, cleanActorId, { maxLeaseEpochInclusive: epoch });
    if (
      prev.status === 'unverifiable' ||
      next.status === 'unverifiable' ||
      !prev.watermark ||
      !next.watermark
    ) {
      return null;
    }
    const prevMsgIdx = prev.watermark.indexOf('|m=');
    const nextMsgIdx = next.watermark.indexOf('|m=');
    if (prevMsgIdx < 0 || nextMsgIdx < 0) return null;
    if (prev.watermark.slice(prevMsgIdx) !== next.watermark.slice(nextMsgIdx)) return null;
    return {
      expectedPreviousWatermark: prev.watermark,
      nextWatermark: next.watermark,
    };
  } catch {
    evictPreparedStatement(db, 'attemptOwnership');
    return null;
  }
}
