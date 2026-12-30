// In-flight boundary.commit tracking across socket disconnects so reservations and turn
// ownership are neither leaked nor prematurely reclaimed while a GroupCommit batch settles.

import { redactSecretValue } from '../../../platform/src/index.ts';
import { collectDeliverableWorkspaceRoots } from '../../../store/src/index.ts';
import { settleRunningTurnAttemptOnReleaseInTx } from '../scheduler/turn-attempts.ts';
import { recoverInterruptedActorsInTx } from '../scheduler/turn-recovery.ts';
import type { ActiveTurn, TurnScheduler } from '../scheduler/turn-scheduler.ts';
import { writeTraceBlobAtomicAsync } from '../store/cas.ts';
import { extractLinks, preCheckLocalDeliverablePathsAsync } from '../store/deliverables-sync.ts';
import type { GroupCommitQueue, GroupCommitTx, SpendLedgerMap } from '../store/group-commit.ts';
import { extractInboxPayloadText } from '../store/schema.ts';
import {
  preExtractDeliverableBodiesForPathsAsync,
  type PreExtractedDeliverableBody,
} from '../store/search-index-writer.ts';
import {
  execBoundaryCommit,
  type PreExternalizedMessageSteps,
} from './handlers/boundary.ts';
import { extractStepFrictionRecord } from './handlers/step-friction.ts';
import type { KernelHandlerContext } from './handlers/handler-context.ts';
import type { KernelStatements } from './statements.ts';
import type { KernelTransport } from './transport.ts';
import type { KernelRequest } from './types.ts';

export const DISCONNECT_RECOVERY_BASE_RETRY_MS = 25;
export const DISCONNECT_RECOVERY_MAX_RETRY_MS = 1000;

type DisconnectSource = 'runner_disconnect' | 'runner_drain';

export interface BoundaryInflightDeps {
  readonly ctx: KernelHandlerContext;
  readonly stmts: KernelStatements;
  readonly queue: GroupCommitQueue;
  readonly ledger: SpendLedgerMap;
  readonly scheduler: TurnScheduler;
  readonly transport: KernelTransport;
  readonly isClosed: () => boolean;
  readonly onBoundaryCommitEnqueued: () => void;
  readonly onBackgroundError: (source: string, err: unknown, extra?: Record<string, unknown>) => void;
  readonly reconcileDisconnectedConnInTx?: (connId: string, now: number, tx: GroupCommitTx) => void;
}

export class BoundaryInflightTracker {
  private readonly deps: BoundaryInflightDeps;
  private readonly disconnectedConns = new Map<string, DisconnectSource>();
  private readonly pendingCommitsByConn = new Map<string, number>();
  private readonly pendingCommitActors = new Map<string, Map<string, number>>();
  private readonly pendingCommitReservations = new Map<string, number>();
  private readonly recoveryRetryTimers = new Map<string, NodeJS.Timeout>();

  constructor(deps: BoundaryInflightDeps) {
    this.deps = deps;
  }

