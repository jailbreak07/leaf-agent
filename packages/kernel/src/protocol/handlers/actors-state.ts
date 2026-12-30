import { inboxDeliveryReadySql, nonCancelledInboxSqlPredicate } from '../../../../store/src/index.ts';
import type { FaultDomain } from '../../scheduler/engine-health.ts';
import { DEFAULT_LOCAL_NODE_ID } from '../../scheduler/node-leases.ts';
import type { ProviderCircuitState } from '../../scheduler/provider-circuit-breaker.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { probeWorkDir } from '../../store/retention-gc.ts';
import {
  isTerminalActorStatus,
  normalizeActorHoldReason,
  stripStaleFaultStatusLine,
  type ActorHoldReason,
} from '../../store/schema.ts';
import { execInboxPost } from './context.ts';
import {
  deactivateActorViewEntriesAndUnpin,
  resolveInboxTargetActorId,
  type KernelHandlerContext,
} from './handler-context.ts';
import {
  requirePlatformCaller,
  type KernelCallerIdentity,
} from './subtree-authz.ts';

export function actorCodedError(
  message: string,
  code: string,
  data?: Record<string, unknown>,
): Error & { code: string; data?: Record<string, unknown> } {
  return Object.assign(new Error(message), { code, ...(data !== undefined ? { data } : {}) });
}

function hasActiveRemoteWorktreeLease(rawDb: KernelHandlerContext['db']['raw'], actorId: string): boolean {
  try {
    const row = rawDb
      .prepare(
        `SELECT 1 AS ok FROM worktree_leases
         WHERE actor_id = ? AND status IN ('active', 'waiting_node') AND node_id != ?
         LIMIT 1`,
      )
      .get(actorId, DEFAULT_LOCAL_NODE_ID);
    return Boolean(row);
  } catch {
    return false;
  }
}

function holdActorRow(
  ctx: KernelHandlerContext,
  actorId: string,
  holdReason: ActorHoldReason,
  now: number,
  extraSync: Record<string, unknown> = {},
  tx?: GroupCommitTx,
): number {
  ctx.db.raw
    .prepare(`UPDATE actors SET status = 'held', hold_reason = ?, updated_at = ? WHERE id = ?`)
    .run(holdReason, now, actorId);
  const effectiveTx: GroupCommitTx = tx ?? { onCommit: (fn) => fn() };
  const rawReason =
    typeof extraSync.reason === 'string' && extraSync.reason.trim().length > 0
      ? extraSync.reason.trim()
      : null;
  ctx.timers.onActorExited(actorId, 'held', now, effectiveTx, { holdReason, reason: rawReason });
  return ctx.db.appendSyncAction(
    'actor', actorId, 'upsert', { id: actorId, status: 'held', holdReason, ...extraSync }, now,
  );
}

function resolveControlTargetActorId(
  ctx: KernelHandlerContext,
  rawActorId: string,
  opts?: { allowNameFallback?: boolean },
): string | null {
  const trimmed = typeof rawActorId === 'string' ? rawActorId.trim() : '';
  if (!trimmed) return null;
  const byId = ctx.stmts.stmtSelectActorIdById.get(trimmed) as { id: string } | undefined;
  if (byId) return byId.id;
  if (trimmed === 'root') {
    const rootActor = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
    if (rootActor) return rootActor.id;
  }
  if (opts?.allowNameFallback) {
    const byName = ctx.db.raw
      .prepare(
        `SELECT id FROM actors WHERE name = ? ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'idle' THEN 1 WHEN 'held' THEN 2 ELSE 3 END, updated_at DESC LIMIT 1`,
      )
      .get(trimmed) as { id: string } | undefined;
    if (byName) return byName.id;
  }
  return null;
}

