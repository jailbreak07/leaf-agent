import {
  PENDING_CHAT_INPUT_SQL,
  PENDING_INBOX_TIMER_SQL,
  PENDING_SCHEDULED_INBOX_SQL,
  isOwnerInboxMessage,
} from '../../../../../store/src/index.ts';
import type { GroupCommitTx } from '../../../store/group-commit.ts';
import { deleteInboxFtsInTx } from '../../../store/search-index-writer.ts';
import {
  STOP_ROUTING_COLUMNS,
  TASK_DIRECTORY_INPUT_SQL,
  recordInboxTakeInTx,
  settleRunningTurnAttemptOnReleaseInTx,
  type ClaimedInputRoute,
} from '../../../scheduler/turn-attempts.ts';
import type { PendingChatScope } from '../../types.ts';
import type { KernelHandlerContext } from '../handler-context.ts';
import { restoreAnsweredOwnerRequestsForCancelledInboxInTx } from '../issue-requests.ts';
import {
  makePermissionDeniedError,
  requirePlatformCaller,
  resolveCallerIdentity,
  type KernelCallerIdentity,
} from '../subtree-authz.ts';
import { assertInboxLeaseInTx, type InboxExecutionLease } from './inbox-authz-and-lease.ts';

/** Serialize Stop with post/acquire. A mixed claim loses its lease, but only
 * the selected deliveries are consumed. The remaining inputs can be claimed again. */
