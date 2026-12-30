import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  clearPendingFlushTimer,
  readSidecarBestEffort,
  scheduleControlledSidecarSweep,
  scheduleDiskFlush,
} from './sidecar-io.ts';
import {
  activeAutoSweepDirs,
  getMonotonicGeneration,
  incrementResetEpoch,
  isDiskSidecarDisabled,
  isEntryExpired,
  isRetiredTurnId,
  lastAutoSweepByDir,
  liveTelemetryByScope,
  makeScopeKey,
  nextMonotonicGeneration,
  normStr,
  normalizeLiveTelemetryDbPath,
  pendingDiskOps,
  posInt,
  readDbEpochResult,
  resolveLiveTelemetrySidecarDir,
  retireTurnId,
  retiredTurnIdsByScope,
  scopeGenerations,
  setMemoryEntry,
  setScopeGeneration,
  type DbEpochReadResult,
  type LiveActorContextTelemetry,
  type RecordLiveActorContextTelemetryInput,
} from './state.ts';

/** Returns true if an in-process live telemetry record exists for `(actorId, dbPath)`. */
export function hasLiveActorContextTelemetryInMemory(
  actorId: string,
  dbPath?: string | null,
): boolean {
  const cleanActorId = normStr(actorId);
  if (!cleanActorId) return false;
  const normalizedDbPath = normalizeLiveTelemetryDbPath(dbPath);
  return liveTelemetryByScope.has(makeScopeKey(cleanActorId, normalizedDbPath));
}

/**
 * Lightweight freshness token for Gateway response caching: changes whenever in-process
 * live telemetry mutates or the on-disk `live-context-telemetry/` directory updates.
 */
export function getLiveActorContextTelemetryFreshnessToken(
  dbPath?: string | null,
  env?: NodeJS.ProcessEnv,
): string {
  const gen = getMonotonicGeneration();
  if (isDiskSidecarDisabled(env)) return `g${gen}:disabled`;
  const sidecarDir = resolveLiveTelemetrySidecarDir(dbPath);
  if (!sidecarDir) return `g${gen}:mem`;
  try {
    const st = fs.statSync(sidecarDir, { bigint: true });
    return `g${gen}:${st.mtimeNs.toString()}:${st.ctimeNs.toString()}`;
  } catch {
    return `g${gen}:none`;
  }
}

/**
 * Records the latest live context token usage observed mid-turn for an actor.
 * Updates the bounded in-process map immediately and coalesces cross-process sidecar
 * disk flushes asynchronously every 250ms (`fs.promises.writeFile` + `rename`).
 */
export function recordLiveActorContextTelemetry(
  input: RecordLiveActorContextTelemetryInput,
): LiveActorContextTelemetry | null {
  const actorId = normStr(input.actorId);
  const contextTokens = posInt(input.contextTokens);
  if (!actorId || contextTokens === undefined) return null;
  const dbPath = normalizeLiveTelemetryDbPath(input.dbPath);
  const key = makeScopeKey(actorId, dbPath);
  const prev = liveTelemetryByScope.get(key);
  const compactBoundary = normStr(input.compactBoundary) ?? 'genesis';
  const turnId = normStr(input.turnId);
  if (isRetiredTurnId(key, turnId)) return null;

  const explicitDbEpoch = normStr(input.dbEpoch);
  let dbEpoch = explicitDbEpoch;
  if (!dbEpoch && turnId && prev?.turnId === turnId && !prev.settled) {
    dbEpoch = prev.dbEpoch;
  }
  if (dbPath) {
    const epochRead = readDbEpochResult(dbPath);
    // A writer-supplied epoch is still checked against the current workspace
    // when possible. This rejects a first late callback from a pre-reset turn,
    // while the retired-turn guard handles callbacks after in-memory eviction.
    if (!epochRead.available) return null;
    if (epochRead.epoch && dbEpoch && epochRead.epoch !== dbEpoch) {
      retireTurnId(key, turnId);
      if (prev?.turnId === turnId) liveTelemetryByScope.delete(key);
      return null;
    }
    // A tagged sample cannot be trusted in a database that has no readable
    // current epoch. Fail closed instead of treating it as an unscoped sample.
    if (!epochRead.epoch && dbEpoch) {
      retireTurnId(key, turnId);
      return null;
    }
    if (!dbEpoch) dbEpoch = epochRead.epoch;
  }
  const contextWindowTokens =
    posInt(input.contextWindowTokens) ??
    (prev &&
    prev.dbEpoch === dbEpoch &&
    prev.compactBoundary === compactBoundary &&
    (!turnId || !prev.turnId || prev.turnId === turnId)
      ? prev.contextWindowTokens
      : undefined);
  const settled = input.settled === true;
  const updatedAt = posInt(input.nowMs) ?? Date.now();
  const next: LiveActorContextTelemetry = {
    actorId,
    dbPath,
    ...(dbEpoch ? { dbEpoch } : {}),
    contextTokens,
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    compactBoundary,
    ...(turnId !== undefined ? { turnId } : {}),
    updatedAt,
    settled,
  };
  const unchangedPayload = Boolean(
    prev &&
      prev.dbEpoch === next.dbEpoch &&
      prev.contextTokens === next.contextTokens &&
      prev.contextWindowTokens === next.contextWindowTokens &&
      prev.compactBoundary === next.compactBoundary &&
      prev.turnId === next.turnId &&
      prev.settled === next.settled,
  );
  setMemoryEntry(key, next);
  const gen = nextMonotonicGeneration();
  // Repeated samples must not invalidate the generation of a queued write.
  if (unchangedPayload) return next;
  setScopeGeneration(key, {
    generation: gen,
    ...(turnId !== undefined ? { turnId } : {}),
    cleared: false,
  });
  if (dbPath && !isDiskSidecarDisabled(input.env)) {
    pendingDiskOps.set(key, { kind: 'write', entry: next, generation: gen, env: input.env });
    scheduleDiskFlush();
  }
  return next;
}

