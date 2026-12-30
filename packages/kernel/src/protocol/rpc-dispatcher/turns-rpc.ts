import { workspaceTurnReservationId } from '../../../../store/src/index.ts';
import {
  claimTurnAttemptInTx,
  isValidExecutionIdentity,
  isValidTurnId,
  remoteReceiptClaimInTx,
  settleRunningTurnAttemptOnReleaseInTx,
} from '../../scheduler/turn-attempts.ts';
import type { KernelDb } from '../../store/db.ts';
import { appendStoppedApiHistoryInTx } from '../handlers/boundary.ts';
import { claimDiscoveryProjects } from '../handlers/discovery-projects.ts';
import { guardHostLeaseGrant, precomputeHostScope } from '../handlers/handler-context.ts';
import { extractCallerIdentity, requirePlatformCaller } from '../handlers/subtree-authz.ts';
import { executionGateBlocks, readExecutionGate } from '../handlers/turns.ts';
import type { KernelRequest } from '../types.ts';
import {
  UNHANDLED_RPC,
  hasPendingMutationForActor,
  resolveCachedReleaseSha,
  trackActorMutation,
  type RpcDispatchResult,
  type RpcDispatcherDeps,
} from './dispatcher-context.ts';
import { registerWakeupSubscriberConn } from './wakeup-subscribers.ts';

interface VerifyAuthorityStatements {
  attempt?: ReturnType<KernelDb['raw']['prepare']>;
  contextGen?: ReturnType<KernelDb['raw']['prepare']>;
  compactBoundary?: ReturnType<KernelDb['raw']['prepare']>;
}

const verifyAuthorityStmtsByRawDb = new WeakMap<object, VerifyAuthorityStatements>();

function getVerifyAuthorityStatements(rawDb: KernelDb['raw']): VerifyAuthorityStatements {
  let cached = verifyAuthorityStmtsByRawDb.get(rawDb);
  if (!cached) {
    cached = {};
    verifyAuthorityStmtsByRawDb.set(rawDb, cached);
  }
  return cached;
}

