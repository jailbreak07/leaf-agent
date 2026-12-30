// Layer 3c & Layer 4a worker retention GC: terminal actor active-view sweep,
// held worker cursor scan with lock-outside work_dir pre-probing, and old terminal worker reaping.

import {
  HELD_WORKER_SCAN_CURSOR_KEY,
  type TerminalActorViewsSweepResult,
  type WorkerReapResult,
} from '../retention-gc-config.ts';
import {
  cleanupDeletedWorkerMessagesInTx,
  cleanupOrphanInboxRefsInTx,
  unpinTracesInTx,
  type RetentionGcContext,
} from './context.ts';
import { probeWorkDir, type WorkDirProbeResult } from './db-usage-and-workdir.ts';

interface HeldWorkerScanCursor {
  updatedAt: number;
  id: string;
}

type HeldWorkerCandidate = {
  id: string;
  name: string;
  parent_id: string | null;
  project_id: string | null;
  model: string | null;
  work_dir: string | null;
  hold_reason: string | null;
  updated_at: number;
};

function emitClosedWorkerSyncAction(
  ctx: RetentionGcContext,
  w: {
    id: string;
    name: string;
    parent_id: string | null;
    project_id: string | null;
    model: string | null;
    work_dir: string | null;
  },
  now: number,
  extra?: Record<string, unknown>,
): void {
  ctx.db.appendSyncAction(
    'actor',
    w.id,
    'upsert',
    {
      id: w.id,
      kind: 'worker',
      name: w.name,
      parentId: w.parent_id,
      projectId: w.project_id,
      status: 'closed',
      model: w.model,
      workDir: w.work_dir,
      updatedAt: now,
      reapedBy: 'retention_gc',
      ...extra,
    },
    now,
  );
}

export function sweepTerminalActorActiveViewsInTx(
  ctx: RetentionGcContext,
  now: number,
): TerminalActorViewsSweepResult {
  const actors = ctx.stmts.stmtTerminalActorsWithActiveViews.all(ctx.opts.terminalViewSweepBatchLimit) as Array<{
    id: string;
  }>;
  let deactivated = 0;
  let actorsCleaned = 0;
  for (const actor of actors) {
    const traceRows = ctx.stmts.stmtSelectActiveTraceIdsByActor.all(actor.id) as Array<{ trace_id: string }>;
    const changed = Number(ctx.stmts.stmtDeactivateActorViewEntries.run(now, actor.id).changes ?? 0);
    if (changed > 0) {
      deactivated += changed;
      actorsCleaned += 1;
      unpinTracesInTx(ctx, traceRows);
    }
  }
  return { deactivated, actorsCleaned };
}

function resolveIncomingAgentWaitsInTx(
  ctx: RetentionGcContext,
  actorId: string,
  now: number,
  onActorClosed?: (actorId: string, now: number) => void,
): void {
  if (onActorClosed) {
    onActorClosed(actorId, now);
    return;
  }
  const waiting = ctx.stmts.stmtWaitingAgentWaitsForTarget.all(actorId) as Array<{ id: string; actor_id: string }>;
  for (const wait of waiting) {
    if (Number(ctx.stmts.stmtFireAgentWait.run(now, wait.id).changes ?? 0) > 0) {
      ctx.db.appendSyncAction(
        'wait',
        wait.id,
        'event',
        { id: wait.id, actorId: wait.actor_id, status: 'fired', trigger: 'agent_reaped_by_gc' },
        now,
      );
    }
  }
}

function readHeldScanCursor(ctx: RetentionGcContext): { cursor: HeldWorkerScanCursor | null; hasMetaRow: boolean } {
  const row = ctx.stmts.stmtGetMeta.get(HELD_WORKER_SCAN_CURSOR_KEY) as { val?: string } | undefined;
  if (!row || row.val === undefined) return { cursor: null, hasMetaRow: false };
  try {
    const parsed = JSON.parse(row.val) as { updatedAt?: unknown; id?: unknown };
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.updatedAt === 'number' &&
      Number.isFinite(parsed.updatedAt) &&
      typeof parsed.id === 'string' &&
      parsed.id.length > 0
    ) {
      return { cursor: { updatedAt: parsed.updatedAt, id: parsed.id }, hasMetaRow: true };
    }
  } catch {
    // Corrupt cursor metadata resets cleanly on next write.
  }
  return { cursor: null, hasMetaRow: true };
}

function selectHeldWorkerCandidates(ctx: RetentionGcContext, now: number): {
  heldCandidates: HeldWorkerCandidate[];
  hasMetaRow: boolean;
  heldCutoff: number;
  heldMissingWorkDirCutoff: number;
  batchLimit: number;
} {
  const heldCutoff = now - ctx.opts.heldWorkerTtlMs;
  const heldMissingWorkDirCutoff = now - ctx.opts.heldMissingWorkDirWorkerTtlMs;
  const batchLimit = ctx.opts.workerBatchLimit;
  const { cursor: persistedCursor, hasMetaRow } = readHeldScanCursor(ctx);
  let heldCandidates = persistedCursor
    ? (ctx.stmts.stmtStaleHeldWorkersAfterCursor.all(
        heldCutoff,
        heldMissingWorkDirCutoff,
        persistedCursor.updatedAt,
        persistedCursor.updatedAt,
        persistedCursor.id,
        batchLimit,
      ) as HeldWorkerCandidate[])
    : [];
  if (heldCandidates.length === 0) {
    heldCandidates = ctx.stmts.stmtStaleHeldWorkers.all(
      heldCutoff,
      heldMissingWorkDirCutoff,
      batchLimit,
    ) as HeldWorkerCandidate[];
  }
  return { heldCandidates, hasMetaRow, heldCutoff, heldMissingWorkDirCutoff, batchLimit };
}

