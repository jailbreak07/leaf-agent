import { inboxDueSql, soonInboxReadySql } from "../../../store/src/index.ts";
import { RELEASE_CANARY_ACTOR_ID } from "../../../platform/src/index.ts";
import type { GroupCommitTx } from "../store/group-commit.ts";
import { isTerminalActorStatus } from "../store/schema.ts";
import { indexMessageMetaInTx } from "../store/search-index-writer.ts";
import type { KernelHandlerContext } from "../protocol/handlers/handler-context.ts";
import { execRecordReleaseTurnOutcome } from "../protocol/handlers/release-outcomes.ts";
import { execInboxPost } from "../protocol/handlers/context.ts";
import {
  emitUndrainedClaimReceiptSyncInTx,
  findPriorAttemptsBySeqInDb,
  getRunningTurnAttemptInDb,
  isShutdownInterruption,
  restoreInterruptedTakesInTx,
  type TurnAttemptStatus,
} from "./turn-attempts.ts";
import {
  hasDurableCompletionPostForAttempt,
  selectUndrainedInboxRowsBySeqs,
  settleRecoveredRunningAttemptInTx,
  resolveEscalationTarget,
  isRetryExhaustedAlertRows,
  buildInboxPreview,
} from "./turn-recovery/helpers.ts";
import type { TurnRecoverySource, InterruptedActorRecoveryInput, TurnRecoveryResult } from "./turn-recovery/helpers.ts";
export type { TurnRecoverySource, InterruptedActorRecoveryInput, TurnRecoveryResult } from "./turn-recovery/helpers.ts";
export function recoverInterruptedActorsInTx(
  ctx: KernelHandlerContext,
  actors: readonly InterruptedActorRecoveryInput[],
  recoverySource: TurnRecoverySource,
  now: number,
  tx?: GroupCommitTx,
): TurnRecoveryResult {
  const resumedActorIds: string[] = [];
  const exhaustedActorIds: string[] = [];
  if (actors.length === 0) return { resumedActorIds, exhaustedActorIds };

  const soonCutoff = now - ctx.scheduler.getSoonWakeupMs();
  const reason = {
    kernel_restart: "kernel_restart_mid_turn",
    runner_drain: "runner_disconnected_during_drain",
    turn_lease_expired: "turn_lease_expired_mid_turn",
    runner_disconnect: "runner_disconnected_mid_turn",
  }[recoverySource];
  const restarting = isShutdownInterruption(reason);
  const failureKind = restarting ? "cancelled" : recoverySource === "turn_lease_expired" ? "turn_lease_expired" : "runtime_exited";
  const stmtActorMeta = ctx.db.raw.prepare(`SELECT id, name, kind, parent_id, status FROM actors WHERE id = ?`);
  const stmtPendingInbox = ctx.db.raw.prepare(
    `SELECT seq, sender_id, kind, payload FROM inbox
     WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql()}
       AND read_urgency != 'next'
       AND ${soonInboxReadySql()}
     ORDER BY seq ASC
     LIMIT 64`,
  );

  for (const item of actors) {
    const actorRow = stmtActorMeta.get(item.id) as
      | {
          id: string;
          name: string;
          kind: string;
          parent_id: string | null;
          status: string;
        }
      | undefined;
    if (!actorRow || actorRow.kind === "command") continue;
    if (ctx.scheduler.getActiveTurn(actorRow.id)) continue;

    const runningAttempt = getRunningTurnAttemptInDb(ctx.db.raw, actorRow.id);

    // `ctx post --end` is committed independently of turn.release. If the
    // worker is killed in that window, keep its already-consumed claim drained
    // and settle every claimed child as completed. Both turnId and leaseEpoch
    // are required so a previous turn can never settle a newer attempt.
    const completedByPostEnd = Boolean(runningAttempt && hasDurableCompletionPostForAttempt(ctx, actorRow, runningAttempt, now));

    if (actorRow.status === "running") {
      ctx.stmts.stmtUpdateActorStatus.run("idle", now, actorRow.id);
      ctx.db.appendSyncAction(
        "actor",
        actorRow.id,
        "upsert",
        {
          id: actorRow.id,
          status: "idle",
          recoverySource,
          reason,
          ...(runningAttempt?.turnId ? { turnId: runningAttempt.turnId } : {}),
        },
        now,
      );
      if (tx) ctx.timers.onActorExited(actorRow.id, "idle", now, tx);
    }

    // Stop settles the attempt before the runner releases the actor. A stale
    // actor status alone is not evidence of a crash or of the owning release.
    if (actorRow.status === "running" && runningAttempt && !completedByPostEnd) {
      execRecordReleaseTurnOutcome(
        ctx,
        {
          releaseSha: runningAttempt.releaseSha?.trim() || "unknown",
          turnId: runningAttempt.turnId,
          actorId: actorRow.id,
          actorKind: actorRow.kind,
          outcomeClass: restarting ? "user_abort" : "local_fault",
          failureKind,
          stepsCompleted: runningAttempt.stepsCompleted,
          replyExcerpt: reason,
          startedAt: runningAttempt.startedAt,
          settledAt: now,
        },
        now,
      );
    }

    // The tool result may never have reached the model. Restore these inputs
    // before the pending scan, including for actors awaiting explicit resume.
    const terminal = isTerminalActorStatus(actorRow.status);
    if (runningAttempt && !terminal && !completedByPostEnd) {
      const restored = restoreInterruptedTakesInTx(ctx.db.raw, actorRow.id, runningAttempt.attemptId);
      emitUndrainedClaimReceiptSyncInTx(ctx.db.raw, actorRow.id, runningAttempt.attemptId, now);
      if (restored && tx) {
        ctx.timers.reconcileSoonInTx(actorRow.id, now, tx);
      }
    }

    if (runningAttempt && completedByPostEnd) {
      const completedBySeq = new Map<number, { attemptNum: number; status: TurnAttemptStatus }>();
      for (const seq of runningAttempt.inboxSeqs) {
        completedBySeq.set(seq, {
          attemptNum: runningAttempt.attemptNum,
          status: "completed",
        });
        ctx.stmts.stmtDrainInbox.run(now, seq);
      }
      settleRecoveredRunningAttemptInTx(ctx, {
        actorId: actorRow.id,
        attemptId: runningAttempt.attemptId,
        attemptStatusBySeq: completedBySeq,
        attemptStatus: "completed",
        reason: "ctx_post_end_recovered",
        recoverySource,
        now,
      });
      if (!terminal) {
        if (tx) ctx.timers.reconcileSoonInTx(actorRow.id, now, tx);
        tx?.onCommit(() => ctx.timers.recheckAfterRelease(actorRow.id));
        const duePending = stmtPendingInbox.all(actorRow.id, now, soonCutoff) as Array<{
          seq: number;
          sender_id: string;
          kind: string;
          payload: string;
        }>;
        if (duePending.length > 0) resumedActorIds.push(actorRow.id);
      }
      continue;
    }

    if (runningAttempt && actorRow.status !== "running") {
      tx?.onCommit(() => ctx.timers.recheckAfterRelease(actorRow.id));
    }
    if (terminal || actorRow.status === "held") {
      if (runningAttempt) {
        settleRecoveredRunningAttemptInTx(ctx, {
          actorId: actorRow.id,
          attemptId: runningAttempt.attemptId,
          attemptStatusBySeq: new Map(),
          attemptStatus: "interrupted",
          reason,
          recoverySource,
          now,
        });
        emitUndrainedClaimReceiptSyncInTx(ctx.db.raw, actorRow.id, runningAttempt.attemptId, now);
      }
      continue;
    }

    type PendingRow = {
      seq: number;
      sender_id: string;
      kind: string;
      payload: string;
    };

    if (!runningAttempt) {
      // Missing durable ownership = unknown ownership (Astra P0-2):
      // Scheduling state was reset to 'idle' above; preserve ALL pending inbox messages untouched
      // (NEVER attribute fresh live-inbox messages to an interrupted attempt or exhaust without
      // proven durable ownership). Wake the actor if it has due pending inbox work.
      const duePending = stmtPendingInbox.all(actorRow.id, now, soonCutoff) as PendingRow[];
      if (duePending.length > 0) {
        resumedActorIds.push(actorRow.id);
      }
      continue;
    }

    // Durable TurnAttempt path: ONLY recover/retry the exact immutable inboxSeqs claimed by this
    // crashed attempt, honoring the attempt's persisted maxAttempts (Astra P1-2).
    const effectiveMaxAttempts = Math.max(1, runningAttempt.maxAttempts);
    const exhaustedRows: PendingRow[] = [];
    const retryingByAttempt = new Map<number, PendingRow[]>();
    const freshRows: PendingRow[] = [];
    const attemptStatusBySeq = new Map<number, { attemptNum: number; status: TurnAttemptStatus }>();
    let maxExhaustedAttempt = effectiveMaxAttempts;

    const claimedRows = selectUndrainedInboxRowsBySeqs(ctx, actorRow.id, runningAttempt.inboxSeqs);
    const claimedSeqs = claimedRows.map((r) => Number(r.seq));
    const priorBySeq = findPriorAttemptsBySeqInDb(ctx.db.raw, actorRow.id, claimedSeqs, runningAttempt.attemptId).priorBySeq;

    for (const row of claimedRows) {
      const seq = Number(row.seq);
      const prior = priorBySeq.get(seq) ?? 0;
      const nextAttempt = prior + 1;
      if (!restarting && nextAttempt >= effectiveMaxAttempts) {
        exhaustedRows.push(row);
        attemptStatusBySeq.set(seq, {
          attemptNum: nextAttempt,
          status: "exhausted",
        });
        if (nextAttempt > maxExhaustedAttempt) maxExhaustedAttempt = nextAttempt;
      } else {
        const group = retryingByAttempt.get(nextAttempt);
        if (group) group.push(row);
        else retryingByAttempt.set(nextAttempt, [row]);
        attemptStatusBySeq.set(seq, {
          attemptNum: nextAttempt,
          status: "interrupted",
        });
      }
    }

    const settledStatus: TurnAttemptStatus = exhaustedRows.length > 0 && retryingByAttempt.size === 0 ? "exhausted" : "interrupted";
    settleRecoveredRunningAttemptInTx(ctx, {
      actorId: actorRow.id,
      attemptId: runningAttempt.attemptId,
      attemptStatusBySeq,
      attemptStatus: settledStatus,
      reason,
      recoverySource,
      now,
    });

    // Check whether any unclaimed due messages (e.g. newly arrived B) remain pending for this actor.
    const claimedSet = new Set(claimedSeqs);
    const duePending = stmtPendingInbox.all(actorRow.id, now, soonCutoff) as PendingRow[];
    for (const row of duePending) {
      if (!claimedSet.has(Number(row.seq))) {
        freshRows.push(row);
      }
    }
    if (claimedRows.length === 0 && freshRows.length === 0) continue;

    const insertRecoveryMessage = (rowsForRecord: readonly PendingRow[], attemptNum: number, isExhausted: boolean) => {
      const seqs = rowsForRecord.map((r) => Number(r.seq));
      const seqAttempts: Record<string, number> = {};
      for (const r of rowsForRecord) {
        const seq = Number(r.seq);
        seqAttempts[String(seq)] = (priorBySeq.get(seq) ?? 0) + 1;
      }
      const msgId = `msg:recovery:${actorRow.id}:${now}:${attemptNum}:${seqs[0]}`;
      const summary = `Turn interrupted (${reason}), attempt ${attemptNum}/${effectiveMaxAttempts} for inbox [${seqs.join(", ")}]`;
      const recoveryMeta = JSON.stringify({
        failed: !restarting,
        aborted: true,
        interrupted: true,
        attemptId: runningAttempt.attemptId,
        turnId: runningAttempt.turnId,
        leaseEpoch: runningAttempt.leaseEpoch,
        turnRetry: {
          attempt: attemptNum,
          maxAttempts: effectiveMaxAttempts,
          inboxSeqs: seqs,
          seqAttempts,
          reason,
          interrupted: true,
          exhausted: isExhausted,
          recoverySource,
          attemptId: runningAttempt.attemptId,
          leaseEpoch: runningAttempt.leaseEpoch,
          ts: now,
        },
      });
      ctx.stmts.stmtInsertMessage.run(
        msgId,
        actorRow.id,
        runningAttempt.turnId,
        "system",
        "turn_interrupted",
        summary,
        null,
        0,
        0,
        now,
        recoveryMeta,
      );
      indexMessageMetaInTx(ctx.db.raw, {
        id: msgId,
        role: "system",
        kind: "turn_interrupted",
        actorId: actorRow.id,
        summary,
        meta: recoveryMeta,
      });
    };

    for (const [attemptNum, groupRows] of [...retryingByAttempt.entries()].sort((a, b) => a[0] - b[0])) {
      insertRecoveryMessage(groupRows, attemptNum, false);
    }

    if (exhaustedRows.length > 0) {
      const exhaustedSeqs = exhaustedRows.map((r) => Number(r.seq));
      insertRecoveryMessage(exhaustedRows, maxExhaustedAttempt, true);
      for (const seq of exhaustedSeqs) {
        ctx.stmts.stmtDrainInbox.run(now, seq);
      }
      if (tx) ctx.timers.reconcileSoonInTx(actorRow.id, now, tx);
      if (!isRetryExhaustedAlertRows(exhaustedRows) && actorRow.id !== RELEASE_CANARY_ACTOR_ID) {
        const targetActorId = resolveEscalationTarget(ctx, actorRow);
        const preview = buildInboxPreview(exhaustedRows);
        const previewText = preview.map((p) => `#${p.seq} (${p.senderId}/${p.kind}): ${p.preview || "(empty)"}`).join("; ");
        const actorLabel = actorRow.name && actorRow.name !== actorRow.id ? `${actorRow.name} (${actorRow.id})` : actorRow.id;
        execInboxPost(
          ctx,
          {
            targetActorId,
            senderId: actorRow.id,
            kind: "alert",
            readUrgency: "now",
            dedupKey: `turn_retry_exhausted:${actorRow.id}:${exhaustedSeqs.slice(0, 32).join(",")}`,
            payload: {
              event: "turn.retry_exhausted",
              priority: "high",
              actorId: actorRow.id,
              actorName: actorRow.name,
              parentId: actorRow.parent_id,
              reason,
              attempts: maxExhaustedAttempt,
              maxAttempts: effectiveMaxAttempts,
              inboxSeqs: exhaustedSeqs,
              inboxPreview: preview,
              recoverySource,
              ts: now,
              text: `ALERT: Turn retry exhausted for ${actorLabel} after ${maxExhaustedAttempt}/${effectiveMaxAttempts} attempts (reason: ${reason}). Affected inbox seq(s): [${exhaustedSeqs.join(", ")}]. Preview: ${previewText}`,
            },
          },
          now,
          tx,
        );
      }
      exhaustedActorIds.push(actorRow.id);
    }

    if (retryingByAttempt.size > 0 || freshRows.length > 0) {
      resumedActorIds.push(actorRow.id);
    }
  }

  return { resumedActorIds, exhaustedActorIds };
}
