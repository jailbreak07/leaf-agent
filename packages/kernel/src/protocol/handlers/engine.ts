import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { execHoldAffectedAndNotifyMaster } from './actors.ts';
import { makeFailedPrecondition, type KernelHandlerContext } from './handler-context.ts';
import { requirePlatformCaller, type KernelCallerIdentity } from './subtree-authz.ts';
import {
  RUNTIME_HALT_SENTINEL_PREFIX,
  RUNTIME_LOCKS_DIR_NAME,
  RUNTIME_STATE_FILE_NAME,
  parseCanonicalCliDriverName,
  resolveDataDirFromSqliteDb,
  withFileLock,
} from '../../../../platform/src/index.ts';

export function execEngineHalt(
  ctx: KernelHandlerContext,
  input: {
    engine: string;
    reason: string;
    errorCode?: string;
    trippedByActor?: string;
  },
  now: number,
  tx?: GroupCommitTx,
  caller?: KernelCallerIdentity,
) {
  requirePlatformCaller(ctx.db.raw, caller, 'engine.halt');
  const haltInput = {
    engine: input.engine,
    reason: input.reason,
    errorCode: input.errorCode,
    trippedByActor: input.trippedByActor,
    now,
    tx,
  };
  const result = ctx.scheduler.haltEngine(haltInput, tx);
  const activeSiblings = ctx.scheduler.getActiveTurnsForEngine(result.engine, input.trippedByActor);
  const siblingActorIds = activeSiblings.map((t) => t.actorId);
  const interruptedSiblings = activeSiblings.map((turn) => ({
    actorId: turn.actorId,
    turnId: turn.turnId,
    interrupted: false,
  }));
  const seq = ctx.db.appendSyncAction(
    'engine_health',
    result.engine,
    'upsert',
    {
      engine: result.engine,
      state: result.state,
      reason: result.reason,
      errorCode: result.errorCode,
      trippedAt: result.trippedAt,
      trippedByActor: result.trippedByActor,
      siblingActorIds,
    },
    now,
  );
  const emitPostCommit = () => {
    for (let i = 0; i < activeSiblings.length; i += 1) {
      const turn = activeSiblings[i]!;
      interruptedSiblings[i]!.interrupted = ctx.sendNotifyToConn(turn.ownerConnId, {
        event: 'interrupt',
        actorId: turn.actorId,
        turnId: turn.turnId,
        leaseEpoch: turn.leaseEpoch,
        reason: `engine_halted_fatal:${result.engine}:${result.reason ?? 'account_fatal'}`,
        payload: {
          actorId: turn.actorId,
          turnId: turn.turnId,
          leaseEpoch: turn.leaseEpoch,
          reason: `engine_halted_fatal:${result.engine}:${result.reason ?? 'account_fatal'}`,
          code: 'ENGINE_HALTED_FATAL',
          engine: result.engine,
        },
      });
    }
    ctx.logStream.write(
      `${JSON.stringify({
        event: 'kernel.engine.halted_fatal',
        ts: now,
        engine: result.engine,
        reason: result.reason,
        errorCode: result.errorCode,
        trippedByActor: result.trippedByActor,
        siblingActorIds,
      })}\n`,
    );
  };
  if (tx) {
    tx.onCommit(emitPostCommit);
  } else {
    emitPostCommit();
  }
  return {
    ...result,
    siblingActorIds,
    interruptedSiblings,
    seq,
  };
}

function runtimePoolForEngine(rawEngine: string): string | null {
  const normalized = rawEngine.trim().toLowerCase();
  if (!normalized || normalized.startsWith('api:')) return null;
  const match = /^(?:pool|delegate|cli):([^/]+)/.exec(normalized);
  const rawCli = match?.[1]?.trim() || (normalized.includes(':') ? '' : normalized);
  if (!rawCli) return null;
  return parseCanonicalCliDriverName(rawCli) ?? rawCli;
}

function writeRuntimeStateAtomically(statePath: string, value: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, statePath);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

