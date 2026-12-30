import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql } from '../../../../store/src/index.ts';
import { upsertKernelMeta } from '../../store/schema.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import type { KernelDb } from '../../store/db.ts';
import type { KernelHandlerContext } from './handler-context.ts';

/**
 * Runtime execution holds are persisted in the Kernel database so every
 * Gateway/Runner process observes the same decision. The in-memory scheduler
 * remains a fast path, but it is never the authority for this gate.
 */
export const EXECUTION_GATE_META_KEY = 'runtime.execution_gate';

export interface ExecutionGateState {
  readonly panicEngaged: boolean;
  readonly updateDraining: boolean;
  /** A desktop node pause is independent from software update draining. */
  readonly nodePaused: boolean;
  readonly reason: string | null;
  readonly updatedAt: number | null;
}

/** Internal marker used only by the turn-acquire fast path. It is non-enumerable
 * so `execution.gate.get` keeps the stable public response shape. */
const UPDATE_DRAIN_HANDOFF_PENDING = Symbol('update_drain_handoff_pending');
type InternalExecutionGateState = ExecutionGateState & { [UPDATE_DRAIN_HANDOFF_PENDING]?: boolean };

export interface ExecutionGateMutation {
  readonly draining: boolean;
  readonly reason?: string;
}

export interface ExecutionGateResult extends ExecutionGateState {
  readonly activeTurnCount: number;
  readonly activeTurnActors: string[];
}

const EMPTY_GATE: ExecutionGateState = {
  panicEngaged: false,
  updateDraining: false,
  nodePaused: false,
  reason: null,
  updatedAt: null,
};

function readMetaValue(db: KernelDb): string | null {
  try {
    const row = db.raw
      .prepare('SELECT val FROM kernel_meta WHERE key = ? LIMIT 1')
      .get(EXECUTION_GATE_META_KEY) as { val?: unknown } | undefined;
    return typeof row?.val === 'string' ? row.val : null;
  } catch {
    // Legacy/minimal databases may not have kernel_meta yet. Such a database
    // has no persisted hold and must retain the previous scheduler behavior.
    return null;
  }
}

function hasPendingUpdateDrainHandoff(db: KernelDb, now: number, actorId?: string, soonWakeupMs = DEFAULT_SOON_WAKEUP_MS): boolean {
  try {
    const actorClause = actorId === undefined ? '' : 'AND i.target_actor_id = ?';
    const params = actorId === undefined ? [now, now - soonWakeupMs] : [actorId, now, now - soonWakeupMs];
    const row = db.raw.prepare(
      `SELECT 1 AS ok
       FROM inbox i
       INNER JOIN actors a ON a.id = i.target_actor_id
       WHERE i.drained_at IS NULL
         ${actorClause}
         AND ${inboxDueSql('i')}
         AND i.read_urgency != 'next'
         AND ${soonInboxReadySql('i')}
         AND i.sender_id != 'user'
         AND lower(trim(i.kind)) NOT IN ('timer', 'autopilot_once', 'idle_sweep', 'discovery_hint')
         AND (
           (
             lower(trim(a.kind)) = 'worker'
             AND i.sender_id != 'user'
             AND lower(trim(i.kind)) NOT IN ('timer', 'autopilot_once', 'idle_sweep', 'discovery_hint')
           )
           OR (
             lower(trim(a.kind)) = 'root'
             AND (
               EXISTS (
                 SELECT 1 FROM actors s
                 WHERE s.id = i.sender_id
                   AND s.id != a.id
                   AND lower(trim(s.kind)) = 'worker'
               )
               OR lower(trim(i.kind)) LIKE 'bg_task.%'
               OR lower(trim(i.kind)) LIKE 'wait.%'
               OR lower(trim(i.kind)) IN ('worker_exit', 'worker_done')
             )
           )
         )
       LIMIT 1`,
    ).get(...params) as { ok?: number } | undefined;
    return row?.ok === 1;
  } catch {
    return false;
  }
}