export function cancelPendingChatInTx(
  ctx: KernelHandlerContext,
  actorId: string,
  scope: PendingChatScope,
  reason: string,
  now: number,
) {
  const db = ctx.db.raw;
  const conversation = scope !== 'all' && 'issueId' in scope ? scope : null;
  const through = scope !== 'all' && 'through' in scope ? Math.min(scope.through, now) : now;
  const ids = conversation?.clientMutationIds ?? [];
  const current = ctx.scheduler.getActiveTurn(actorId);
  // Match the immutable local claim or the dispatcher's remote CAS snapshot.
  const remote = !current && scope !== 'all' ? scope.remoteTurn : undefined;
  const routes =
    current?.claimedRoutes ??
    (remote
      ? (db
          .prepare(
            `SELECT ${STOP_ROUTING_COLUMNS} FROM inbox WHERE target_actor_id = ?
              AND seq IN (SELECT value FROM json_each(?))`,
          )
          .all(actorId, JSON.stringify(remote.inboxSeqs)) as ClaimedInputRoute[])
      : []);
  // A dedicated worker can resume with an empty claim or an untagged
  // continuation. Never infer issue ownership for a coordinator or main chat.
  const boundWorker =
    conversation?.issueId &&
    !conversation.onlyInflight &&
    (current || remote) &&
    routes.every((row) => row.ref_id === null && !row.main_chat) &&
    db
      .prepare(`SELECT 1 FROM actors a WHERE a.id=? AND a.kind='worker'
        AND (a.issue_id=? OR EXISTS (SELECT 1 FROM actor_issues WHERE actor_id=a.id AND issue_id=?))
        AND (a.issue_id IS NULL OR a.issue_id=?)
        AND NOT EXISTS (SELECT 1 FROM actor_issues WHERE actor_id=a.id AND issue_id!=?)`)
      .get(actorId, conversation.issueId, conversation.issueId, conversation.issueId, conversation.issueId);
  // A delayed Stop may find a new local or remote claim. Use the sender's
  // snapshot, never the writer's wall clock, to bound owner chat inputs.
  const limit = scope !== 'all' ? scope.throughInboxSeq : undefined;
  const observed = scope !== 'all' && scope.observedTurnId && scope.observedTurnId === (current ?? remote)?.turnId;
  const selected = routes
    .filter((row) => {
      if (row.created_at > through) return false;
      const inflight = row.mutation_id !== null && ids.includes(row.mutation_id);
      if ((row.main_chat || row.chat_bound) && limit !== undefined && row.seq > limit && !observed && !inflight) {
        return false;
      }
      if (!conversation) return true;
      if (row.passive_cc && !inflight && !observed && routes.some(r => !r.passive_cc)) return false;
      if (boundWorker) return true;
      if (row.ref_id !== conversation.issueId || (row.ref_id === null && !row.main_chat)) return false;
      return !conversation.onlyInflight || inflight;
    })
    .map((row) => row.seq);
  const stopUnscoped =
    !conversation && (limit === undefined || !routes.length) && current && current.startedAt <= through;
  const active =
    current && (selected.length || (boundWorker && !routes.length) || stopUnscoped) ? current : undefined;
  // R59: Stopping an active conversation turn only consumes its claimed inputs
  // (plus any aborted in-flight sends), preserving queued steering messages.
  const matchedActive = Boolean(active || (remote && selected.length > 0));
  // Direct worker interrupts can stop the claim, never queued follow-ups.
  const activeOnly = scope !== 'all' && 'activeOnly' in scope;
  const drainPending = !activeOnly && (!conversation || !matchedActive || ids.length > 0);
  // An aborted POST can have committed after the snapshot. Only its exact
  // mutation ID may cross the limit. Never consume queued steering on active Stop.
  const pendingLimit = conversation?.onlyInflight || matchedActive ? -1 : limit ?? Number.MAX_SAFE_INTEGER;
  const pendingFilter = conversation
    ? `AND ref_id IS ? AND (seq <= ? OR dedup_key IN (SELECT 'cmid:' || value FROM json_each(?)))`
    : '';
  const pendingArgs = conversation ? [conversation.issueId, pendingLimit, JSON.stringify(ids)] : [];
  const rows = drainPending
    ? db
        .prepare(
          `UPDATE inbox SET drained_at = ? WHERE target_actor_id = ? AND drained_at IS NULL
           AND ((${PENDING_CHAT_INPUT_SQL} AND created_at <= ? ${pendingFilter})
             OR seq IN (SELECT value FROM json_each(?))) RETURNING seq`,
        )
        .all(now, actorId, through, through, ...pendingArgs, JSON.stringify(selected))
    : db
        .prepare(
          `UPDATE inbox SET drained_at = ? WHERE target_actor_id = ? AND drained_at IS NULL
           AND seq IN (SELECT value FROM json_each(?)) RETURNING seq`,
        )
        .all(now, actorId, JSON.stringify(selected));
  const seqs = rows.map((row) => Number(row.seq));
  if (drainPending && conversation?.issueId && ids.length) {
    const idsJson = JSON.stringify(ids);
    const extra = db
      .prepare(
        `UPDATE inbox SET drained_at = ? WHERE ref_id = ? AND kind = 'issue_say' AND drained_at IS NULL
         AND dedup_key IN (SELECT 'cmid:' || value FROM json_each(?) UNION ALL SELECT 'cmid:' || value || ':cc' FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM turn_attempt_inbox tai WHERE tai.inbox_seq = inbox.seq AND tai.status = 'running')
         RETURNING seq, read_urgency`,
      )
      .all(now, conversation.issueId, idsJson, idsJson) as Array<{ seq: number; read_urgency: string }>;
    for (const r of extra) if (r.read_urgency !== 'next') seqs.push(Number(r.seq));
  }
  // A previous API tool step already wrote the input into the model's prefix.
  // Stopping this reply cancels the claim but leaves that history in place.
  const keepHistory =
    active && conversation
      ? new Set(
          db
            .prepare(
              `SELECT s.value AS seq FROM json_each(?) s
               JOIN messages_meta m ON m.id = 'inbox:' || ? || ':' || s.value
               WHERE m.actor_id = ? AND EXISTS (
                 SELECT 1 FROM messages_meta a WHERE a.actor_id = m.actor_id AND a.turn_id = m.turn_id
                   AND a.kind = 'assistant' AND json_extract(a.meta, '$.runtimeMode') = 'api'
               )`,
            )
            .all(JSON.stringify(selected), actorId, actorId)
            .map((row) => Number(row.seq)),
        )
      : undefined;
  if (seqs.length) {
    db.prepare(`DELETE FROM issue_reply_inputs WHERE delivery_seq IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(seqs));
    const restorable = keepHistory ? seqs.filter((seq) => !keepHistory.has(seq)) : seqs;
    restoreAnsweredOwnerRequestsForCancelledInboxInTx(ctx, restorable, now);
  }
  let fenced = 0;
  const markRowCancelled = db.prepare(
    `UPDATE inbox SET payload = json_set(
       CASE WHEN json_valid(payload) AND json_type(payload) = 'object' THEN payload
            ELSE json_object('body', payload) END,
       '$.cancelled', json('true')
     ) WHERE seq = ?`,
  );
  const cancelledMarked = new Set<number>();
  if (ids.length) {
    const seqSet = new Set(seqs),
      scopeActor = conversation?.issueId ? '' : actorId,
      scopeIssue = conversation?.issueId ?? '';
    const checkPrior = conversation?.issueId
      ? db.prepare(`SELECT seq, drained_at FROM inbox WHERE ref_id = ? AND kind = 'issue_say' AND dedup_key = ? LIMIT 1`)
      : db.prepare(`SELECT seq, drained_at FROM inbox WHERE target_actor_id = ? AND ref_id IS NULL AND dedup_key = ? LIMIT 1`);
    const hasFence = db.prepare(
      `SELECT 1 FROM cancelled_chat_inputs WHERE actor_id = ? AND issue_id = ? AND mutation_id = ?`,
    );
    const markFence = db.prepare(
      `INSERT OR IGNORE INTO cancelled_chat_inputs (actor_id, issue_id, mutation_id, cancelled_at) VALUES (?, ?, ?, ?)`,
    );
    const markCcCancelled = conversation?.issueId
      ? db.prepare(
          `UPDATE inbox SET drained_at = COALESCE(drained_at, ?), payload = json_set(
             CASE WHEN json_valid(payload) AND json_type(payload) = 'object' THEN payload
                  ELSE json_object('body', payload) END,
             '$.cancelled', json('true')
           ) WHERE ref_id = ? AND kind = 'issue_say' AND dedup_key = ? RETURNING seq`,
        )
      : null;
    for (const id of ids) {
      const prior = checkPrior.get(conversation?.issueId ?? actorId, `cmid:${id}`) as
        | { seq: number; drained_at: number | null }
        | undefined;
      const priorSeq = prior ? Number(prior.seq) : 0,
        wasCancelledHere = prior ? seqSet.has(priorSeq) : false;
      const alreadyFenced = Boolean(hasFence.get(scopeActor, scopeIssue, id));
      if (prior && prior.drained_at !== null && !wasCancelledHere && !alreadyFenced) continue;
      markFence.run(scopeActor, scopeIssue, id, now);
      fenced += 1;
      if (prior && (wasCancelledHere || alreadyFenced) && !keepHistory?.has(priorSeq)) {
        markRowCancelled.run(priorSeq);
        deleteInboxFtsInTx(db, priorSeq);
        cancelledMarked.add(priorSeq);
        const cancelledCcRows = markCcCancelled?.all(now, conversation!.issueId, `cmid:${id}:cc`) as
          | Array<{ seq: number }>
          | undefined;
        if (cancelledCcRows) {
          for (const ccRow of cancelledCcRows) deleteInboxFtsInTx(db, Number(ccRow.seq));
        }
        if (wasCancelledHere) {
          ctx.db.appendSyncAction('inbox', String(priorSeq), 'delete', { id: String(priorSeq), cancelled: true, reason }, now);
        }
      }
    }
  }
  const selectedSet = new Set(selected);
  for (const seq of seqs) {
    if (cancelledMarked.has(seq) || selectedSet.has(seq) || keepHistory?.has(seq)) continue;
    markRowCancelled.run(seq);
    deleteInboxFtsInTx(db, seq);
    cancelledMarked.add(seq);
  }
  settleCancelledInputs(ctx, actorId, seqs, selected, active, reason, now, keepHistory);
  return {
    active,
    cancelled: seqs.length,
    selected,
    fenced,
    remoteTurnId: selected.length ? remote?.turnId : undefined,
  };
}

export function settleCancelledInputs(
  ctx: KernelHandlerContext,
  actorId: string,
  seqs: number[],
  selected: number[],
  active: ReturnType<KernelHandlerContext['scheduler']['getActiveTurn']>,
  reason: string,
  now: number,
  keepHistory?: ReadonlySet<number>,
) {
  const db = ctx.db.raw;
  if (seqs.length) {
    // A previous tool step may already have persisted the shared prompt. Retire
    // only the cancelled inputs so siblings resume with their existing progress.
    for (const seq of seqs) {
      if (!keepHistory?.has(seq)) ctx.stmts.stmtDeactivateViewEntry.run(now, actorId, `inbox:${actorId}:${seq}`);
    }
    ctx.db.appendSyncAction(
      'inbox',
      seqs.join(','),
      'event',
      { drained: seqs.length, seqs, cancelled: true, reason },
      now,
    );
  }
  if (active) {
    // Release siblings without a cancellation cause. The terminal attempt guard
    // rejects a stale final boundary trying to drain the original full batch.
    db.prepare(
      `UPDATE turn_attempt_inbox SET status = 'released', updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'
         AND inbox_seq NOT IN (SELECT value FROM json_each(?))`,
    ).run(now, actorId, active.attemptId, JSON.stringify(selected));
    settleRunningTurnAttemptOnReleaseInTx(db, {
      actorId,
      turnId: active.turnId,
      leaseEpoch: active.leaseEpoch,
      now,
      status: 'released',
      failureReason: reason,
    });
  }
}

// An ordinary drain at/after deliver_at acknowledges receipt and must still
// allow periodic rearming. Cancellation must win *before* that boundary.
export function execInboxDrain(
  ctx: KernelHandlerContext,
  seqs: number[],
  now: number,
  options: {
    ownerActorId?: string;
    caller?: KernelCallerIdentity;
    lease?: InboxExecutionLease;
    tx?: GroupCommitTx;
    cancellation?: { tx: GroupCommitTx; listed: boolean };
  } = {},
): { drained: number; syncSeq: number; cancelled?: boolean } {
  const { ownerActorId, caller, lease = {}, cancellation } = options;
  const resolvedCaller = resolveCallerIdentity(ctx.db.raw, caller);
  let trimmedOwner =
    typeof ownerActorId === 'string' && ownerActorId.trim() ? ownerActorId.trim() : null;

  if (resolvedCaller && !resolvedCaller.isRoot) {
    if (trimmedOwner && trimmedOwner !== resolvedCaller.callerActorId) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot drain inbox for "${trimmedOwner}"`,
      );
    }
    trimmedOwner = resolvedCaller.callerActorId;
  }

  // Control-plane drains can specify an owner without acting as that actor.
  // A worker with a durable attempt stays fenced even after scheduler teardown.
  const actorId = resolvedCaller?.callerActorId ?? trimmedOwner ?? '';
  const explicitLease = lease.turnId !== undefined || lease.leaseEpoch !== undefined;
  let attemptId: string | undefined;
  if (
    explicitLease ||
    (resolvedCaller &&
      !resolvedCaller.isRoot &&
      (ctx.scheduler.getActiveTurn(actorId) ||
        ctx.db.raw.prepare('SELECT 1 FROM turn_attempts WHERE actor_id = ? LIMIT 1').get(actorId)))
  ) {
    attemptId = assertInboxLeaseInTx(ctx, 'drain', actorId, lease, now);
  }

  // A leased ctx inbox --take cannot change the running tools' directory.
  // Leave other tasks (and ordinary input during a scoped task) for a fresh claim.
  if (attemptId && !cancellation) {
    const scoped = ctx.db.raw
      .prepare(
        `SELECT 1 FROM inbox
         WHERE seq IN (SELECT inbox_seq FROM turn_attempt_inbox WHERE attempt_id = ?)
           AND ${TASK_DIRECTORY_INPUT_SQL} LIMIT 1`,
      )
      .get(attemptId);
    if (scoped) return { drained: 0, syncSeq: 0 };
    const reserved = ctx.db.raw
      .prepare(
        `SELECT seq FROM inbox
         WHERE seq IN (SELECT value FROM json_each(?)) AND ${TASK_DIRECTORY_INPUT_SQL}`,
      )
      .all(JSON.stringify(seqs));
    if (reserved.length) {
      const held = new Set(reserved.map((row) => Number(row.seq)));
      seqs = seqs.filter((seq) => !held.has(seq));
    }
  }

  const resolvedRootOwner =
    trimmedOwner === 'root'
      ? ((ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined)?.id ?? null)
      : null;

  // Match the Gateway list for settings. CLI senders can also withdraw a
  // scheduled owner request. Guard each write, rolling back the whole key
  // if any selected occurrence already fired or changed ownership.
  const cancelTimer =
    cancellation &&
    ctx.db.raw.prepare(`
      UPDATE inbox SET drained_at = ?, payload = json_set(
        CASE WHEN json_valid(payload) AND json_type(payload) = 'object' THEN payload
             ELSE json_object('body', payload) END,
        '$.cancelled', json('true')
      ) WHERE seq = ?
        AND (? IS NULL OR sender_id = ? OR sender_id = ?)
        AND ${cancellation.listed ? PENDING_INBOX_TIMER_SQL : PENDING_SCHEDULED_INBOX_SQL}
    `);

  let drained = 0;
  const drainedSeqs: number[] = [];
  for (const seq of seqs) {
    let changes = 0;
    if (cancelTimer) {
      changes = Number(cancelTimer.run(now, seq, trimmedOwner, trimmedOwner, resolvedRootOwner, now).changes);
      if (!changes) {
        if (cancellation?.listed && seqs.length === 1) return { drained: 0, syncSeq: 0, cancelled: false };
        throw Object.assign(new Error('Timer already due or changed. Refresh with ctx ps --timers.'), {
          code: 'CONFLICT',
        });
      }
    } else if (trimmedOwner) {
      changes = Number(
        ctx.stmts.stmtDrainInboxScoped.run(now, seq, trimmedOwner, trimmedOwner, now).changes,
      );
      if (changes === 0 && resolvedRootOwner && resolvedRootOwner !== trimmedOwner) {
        changes = Number(
          ctx.stmts.stmtDrainInboxScoped.run(now, seq, resolvedRootOwner, resolvedRootOwner, now).changes,
        );
      }
    } else {
      changes = Number(ctx.stmts.stmtDrainInbox.run(now, seq).changes);
    }
    if (changes > 0) {
      drained += changes;
      drainedSeqs.push(seq);
    }
  }
  if (drainedSeqs.length > 0) {
    if (!cancellation) {
      for (const seq of drainedSeqs) {
        const inboxRow = ctx.stmts.stmtSelectInboxTargetAndCreatedBySeq.get(seq) as
          | {
              target_actor_id: string;
              sender_id: string;
              kind: string;
              ref_id: string | null;
              created_at: number;
              deliver_at: number | null;
            }
          | undefined;
        if (!inboxRow || !inboxRow.target_actor_id || inboxRow.target_actor_id === 'user') continue;
        const createdAt = Number(inboxRow.created_at ?? 0);
        const deliverAt = Number(inboxRow.deliver_at ?? createdAt);
        // Pre-due cancellations (drained_at < deliver_at) are not consumption events.
        if (deliverAt > createdAt && now < deliverAt) continue;
        const inboxCreatedAt = Number.isSafeInteger(createdAt) && createdAt > 0 ? createdAt : null;
        const targetId = inboxRow.target_actor_id;
        const res = ctx.stmts.stmtStampUserMessageConsumedAt.run(
          now,
          inboxCreatedAt,
          `inbox:${targetId}:${seq}`,
          targetId,
        );
        if (Number(res.changes) === 0 && targetId === 'root' && resolvedRootOwner && resolvedRootOwner !== 'root') {
          ctx.stmts.stmtStampUserMessageConsumedAt.run(
            now,
            inboxCreatedAt,
            `inbox:${resolvedRootOwner}:${seq}`,
            resolvedRootOwner,
          );
        }
        // Publish a live receipt update for consumed Owner messages so connected consoles
        // receive `receipt.readAt` immediately (including mid-turn `ctx inbox --take` drains).
        if (isOwnerInboxMessage({ senderId: inboxRow.sender_id, kind: inboxRow.kind })) {
          ctx.db.appendSyncAction(
            'inbox',
            String(seq),
            'upsert',
            {
              receiptOnly: true,
              senderId: inboxRow.sender_id,
              kind: inboxRow.kind,
              targetActorId: targetId,
              ...(inboxRow.ref_id ? { refId: inboxRow.ref_id } : {}),
            },
            now,
          );
        }
      }
    }
    if (options.tx) {
      const targets = ctx.db.raw
        .prepare(
          `SELECT DISTINCT target_actor_id FROM inbox
           WHERE seq IN (SELECT value FROM json_each(?)) AND read_urgency = 'soon'`,
        )
        .all(JSON.stringify(drainedSeqs));
      for (const row of targets) ctx.timers.reconcileSoonInTx(String(row.target_actor_id), now, options.tx);
    }
    if (attemptId && !cancellation) {
      recordInboxTakeInTx(ctx.db.raw, actorId, attemptId, drainedSeqs, now);
    }
    // F03: Pre-due cancellation (`drained_at < deliver_at`) immediately obsoletes any attached
    // open `owner_requests` row; ordinary post-delivery drains (`drained_at >= deliver_at`) are untouched.
    const ph = drainedSeqs.map(() => '?').join(', ');
    ctx.db.raw
      .prepare(
        `UPDATE owner_requests
         SET resolved_at = ?,
             resolved_reason = 'obsolete',
             resolved_by = ?
         WHERE inbox_seq IN (${ph})
           AND resolved_at IS NULL
           AND EXISTS (
             SELECT 1 FROM inbox ib
             WHERE ib.seq = owner_requests.inbox_seq
               AND ib.drained_at IS NOT NULL
               AND ib.drained_at < ib.deliver_at
           )`,
      )
      .run(now, resolvedCaller?.callerActorId ?? trimmedOwner ?? 'system', ...drainedSeqs);
  }
  if (cancellation) {
    for (const seq of drainedSeqs) deleteInboxFtsInTx(ctx.db.raw, seq);
    cancellation.tx.onCommit(() => {
      for (const seq of drainedSeqs) ctx.timers.cancelInboxSeq(seq);
    });
  }
  const reportedSeqs = trimmedOwner || explicitLease ? drainedSeqs : seqs;
  const syncSeq = ctx.db.appendSyncAction(
    'inbox',
    reportedSeqs.join(','),
    'event',
    {
      drained,
      seqs: reportedSeqs,
      // Attribute a leased inbox --take to the exact turn. Earlier posts cannot
      // acknowledge a question the actor is only now taking from its inbox.
      ...(!cancellation && explicitLease && drainedSeqs.length
        ? {
            actorId,
            turnId: lease.turnId,
            leaseEpoch: lease.leaseEpoch,
            takenThrough: (ctx.db.raw.prepare('SELECT MAX(seq) AS seq FROM inbox').get() as { seq: number }).seq,
          }
        : {}),
    },
    now,
  );
  return { drained, syncSeq, ...(cancellation ? { cancelled: true } : {}) };
}

export function execInboxSeen(
  ctx: KernelHandlerContext,
  seqs: number[],
  now: number,
  caller?: KernelCallerIdentity,
): { seen: number; syncSeq: number } {
  requirePlatformCaller(ctx.db.raw, caller, 'inbox.seen');
  let seen = 0;
  for (const seq of seqs) {
    const res = ctx.stmts.stmtMarkInboxSeen.run(now, seq, now);
    seen += Number(res.changes);
  }
  const syncSeq = ctx.db.appendSyncAction('inbox', seqs.join(','), 'event', { seen, seqs }, now);
  return { seen, syncSeq };
}
