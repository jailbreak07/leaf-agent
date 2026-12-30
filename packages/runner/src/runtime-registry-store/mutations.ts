// Ordered dirty-op reducer and compare-and-clear guards for persisted runtime state.

import {
  maxNullable,
  sanitizeFamilyKey,
  type PersistedRuntimeStateEntry,
  type RuntimeStateMutationOp,
} from './types.ts';

/**
 * Compare-and-clear guard under the cross-process file lock:
 * - When disk records a `failureId`/`authId`, ONLY an exact identity match (or lock-ordered
 *   revision dominance) authorizes deletion — completely immune to wall-clock ties and skew (`+1/0/-1`).
 * - When disk only has a lock-ordered `failureRev`, require `expectedRev >= diskRev`.
 * - For legacy v1 entries lacking both id and rev, fall back conservatively to strict timestamp
 *   ordering (`clearedAtMs > diskTs`) and never delete if disk already moved past `expectedTs`.
 */
function isClearAuthorized(opts: {
  diskId?: string | null;
  diskRev?: number | null;
  diskTs?: number | null;
  expectedId?: string | null;
  expectedRev?: number | null;
  expectedTs?: number | null;
  clearedAtMs: number;
}): boolean {
  if (opts.diskId) {
    if (opts.expectedId) return opts.expectedId === opts.diskId;
    if (opts.expectedRev != null && opts.diskRev != null) return opts.expectedRev >= opts.diskRev;
    return false;
  }
  if (opts.diskRev != null) {
    if (opts.expectedRev != null) return opts.expectedRev >= opts.diskRev;
    return false;
  }
  if (opts.diskTs != null) {
    if (opts.expectedTs != null && opts.diskTs > opts.expectedTs) return false;
    return opts.clearedAtMs > opts.diskTs;
  }
  return opts.expectedTs == null;
}

function ensurePersistedEntry(
  runtimes: Record<string, PersistedRuntimeStateEntry>,
  runtimeId: string,
): PersistedRuntimeStateEntry {
  let entry = runtimes[runtimeId];
  if (!entry) {
    entry = {
      cooldownUntil: null,
      consecutive429s: 0,
      lastUsedAt: null,
      last429At: null,
    };
    runtimes[runtimeId] = entry;
  }
  return entry;
}

function clearProbationFields(entry: PersistedRuntimeStateEntry): void {
  delete entry.authProbationAt;
  delete entry.authProbationUntil;
  delete entry.authProbationReason;
  delete entry.authProbationStrikes;
  delete entry.authProbationId;
  delete entry.authProbationRev;
}

function cleanupAuthFieldsIfEmpty(entry: PersistedRuntimeStateEntry): void {
  const hasAuth =
    entry.authQuarantinedAt != null ||
    entry.authQuarantinedUntil != null ||
    entry.lastAuthAlertAt != null;
  if (!hasAuth) {
    delete entry.authQuarantinedAt;
    delete entry.authQuarantinedUntil;
    delete entry.authQuarantineReason;
    delete entry.authQuarantineErrorCode;
    delete entry.authQuarantineSeedMtimeMs;
    delete entry.authQuarantineSeedHash;
    delete entry.lastAuthAlertAt;
    delete entry.authId;
    delete entry.authRev;
  }
}