export function execActorHold(
  ctx: KernelHandlerContext,
  rawActorId: string,
  reason: string | undefined,
  now: number,
  opts?: { holdReason?: ActorHoldReason; placementInboxSeq?: number | null; circuitBroken?: boolean; caller?: KernelCallerIdentity; tx?: GroupCommitTx },
  tx?: GroupCommitTx,
): { actorId: string; status: string; holdReason: ActorHoldReason; seq: number } {
  requirePlatformCaller(ctx.db.raw, opts?.caller, 'actor.hold');
  const actorId = resolveControlTargetActorId(ctx, rawActorId);
  const existing = actorId
    ? (ctx.db.raw
        .prepare('SELECT kind, status, parent_id, issue_id FROM actors WHERE id = ?')
        .get(actorId) as { kind: string; status: string; parent_id: string | null; issue_id: string | null } | undefined)
    : undefined;
  if (!actorId || !existing) throw actorCodedError(`Actor not found: ${rawActorId}`, 'ACTOR_NOT_FOUND');
  if (isTerminalActorStatus(existing.status)) {
    throw actorCodedError(
      `Cannot hold terminal actor ${actorId} (status=${existing.status})`,
      'INVALID_STATE',
    );
  }
  const holdReason: ActorHoldReason =
    normalizeActorHoldReason(opts?.holdReason) ??
    (opts?.circuitBroken
      ? 'circuit_breaker'
      : reason === 'awaiting_master_recovery_resume' || reason === 'recovery_gate'
        ? 'recovery_gate'
        : reason === 'circuit_breaker'
          ? 'circuit_breaker'
          : 'user');
  const effectiveTx = tx ?? opts?.tx;
  const detail: Record<string, unknown> = reason ? { reason } : {};
  let notifyParent: string | undefined;
  if (opts?.placementInboxSeq !== undefined) {
    // Placement is evaluated outside this transaction. Never interrupt a new
    // turn, replace a manual hold, or hold a worker whose work was consumed.
    const seq = opts.placementInboxSeq;
    const pending = ctx.db.raw.prepare(
      `SELECT 1 FROM inbox i WHERE i.target_actor_id = ? AND i.drained_at IS NULL
       AND i.deliver_at <= ? AND ${inboxDeliveryReadySql('i')} AND ${nonCancelledInboxSqlPredicate('i')}
       AND ((? IS NULL AND i.read_urgency != 'next') OR i.seq = ?) LIMIT 1`,
    ).get(actorId, now, seq, seq);
    if (existing.kind !== 'worker' || existing.status !== 'idle' || Boolean(pending) !== (seq !== null)) {
      throw actorCodedError('Worker placement changed before hold', 'INVALID_STATE');
    }
    if (reason) {
      detail.statusLine = `[node_placement] ${reason}`;
      ctx.db.raw.prepare('UPDATE actors SET status_line = ? WHERE id = ?').run(String(detail.statusLine), actorId);
      // onActorExited below already supplies agent_held to a registered
      // waiter. Otherwise deliver a single failure in the same transaction.
      const parent = existing.parent_id ?? String(ctx.stmts.stmtSelectRootActor.get()?.id ?? '');
      const target = ctx.stmts.stmtSelectActorStatus.get(parent);
      if (target && !isTerminalActorStatus(String(target.status)) && parent !== actorId && !ctx.db.raw.prepare(
        "SELECT 1 FROM actor_waits WHERE actor_id = ? AND wait_kind = 'agent' AND target_id = ? AND status = 'waiting'",
      ).get(parent, actorId)) notifyParent = parent;
    }
  }
  const seq = holdActorRow(ctx, actorId, holdReason, now, detail, effectiveTx);
  if (notifyParent) {
    execInboxPost(ctx, {
      targetActorId: notifyParent, senderId: 'harness', kind: 'message', readUrgency: 'now',
      refId: existing.issue_id ?? undefined,
      payload: { body: `Worker ${actorId} held. ${detail.statusLine}` },
    }, now, effectiveTx);
  }
  return { actorId, status: 'held', holdReason, seq };
}

const resumedActorsByTx = new WeakMap<GroupCommitTx, Set<string>>();

function markActorResumedInTx(tx: GroupCommitTx | undefined, actorId: string): void {
  if (!tx) return;
  let set = resumedActorsByTx.get(tx);
  if (!set) {
    set = new Set<string>();
    resumedActorsByTx.set(tx, set);
  }
  set.add(actorId);
}

function isActorResumedInTx(tx: GroupCommitTx | undefined, actorId: string): boolean {
  return Boolean(tx && resumedActorsByTx.get(tx)?.has(actorId));
}

