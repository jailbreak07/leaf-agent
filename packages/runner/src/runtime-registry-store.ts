// Disk persistence (with cross-process file lock + ordered dirty-op commit log)
// and immutable 403 fatal-halt sentinel I/O for RuntimeRegistry.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetrySync, withFileLock } from '../../platform/src/index.ts';
import { asObj } from './runner-primitives.ts';
import { applyMutationOpsToPersistedState } from './runtime-registry-store/mutations.ts';
import { readPersistedRuntimeStateSync } from './runtime-registry-store/parse.ts';
import {
  HALT_SENTINEL_PREFIX,
  LOCKS_DIR_NAME,
  STATE_FILE_NAME,
  STATE_LOCK_NAME,
  createRuntimeFaultId,
  getStateFileSignature,
  sanitizeFamilyKey,
  sanitizeFileSegment,
  sanitizePoolIds,
  type CommittedRuntimeStateSnapshot,
  type MutableFamilyCooldownState,
  type MutableModelUnavailableState,
  type MutableRuntimeState,
  type PersistedFamilyCooldownEntry,
  type PersistedModelUnavailableEntry,
  type PersistedRuntimeStateEntry,
  type RuntimeStateMutationOp,
} from './runtime-registry-store/types.ts';

export {
  HALT_SENTINEL_PREFIX,
  LOCKS_DIR_NAME,
  STATE_FILE_NAME,
  STATE_LOCK_NAME,
  applyMutationOpsToPersistedState,
  createRuntimeFaultId,
  getStateFileSignature,
  readPersistedRuntimeStateSync,
  sanitizeFileSegment,
  type CommittedRuntimeStateSnapshot,
  type MutableFamilyCooldownState,
  type MutableModelUnavailableState,
  type MutableRuntimeState,
  type PersistedFamilyCooldownEntry,
  type PersistedModelUnavailableEntry,
  type PersistedRuntimeStateEntry,
  type RuntimeStateMutationOp,
};

export function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  let tmpCreated = true;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    // Windows antivirus/indexer locks can transiently reject an otherwise valid
    // atomic rename. Keep the retry bounded, then fail the write cleanly.
    renameWithRetrySync(tmpPath, filePath, { maxAttempts: 4, baseDelayMs: 15 });
    tmpCreated = false;
  } finally {
    // Never leave a failed snapshot behind for a later process to mistake for
    // a committed state file. Ignore cleanup errors so the original write error
    // remains the one reported to the caller.
    if (tmpCreated) {
      try { fs.unlinkSync(tmpPath); } catch { /* best-effort cleanup */ }
    }
  }
}