/**
 * Reads the freshest live context telemetry for an actor, consulting both in-process
 * state and (when `dbPath` is on disk) the cross-process sidecar.
 * Triggers a rate-limited async directory sweep at most once per 5 minutes per directory.
 */
export function readLiveActorContextTelemetry(
  actorId: string,
  dbPath?: string | null,
  opts?: {
    readonly db?: DatabaseSync;
    readonly nowMs?: number;
    readonly readDisk?: boolean;
    readonly skipAutoSweep?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  },
): LiveActorContextTelemetry | null {
  const cleanActorId = normStr(actorId);
  if (!cleanActorId) return null;
  const normalizedDbPath = normalizeLiveTelemetryDbPath(dbPath);
  const key = makeScopeKey(cleanActorId, normalizedDbPath);
  const nowMs = posInt(opts?.nowMs) ?? Date.now();
  // Query once and only if there is a candidate. A compact boundary such as
  // "genesis" can be reused by a new workspace at exactly the same path.
  let epochRead: DbEpochReadResult | undefined;
  const getEpochRead = (): DbEpochReadResult => {
    if (epochRead === undefined) epochRead = readDbEpochResult(normalizedDbPath, opts?.db);
    return epochRead;
  };
  const isStale = (entry: LiveActorContextTelemetry) => {
    if (isEntryExpired(entry, nowMs)) return true;
    if (!normalizedDbPath) return false;
    const current = getEpochRead();
    if (!current.available) return true;
    // An unscoped legacy sidecar is unsafe once the workspace has an epoch.
    return current.epoch ? entry.dbEpoch !== current.epoch : Boolean(entry.dbEpoch);
  };

  const retireIfStale = (entry: LiveActorContextTelemetry | null): void => {
    if (entry?.turnId && isStale(entry)) retireTurnId(key, entry.turnId);
  };

  const pendingOp = pendingDiskOps.get(key);
  let mem = liveTelemetryByScope.get(key) ?? (pendingOp?.kind === 'write' ? pendingOp.entry : null);
  if (mem && isStale(mem)) {
    retireIfStale(mem);
    liveTelemetryByScope.delete(key);
    if (pendingOp?.kind === 'write') pendingDiskOps.delete(key);
    setScopeGeneration(key, { generation: nextMonotonicGeneration(), cleared: true });
    mem = null;
  }

  let disk: LiveActorContextTelemetry | null = null;
  if (normalizedDbPath && opts?.readDisk !== false && !isDiskSidecarDisabled(opts?.env)) {
    if (opts?.skipAutoSweep !== true) {
      scheduleControlledSidecarSweep(normalizedDbPath, nowMs, opts?.env);
    }
    if (pendingOp?.kind !== 'unlink' && !(pendingOp?.kind === 'write' && mem !== null)) {
      const candidate = readSidecarBestEffort(cleanActorId, normalizedDbPath, opts?.env);
      if (candidate) {
        if (isStale(candidate)) {
          retireIfStale(candidate);
          // A fresh local write may already be in flight. Conditional cleanup
          // of the old file must not supersede that writer's generation.
          if (getEpochRead().available) {
            pendingDiskOps.set(key, {
              kind: 'unlink',
              actorId: cleanActorId,
              dbPath: normalizedDbPath,
              staleEntry: candidate,
              generation: scopeGenerations.get(key)?.generation ?? nextMonotonicGeneration(),
              env: opts?.env,
            });
            scheduleDiskFlush();
          }
        } else {
          disk = candidate;
        }
      }
    }
  }

  if (mem && disk) {
    const picked = disk.updatedAt > mem.updatedAt ? disk : mem;
    if (picked === disk) setMemoryEntry(key, disk);
    return picked;
  }
  if (disk) {
    setMemoryEntry(key, disk);
    return disk;
  }
  return mem;
}