const RESET_RUNTIME_FIELDS = [
  'haltedAt', 'haltReason', 'haltErrorCode',
  'authQuarantinedAt', 'authQuarantinedUntil', 'authQuarantineReason', 'authQuarantineErrorCode',
  'authQuarantineSeedMtimeMs', 'authQuarantineSeedHash', 'lastAuthAlertAt', 'authId', 'authRev',
  'authProbationAt', 'authProbationUntil', 'authProbationReason', 'authProbationStrikes',
  'authProbationId', 'authProbationRev', 'probationUntil', 'probationReason',
  'globalFailureId', 'globalFailureRev', 'cooldownByFamily', 'modelUnavailableByFamily',
] as const;

function clearRuntimeFaults(entry: Record<string, unknown>): boolean {
  if (entry.cooldownUntil == null && entry.last429At == null && !entry.consecutive429s &&
      entry.cooldownByFamily == null && entry.modelUnavailableByFamily == null &&
      !RESET_RUNTIME_FIELDS.some(key => entry[key] != null)) return false;
  for (const key of RESET_RUNTIME_FIELDS) delete entry[key];
  entry.cooldownUntil = null;
  entry.last429At = null;
  entry.consecutive429s = 0;
  return true;
}

function matchesPool(value: unknown, pool: string): boolean {
  if (typeof value !== 'string') return false;
  const name = value.trim().toLowerCase();
  return (parseCanonicalCliDriverName(name) ?? name) === pool;
}

// Wait for the Runner lock before enqueueing a SQLite mutation. The queue is
// free to serve other requests, and a timeout leaves the fatal halt intact.
// Keep the lock until the commit succeeds and the disk update is published.
export async function resetEngineWithRuntimeState<T>(
  ctx: KernelHandlerContext,
  rawEngine: string,
  commit: () => Promise<T>,
): Promise<T> {
  const pool = runtimePoolForEngine(rawEngine);
  if (!pool) return commit();
  const requestedAt = Date.now();

  const explicitState = ctx.runtimeEnv.LEAF_RUNTIME_STATE_PATH?.trim();
  const explicitData = ctx.runtimeEnv.LEAF_DATA_DIR?.trim();
  // The server's resolved dataDir is authoritative. Runtime env may contain a
  // parent-process default that differs from an explicitly isolated Kernel
  // instance (and must never redirect recovery to that ambient directory).
  const dataDir = ctx.dataDir?.trim() || explicitData || resolveDataDirFromSqliteDb(ctx.db.raw);
  const statePath = explicitState
    ? path.resolve(explicitState)
    : dataDir
      ? path.join(path.resolve(dataDir), RUNTIME_STATE_FILE_NAME)
      : null;
  if (!statePath) return commit();
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : path.dirname(statePath);
  const locksDir = path.join(resolvedDataDir, RUNTIME_LOCKS_DIR_NAME);
  const lockPath = path.join(locksDir, 'runtime-state.lock');

  return withFileLock(lockPath, async () => {
    let state: Record<string, unknown> | null = null;
    try {
      state = asRecord(JSON.parse(fs.readFileSync(statePath, 'utf8')));
      if (!state || !asRecord(state.runtimes)) throw new Error('Invalid runtime state');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw makeFailedPrecondition('Cannot read runtime state for engine reset');
      }
    }

    const matchingIds = new Set<string>();
    for (const [name, ids] of Object.entries(asRecord(state?.pools) ?? {})) {
      if (!matchesPool(name, pool) || !Array.isArray(ids)) continue;
      for (const id of ids) {
        if (typeof id === 'string' && id.trim()) matchingIds.add(id.trim());
      }
    }
    const runtimes = asRecord(state?.runtimes) ?? {};
    for (const [id, entry] of Object.entries(runtimes)) {
      if (matchesPool(asRecord(entry)?.agentType, pool)) matchingIds.add(id);
    }

    const sentinels: string[] = [];
    for (const file of fs.readdirSync(locksDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.startsWith(RUNTIME_HALT_SENTINEL_PREFIX) || !file.name.endsWith('.json')) continue;
      const filePath = path.join(locksDir, file.name);
      let id = file.name.slice(RUNTIME_HALT_SENTINEL_PREFIX.length, -'.json'.length);
      try {
        const record = asRecord(JSON.parse(fs.readFileSync(filePath, 'utf8')));
        if (typeof record?.runtimeId === 'string' && record.runtimeId.trim()) id = record.runtimeId.trim();
        if (matchesPool(record?.agentType, pool)) matchingIds.add(id);
      } catch {
        // A malformed sentinel can only be matched through its known slot ID.
      }
      if (matchingIds.has(id)) sentinels.push(filePath);
    }

    const current = ctx.scheduler.getEngineStatus(rawEngine);
    if (current.state === 'halted_fatal' && (current.trippedAt ?? 0) > requestedAt) {
      throw makeFailedPrecondition('Engine halted again while waiting for runtime state');
    }
    const result = await commit();
    if (ctx.scheduler.getEngineStatus(rawEngine).state === 'halted_fatal') {
      throw makeFailedPrecondition('Engine halted again during reset');
    }
    let changed = false;
    for (const id of matchingIds) {
      const entry = asRecord(runtimes[id]);
      if (entry && clearRuntimeFaults(entry)) changed = true;
    }
    if (state && changed) {
      const revision = state.stateRevision;
      state.stateRevision = typeof revision === 'number' && Number.isFinite(revision) && revision >= 0
        ? Math.floor(revision) + 1 : 1;
      state.updatedAt = Date.now();
      writeRuntimeStateAtomically(statePath, state);
    }
    for (const sentinel of sentinels) fs.rmSync(sentinel, { force: true });
    return result;
  }, { timeoutMs: 5_000, pollMs: 10 });
}