export function execActorResume(
  ctx: KernelHandlerContext,
  rawActorId: string,
  now: number,
  opts?: { resetCircuit?: boolean; caller?: KernelCallerIdentity; tx?: GroupCommitTx },
  tx?: GroupCommitTx,
): {
  actorId: string;
  status: string;
  previousStatus: string;
  previousHoldReason: ActorHoldReason | null;
  circuitReset: boolean;
  seq: number;
} {
  requirePlatformCaller(ctx.db.raw, opts?.caller, 'actor.resume');
  const actorId = resolveControlTargetActorId(ctx, rawActorId);
  const existing = actorId
    ? (ctx.db.raw
        .prepare(`SELECT id, kind, status, hold_reason, status_line, work_dir,
          json_extract(workspace_json, '$.detachedHead') AS detached_head FROM actors WHERE id = ?`)
        .get(actorId) as
        | {
            id: string;
            kind: string;
            status: string;
            hold_reason: string | null;
            status_line: string | null;
            work_dir: string | null;
            detached_head: string | null;
          }
        | undefined)
    : undefined;
  if (!actorId || !existing) throw actorCodedError(`Actor not found: ${rawActorId}`, 'ACTOR_NOT_FOUND');
  if (isTerminalActorStatus(existing.status)) {
    throw actorCodedError(
      `Cannot resume terminal actor ${actorId} (status=${existing.status})`,
      'INVALID_STATE',
    );
  }
  const rawWorkDir = typeof existing.work_dir === 'string' ? existing.work_dir.trim() : '';
  if (rawWorkDir.length > 0 && !existing.detached_head && !hasActiveRemoteWorktreeLease(ctx.db.raw, actorId)) {
    const probe = probeWorkDir(rawWorkDir);
    if (probe.state === 'missing') {
      const isMissing = probe.reason === 'missing';
      const reasonDetail = isMissing
        ? `directory does not exist (${probe.errno ?? 'ENOENT'})`
        : 'path exists but is not a directory';
      throw actorCodedError(
        `Cannot resume actor ${actorId}: work_dir "${rawWorkDir}" is unavailable (${reasonDetail}). Run \`ctx actor kill ${actorId}\` to close this actor or re-delegate in an existing directory.`,
        'WORK_DIR_MISSING',
        {
          actorId,
          workDir: rawWorkDir,
          reason: probe.reason,
          ...(probe.errno ? { errno: probe.errno } : {}),
          suggestedActions: ['kill', 'redelegate'],
        },
      );
    }
    if (probe.state === 'inaccessible') {
      const detailSuffix = probe.message ? `: ${probe.message}` : '';
      throw actorCodedError(
        `Cannot resume actor ${actorId}: work_dir "${rawWorkDir}" is currently inaccessible (${probe.errno}${detailSuffix}). Check filesystem permissions or mount health and retry \`actor.resume\` later.`,
        'WORK_DIR_UNACCESSIBLE',
        {
          actorId,
          workDir: rawWorkDir,
          reason: 'inaccessible',
          errno: probe.errno,
          ...(probe.message ? { detail: probe.message } : {}),
          retryable: true,
          suggestedActions: ['retry', 'check_permissions_or_mount'],
        },
      );
    }
  }
  const nextStatus = existing.status === 'running' ? 'running' : 'idle';
  const priorHoldReason = normalizeActorHoldReason(existing.hold_reason);
  const legacyCircuitOpen =
    priorHoldReason === null &&
    typeof existing.status_line === 'string' &&
    /\[circuit_open\b/i.test(existing.status_line);
  const providerOutageAffected = ctx.scheduler.isProviderCircuitAffectedActor(actorId);
  const actorProvider = ctx.scheduler.resolveActorProviderKey(actorId);
  const rootResetWhileOpen =
    existing.kind === 'root' &&
    priorHoldReason !== 'user' &&
    ctx.scheduler.isProviderCircuitOpen(now, actorProvider);
  const shouldResetCircuit =
    opts?.resetCircuit === true ||
    priorHoldReason === 'circuit_breaker' ||
    priorHoldReason === 'recovery_gate' ||
    legacyCircuitOpen ||
    providerOutageAffected ||
    rootResetWhileOpen;
  const nextStatusLine = stripStaleFaultStatusLine(existing.status_line);
  const clearedStatusLine = existing.status_line !== null && nextStatusLine === null;

  ctx.db.raw
    .prepare(
      `UPDATE actors SET status = ?, hold_reason = NULL, status_line = ?, updated_at = ? WHERE id = ?`,
    )
    .run(nextStatus, nextStatusLine, now, actorId);
  const seq = ctx.db.appendSyncAction(
    'actor',
    actorId,
    'upsert',
    {
      id: actorId,
      status: nextStatus,
      holdReason: null,
      ...(clearedStatusLine ? { statusLine: null } : {}),
    },
    now,
  );
  const effectiveTx = tx ?? opts?.tx;
  markActorResumedInTx(effectiveTx, actorId);
  const applyPostCommit = () => {
    ctx.scheduler.recordActorResumed(actorId, now);
    ctx.scheduler.clearQuarantine(actorId);
    if (shouldResetCircuit) {
      ctx.scheduler.resetProviderCircuit(actorId);
    }
    if (nextStatus === 'idle') {
      ctx.scheduler.notifyExternalWakeup(actorId, {
        reason: 'inbox',
        now,
        requirePendingInbox: true,
      });
    }
  };
  if (effectiveTx) {
    effectiveTx.onCommit(applyPostCommit);
  } else {
    applyPostCommit();
  }
  return {
    actorId,
    status: nextStatus,
    previousStatus: existing.status,
    previousHoldReason: priorHoldReason,
    circuitReset: shouldResetCircuit,
    seq,
  };
}

export function execActorQuarantine(
  ctx: KernelHandlerContext,
  rawActorId: string,
  reason: string,
  fatal: boolean,
  backoffMs: number | undefined,
  now: number,
  countTowardsGlobalCb?: boolean,
  faultDomain?: FaultDomain,
  caller?: KernelCallerIdentity,
  tx?: GroupCommitTx,
  provider?: string,
): {
  actorId: string;
  status: string;
  quarantined: boolean;
  fatal: boolean;
  backoffMs: number;
  quarantinedUntil: number | null;
  provider: string;
  circuitState: ProviderCircuitState;
  providerCircuitOpen: boolean;
  failuresInWindow: number;
  retryAfterMs: number;
  seq: number;
} {
  requirePlatformCaller(ctx.db.raw, caller, 'actor.quarantine');
  let actorId = rawActorId;
  try {
    actorId = resolveInboxTargetActorId(ctx.stmts, rawActorId);
  } catch {
    actorId = rawActorId;
  }
  const existing = ctx.db.raw
    .prepare('SELECT id, kind, status, status_line FROM actors WHERE id = ?')
    .get(actorId) as { id: string; kind: string; status: string; status_line: string | null } | undefined;

  const activeTurn = ctx.scheduler.getActiveTurn(actorId);
  const capturedProvider = provider?.trim() ? provider : activeTurn?.providerKey;
  const capturedProbe = activeTurn?.isCircuitProbe
    ? { actorId, turnId: activeTurn.turnId, leaseEpoch: activeTurn.leaseEpoch }
    : undefined;

  const preview = ctx.scheduler.previewQuarantine({
    actorId,
    ...(capturedProvider !== undefined ? { provider: capturedProvider } : {}),
    ...(capturedProbe ? { probe: capturedProbe } : {}),
    reason,
    fatal,
    backoffMs,
    now,
    countTowardsGlobalCb,
    faultDomain,
  });

  let status = existing?.status ?? 'missing';
  let seq = 0;
  const heldForFatal = Boolean(fatal && existing && !isTerminalActorStatus(existing.status));

  if (heldForFatal) {
    status = 'held';
    // Keep the CLI identity visible to bootstrap and slot-specific resume,
    // including if the Runner exits immediately after the boundary commit.
    const detail: Record<string, unknown> = { reason, circuitBroken: true };
    if (/^auth_required:[a-z0-9._-]+$/i.test(reason)) {
      detail.statusLine = `[turn_failed] ${reason}`;
      ctx.db.raw.prepare('UPDATE actors SET status_line = ? WHERE id = ?').run(String(detail.statusLine), actorId);
    }
    seq = holdActorRow(ctx, actorId, 'circuit_breaker', now, detail, tx);
  } else if (
    existing &&
    !isTerminalActorStatus(existing.status) &&
    preview.quarantinedUntil !== null &&
    preview.quarantinedUntil > now
  ) {
    const cleanReason = reason.replace(/\s+/g, ' ').trim().slice(0, 140);
    const isCapacity = /\b(all_at_capacity|runtime_at_capacity)\b/i.test(cleanReason);
    const isCooldown =
      preview.providerCircuitOpen ||
      /\b(429|rate_limit|all_cooldown|quota|cooldown|provider_circuit_open|too_many_requests|resource_exhausted)\b/i.test(
        cleanReason,
      );
    const runtimeKind = isCapacity ? 'at_capacity' : isCooldown ? 'cooldown' : 'retrying';
    const retryAt = Math.trunc(preview.quarantinedUntil);
    const canUpdateStatusLine =
      !existing.status_line || stripStaleFaultStatusLine(existing.status_line) === null;
    const transientLine = `[${runtimeKind} until=${retryAt}] ${cleanReason || runtimeKind}`.slice(0, 200);
    if (canUpdateStatusLine) {
      ctx.db.raw
        .prepare(`UPDATE actors SET status_line = ?, updated_at = ? WHERE id = ?`)
        .run(transientLine, now, actorId);
    }
    seq = ctx.db.appendSyncAction(
      'actor',
      actorId,
      'upsert',
      {
        id: actorId,
        status: existing.status,
        ...(canUpdateStatusLine ? { statusLine: transientLine } : {}),
        runtimeState: {
          kind: runtimeKind,
          reason: cleanReason || runtimeKind,
          retryAt,
          updatedAt: now,
        },
      },
      now,
    );
  }

  const result = {
    actorId,
    status,
    quarantined: true,
    fatal,
    backoffMs: fatal ? 0 : (backoffMs ?? 5_000),
    quarantinedUntil: preview.quarantinedUntil,
    provider: preview.provider,
    circuitState: preview.circuitState,
    providerCircuitOpen: preview.providerCircuitOpen,
    failuresInWindow: preview.failuresInWindow,
    retryAfterMs: preview.retryAfterMs,
    seq,
  };

  const applyPostCommit = () => {
    const qRes = ctx.scheduler.quarantineActor(actorId, {
      reason,
      fatal,
      backoffMs,
      now,
      ...(capturedProvider !== undefined ? { provider: capturedProvider } : {}),
      ...(capturedProbe ? { probe: capturedProbe } : {}),
      ...(countTowardsGlobalCb !== undefined ? { countTowardsGlobalCb } : {}),
      ...(faultDomain !== undefined ? { faultDomain } : {}),
    });
    result.quarantinedUntil = Number.isFinite(qRes.until) ? qRes.until : null;
    result.provider = qRes.provider;
    result.circuitState = qRes.circuitState;
    result.providerCircuitOpen = qRes.providerCircuitOpen;
    result.failuresInWindow = qRes.failuresInWindow;
    result.retryAfterMs = qRes.retryAfterMs;
    if (heldForFatal) {
      ctx.logStream.write(
        `${JSON.stringify({ event: 'kernel.actor.circuit_break', ts: now, actorId, reason, holdReason: 'circuit_breaker', action: 'held' })}\n`,
      );
    }
  };

  if (tx) {
    tx.onCommit(applyPostCommit);
  } else {
    applyPostCommit();
  }

  return result;
}

export function execActorKill(
  ctx: KernelHandlerContext,
  rawActorId: string,
  reason: string,
  now: number,
  tx?: GroupCommitTx,
  caller?: KernelCallerIdentity,
): { actorId: string; interrupted: boolean; stoppedCommand: boolean; seq: number } {
  requirePlatformCaller(ctx.db.raw, caller, 'actor.kill');
  const actorId = resolveControlTargetActorId(ctx, rawActorId, { allowNameFallback: true });
  if (!actorId) {
    throw actorCodedError(`Actor not found: ${rawActorId}`, 'ACTOR_NOT_FOUND');
  }
  const priorLineRow = ctx.stmts.stmtSelectActorStatusLine.get(actorId) as
    | { status_line: string | null }
    | undefined;
  const nextStatusLine = stripStaleFaultStatusLine(priorLineRow?.status_line);
  const clearedStatusLine =
    priorLineRow?.status_line !== undefined &&
    priorLineRow.status_line !== null &&
    nextStatusLine === null;
  ctx.db.raw
    .prepare(
      `UPDATE actors SET status = 'killed', hold_reason = NULL, status_line = ?, updated_at = ? WHERE id = ?`,
    )
    .run(nextStatusLine, now, actorId);
  deactivateActorViewEntriesAndUnpin(ctx, actorId, now);
  const effectiveTx: GroupCommitTx = tx ?? { onCommit: (fn) => fn() };
  ctx.timers.onActorExited(actorId, 'killed', now, effectiveTx);

  const seq = ctx.db.appendSyncAction(
    'actor',
    actorId,
    'upsert',
    {
      id: actorId,
      status: 'killed',
      holdReason: null,
      reason,
      ...(clearedStatusLine ? { statusLine: null } : {}),
    },
    now,
  );
  const result = { actorId, interrupted: false, stoppedCommand: false, seq };
  const emitInterrupt = () => {
    const active = ctx.scheduler.getActiveTurn(actorId);
    ctx.broadcastLive?.({
      actorId,
      ...(active ? { turnId: active.turnId } : {}),
      kind: 'status',
      ts: now,
      text: 'killed',
      meta: {
        interrupt: true,
        controlOp: 'actor.kill',
        reason,
      },
    });
    if (active) {
      result.interrupted = ctx.sendNotifyToConn(active.ownerConnId, {
        event: 'interrupt',
        actorId,
        turnId: active.turnId,
        leaseEpoch: active.leaseEpoch,
        reason,
        payload: { actorId, turnId: active.turnId, leaseEpoch: active.leaseEpoch, reason },
      });
    }
  };
  if (tx) {
    tx.onCommit(emitInterrupt);
  } else {
    emitInterrupt();
  }
  return result;
}

/**
 * Transitions affected non-root idle/running actors to `held` so runner-daemon's 50ms inbox poll
 * cannot auto-resume them on provider CB recovery or engine.reset (Master-only selective resume).
 */
export function execHoldAffectedAndNotifyMaster(
  ctx: KernelHandlerContext,
  opts: {
    affectedActorIds: readonly string[];
    rootActorId?: string | null;
    dedupSuffix?: string;
    reason: string;
    engine?: string;
    provider?: string;
    circuitState?: 'half_open' | 'closed';
    recoveryGen?: number;
  },
  now: number,
  tx: GroupCommitTx,
): string[] {
  const rootId =
    opts.rootActorId !== undefined
      ? opts.rootActorId
      : ((ctx.db.raw
          .prepare(
            `SELECT id FROM actors WHERE kind = 'root' AND status NOT IN ('exited', 'killed', 'closed') ORDER BY updated_at DESC LIMIT 1`,
          )
          .get() as { id: string } | undefined)?.id ?? null);
  if (!rootId) return [];
  const held: string[] = [];
  const effectiveAffected: string[] = [];
  for (const id of opts.affectedActorIds) {
    // Skip any actor explicitly resumed in the same GroupCommit batch or committed since recovery snapshot.
    if (isActorResumedInTx(tx, id)) continue;
    if (
      opts.recoveryGen !== undefined
        ? ctx.scheduler.wasActorResumedSince(id, opts.recoveryGen)
        : ctx.scheduler.wasActorResumedSinceTs(id, now)
    ) {
      continue;
    }
    effectiveAffected.push(id);
    const row = ctx.stmts.stmtSelectActorById.get(id) as
      | { id: string; kind: string; status: string }
      | undefined;
    if (!row || row.kind === 'root' || (row.status !== 'idle' && row.status !== 'running')) continue;
    holdActorRow(ctx, id, 'recovery_gate', now, { reason: 'awaiting_master_recovery_resume' }, tx);
    held.push(id);
  }
  const list =
    held.length > 0
      ? held.join(', ')
      : effectiveAffected.length > 0
        ? effectiveAffected.join(', ')
        : 'none';
  const stateNote =
    opts.circuitState === 'half_open'
      ? 'cooldown expired, entered half_open probe window'
      : opts.reason;
  const prefix = opts.engine
    ? `Engine ${opts.engine} reset from halted_fatal.`
    : opts.provider
      ? `Provider ${opts.provider} capacity/circuit recovered (${stateNote}).`
      : `Provider capacity/circuit recovered (${stateNote}).`;
  execInboxPost(
    ctx,
    {
      targetActorId: rootId,
      senderId: 'harness',
      kind: 'capacity_recovered',
      readUrgency: 'now',
      dedupKey: `capacity_recovered:${rootId}${opts.dedupSuffix ? `:${opts.dedupSuffix}` : ''}`,
      payload: {
        ...(opts.engine ? { engine: opts.engine } : {}),
        ...(opts.provider ? { provider: opts.provider } : {}),
        ...(opts.circuitState ? { circuitState: opts.circuitState } : {}),
        reason: opts.reason,
        affectedActors: effectiveAffected,
        heldActors: held,
        text: `[harness-recovery] ${prefix} Only Master was revived; affected non-root actors (${list}) were placed on hold—selectively resume (\`ctx actor resume <id>\`) only the workers you still want to run.`,
      },
    },
    now,
    tx,
    'capacity_recovered',
  );
  return held;
}