export function prepareHeldWorkerWorkDirProbes(
  ctx: RetentionGcContext,
  now: number,
): Map<string, WorkDirProbeResult> {
  const { heldCandidates } = selectHeldWorkerCandidates(ctx, now);
  const probes = new Map<string, WorkDirProbeResult>();
  for (const w of heldCandidates) {
    const trimmedWorkDir = typeof w.work_dir === 'string' ? w.work_dir.trim() : '';
    if (trimmedWorkDir.length > 0 && !probes.has(trimmedWorkDir)) {
      probes.set(trimmedWorkDir, probeWorkDir(trimmedWorkDir));
    }
  }
  return probes;
}

export function reapIdleWorkersInTx(
  ctx: RetentionGcContext,
  now: number,
  isActorActive?: (actorId: string) => boolean,
  onActorClosed?: (actorId: string, now: number) => void,
  preprobedWorkDirs?: ReadonlyMap<string, WorkDirProbeResult>,
): WorkerReapResult {
  const closedWorkerIds: string[] = [];
  const closedHeldWorkerIds: string[] = [];
  const deletedWorkerIds: string[] = [];

  const { heldCandidates, hasMetaRow, heldCutoff, heldMissingWorkDirCutoff, batchLimit } =
    selectHeldWorkerCandidates(ctx, now);

  const nextHeldCursor: HeldWorkerScanCursor | null =
    heldCandidates.length >= batchLimit
      ? {
          updatedAt: Number(heldCandidates[heldCandidates.length - 1]!.updated_at ?? 0),
          id: heldCandidates[heldCandidates.length - 1]!.id,
        }
      : null;
  if (nextHeldCursor) {
    ctx.stmts.stmtUpsertMeta.run(HELD_WORKER_SCAN_CURSOR_KEY, JSON.stringify(nextHeldCursor), now);
  } else if (hasMetaRow) {
    ctx.stmts.stmtDeleteMeta.run(HELD_WORKER_SCAN_CURSOR_KEY);
  }

  for (const w of heldCandidates) {
    if (isActorActive?.(w.id)) continue;
    const updatedAt = Number(w.updated_at ?? 0);
    const trimmedWorkDir = typeof w.work_dir === 'string' ? w.work_dir.trim() : '';
    const workDirProbe =
      trimmedWorkDir.length > 0
        ? preprobedWorkDirs
          ? (preprobedWorkDirs.get(trimmedWorkDir) ?? null)
          : probeWorkDir(trimmedWorkDir)
        : null;
    const missingWorkDir = workDirProbe?.state === 'missing';
    const expiredByAge = updatedAt < heldCutoff;
    const expiredByMissingWorkDir = missingWorkDir && updatedAt < heldMissingWorkDirCutoff;
    if (!expiredByAge && !expiredByMissingWorkDir) continue;

    if (Number(ctx.stmts.stmtCloseHeldWorker.run(now, w.id).changes ?? 0) > 0) {
      closedWorkerIds.push(w.id);
      closedHeldWorkerIds.push(w.id);
      resolveIncomingAgentWaitsInTx(ctx, w.id, now, onActorClosed);
      ctx.stmts.stmtDrainActorPendingInbox.run(now, w.id);
      ctx.stmts.stmtCancelActorOwnedWaits.run(w.id);
      emitClosedWorkerSyncAction(ctx, w, now, {
        holdReason: null,
        previousHoldReason: w.hold_reason ?? null,
        reapReason: expiredByMissingWorkDir ? 'held_missing_work_dir' : 'held_ttl_expired',
      });
    }
  }

  const terminalCandidates = ctx.stmts.stmtOldTerminalWorkers.all(
    now - ctx.opts.terminalWorkerTtlMs,
    ctx.opts.workerBatchLimit,
  ) as Array<{ id: string }>;

  for (const w of terminalCandidates) {
    if (isActorActive?.(w.id)) continue;
    if (Number(ctx.stmts.stmtDeleteActor.run(w.id).changes ?? 0) > 0) {
      ctx.stmts.stmtUpdateActorSpendTombstoneDeletedAt.run(now, w.id);
      resolveIncomingAgentWaitsInTx(ctx, w.id, now, onActorClosed);
      const traceRows = ctx.stmts.stmtSelectActorTraceIds.all(w.id) as Array<{ trace_id: string }>;
      ctx.stmts.stmtDeleteActorViewEntries.run(w.id);
      const deletedMsgs = ctx.stmts.stmtDeleteDeadWorkerMessages.all(w.id) as Array<{
        id?: string;
        trace_id?: string | null;
      }>;
      const msgTraceRows = cleanupDeletedWorkerMessagesInTx(ctx, deletedMsgs);
      if (traceRows.length > 0 || msgTraceRows.length > 0) {
        const seenTraceIds = new Set(traceRows.map((r) => r.trace_id));
        const mergedTraceRows = [...traceRows];
        for (const tr of msgTraceRows) {
          if (!seenTraceIds.has(tr.trace_id)) {
            seenTraceIds.add(tr.trace_id);
            mergedTraceRows.push(tr);
          }
        }
        unpinTracesInTx(ctx, mergedTraceRows);
      }
      ctx.stmts.stmtDeleteActorWaits.run(w.id);
      const deletedInbox = ctx.stmtDeleteActorDrainedInboxReturning.all(w.id) as Array<{ seq?: number }>;
      if (deletedInbox.length > 0) {
        cleanupOrphanInboxRefsInTx(ctx, deletedInbox);
      }
      deletedWorkerIds.push(w.id);
      ctx.db.appendSyncAction('actor', w.id, 'delete', { id: w.id, reason: 'retention_gc' }, now);
    }
  }

  return { closedWorkerIds, closedHeldWorkerIds, deletedWorkerIds };
}