export function applyMutationOpsToPersistedState(opts: {
  runtimes: Record<string, PersistedRuntimeStateEntry>;
  stateRevision: number;
  ops: readonly RuntimeStateMutationOp[];
  nowMs: number;
  maxVendorRetryAfterMs: number;
  maxAuthQuarantineMs?: number;
}): { stateRevision: number; runtimes: Record<string, PersistedRuntimeStateEntry> } {
  const maxCooldownUntil = opts.nowMs + opts.maxVendorRetryAfterMs;
  const maxAuthUntil = opts.nowMs + (opts.maxAuthQuarantineMs ?? 24 * 60 * 60_000);
  const runtimes = opts.runtimes;
  let rev = opts.stateRevision;

  for (const op of opts.ops) {
    switch (op.kind) {
      case 'record_family_429': {
        const safeFam = sanitizeFamilyKey(op.family);
        if (!safeFam) break;
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        if (!entry.cooldownByFamily) entry.cooldownByFamily = {};
        const existing = entry.cooldownByFamily[safeFam];
        const clampedUntil = Math.min(op.cooldownUntil, maxCooldownUntil);
        if (existing) {
          const opExpired = clampedUntil <= opts.nowMs;
          const existingActive = existing.cooldownUntil > opts.nowMs;
          const existingLast = existing.last429AtMs ?? Number.NEGATIVE_INFINITY;
          const isStaleReplay =
            (opExpired && existingActive) ||
            (opExpired && Boolean(existing.failureId) && existing.failureId !== op.failureId) ||
            (clampedUntil <= existing.cooldownUntil && op.last429AtMs < existingLast);
          if (isStaleReplay) {
            if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
            break;
          }
        }
        const mergedUntil = existing ? Math.max(existing.cooldownUntil, clampedUntil) : clampedUntil;
        const mergedConsec = existing ? Math.max(existing.consecutive429s, op.consecutive429s) : op.consecutive429s;
        const mergedLast =
          existing?.last429AtMs != null ? Math.max(existing.last429AtMs, op.last429AtMs) : op.last429AtMs;
        rev += 1;
        entry.cooldownByFamily[safeFam] = {
          cooldownUntil: mergedUntil,
          consecutive429s: mergedConsec,
          last429AtMs: mergedLast,
          failureId: op.failureId,
          failureRev: rev,
        };
        if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'clear_family_429': {
        const safeFam = sanitizeFamilyKey(op.family);
        if (!safeFam) break;
        const entry = runtimes[op.runtimeId];
        const existing = entry?.cooldownByFamily?.[safeFam];
        if (
          entry &&
          existing &&
          isClearAuthorized({
            diskId: existing.failureId,
            diskRev: existing.failureRev,
            diskTs: existing.last429AtMs,
            expectedId: op.expectedFailureId,
            expectedRev: op.expectedFailureRev,
            expectedTs: op.expectedLast429AtMs,
            clearedAtMs: op.clearedAtMs,
          })
        ) {
          delete entry.cooldownByFamily![safeFam];
          if (Object.keys(entry.cooldownByFamily!).length === 0) {
            delete entry.cooldownByFamily;
          }
          rev += 1;
        }
        if (entry && op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'record_model_unavailable': {
        const safeFam = sanitizeFamilyKey(op.family);
        if (!safeFam) break;
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        if (!entry.modelUnavailableByFamily) entry.modelUnavailableByFamily = {};
        const existing = entry.modelUnavailableByFamily[safeFam];
        // A lease acquired before a newer incompatibility was observed can settle
        // after that newer record. Keep the newer identity as the source of truth.
        if (existing && existing.unavailableAtMs > op.unavailableAtMs) {
          if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
          break;
        }
        rev += 1;
        entry.modelUnavailableByFamily[safeFam] = {
          unavailableAtMs: op.unavailableAtMs,
          ...(op.model?.trim() ? { model: op.model.trim() } : {}),
          ...(op.errorCode?.trim() ? { errorCode: op.errorCode.trim() } : {}),
          ...(op.reason?.trim() ? { reason: op.reason.trim() } : {}),
          failureId: op.failureId,
          failureRev: rev,
        };
        if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'clear_model_unavailable': {
        const safeFam = sanitizeFamilyKey(op.family);
        if (!safeFam) break;
        const entry = runtimes[op.runtimeId];
        const existing = entry?.modelUnavailableByFamily?.[safeFam];
        if (
          entry &&
          existing &&
          isClearAuthorized({
            diskId: existing.failureId,
            diskRev: existing.failureRev,
            diskTs: existing.unavailableAtMs,
            expectedId: op.expectedFailureId,
            expectedRev: op.expectedFailureRev,
            expectedTs: op.expectedUnavailableAtMs,
            clearedAtMs: op.clearedAtMs,
          })
        ) {
          delete entry.modelUnavailableByFamily![safeFam];
          if (Object.keys(entry.modelUnavailableByFamily!).length === 0) {
            delete entry.modelUnavailableByFamily;
          }
          rev += 1;
        }
        if (entry && op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'record_global_429': {
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        const clampedUntil = Math.min(op.cooldownUntil, maxCooldownUntil);
        const hasExistingGlobal =
          entry.cooldownUntil !== null || entry.consecutive429s > 0 || Boolean(entry.globalFailureId);
        if (hasExistingGlobal) {
          const opExpired = clampedUntil <= opts.nowMs;
          const existingActive = entry.cooldownUntil !== null && entry.cooldownUntil > opts.nowMs;
          const existingLast = entry.last429At ?? Number.NEGATIVE_INFINITY;
          const isStaleReplay =
            (opExpired && existingActive) ||
            (opExpired && Boolean(entry.globalFailureId) && entry.globalFailureId !== op.failureId) ||
            (clampedUntil <= (entry.cooldownUntil ?? Number.NEGATIVE_INFINITY) && op.last429At < existingLast);
          if (isStaleReplay) {
            if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
            break;
          }
        }
        entry.cooldownUntil = maxNullable(entry.cooldownUntil, clampedUntil);
        entry.consecutive429s = Math.max(entry.consecutive429s, op.consecutive429s);
        entry.last429At = maxNullable(entry.last429At, op.last429At);
        rev += 1;
        entry.globalFailureId = op.failureId;
        entry.globalFailureRev = rev;
        if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'clear_global_429': {
        const entry = runtimes[op.runtimeId];
        if (
          entry &&
          (entry.cooldownUntil !== null || entry.consecutive429s > 0) &&
          isClearAuthorized({
            diskId: entry.globalFailureId,
            diskRev: entry.globalFailureRev,
            diskTs: entry.last429At,
            expectedId: op.expectedFailureId,
            expectedRev: op.expectedFailureRev,
            expectedTs: op.expectedLast429AtMs,
            clearedAtMs: op.clearedAtMs,
          })
        ) {
          entry.cooldownUntil = null;
          entry.consecutive429s = 0;
          delete entry.globalFailureId;
          delete entry.globalFailureRev;
          rev += 1;
        }
        if (entry && op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'record_auth_expired': {
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        const clampedAuthUntil = Math.min(op.authQuarantinedUntil, maxAuthUntil);
        const diskAuthAt = entry.authQuarantinedAt ?? null;
        const opExpired = clampedAuthUntil <= opts.nowMs;
        const existingActive = entry.authQuarantinedUntil != null && entry.authQuarantinedUntil > opts.nowMs;
        const isStaleReplay =
          (opExpired && existingActive) ||
          (opExpired && Boolean(entry.authId) && entry.authId !== op.authId);
        if (!isStaleReplay && (diskAuthAt === null || op.authQuarantinedAt >= diskAuthAt)) {
          entry.authQuarantinedAt = op.authQuarantinedAt;
          entry.authQuarantinedUntil = maxNullable(entry.authQuarantinedUntil, clampedAuthUntil);
          entry.authQuarantineReason = op.authQuarantineReason;
          entry.authQuarantineErrorCode = op.authQuarantineErrorCode;
          entry.authQuarantineSeedMtimeMs = op.authQuarantineSeedMtimeMs;
          if (op.authQuarantineSeedHash !== undefined) {
            entry.authQuarantineSeedHash = op.authQuarantineSeedHash;
          }
          rev += 1;
          entry.authId = op.authId;
          entry.authRev = rev;
          clearProbationFields(entry);
        }
        entry.lastAuthAlertAt = maxNullable(entry.lastAuthAlertAt, op.lastAuthAlertAt);
        break;
      }
      case 'clear_auth_quarantine': {
        const entry = runtimes[op.runtimeId];
        if (entry && (entry.authQuarantinedAt != null || entry.authQuarantinedUntil != null)) {
          const authorized =
            (op.force === true &&
              (entry.authId === op.expectedAuthId ||
                entry.authQuarantinedAt == null ||
                op.clearedAtMs >= entry.authQuarantinedAt)) ||
            isClearAuthorized({
              diskId: entry.authId,
              diskRev: entry.authRev,
              diskTs: entry.authQuarantinedAt,
              expectedId: op.expectedAuthId,
              expectedRev: op.expectedAuthRev,
              expectedTs: op.expectedAuthAt,
              clearedAtMs: op.clearedAtMs,
            });
          if (authorized) {
            entry.authQuarantinedAt = null;
            entry.authQuarantinedUntil = null;
            entry.authQuarantineReason = null;
            entry.authQuarantineErrorCode = null;
            entry.authQuarantineSeedMtimeMs = null;
            entry.authQuarantineSeedHash = null;
            entry.lastAuthAlertAt = null;
            delete entry.authId;
            delete entry.authRev;
            cleanupAuthFieldsIfEmpty(entry);
            clearProbationFields(entry);
            rev += 1;
          }
        }
        if (entry && op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'record_auth_probation': {
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        const clampedUntil = Math.min(op.authProbationUntil, maxCooldownUntil);
        const diskProbAt = entry.authProbationAt ?? null;
        const opExpired = clampedUntil <= opts.nowMs;
        const existingActive = entry.authProbationUntil != null && entry.authProbationUntil > opts.nowMs;
        const isStaleReplay =
          (opExpired && existingActive) ||
          (opExpired && Boolean(entry.authProbationId) && entry.authProbationId !== op.authProbationId);
        if (!isStaleReplay && (diskProbAt === null || op.authProbationAt >= diskProbAt)) {
          entry.authProbationAt = op.authProbationAt;
          // Preserve an already-active probation deadline instead of sliding it forward indefinitely.
          entry.authProbationUntil = existingActive
            ? Math.min(entry.authProbationUntil!, clampedUntil)
            : clampedUntil;
          if (op.authProbationReason !== null) {
            entry.authProbationReason = op.authProbationReason;
          } else if (entry.authProbationReason === undefined) {
            entry.authProbationReason = 'auth_probation';
          }
          entry.authProbationStrikes = Math.max(entry.authProbationStrikes ?? 0, op.authProbationStrikes);
          rev += 1;
          entry.authProbationId = op.authProbationId;
          entry.authProbationRev = rev;
        }
        break;
      }
      case 'clear_auth_probation': {
        const entry = runtimes[op.runtimeId];
        if (entry && (entry.authProbationAt != null || entry.authProbationUntil != null)) {
          const authorized =
            (op.force === true &&
              (entry.authProbationId === op.expectedProbationId ||
                entry.authProbationAt == null ||
                op.clearedAtMs >= entry.authProbationAt)) ||
            isClearAuthorized({
              diskId: entry.authProbationId,
              diskRev: entry.authProbationRev,
              diskTs: entry.authProbationAt,
              expectedId: op.expectedProbationId,
              expectedRev: op.expectedProbationRev,
              expectedTs: op.expectedProbationAt,
              clearedAtMs: op.clearedAtMs,
            });
          if (authorized) {
            clearProbationFields(entry);
            rev += 1;
          }
        }
        if (entry && op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'record_halted_fatal': {
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        entry.haltedAt = op.haltedAt;
        entry.haltReason = op.haltReason;
        entry.haltErrorCode = op.haltErrorCode;
        rev += 1;
        break;
      }
      case 'reinit_corrupt': {
        for (const id of op.profileIds) {
          ensurePersistedEntry(runtimes, id);
        }
        rev += 1;
        break;
      }
    }
  }

  return { stateRevision: rev, runtimes };
}