export function loadPersistedRuntimeStates(opts: {
  statePath: string;
  states: ReadonlyMap<string, MutableRuntimeState>;
  nowMs: number;
  maxVendorRetryAfterMs: number;
  maxAuthQuarantineMs?: number;
  onCorrupt: (corruptBasename: string, errMsg: string) => void;
}): { readonly wasCorrupt: boolean; readonly fileSig: string | null } {
  const res = readPersistedRuntimeStateSync({
    statePath: opts.statePath,
    nowMs: opts.nowMs,
    maxVendorRetryAfterMs: opts.maxVendorRetryAfterMs,
    maxAuthQuarantineMs: opts.maxAuthQuarantineMs,
  });
  if (!res.ok) {
    if (res.reason === 'corrupt') {
      const corruptPath = `${opts.statePath}.corrupt.${opts.nowMs}`;
      try { fs.renameSync(opts.statePath, corruptPath); } catch { /* best-effort */ }
      opts.onCorrupt(path.basename(corruptPath), res.error ?? 'corrupt');
      return { wasCorrupt: true, fileSig: null };
    }
    return { wasCorrupt: false, fileSig: null };
  }

  for (const [id, entry] of Object.entries(res.runtimes)) {
    const st = opts.states.get(id);
    if (!st) continue;
    st.cooldownUntil = entry.cooldownUntil;
    st.consecutive429s = entry.consecutive429s;
    st.lastUsedAt = entry.lastUsedAt;
    st.last429At = entry.last429At;
    st.globalFailureId = entry.globalFailureId ?? null;
    st.globalFailureRev = entry.globalFailureRev ?? null;
    st.committedGlobalFailureId = entry.globalFailureId ?? null;
    st.committedGlobalFailureRev = entry.globalFailureRev ?? null;
    st.committedGlobalLast429At = entry.last429At ?? null;
    if (entry.cooldownByFamily) {
      const famMap: Record<string, MutableFamilyCooldownState> = {};
      for (const [fam, famEntry] of Object.entries(entry.cooldownByFamily)) {
        famMap[fam] = {
          cooldownUntil: famEntry.cooldownUntil > 0 ? famEntry.cooldownUntil : null,
          consecutive429s: famEntry.consecutive429s,
          last429AtMs: famEntry.last429AtMs ?? null,
          last429Gen: 0,
          failureId: famEntry.failureId ?? null,
          failureRev: famEntry.failureRev ?? null,
          committedFailureId: famEntry.failureId ?? null,
          committedFailureRev: famEntry.failureRev ?? null,
          committedLast429AtMs: famEntry.last429AtMs ?? null,
        };
      }
      st.cooldownByFamily = famMap;
    } else {
      delete st.cooldownByFamily;
    }
    if (entry.modelUnavailableByFamily) {
      const modelMap: Record<string, MutableModelUnavailableState> = {};
      for (const [fam, modelEntry] of Object.entries(entry.modelUnavailableByFamily)) {
        modelMap[fam] = {
          unavailableAtMs: modelEntry.unavailableAtMs,
          model: modelEntry.model ?? null,
          errorCode: modelEntry.errorCode ?? null,
          reason: modelEntry.reason ?? null,
          lastUnavailableGen: 0,
          failureId: modelEntry.failureId ?? null,
          failureRev: modelEntry.failureRev ?? null,
          committedFailureId: modelEntry.failureId ?? null,
          committedFailureRev: modelEntry.failureRev ?? null,
          committedUnavailableAtMs: modelEntry.unavailableAtMs,
        };
      }
      st.modelUnavailableByFamily = modelMap;
    } else {
      delete st.modelUnavailableByFamily;
    }
    st.authQuarantinedUntil = entry.authQuarantinedUntil ?? null;
    st.authQuarantinedAt = entry.authQuarantinedAt ?? null;
    st.authQuarantineReason = entry.authQuarantineReason ?? null;
    st.authQuarantineErrorCode = entry.authQuarantineErrorCode ?? null;
    st.authQuarantineSeedMtimeMs = entry.authQuarantineSeedMtimeMs ?? null;
    st.authQuarantineSeedHash = entry.authQuarantineSeedHash ?? null;
    st.lastAuthAlertAt = entry.lastAuthAlertAt ?? null;
    st.authId = entry.authId ?? null;
    st.authRev = entry.authRev ?? null;
    st.committedAuthId = entry.authId ?? null;
    st.committedAuthRev = entry.authRev ?? null;
    st.committedAuthAt = entry.authQuarantinedAt ?? null;
    st.authProbationAt = entry.authProbationAt ?? null;
    st.authProbationUntil = entry.authProbationUntil ?? null;
    st.authProbationReason = entry.authProbationReason ?? null;
    st.authProbationStrikes = entry.authProbationStrikes ?? 0;
    st.authProbationId = entry.authProbationId ?? null;
    st.authProbationRev = entry.authProbationRev ?? null;
    st.committedAuthProbationId = entry.authProbationId ?? null;
    st.committedAuthProbationRev = entry.authProbationRev ?? null;
    st.committedAuthProbationAt = entry.authProbationAt ?? null;
    st.reauthEpoch = entry.reauthEpoch ?? null;
    st.haltedAt = entry.haltedAt ?? null;
    st.haltReason = entry.haltReason ?? null;
    st.haltErrorCode = entry.haltErrorCode ?? null;
    st.committedHaltedAt = entry.haltedAt ?? null;
    st.committedHaltReason = entry.haltReason ?? null;
    st.committedHaltErrorCode = entry.haltErrorCode ?? null;
  }
  return { wasCorrupt: false, fileSig: res.fileSig };
}

function applySentinelFile(
  filePath: string,
  states: ReadonlyMap<string, MutableRuntimeState>,
  nowMs: number,
  fallbackRuntimeId?: string,
): void {
  let runtimeId = fallbackRuntimeId;
  let haltedAt = nowMs;
  let reason = 'halted_fatal_sentinel';
  let errorCode = 'ACCOUNT_FATAL_403';
  try {
    const rec = asObj(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    if (rec) {
      if (typeof rec.runtimeId === 'string' && states.has(rec.runtimeId)) runtimeId = rec.runtimeId;
      if (typeof rec.haltedAt === 'number' && Number.isFinite(rec.haltedAt)) haltedAt = rec.haltedAt;
      if (typeof rec.reason === 'string' && rec.reason.trim()) reason = rec.reason.trim();
      if (typeof rec.errorCode === 'string' && rec.errorCode.trim()) errorCode = rec.errorCode.trim();
    }
  } catch { /* fail-closed: unreadable sentinel still keeps runtime halted */ }
  if (!runtimeId) return;
  const st = states.get(runtimeId);
  if (st && st.haltedAt === null) {
    st.haltedAt = haltedAt;
    st.haltReason = reason;
    st.haltErrorCode = errorCode;
  }
}

export function syncImmutableHaltSentinels(opts: {
  locksDir: string;
  profileIds: readonly string[];
  states: ReadonlyMap<string, MutableRuntimeState>;
  nowMs: number;
  lastLocksDirMtimeMs: number;
}): number {
  let dirStat: fs.Stats;
  try { dirStat = fs.statSync(opts.locksDir); } catch { return opts.lastLocksDirMtimeMs; }

  for (const id of opts.profileIds) {
    const st = opts.states.get(id);
    if (!st) continue;
    const expected = path.join(opts.locksDir, `${HALT_SENTINEL_PREFIX}${sanitizeFileSegment(id)}.json`);
    if (fs.existsSync(expected)) {
      applySentinelFile(expected, opts.states, opts.nowMs, id);
    } else if (st.haltedAt !== null && st.committedHaltedAt == null) {
      // A sentinel written by this process or a peer is the source of truth for legacy
      // entries that predate persisted halt fields. Once that sentinel disappears, do not
      // leave the in-memory slot permanently poisoned until the Runner restarts.
      st.haltedAt = null;
      st.haltReason = null;
      st.haltErrorCode = null;
    }
  }

  if (dirStat.mtimeMs === opts.lastLocksDirMtimeMs) return opts.lastLocksDirMtimeMs;

  const idBySafe = new Map<string, string>();
  for (const id of opts.profileIds) idBySafe.set(sanitizeFileSegment(id), id);
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(opts.locksDir, { withFileTypes: true }); } catch { return dirStat.mtimeMs; }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(HALT_SENTINEL_PREFIX) || !entry.name.endsWith('.json')) continue;
    const safeSegment = entry.name.slice(HALT_SENTINEL_PREFIX.length, -'.json'.length);
    applySentinelFile(path.join(opts.locksDir, entry.name), opts.states, opts.nowMs, idBySafe.get(safeSegment));
  }
  return dirStat.mtimeMs;
}