  close(): void {
    for (const timer of this.recoveryRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.recoveryRetryTimers.clear();
  }

  hasPendingCommitForActor(connId: string, actorId: string): boolean {
    return (this.pendingCommitActors.get(connId)?.get(actorId) ?? 0) > 0;
  }

  getPendingCommitReservationIds(): Set<string> | undefined {
    return this.pendingCommitReservations.size > 0
      ? new Set(this.pendingCommitReservations.keys())
      : undefined;
  }

  private scheduleDisconnectRecovery(
    turn: ActiveTurn,
    connId: string,
    opts: { source: DisconnectSource; commitSucceeded?: boolean; attempt?: number },
  ): void {
    const attempt = opts.attempt ?? 0;
    const retryKey = `${turn.actorId}:${turn.leaseEpoch}`;
    const prevTimer = this.recoveryRetryTimers.get(retryKey);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.recoveryRetryTimers.delete(retryKey);
    }
    if (this.deps.isClosed()) {
      this.deps.scheduler.finishDisconnectRecovery(turn.actorId, turn.leaseEpoch);
      return;
    }

    const enqueueRecovery = () => {
      if (this.deps.isClosed()) {
        this.deps.scheduler.finishDisconnectRecovery(turn.actorId, turn.leaseEpoch);
        return;
      }
      this.deps.scheduler.refreshRuntimeSettingsCache();
      void this.deps.queue
        .enqueue((_db, tx) => {
          const now = Date.now();
          this.deps.reconcileDisconnectedConnInTx?.(connId, now, tx);
          const detached = this.deps.scheduler.detachTurnForDisconnectRecovery(
            turn.actorId,
            connId,
            turn.leaseEpoch,
          );
          if (!detached) {
            // Leaf P1-3 / Astra §5.2: Defer clearing recoveringTurns and emitting post-release
            // notifications until tx.onCommit so rollback symmetry holds if a racing release in
            // the same batch fails and rolls back, and pending inbox wakeups are never dropped.
            tx.onCommit(() => {
              this.deps.scheduler.finishDisconnectRecovery(turn.actorId, turn.leaseEpoch);
              try {
                this.deps.scheduler.emitPostReleaseNotifications(turn.actorId, now, true);
              } catch (err) {
                this.deps.onBackgroundError('disconnect_recovery_post_release_notify', err, {
                  connId,
                  actorId: turn.actorId,
                  leaseEpoch: turn.leaseEpoch,
                });
              }
            });
            return;
          }
          tx.onRollback?.(() => {
            this.deps.scheduler.restoreTurnAfterRecoveryRollback(detached);
          });
          let wakeActors: string[] = [];
          if (opts.commitSucceeded) {
            const row = this.deps.stmts.stmtSelectActorStatus.get(turn.actorId) as
              | { status: string }
              | undefined;
            if (row?.status === 'running') {
              const rec = recoverInterruptedActorsInTx(
                this.deps.ctx,
                [{ id: turn.actorId }],
                opts.source,
                now,
                tx,
              );
              wakeActors = rec.resumedActorIds;
            } else {
              settleRunningTurnAttemptOnReleaseInTx(this.deps.ctx.db.raw, {
                actorId: turn.actorId,
                turnId: detached.turnId,
                leaseEpoch: detached.leaseEpoch,
                now,
                status: 'released',
              });
              wakeActors = [turn.actorId];
            }
          } else {
            const rec = recoverInterruptedActorsInTx(
              this.deps.ctx,
              [{ id: turn.actorId }],
              opts.source,
              now,
              tx,
            );
            wakeActors = rec.resumedActorIds;
          }
          tx.onCommit(() => {
            this.deps.ctx.turnPhases?.finish(detached, now, 'interrupted', opts.source);
            this.deps.scheduler.finishDisconnectRecovery(turn.actorId, detached.leaseEpoch);
            for (const id of wakeActors) {
              try {
                this.deps.scheduler.notifyExternalWakeup(id, {
                  reason: 'disconnect_recovery',
                  now,
                  requirePendingInbox: true,
                });
              } catch (err) {
                this.deps.onBackgroundError('disconnect_recovery_wakeup_notify', err, {
                  connId,
                  actorId: id,
                  leaseEpoch: detached.leaseEpoch,
                });
              }
            }
          });
        })
        .catch((err) => {
          this.deps.onBackgroundError(
            opts.commitSucceeded ? 'sync_actor_status_turn_release' : 'sync_actor_status_disconnect',
            err,
            { connId, actorId: turn.actorId, leaseEpoch: turn.leaseEpoch, attempt: attempt + 1 },
          );
          if (this.deps.isClosed()) {
            this.deps.scheduler.finishDisconnectRecovery(turn.actorId, turn.leaseEpoch);
            return;
          }
          const delayMs = Math.min(
            DISCONNECT_RECOVERY_MAX_RETRY_MS,
            DISCONNECT_RECOVERY_BASE_RETRY_MS * Math.pow(2, Math.min(attempt, 6)),
          );
          const timer = setTimeout(() => {
            this.recoveryRetryTimers.delete(retryKey);
            this.scheduleDisconnectRecovery(turn, connId, {
              ...opts,
              attempt: attempt + 1,
            });
          }, delayMs);
          timer.unref?.();
          this.recoveryRetryTimers.set(retryKey, timer);
        });
    };

    enqueueRecovery();
  }