export function dispatchTurnsRpc(
  deps: RpcDispatcherDeps,
  req: KernelRequest,
  connId: string,
): RpcDispatchResult {
  switch (req.op) {
    case 'turn.recover_remote_receipt':
    case 'turn.acquire': {
      registerWakeupSubscriberConn(deps, connId, 'recovery_only');
      // R3-P1-9: Reject blank/whitespace turnId before entering the write queue or mutating any state.
      if (!isValidTurnId(req.turnId)) {
        return { ok: false as const, reason: 'invalid_turn_id' as const, actorId: req.actorId };
      }
      const recovery = req.op === 'turn.recover_remote_receipt' ? req : undefined;
      const acquire = req.op === 'turn.acquire' ? req : undefined;
      const rawLeaseTtl = acquire?.leaseTtlMs;
      const remoteNodeId = typeof req.remoteNodeId === 'string' ? req.remoteNodeId.trim() || undefined : undefined;
      if (
        rawLeaseTtl !== undefined &&
        (typeof rawLeaseTtl !== 'number' || !Number.isFinite(rawLeaseTtl) || rawLeaseTtl <= 0)
      ) {
        const err = new Error(`Invalid turn leaseTtlMs: ${String(rawLeaseTtl)}`) as Error & { code: string };
        err.code = 'INVALID_ARGUMENT';
        throw err;
      }
      if (connId.startsWith('conn:') && !deps.transport.hasConnection(connId)) {
        return { ok: false as const, reason: 'connection_closed' as const, actorId: req.actorId };
      }
      // Fast-fail guaranteed-rejected non-recovery acquires BEFORE entering GroupCommitQueue
      // when no actor/global state mutation is queued ahead of this request. A permitted
      // update-drain handoff must continue through GroupCommitQueue because only that path
      // atomically persists the inbox claim, attempt row, actor status and host/budget grants.
      if (!recovery && !hasPendingMutationForActor(deps, req.actorId)) {
        const fastNow = Date.now();
        const fastPrev = deps.scheduler.getActiveTurn(req.actorId);
        const fastPrevExpired = fastPrev !== undefined && deps.scheduler.isTurnLeaseExpired(fastPrev, fastNow);
        const fastExecutionGate = readExecutionGate(deps.db, {
          actorId: req.actorId,
          soonWakeupMs: deps.scheduler.getSoonWakeupMs(),
        });
        const actorDraining = deps.scheduler.isDrainingForActor(req.actorId, fastNow);
        if (executionGateBlocks(fastExecutionGate)) {
          // A durable gate can outlive the in-memory scheduler across a
          // Kernel restart. Re-arm both the hold and its update-drain reason
          // before returning the rejection without touching lease state.
          deps.scheduler.setDraining(true, { reason: fastExecutionGate.reason });
          return deps.scheduler.rejectFastAcquire(req.actorId, 'scheduler_draining');
        }
        if (deps.scheduler.isActorRecovering(req.actorId)) {
          return deps.scheduler.rejectFastAcquire(req.actorId, 'actor_busy');
        }
        if (actorDraining && fastPrev?.turnId !== req.turnId) {
          return deps.scheduler.rejectFastAcquire(req.actorId, 'scheduler_draining');
        }
        if (fastPrev !== undefined && !fastPrevExpired && fastPrev.turnId !== req.turnId) {
          const blocked = deps.scheduler.checkActorSchedulable(req.actorId, fastNow);
          return blocked ?? deps.scheduler.rejectFastAcquire(req.actorId, 'actor_busy');
        }
        if (!fastPrev && typeof req.turnId === 'string' && req.turnId.trim().length > 0) {
          const blocked = deps.scheduler.checkActorSchedulable(req.actorId, fastNow);
          if (blocked) return blocked;
        }
      }
      const resolvedReleaseSha = resolveCachedReleaseSha(deps.ctx.runtimeEnv);
      const releaseSha =
        resolvedReleaseSha === 'dev'
          ? deps.ctx.runtimeEnv.LEAF_BUILD_ID?.trim() || resolvedReleaseSha
          : resolvedReleaseSha;
      deps.scheduler.refreshRuntimeSettingsCache();
      const precomputedHostScope = precomputeHostScope(deps.ctx, req.actorId);
      return deps.queue.enqueue((_db, tx) => {
        // R2-P0-2: Verify socket liveness INSIDE the queue callback (covers normal batch AND
        // batch-fallback retry) so a socket that closed while queued can NEVER mint a ghost
        // in-memory lease or durable running TurnAttempt.
        if (connId.startsWith('conn:') && !deps.transport.hasConnection(connId)) {
          return { ok: false as const, reason: 'connection_closed' as const, actorId: req.actorId };
        }
        const now = Date.now();
        // The durable execution gate is authoritative across all Runner
        // processes and survives Kernel restarts. Check it inside the same
        // serialized write queue as the claim so no new inbox can be drained
        // after panic/update drain commits.
        const executionGate = readExecutionGate(deps.db, {
          actorId: req.actorId,
          soonWakeupMs: deps.scheduler.getSoonWakeupMs(),
        });
        if (executionGateBlocks(executionGate)) {
          // Re-arm the scheduler's fast-path hint after its bounded in-memory
          // drain lease expires. Wakeup filtering still consults the durable
          // gate, so this never weakens the cross-process hold.
          deps.scheduler.setDraining(true, { reason: executionGate.reason });
          return { ok: false as const, reason: 'scheduler_draining' as const, actorId: req.actorId };
        }
        const prevTurn = deps.scheduler.getActiveTurn(req.actorId);
        let receipt;
        if (recovery) {
          requirePlatformCaller(deps.db.raw, extractCallerIdentity(req), req.op);
          receipt = remoteReceiptClaimInTx(deps.db.raw, recovery, now);
          if (!receipt) return { ok: false, reason: 'stale_receipt' };
          // A lost grant reply or a second Gateway must never supersede the
          // first delivery. Only its owner (or a disconnected proxy) can renew.
          if (receipt.activeEpoch !== undefined) {
            const hb = deps.scheduler.heartbeatTurn(req.actorId, req.turnId, receipt.activeEpoch, {
              remoteNodeId,
              ownerConnId: connId,
              now,
            });
            return hb.ok ? hb : { ok: false, reason: 'actor_busy' };
          }
          if (prevTurn) return { ok: false, reason: 'actor_busy' };
        }
        const prevTurnWasExpired = prevTurn !== undefined && deps.scheduler.isTurnLeaseExpired(prevTurn, now);
        if (
          prevTurnWasExpired &&
          prevTurn &&
          deps.hasPendingBoundaryCommitForActor?.(prevTurn.ownerConnId, req.actorId)
        ) {
          return {
            ok: false as const,
            reason: 'actor_busy' as const,
            actorId: req.actorId,
            activeTurnId: prevTurn.turnId,
          };
        }
        const res = deps.scheduler.tryAcquireTurn(req.actorId, req.turnId, connId, now, {
          ...(rawLeaseTtl !== undefined ? { leaseTtlMs: rawLeaseTtl } : {}),
          remoteNodeId,
          deferLeaseExpiryCommit: true,
        });
        if (!res.ok) return res;
        const hostScope = guardHostLeaseGrant(deps.ctx, req.actorId, tx, undefined, undefined, precomputedHostScope);
        if (!hostScope) {
          deps.scheduler.restoreActiveTurnOnRollback(req.actorId, res.leaseEpoch, prevTurn, now);
          return { ok: false as const, reason: 'writeback_busy' as const, actorId: req.actorId };
        }
        tx.onRollback?.(() => {
          deps.scheduler.restoreActiveTurnOnRollback(req.actorId, res.leaseEpoch, prevTurn, now);
        });
        if (prevTurnWasExpired && prevTurn) {
          tx.onCommit(() => {
            deps.ctx.turnPhases?.finish(prevTurn, now, 'stalled', 'turn_lease_expired');
            deps.scheduler.recordSupersededLeaseExpiry(prevTurn, now);
            const stillPendingRes = deps.getPendingCommitReservationIds?.();
            deps.ledger.releaseByOwnerAndActor(prevTurn.ownerConnId, req.actorId, stillPendingRes);
            try {
              deps.transport.sendNotifyToConn(prevTurn.ownerConnId, {
                event: 'interrupt',
                actorId: prevTurn.actorId,
                turnId: prevTurn.turnId,
                leaseEpoch: prevTurn.leaseEpoch,
                reason: 'turn_lease_expired',
                payload: {
                  actorId: prevTurn.actorId,
                  turnId: prevTurn.turnId,
                  leaseEpoch: prevTurn.leaseEpoch,
                  reason: 'turn_lease_expired',
                },
              });
              deps.transport.broadcastLive({
                actorId: prevTurn.actorId,
                turnId: prevTurn.turnId,
                kind: 'status',
                ts: now,
                text: 'lease_expired',
                meta: {
                  leaseExpired: true,
                  reason: 'turn_lease_expired',
                  leaseEpoch: prevTurn.leaseEpoch,
                },
              });
            } catch {
              // Best-effort stale executor notification
            }
          });
        }
        const envMaxRaw = deps.ctx.runtimeEnv.LEAF_TURN_RETRY_MAX_ATTEMPTS?.trim();
        const envMax = envMaxRaw ? Number.parseInt(envMaxRaw, 10) : NaN;
        const maxAttempts =
          receipt?.maxAttempts ??
          (typeof acquire?.maxAttempts === 'number' &&
          Number.isFinite(acquire.maxAttempts) &&
          acquire.maxAttempts >= 1
            ? Math.floor(acquire.maxAttempts)
            : Number.isFinite(envMax) && envMax >= 1
              ? envMax
              : undefined);
        const claimed = claimTurnAttemptInTx(deps.db.raw, {
          hostScope,
          remoteNodeId,
          remoteReceiptEpoch: recovery?.receiptEpoch,
          releaseSha,
          actorId: req.actorId,
          turnId: req.turnId,
          leaseEpoch: res.leaseEpoch,
          attemptId: res.attemptId,
          ownerConnId: connId,
          now,
          ...(prevTurnWasExpired
            ? {
                priorRunningStatus: 'interrupted' as const,
                priorFailureReason: 'turn_lease_expired_mid_turn',
                priorRecoverySource: 'turn_lease_expired',
              }
            : {}),
          ...(req.inboxSeqs !== undefined ? { explicitInboxSeqs: req.inboxSeqs } : {}),
          maxInboxBatch:
            recovery?.inboxSeqs.length ??
            (typeof acquire?.maxInboxBatch === 'number' ? acquire.maxInboxBatch : undefined),
          ...(maxAttempts !== undefined ? { maxAttempts } : {}),
        });
        const active = deps.scheduler.getActiveTurn(req.actorId);
        if (active) active.claimedRoutes = claimed.routes;
        // The runner can post a reply before its first boundary. Publish the exact
        // claimed inputs now, without draining them before the runner commits.
        if (prevTurn?.leaseEpoch !== res.leaseEpoch) {
          for (const { seq, main_chat } of claimed.routes) {
            if (main_chat) deps.db.appendSyncAction('inbox', String(seq), 'upsert', { seq, receiptOnly: true }, now);
          }
        }
        // Claim a pending local-fs handoff with its turn. Even a runner that
        // exits during setup (before the paid launch check) now settles it.
        if (!remoteNodeId) {
          deps.db.raw
            .prepare(
              `UPDATE workspace_budget_reservations SET lease_epoch = ?, expires_at = NULL
               WHERE reservation_id = ? AND lease_epoch IS NULL AND expires_at > ?`,
            )
            .run(res.leaseEpoch, workspaceTurnReservationId(req.actorId, req.turnId), now);
        }
        claimDiscoveryProjects(deps.db.raw, req.actorId, claimed.routes, now);
        deps.syncActorRunningStatus(req.actorId, 'running', now, tx);
        // Older Runners discard the recovery notice when its attempt is zero.
        // Keep this compatibility value on the wire only. attemptNum and the
        // per-seq counters remain authoritative for retry decisions.
        const prior = claimed.priorRetry;
        return {
          ...res,
          claimedInboxSeqs: claimed.claimedInboxSeqs,
          attemptNum: claimed.attemptNum,
          maxAttempts: claimed.maxAttempts,
          seqPriorAttempts: claimed.seqPriorAttempts,
          priorRetry: prior?.interrupted && prior.attempt === 0 ? { ...prior, attempt: 1 } : prior,
        };
      });
    }

    case 'turn.heartbeat': {
      const rawTtl = req.ttlMs;
      if (rawTtl !== undefined && (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl) || rawTtl <= 0)) {
        const err = new Error(`Invalid turn heartbeat ttlMs: ${String(rawTtl)}`) as Error & { code: string };
        err.code = 'INVALID_ARGUMENT';
        throw err;
      }
      return deps.scheduler.heartbeatTurn(req.actorId, req.turnId, req.leaseEpoch, {
        ...(rawTtl !== undefined ? { ttlMs: rawTtl } : {}),
        ...(typeof req.progressObserved === 'boolean' ? { progressObserved: req.progressObserved } : {}),
        now: Date.now(),
        ownerConnId: connId,
        remoteNodeId: req.remoteNodeId,
      });
    }

    case 'turn.verify_authority': {
      const actorId = typeof req.actorId === 'string' ? req.actorId.trim() : '';
      const turnId = typeof req.turnId === 'string' ? req.turnId.trim() : '';
      const leaseEpoch =
        typeof req.leaseEpoch === 'number' && Number.isFinite(req.leaseEpoch) && req.leaseEpoch > 0
          ? Math.floor(req.leaseEpoch)
          : null;
      if (!actorId || !turnId || leaseEpoch === null) {
        return { ok: false, reason: 'turn_not_owned' };
      }
      // Priority 1a: verify live in-memory scheduler lease (rejects expired or recovering leases).
      const active = deps.scheduler.getActiveTurn(actorId);
      if (!active || !deps.scheduler.hasLiveTurnLease(actorId, turnId, leaseEpoch, Date.now())) {
        return { ok: false, reason: 'turn_not_owned' };
      }
      const stmts = getVerifyAuthorityStatements(deps.db.raw);
      // Priority 1b: verify (actorId, turnId, leaseEpoch) is actively running and not superseded in SQLite.
      const attemptStmt = (stmts.attempt ??= deps.db.raw.prepare(
        `SELECT
           (SELECT status FROM turn_attempts WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ? LIMIT 1) AS attempt_status,
           COALESCE((SELECT MAX(lease_epoch) FROM turn_attempts WHERE actor_id = ?), 0) AS max_epoch`,
      ));
      const ownRow = attemptStmt.get(actorId, turnId, leaseEpoch, actorId) as
        | { attempt_status?: string | null; max_epoch?: number | bigint }
        | undefined;
      const maxEpoch = Number(ownRow?.max_epoch ?? 0);
      if (
        !ownRow ||
        ownRow.attempt_status !== 'running' ||
        !Number.isFinite(maxEpoch) ||
        Math.floor(maxEpoch) > leaseEpoch
      ) {
        return { ok: false, reason: 'turn_not_owned' };
      }
      // Priority 2: verify context_generation and latest compact boundary have not drifted.
      const expectedGen =
        typeof req.expectedContextGeneration === 'number' &&
        Number.isFinite(req.expectedContextGeneration) &&
        req.expectedContextGeneration >= 0
          ? Math.floor(req.expectedContextGeneration)
          : null;
      if (expectedGen !== null) {
        const genStmt = (stmts.contextGen ??= deps.db.raw.prepare(
          `SELECT context_generation FROM actors WHERE id = ? LIMIT 1`,
        ));
        const genRow = genStmt.get(actorId) as { context_generation?: number | bigint } | undefined;
        if (!genRow) {
          return { ok: false, reason: 'turn_not_owned' };
        }
        const liveGen = Number(genRow.context_generation ?? 0);
        if (!Number.isFinite(liveGen) || Math.floor(liveGen) !== expectedGen) {
          return { ok: false, reason: 'context_compacted_conflict' };
        }
      }
      const expectedCompact =
        typeof req.expectedCompactBoundary === 'string' && req.expectedCompactBoundary.trim().length > 0
          ? req.expectedCompactBoundary.trim()
          : null;
      if (expectedCompact !== null) {
        const compactStmt = (stmts.compactBoundary ??= deps.db.raw.prepare(
          `SELECT id FROM messages_meta WHERE actor_id = ? AND kind = 'compact' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        ));
        const cmpRow = compactStmt.get(actorId) as { id?: string } | undefined;
        const liveCompact =
          typeof cmpRow?.id === 'string' && cmpRow.id.trim().length > 0 ? cmpRow.id.trim() : 'genesis';
        if (liveCompact !== expectedCompact) {
          return { ok: false, reason: 'context_compacted_conflict' };
        }
      }
      // Execd must be able to enforce the deadline even if the owning Runner
      // is frozen. Reading the lease here never renews it.
      return { ok: true, leaseExpiresAt: active.expiresAt };
    }

    case 'turn.release': {
      return trackActorMutation(
        deps,
        req.actorId,
        deps.queue.enqueue((_db, tx) => {
          const now = Date.now();
          const prevTurn = deps.scheduler.getActiveTurn(req.actorId);
          const releaseOutcome =
            req.outcome === 'failed' || req.outcome === 'interrupted' ? req.outcome : 'released';
          const res = deps.scheduler.releaseTurn(
            req.actorId,
            req.turnId,
            now,
            req.leaseEpoch,
            true,
            true,
            req.failureReason,
            releaseOutcome,
          );
          if (res.released && prevTurn) {
            tx.onRollback?.(() => {
              deps.scheduler.restoreReleasedTurnOnRollback(prevTurn);
            });
            if (
              req.stoppedApiHistory &&
              req.turnId === prevTurn.turnId &&
              req.leaseEpoch === prevTurn.leaseEpoch &&
              prevTurn.ownerConnId === connId &&
              !deps.scheduler.isTurnLeaseExpired(prevTurn, now)
            ) {
              appendStoppedApiHistoryInTx(deps.ctx, prevTurn, req.stoppedApiHistory, now);
            }
            settleRunningTurnAttemptOnReleaseInTx(deps.db.raw, {
              actorId: req.actorId,
              turnId: prevTurn.turnId,
              leaseEpoch: prevTurn.leaseEpoch,
              now,
              status: releaseOutcome,
              ...(req.failureReason ? { failureReason: req.failureReason } : {}),
            });
            deps.syncActorRunningStatus(req.actorId, 'idle', now, tx);
            tx.onCommit(() => {
              deps.ctx.turnPhases?.finish(prevTurn, now, releaseOutcome, req.failureReason);
              deps.scheduler.recordProviderTurnOutcome(req.actorId, releaseOutcome, now, {
                turnId: prevTurn.turnId,
                leaseEpoch: prevTurn.leaseEpoch,
                ...(req.failureReason ? { reason: req.failureReason } : {}),
                ...(prevTurn.providerKey ? { provider: prevTurn.providerKey } : {}),
              });
              deps.scheduler.emitPostReleaseNotifications(req.actorId, now, true);
            });
            return res;
          }
          // Idempotent durable settlement ONLY when NO active turn is held in scheduler,
          // fenced either by exact (turnId, leaseEpoch) or explicit administrative heal (both undefined).
          if (!deps.scheduler.getActiveTurn(req.actorId) && !deps.scheduler.isActorRecovering(req.actorId)) {
            const isExactIdentity = isValidExecutionIdentity(req.turnId, req.leaseEpoch);
            const isAdministrative = req.turnId === undefined && req.leaseEpoch === undefined;
            if (isExactIdentity && typeof req.turnId === 'string' && typeof req.leaseEpoch === 'number') {
              const attemptRow = deps.db.raw
                .prepare(
                  `SELECT
                     attempt_id,
                     owner_conn_id,
                     started_at,
                     COALESCE((SELECT MAX(lease_epoch) FROM turn_attempts WHERE actor_id = ?), 0) AS max_epoch
                   FROM turn_attempts
                   WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ?
                   LIMIT 1`,
                )
                .get(req.actorId, req.actorId, req.turnId, req.leaseEpoch) as
                | {
                    attempt_id: string;
                    owner_conn_id: string;
                    started_at: number | bigint;
                    max_epoch: number | bigint;
                  }
                | undefined;
              const maxEpoch = attemptRow
                ? Number(attemptRow.max_epoch)
                : Number(
                    (
                      deps.db.raw
                        .prepare(`SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch FROM turn_attempts WHERE actor_id = ?`)
                        .get(req.actorId) as { max_epoch?: number | bigint } | undefined
                    )?.max_epoch ?? 0,
                  );
              if (
                req.stoppedApiHistory &&
                attemptRow &&
                maxEpoch === req.leaseEpoch &&
                (attemptRow.owner_conn_id === connId || connId === 'local')
              ) {
                appendStoppedApiHistoryInTx(
                  deps.ctx,
                  {
                    actorId: req.actorId,
                    turnId: req.turnId!,
                    leaseEpoch: req.leaseEpoch!,
                    attemptId: attemptRow.attempt_id,
                    ownerConnId: attemptRow.owner_conn_id,
                    startedAt: Number(attemptRow.started_at),
                    lastHeartbeatAt: now,
                    leaseTtlMs: 0,
                    expiresAt: now,
                  },
                  req.stoppedApiHistory,
                  now,
                );
              }
              settleRunningTurnAttemptOnReleaseInTx(deps.db.raw, {
                actorId: req.actorId,
                turnId: req.turnId,
                leaseEpoch: req.leaseEpoch,
                now,
                status: releaseOutcome,
                ...(req.failureReason ? { failureReason: req.failureReason } : {}),
              });
              deps.syncActorRunningStatus(req.actorId, 'idle', now, tx);
              if (maxEpoch <= req.leaseEpoch!) {
                tx.onCommit(() => {
                  deps.scheduler.emitPostReleaseNotifications(req.actorId, now, true);
                });
              }
            } else if (isAdministrative) {
              settleRunningTurnAttemptOnReleaseInTx(deps.db.raw, {
                actorId: req.actorId,
                administrativeNoActiveTurn: true,
                now,
                status: 'released',
              });
              deps.syncActorRunningStatus(req.actorId, 'idle', now, tx);
              tx.onCommit(() => {
                deps.scheduler.emitPostReleaseNotifications(req.actorId, now, true);
              });
            }
          }
          return res;
        }),
      );
    }

    default:
      return UNHANDLED_RPC;
  }
}