/**
 * Marks an active turn's live telemetry as settled (e.g. when a turn exits without
 * committing `messages_meta` because the worker was closed/interrupted). Preserves
 * `updatedAt` so newer committed rows always win while keeping a bounded grace window.
 */
export function markLiveActorContextTelemetrySettled(opts: {
  readonly actorId: string;
  readonly dbPath?: string | null;
  readonly turnId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const actorId = normStr(opts.actorId);
  if (!actorId) return;
  const dbPath = normalizeLiveTelemetryDbPath(opts.dbPath);
  const key = makeScopeKey(actorId, dbPath);
  const turnId = normStr(opts.turnId);
  const pendingOp = pendingDiskOps.get(key);
  const existing =
    liveTelemetryByScope.get(key) ??
    (pendingOp?.kind === 'unlink' ? null : readSidecarBestEffort(actorId, dbPath, opts.env));
  if (!existing) return;
  if (turnId && existing.turnId && existing.turnId !== turnId) return;
  if (existing.settled) return;
  const currentEpoch = readDbEpochResult(dbPath);
  if (!currentEpoch.available) return;
  if (existing.dbEpoch !== currentEpoch.epoch) return;
  const settledEntry: LiveActorContextTelemetry = { ...existing, settled: true };
  retireTurnId(key, settledEntry.turnId);
  setMemoryEntry(key, settledEntry);
  const gen = nextMonotonicGeneration();
  setScopeGeneration(key, {
    generation: gen,
    ...(settledEntry.turnId !== undefined ? { turnId: settledEntry.turnId } : {}),
    cleared: false,
  });
  if (dbPath && !isDiskSidecarDisabled(opts.env)) {
    pendingDiskOps.set(key, { kind: 'write', entry: settledEntry, generation: gen, env: opts.env });
    scheduleDiskFlush();
  }
}

/**
 * Clears live telemetry for an actor once `messages_meta` has durably committed or
 * after compaction invalidates the turn's context epoch. Uses monotonic in-memory
 * generations instead of synchronous `readFileSync` to guard against clobbering a newer turn.
 */
export function clearLiveActorContextTelemetry(opts: {
  readonly actorId: string;
  readonly dbPath?: string | null;
  readonly turnId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const actorId = normStr(opts.actorId);
  if (!actorId) return;
  const dbPath = normalizeLiveTelemetryDbPath(opts.dbPath);
  const key = makeScopeKey(actorId, dbPath);
  const turnId = normStr(opts.turnId);
  const existing = liveTelemetryByScope.get(key);
  const genState = scopeGenerations.get(key);
  if (existing && turnId && existing.turnId && existing.turnId !== turnId) {
    return;
  }
  if (!existing && genState && !genState.cleared && turnId && genState.turnId && genState.turnId !== turnId) {
    return;
  }
  retireTurnId(key, turnId ?? existing?.turnId);
  liveTelemetryByScope.delete(key);
  const gen = nextMonotonicGeneration();
  setScopeGeneration(key, {
    generation: gen,
    ...(turnId !== undefined ? { turnId } : {}),
    cleared: true,
  });
  if (dbPath && !isDiskSidecarDisabled(opts.env)) {
    pendingDiskOps.set(key, {
      kind: 'unlink',
      actorId,
      dbPath,
      ...(turnId !== undefined ? { turnId } : {}),
      generation: gen,
      env: opts.env,
    });
    scheduleDiskFlush();
  }
}

/** Clears the in-process live telemetry map and cancels pending async flushes (test isolation helper). */
export function resetLiveActorContextTelemetryMemoryForTests(): void {
  incrementResetEpoch();
  clearPendingFlushTimer();
  pendingDiskOps.clear();
  scopeGenerations.clear();
  retiredTurnIdsByScope.clear();
  liveTelemetryByScope.clear();
  lastAutoSweepByDir.clear();
  activeAutoSweepDirs.clear();
}