  private scheduleLeaseExpiryRecovery(
    turn: ActiveTurn,
    opts: { attempt?: number } = {},
  ): void {
    const attempt = opts.attempt ?? 0;
    const retryKey = `lease:${turn.actorId}:${turn.leaseEpoch}`;
    const prevTimer = this.recoveryRetryTimers.get(retryKey);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.recoveryRetryTimers.delete(retryKey);
    }
    if (this.deps.isClosed()) {
      this.deps.scheduler.finishLeaseExpiryRecovery(turn.actorId, turn.leaseEpoch);
      return;
    }

    void this.deps.queue
      .enqueue((_db, tx) => {
        const now = Date.now();
        const detached = this.deps.scheduler.detachTurnForLeaseExpiry(
          turn.actorId,
          turn.turnId,
          turn.leaseEpoch,
          now,
        );
        if (!detached) {
          tx.onCommit(() => {
            this.deps.scheduler.finishLeaseExpiryRecovery(turn.actorId, turn.leaseEpoch);
            try {
              this.deps.scheduler.emitPostReleaseNotifications(turn.actorId, now, true);
            } catch (err) {
              this.deps.onBackgroundError('lease_expiry_post_release_notify', err, {
                connId: turn.ownerConnId,
                actorId: turn.actorId,
                leaseEpoch: turn.leaseEpoch,
              });
            }
          });
          return;
        }
        tx.onRollback?.(() => {
          this.deps.scheduler.restoreTurnAfterRecoveryRollback(detached);
        });
        const rec = recoverInterruptedActorsInTx(
          this.deps.ctx,
          [{ id: turn.actorId }],
          'turn_lease_expired',
          now,
          tx,
        );
        tx.onCommit(() => {
          const stillPendingRes =
            this.pendingCommitReservations.size > 0
              ? new Set(this.pendingCommitReservations.keys())
              : undefined;
          this.deps.ledger.releaseByOwnerAndActor(detached.ownerConnId, detached.actorId, stillPendingRes);
          this.deps.ctx.turnPhases?.finish(detached, now, 'stalled', 'turn_lease_expired');
          this.deps.scheduler.finishLeaseExpiryRecovery(turn.actorId, detached.leaseEpoch, detached, now);
          try {
            this.deps.transport.sendNotifyToConn(detached.ownerConnId, {
              event: 'interrupt',
              actorId: detached.actorId,
              turnId: detached.turnId,
              leaseEpoch: detached.leaseEpoch,
              reason: 'turn_lease_expired',
              payload: {
                actorId: detached.actorId,
                turnId: detached.turnId,
                leaseEpoch: detached.leaseEpoch,
                reason: 'turn_lease_expired',
              },
            });
            this.deps.transport.broadcastLive({
              actorId: detached.actorId,
              turnId: detached.turnId,
              kind: 'status',
              ts: now,
              text: 'lease_expired',
              meta: {
                leaseExpired: true,
                reason: 'turn_lease_expired',
                leaseEpoch: detached.leaseEpoch,
              },
            });
          } catch {
            // Best-effort stale executor notification
          }
          for (const id of rec.resumedActorIds) {
            try {
              this.deps.scheduler.notifyExternalWakeup(id, {
                reason: 'lease_expired_recovery',
                now,
                requirePendingInbox: true,
              });
            } catch (err) {
              this.deps.onBackgroundError('lease_expiry_wakeup_notify', err, {
                connId: detached.ownerConnId,
                actorId: id,
                leaseEpoch: detached.leaseEpoch,
              });
            }
          }
        });
      })
      .catch((err) => {
        this.deps.onBackgroundError('turn_lease_expiry_recovery', err, {
          connId: turn.ownerConnId,
          actorId: turn.actorId,
          leaseEpoch: turn.leaseEpoch,
          attempt: attempt + 1,
        });
        if (this.deps.isClosed()) {
          this.deps.scheduler.finishLeaseExpiryRecovery(turn.actorId, turn.leaseEpoch);
          return;
        }
        const delayMs = Math.min(
          DISCONNECT_RECOVERY_MAX_RETRY_MS,
          DISCONNECT_RECOVERY_BASE_RETRY_MS * Math.pow(2, Math.min(attempt, 6)),
        );
        const timer = setTimeout(() => {
          this.recoveryRetryTimers.delete(retryKey);
          this.scheduleLeaseExpiryRecovery(turn, { attempt: attempt + 1 });
        }, delayMs);
        timer.unref?.();
        this.recoveryRetryTimers.set(retryKey, timer);
      });
  }

  handleExpiredTurnLeases(expiredTurns: readonly ActiveTurn[], now: number = Date.now()): void {
    if (this.deps.isClosed()) return;
    for (const turn of expiredTurns) {
      const pendingForActor = this.pendingCommitActors.get(turn.ownerConnId)?.get(turn.actorId) ?? 0;
      if (pendingForActor > 0) continue;
      const marked = this.deps.scheduler.markTurnRecoveringIfExpired(
        turn.actorId,
        turn.turnId,
        turn.leaseEpoch,
        now,
      );
      if (marked) {
        this.scheduleLeaseExpiryRecovery(marked);
      }
    }
  }

  handleConnectionClosed(connId: string): void {
    const pendingCount = this.pendingCommitsByConn.get(connId) ?? 0;
    const deferReservationIds =
      this.pendingCommitReservations.size > 0
        ? new Set(this.pendingCommitReservations.keys())
        : undefined;
    const deferActorIds =
      pendingCount > 0 ? new Set(this.pendingCommitActors.get(connId)?.keys() ?? []) : undefined;
    const isClosed = this.deps.isClosed();
    // Snapshot the drain at disconnect, before a deferred boundary or a retry
    // can cross the end (or start) of a deployment's drain lease.
    const runnerDraining = this.deps.scheduler.consumeRunnerDrainOnDisconnect(connId);
    const source = runnerDraining || (!isClosed && this.deps.scheduler.isDraining()) ? 'runner_drain' : 'runner_disconnect';
    if (pendingCount > 0) this.disconnectedConns.set(connId, source);

    if (isClosed) {
      this.deps.scheduler.onConnectionClosed(connId, Date.now(), {
        ...(deferActorIds ? { actorIds: deferActorIds } : {}),
        reservationIds: deferReservationIds,
        deferWakeup: true,
      });
      return;
    }

    // Freeze disconnected runners immediately, including deferred actors (R3-P1-1).
    // Remote executors survive a gateway disconnect under a bounded reconnect lease.
    // Only detach/settlement is deferred for actors with pending boundary commits.
    this.deps.ledger.releaseByOwner(connId, deferReservationIds, deferActorIds);
    const ownedTurns = this.deps.scheduler.markOwnedTurnsRecovering(connId);
    for (const turn of ownedTurns) {
      if (deferActorIds?.has(turn.actorId)) continue;
      this.scheduleDisconnectRecovery(turn, connId, { source, commitSucceeded: false });
    }
  }

  enqueueBoundaryCommit(
    boundary: Extract<KernelRequest, { op: 'boundary.commit' }>['boundary'],
    connId: string,
  ): Promise<{
    seq: number;
    committedAt: number;
    spentCents: number;
    drained: number;
    idempotent?: boolean;
  }> {
    this.deps.onBoundaryCommitEnqueued();
    const actorId = boundary.actorId;
    const reservationId = boundary.reservationId;
    if (boundary.turnId !== undefined && boundary.leaseEpoch !== undefined) {
      this.deps.scheduler.touchActiveTurn(actorId, connId, Date.now(), {
        turnId: boundary.turnId,
        leaseEpoch: boundary.leaseEpoch,
      });
    }

    this.pendingCommitsByConn.set(connId, (this.pendingCommitsByConn.get(connId) ?? 0) + 1);
    let actorMap = this.pendingCommitActors.get(connId);
    if (!actorMap) {
      actorMap = new Map<string, number>();
      this.pendingCommitActors.set(connId, actorMap);
    }
    actorMap.set(actorId, (actorMap.get(actorId) ?? 0) + 1);
    if (reservationId) {
      this.pendingCommitReservations.set(
        reservationId,
        (this.pendingCommitReservations.get(reservationId) ?? 0) + 1,
      );
    }

    const nowPre = Date.now();
    const stepCandidates: Array<{ id: string; steps: unknown[] }> = [];
    if (this.deps.ctx.tracesDir && Array.isArray(boundary.messages) && boundary.messages.length > 0) {
      let alreadyCommitted = false;
      if (boundary.idempotencyKey) {
        try {
          alreadyCommitted = Boolean(this.deps.ctx.stmts.stmtSelectBatchIdem.get(boundary.idempotencyKey));
        } catch {
          // Fall through safely if DB is unavailable
        }
      }
      if (!alreadyCommitted) {
        for (const msg of boundary.messages) {
          if (
            msg &&
            typeof msg.id === 'string' &&
            msg.meta &&
            Array.isArray(msg.meta.steps) &&
            msg.meta.steps.length > 0
          ) {
            stepCandidates.push({ id: msg.id, steps: msg.meta.steps });
          }
        }
      }
    }

    const candidateDeliverableTexts: string[] = [];
    const collectCandidateText = (text: string | null | undefined): void => {
      if (typeof text === 'string' && text.includes('[[')) {
        candidateDeliverableTexts.push(text);
      }
    };
    if (Array.isArray(boundary.outboundInbox)) {
      for (const msg of boundary.outboundInbox) {
        collectCandidateText(extractInboxPayloadText(msg?.payload));
      }
    }
    if (Array.isArray(boundary.issueMutations)) {
      for (const mut of boundary.issueMutations) {
        if (!mut || (mut.action !== 'create' && mut.action !== 'update')) continue;
        if (typeof mut.body === 'string') collectCandidateText(mut.body);
        if (mut.meta && typeof mut.meta.result === 'string') collectCandidateText(mut.meta.result);
        if (mut.action === 'update' && mut.body === undefined && typeof mut.id === 'string') {
          try {
            const existing = this.deps.ctx.stmts.stmtSelectIssue.get(mut.id) as
              | { body?: string; meta?: string }
              | undefined;
            collectCandidateText(existing?.body);
            collectCandidateText(existing?.meta);
          } catch {
            // ignore read error
          }
        }
      }
    }

    let commitSucceeded = false;
    const runCommit = async (): Promise<{
      seq: number;
      committedAt: number;
      spentCents: number;
      drained: number;
      idempotent?: boolean;
    }> => {
      let preExternalizedSteps: Map<string, PreExternalizedMessageSteps> | undefined;
      let preExtractedDeliverables: Map<string, PreExtractedDeliverableBody | null> | undefined;
      let preCheckedLocalPaths: Map<string, boolean> | undefined;

      if (stepCandidates.length > 0 || candidateDeliverableTexts.length > 0) {
        const tracesDir = this.deps.ctx.tracesDir;

        const externalizeTask =
          stepCandidates.length > 0 && tracesDir
            ? (async (): Promise<Map<string, PreExternalizedMessageSteps>> => {
                const out = new Map<string, PreExternalizedMessageSteps>();
                await Promise.all(
                  stepCandidates.map(async ({ id, steps: rawSteps }) => {
                    try {
                      const steps = redactSecretValue(rawSteps);
                      const serialized = JSON.stringify(steps);
                      const blob = await writeTraceBlobAtomicAsync(tracesDir, serialized, nowPre);
                      out.set(id, {
                        blob,
                        stepsCount: steps.length,
                        stepFriction: extractStepFrictionRecord(steps),
                      });
                    } catch (err) {
                      const reason = err instanceof Error ? err.message : String(err);
                      console.warn(
                        `[leaf-kernel] preExternalizeBoundarySteps failed for ${id}; will fallback inline: ${reason}`,
                      );
                    }
                  }),
                );
                return out;
              })()
            : Promise.resolve(new Map<string, PreExternalizedMessageSteps>());

        const deliverableTask =
          candidateDeliverableTexts.length > 0
            ? (async (): Promise<{
                preExtracted: Map<string, PreExtractedDeliverableBody | null>;
                preChecked: Map<string, boolean>;
              }> => {
                const preChecked = await preCheckLocalDeliverablePathsAsync(candidateDeliverableTexts);
                const deliverablePaths = new Set<string>();
                for (const text of candidateDeliverableTexts) {
                  for (const link of extractLinks(text, { preCheckedLocalPaths: preChecked })) {
                    deliverablePaths.add(link.path);
                  }
                }
                const preExtracted =
                  deliverablePaths.size > 0
                    ? await preExtractDeliverableBodiesForPathsAsync(deliverablePaths, {
                        workspaceRoots: collectDeliverableWorkspaceRoots(this.deps.ctx.db.raw),
                      })
                    : new Map<string, PreExtractedDeliverableBody | null>();
                return { preExtracted, preChecked };
              })()
            : Promise.resolve({
                preExtracted: new Map<string, PreExtractedDeliverableBody | null>(),
                preChecked: new Map<string, boolean>(),
              });

        const [extRes, delivRes] = await Promise.all([externalizeTask, deliverableTask]);
        preExternalizedSteps = extRes;
        preExtractedDeliverables = delivRes.preExtracted;
        preCheckedLocalPaths = delivRes.preChecked;

        if (this.deps.isClosed()) {
          throw Object.assign(new Error('Kernel server is closed'), { code: 'KERNEL_CLOSED' });
        }
      }

      return this.deps.queue.enqueue((_db, tx) =>
        execBoundaryCommit(
          this.deps.ctx,
          boundary,
          tx,
          undefined,
          preExternalizedSteps,
          preExtractedDeliverables,
          preCheckedLocalPaths,
        ),
      );
    };

    const commitPromise =
      stepCandidates.length === 0 && candidateDeliverableTexts.length === 0
        ? this.deps.queue.enqueue((_db, tx) =>
            execBoundaryCommit(this.deps.ctx, boundary, tx, undefined, undefined, undefined),
          )
        : runCommit();

    return commitPromise
      .then((res) => {
        commitSucceeded = true;
        return res;
      })
      .finally(() => {
        const nextConnCount = (this.pendingCommitsByConn.get(connId) ?? 1) - 1;
        if (nextConnCount <= 0) this.pendingCommitsByConn.delete(connId);
        else this.pendingCommitsByConn.set(connId, nextConnCount);

        const aMap = this.pendingCommitActors.get(connId);
        let actorRemaining = 0;
        if (aMap) {
          actorRemaining = (aMap.get(actorId) ?? 1) - 1;
          if (actorRemaining <= 0) aMap.delete(actorId);
          else aMap.set(actorId, actorRemaining);
          if (aMap.size === 0) this.pendingCommitActors.delete(connId);
        }

        let resRemaining = 0;
        if (reservationId) {
          resRemaining = (this.pendingCommitReservations.get(reservationId) ?? 1) - 1;
          if (resRemaining <= 0) this.pendingCommitReservations.delete(reservationId);
          else this.pendingCommitReservations.set(reservationId, resRemaining);
        }

        if (reservationId && resRemaining <= 0) {
          const res = this.deps.ledger.getReservation(reservationId);
          if (res) {
            const ownerId = res.ownerId;
            const ownerDisconnected =
              ownerId !== undefined &&
              (this.disconnectedConns.has(ownerId) ||
                (ownerId.startsWith('conn:') && !this.deps.transport.hasConnection(ownerId)));
            if (ownerDisconnected) this.deps.ledger.releaseReservation(reservationId);
          }
        }

        const source = this.disconnectedConns.get(connId);
        if (source) {
          if (actorRemaining <= 0) {
            const stillPendingRes =
              this.pendingCommitReservations.size > 0
                ? new Set(this.pendingCommitReservations.keys())
                : undefined;
            this.deps.ledger.releaseByOwnerAndActor(connId, actorId, stillPendingRes);
            const isClosed = this.deps.isClosed();
            if (isClosed) {
              const recTurn = this.deps.scheduler.getRecoveringTurnIfOwned(actorId, connId);
              this.deps.scheduler.releaseTurnIfOwned(actorId, connId, Date.now(), true);
              if (recTurn) {
                this.deps.scheduler.finishDisconnectRecovery(actorId, recTurn.leaseEpoch);
              }
            } else {
              const recoveringTurn =
                this.deps.scheduler.markTurnRecoveringIfOwned(actorId, connId) ??
                this.deps.scheduler.getRecoveringTurnIfOwned(actorId, connId);
              if (recoveringTurn) {
                this.scheduleDisconnectRecovery(recoveringTurn, connId, { source, commitSucceeded });
              }
            }
          }
          if (nextConnCount <= 0) this.disconnectedConns.delete(connId);
        } else if (actorRemaining <= 0 && !this.deps.isClosed()) {
          const now = Date.now();
          const active = this.deps.scheduler.getActiveTurn(actorId);
          if (active && active.ownerConnId === connId && this.deps.scheduler.isTurnLeaseExpired(active, now)) {
            this.handleExpiredTurnLeases([active], now);
          }
        }
      });
  }
}