export function readExecutionGate(
  db: KernelDb,
  opts: { allowUpdateDrainHandoffs?: boolean; actorId?: string; soonWakeupMs?: number } = {},
): ExecutionGateState {
  const raw = readMetaValue(db);
  if (!raw) return EMPTY_GATE;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const parsedReason = typeof parsed.reason === 'string' && parsed.reason.trim()
      ? parsed.reason.trim()
      : null;
    // Before nodePaused was persisted, node_paused was written into the
    // updateDraining field. Read that shape as the independent node latch so
    // an upgrade does not leave a paused desktop stuck behind an update drain.
    const legacyNodePaused = parsed.nodePaused !== true &&
      parsed.updateDraining === true && parsedReason?.toLowerCase() === 'node_paused';
    const state: InternalExecutionGateState = {
      panicEngaged: parsed.panicEngaged === true,
      updateDraining: parsed.updateDraining === true && !legacyNodePaused,
      nodePaused: parsed.nodePaused === true || legacyNodePaused,
      reason: parsedReason,
      updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
        ? Math.floor(parsed.updatedAt)
        : null,
    };
    if (
      opts.allowUpdateDrainHandoffs !== false &&
      typeof opts.actorId === 'string' &&
      opts.actorId.trim().length > 0 &&
      state.updateDraining &&
      !state.panicEngaged &&
      !state.nodePaused &&
      hasPendingUpdateDrainHandoff(
        db,
        Date.now(),
        opts.actorId.trim(),
        opts.soonWakeupMs,
      )
    ) {
      Object.defineProperty(state, UPDATE_DRAIN_HANDOFF_PENDING, { value: true, enumerable: false });
    }
    return state;
  } catch {
    return EMPTY_GATE;
  }
}

/**
 * A software-update drain belongs to the process performing the update. A new
 * Kernel lifecycle must never inherit that process-local latch after a crash.
 * Preserve independent panic and desktop-pause holds while clearing only the
 * stale update drain persisted by the previous lifecycle.
 */
export function clearStaleUpdateDrainOnStartup(db: KernelDb, now: number = Date.now()): void {
  const state = readExecutionGate(db, { allowUpdateDrainHandoffs: false });
  if (!state.updateDraining) return;
  const nextReason = state.panicEngaged
    ? (state.reason?.startsWith('panic_stop') ? state.reason : 'panic_stop')
    : state.nodePaused
      ? 'node_paused'
      : null;
  upsertKernelMeta(db.raw, EXECUTION_GATE_META_KEY, JSON.stringify({
    panicEngaged: state.panicEngaged,
    updateDraining: false,
    nodePaused: state.nodePaused,
    reason: nextReason,
    updatedAt: now,
  }), now);
}

export function executionGateBlocks(state: ExecutionGateState): boolean {
  if (state.panicEngaged || state.nodePaused) return true;
  if (state.updateDraining) {
    // The durable update latch remains visible to callers, while the acquire
    // path may proceed to the scheduler for a worker/command handoff. The
    // scheduler performs the actor-specific predicate before minting a lease.
    return !(state as InternalExecutionGateState)[UPDATE_DRAIN_HANDOFF_PENDING];
  }
  return false;
}

function normalizeReason(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed ? trimmed.slice(0, 120) : null;
}

export interface DesktopSettingsSnapshot {
  readonly paused?: boolean;
  readonly panicEngaged?: boolean;
}