export function execEngineReset(
  ctx: KernelHandlerContext,
  input: { engine: string; reason?: string; slotAuthRecovered?: boolean },
  now: number,
  tx?: GroupCommitTx,
  caller?: KernelCallerIdentity,
) {
  requirePlatformCaller(ctx.db.raw, caller, 'engine.reset');
  if (input.slotAuthRecovered === true) {
    const current = ctx.scheduler.getEngineStatus(input.engine);
    if (current.state !== 'halted_fatal') return { ...current, previousState: current.state };
  }
  const result = ctx.scheduler.resetEngine(input.engine, now, tx);
  const seq = ctx.db.appendSyncAction(
    'engine_health',
    result.engine,
    'upsert',
    {
      engine: result.engine,
      state: result.state,
      previousState: result.previousState,
      ...(input.reason ? { reason: input.reason } : {}),
    },
    now,
  );
  const writeAuditLog = () => {
    ctx.scheduler.resetProviderCircuit(undefined, result.engine);
    ctx.logStream.write(
      `${JSON.stringify({
        event: 'kernel.engine.reset',
        ts: now,
        engine: result.engine,
        previousState: result.previousState,
        ...(input.reason ? { reason: input.reason } : {}),
      })}\n`,
    );
  };
  if (tx) {
    tx.onCommit(writeAuditLog);
  } else {
    writeAuditLog();
  }
  if (result.previousState === 'halted_fatal') {
    const pendingNonRoot = ctx.scheduler.findPendingNonRootActorsForEngine(result.engine);
    const recoveryGen = ctx.scheduler.getResumeGeneration();
    const effectiveTx: GroupCommitTx = tx ?? { onCommit: (fn) => fn() };
    execHoldAffectedAndNotifyMaster(
      ctx,
      {
        affectedActorIds: pendingNonRoot,
        dedupSuffix: result.engine,
        reason: input.reason ?? 'engine_reset',
        engine: result.engine,
        recoveryGen,
      },
      now,
      effectiveTx,
    );
  }
  return { ...result, seq };
}