export function mergeAndWriteRuntimeStateSync(opts: {
  statePath: string;
  ops: readonly RuntimeStateMutationOp[];
  pools?: Readonly<Record<string, readonly string[]>>;
  nowMs: number;
  maxVendorRetryAfterMs: number;
  maxAuthQuarantineMs?: number;
}): CommittedRuntimeStateSnapshot {
  const existing = readPersistedRuntimeStateSync({
    statePath: opts.statePath,
    nowMs: opts.nowMs,
    maxVendorRetryAfterMs: opts.maxVendorRetryAfterMs,
    maxAuthQuarantineMs: opts.maxAuthQuarantineMs,
  });
  let baseRuntimes: Record<string, PersistedRuntimeStateEntry>;
  let basePools: Record<string, string[]> | undefined;
  let baseRevision: number;
  if (existing.ok) {
    baseRuntimes = existing.runtimes;
    basePools = existing.pools !== undefined ? { ...existing.pools } : undefined;
    baseRevision = existing.stateRevision;
  } else if (existing.reason === 'missing') {
    baseRuntimes = {};
    basePools = undefined;
    baseRevision = 0;
  } else if (
    existing.reason === 'corrupt' &&
    opts.ops.some((op) => op.kind === 'reinit_corrupt')
  ) {
    baseRuntimes = {};
    basePools = undefined;
    baseRevision = 0;
  } else {
    if (existing.cause instanceof Error) {
      throw existing.cause;
    }
    const err = new Error(
      `Failed to read persisted runtime state (${existing.reason}): ${existing.error ?? 'unreadable state file'}`,
    ) as NodeJS.ErrnoException;
    if (existing.code) err.code = existing.code;
    throw err;
  }

  const next = applyMutationOpsToPersistedState({
    runtimes: baseRuntimes,
    stateRevision: baseRevision,
    ops: opts.ops,
    nowMs: opts.nowMs,
    maxVendorRetryAfterMs: opts.maxVendorRetryAfterMs,
    maxAuthQuarantineMs: opts.maxAuthQuarantineMs,
  });

  if (opts.pools !== undefined) {
    if (!basePools) basePools = {};
    for (const [rawPool, rawIds] of Object.entries(opts.pools)) {
      const poolKey = sanitizeFamilyKey(rawPool);
      const ids = poolKey ? sanitizePoolIds(rawIds) : null;
      if (!poolKey || !ids) continue;
      if (ids.length > 0) basePools[poolKey] = ids;
      else delete basePools[poolKey];
    }
  }

  writeFileAtomic(
    opts.statePath,
    `${JSON.stringify({ version: 1, stateRevision: next.stateRevision, updatedAt: opts.nowMs, ...(basePools !== undefined ? { pools: basePools } : {}), runtimes: next.runtimes }, null, 2)}\n`,
  );
  return {
    stateRevision: next.stateRevision,
    runtimes: next.runtimes,
    fileSig: getStateFileSignature(opts.statePath),
  };
}

export function persistRuntimeStateWithLock(opts: {
  dataDir: string;
  lockPath: string;
  statePath: string;
  ops: readonly RuntimeStateMutationOp[];
  pools?: Readonly<Record<string, readonly string[]>>;
  now: () => number;
  maxVendorRetryAfterMs: number;
  maxAuthQuarantineMs?: number;
}): Promise<CommittedRuntimeStateSnapshot | null> {
  if (!fs.existsSync(opts.dataDir)) return Promise.resolve(null);
  return withFileLock(
    opts.lockPath,
    () => {
      if (!fs.existsSync(opts.dataDir)) return null;
      return mergeAndWriteRuntimeStateSync({
        statePath: opts.statePath,
        ops: opts.ops,
        pools: opts.pools,
        nowMs: opts.now(),
        maxVendorRetryAfterMs: opts.maxVendorRetryAfterMs,
        maxAuthQuarantineMs: opts.maxAuthQuarantineMs,
      });
    },
    { timeoutMs: 5_000, pollMs: 10 },
  );
}