export function readDesktopSettings(
  runtimeEnv: NodeJS.ProcessEnv,
  dbPath: string,
): DesktopSettingsSnapshot | undefined {
  const configured = runtimeEnv.LEAF_SETTINGS_PATH?.trim();
  const settingsPath = configured
    ? path.resolve(configured)
    : dbPath && !dbPath.startsWith(':') && !dbPath.startsWith('file:')
      ? path.join(path.dirname(path.resolve(dbPath)), 'settings.json')
      : undefined;
  if (!settingsPath) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const settings = parsed as Record<string, unknown>;
    return {
      ...(typeof settings['desktop.paused'] === 'boolean' ? { paused: settings['desktop.paused'] } : {}),
      ...(typeof settings['desktop.panicEngaged'] === 'boolean'
        ? { panicEngaged: settings['desktop.panicEngaged'] }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function nextGateState(
  previous: ExecutionGateState,
  mutation: ExecutionGateMutation,
  now: number,
  desktopSettings?: DesktopSettingsSnapshot,
): ExecutionGateState {
  const reason = normalizeReason(mutation.reason);
  let panicEngaged = previous.panicEngaged;
  let updateDraining = previous.updateDraining;
  let nodePaused = previous.nodePaused;

  // Desktop panic is a separate latch from software-update draining. Clearing
  // the desktop execution hold must never accidentally clear an update drain
  // that was already in progress.
  if (reason === 'panic_stop' || reason?.startsWith('panic_stop:')) {
    panicEngaged = mutation.draining;
  } else if (reason === 'desktop_execution_gate') {
    // This is the desktop control boundary used by pause/resume. A resume
    // clears the desktop latches while preserving any software update drain.
    // When the settings file still says the node is paused, this is the first
    // half of the Gateway's pause transition. Reassert nodePaused in the same
    // durable write so a stale panic latch cannot expose a turn-acquire window
    // before the follow-up `node_paused` write arrives.
    panicEngaged = mutation.draining;
    if (!mutation.draining) nodePaused = desktopSettings?.paused === true;
  } else if (reason === 'node_paused' || reason === 'node_resumed') {
    nodePaused = reason === 'node_paused' ? mutation.draining : false;
    // Clearing panic and engaging a paused node must be one durable state
    // transition when persisted settings already say panic is off. Without
    // this, the pause watcher would need two writes and briefly reopen claims.
    if (desktopSettings?.panicEngaged === false) panicEngaged = false;
  } else if (reason?.startsWith('update_')) {
    updateDraining = mutation.draining;
  } else {
    // Preserve the legacy no-reason form as a software update drain.
    updateDraining = mutation.draining;
  }

  const nextReason = panicEngaged
    ? (reason?.startsWith('panic_stop')
        ? reason
        : previous.reason?.startsWith('panic_stop')
          ? previous.reason
          : 'panic_stop')
    : nodePaused
      ? (reason === 'node_paused' ? reason : previous.reason === 'node_paused' ? previous.reason : 'node_paused')
      : updateDraining
        ? (reason?.startsWith('update_') ? reason : previous.reason?.startsWith('update_') ? previous.reason : 'update_drain')
        : null;
  return { panicEngaged, updateDraining, nodePaused, reason: nextReason, updatedAt: now };
}

function writeGate(db: KernelDb, state: ExecutionGateState, now: number): void {
  upsertKernelMeta(db.raw, EXECUTION_GATE_META_KEY, JSON.stringify({
    panicEngaged: state.panicEngaged,
    updateDraining: state.updateDraining,
    nodePaused: state.nodePaused,
    reason: state.reason,
    updatedAt: now,
  }), now);
}

/**
 * Persist the gate and, for a newly engaged panic, interrupt every active
 * local turn by its exact connection/turn identity after commit. New claims
 * are blocked by `turn.acquire` before they can drain inbox rows.
 */
export function execExecutionGate(
  ctx: KernelHandlerContext,
  mutation: ExecutionGateMutation,
  tx: GroupCommitTx,
  preReadDesktopSettings?: DesktopSettingsSnapshot | null,
): ExecutionGateResult {
  const now = Date.now();
  const previous = readExecutionGate(ctx.db, { allowUpdateDrainHandoffs: false });
  const desktopSettings =
    preReadDesktopSettings !== undefined
      ? (preReadDesktopSettings ?? undefined)
      : readDesktopSettings(ctx.runtimeEnv, ctx.db.dbPath);
  const next = nextGateState(
    previous,
    mutation,
    now,
    desktopSettings,
  );
  const blocked = executionGateBlocks(next);
  const activeDetails = ctx.scheduler.getMetrics(now).activeTurnDetails;
  const shouldInterrupt = next.panicEngaged && !previous.panicEngaged;

  writeGate(ctx.db, next, now);
  // Keep the existing scheduler fast path in sync. It has a bounded lease, but
  // the durable gate checked by turn.acquire remains authoritative after expiry
  // and across Kernel restarts.
  const previousBlocked = executionGateBlocks(previous);
  ctx.scheduler.setDraining(blocked, { reason: next.reason });
  tx.onRollback?.(() => {
    try {
      ctx.scheduler.setDraining(previousBlocked, { reason: previous.reason });
    } catch {
      // A rollback should not crash the Kernel if shutdown races this mutation.
    }
  });

  if (shouldInterrupt && activeDetails.length > 0) {
    tx.onCommit(() => {
      const reason = next.reason?.startsWith('panic_stop:')
        ? next.reason
        : `panic_stop:${next.reason === 'panic_stop' ? 'desktop' : next.reason ?? 'desktop'}`;
      for (const active of activeDetails) {
        try {
          ctx.sendNotifyToConn(active.ownerConnId, {
            event: 'interrupt',
            actorId: active.actorId,
            turnId: active.turnId,
            leaseEpoch: active.leaseEpoch,
            reason,
            payload: {
              actorId: active.actorId,
              turnId: active.turnId,
              leaseEpoch: active.leaseEpoch,
              reason,
            },
          });
          ctx.broadcastLive?.({
            actorId: active.actorId,
            turnId: active.turnId,
            kind: 'status',
            ts: Date.now(),
            text: 'interrupted',
            meta: { interrupt: true, controlOp: 'execution.gate', reason },
          });
        } catch {
          // Best effort. The durable panic latch still blocks replacement work.
        }
      }
    });
  }

  return {
    ...next,
    activeTurnCount: activeDetails.length,
    activeTurnActors: activeDetails.map((active) => active.actorId),
  };
}

