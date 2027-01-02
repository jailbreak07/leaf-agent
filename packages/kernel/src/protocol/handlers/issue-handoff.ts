import { ownerInboxSqlPredicate } from '../../../../store/src/index.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { indexInboxInTx } from '../../store/search-index-writer.ts';
import { makeFailedPrecondition, type KernelHandlerContext } from './handler-context.ts';

// Follow only kernel-owned links. User-editable metadata cannot confer access to another issue.
export function resolveIssueIdRedirect(ctx: KernelHandlerContext, issueId: string): string {
  const row = ctx.db.raw.prepare('SELECT target_id FROM issue_merges WHERE source_id=?').get(issueId);
  return row ? String(row.target_id) : issueId;
}

// A new question can arrive while an answer to an earlier one is in flight.
// For a leased actor, only retire inputs that it actually observed.
export function settleIssueInputs(ctx: KernelHandlerContext, issueId: string, sender: string, replySeq: number): void {
  ctx.db.raw.prepare(`UPDATE issue_reply_inputs SET answered_seq=? WHERE answered_seq IS NULL AND issue_id=? AND delivery_seq IN (
    SELECT i.seq FROM inbox i LEFT JOIN turn_attempts t ON t.actor_id=? AND t.status='running'
    WHERE i.ref_id=? AND (i.drained_at IS NOT NULL OR t.attempt_id IS NULL OR EXISTS (
      SELECT 1 FROM turn_attempt_inbox c WHERE c.actor_id=t.actor_id AND c.attempt_id=t.attempt_id AND c.inbox_seq=i.seq
    )))`).run(replySeq, issueId, sender, issueId);
}

// Only the active coordinator's claimed main conversation can follow an explicit create --assign.
// Never recapture a previous turn or an input already dispatched in this turn.
export function attachMainInputs(ctx: KernelHandlerContext, issueId: string, root: string): void {
  ctx.db.raw.prepare(`INSERT OR IGNORE INTO issue_reply_inputs(input_seq,issue_id,delivery_seq)
    SELECT i.seq,?,i.seq FROM turn_attempts t
    JOIN turn_attempt_inbox c ON c.actor_id=t.actor_id AND c.attempt_id=t.attempt_id
    JOIN inbox i ON i.seq=c.inbox_seq
    WHERE t.actor_id=? AND t.status='running' AND i.ref_id IS NULL AND i.target_actor_id=t.actor_id
      AND ${ownerInboxSqlPredicate('i')} AND json_valid(i.payload)
      AND COALESCE(json_extract(i.payload,'$.cc'),0)=0 AND COALESCE(json_extract(i.payload,'$.cancelled'),0)=0
      AND json_extract(i.payload,'$.issueId') IS NULL
      AND NOT EXISTS (SELECT 1 FROM inbox a WHERE a.sender_id=t.actor_id AND a.target_actor_id='user'
        AND a.ref_id IS NULL AND a.seq>i.seq AND a.deliver_at<=a.created_at AND a.kind='message')`).run(issueId, root);
}

interface Handoff {
  kind: string;
  prior: string | null;
  actorId: string | null;
  epoch: number;
  files: string[];
  compact?: { id: string; summary: string } | null;
  mergedIds?: string[];
  branches?: string[];
  requests?: string[];
  assignment?: string;
}

export function deliverIssueHandoff(
  ctx: KernelHandlerContext, issueId: string, handoff: Handoff, now: number, tx?: GroupCommitTx,
): void {
  const db = ctx.db.raw;
  const root = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
  if (!root) throw makeFailedPrecondition('No coordinator for issue handoff');
  const target = handoff.actorId ?? root.id;
  const sources = JSON.stringify(handoff.mergedIds ?? [issueId]);
  const pending = db.prepare(`SELECT p.input_seq,p.delivery_seq,i.target_actor_id FROM issue_reply_inputs p
    JOIN inbox i ON i.seq=p.input_seq JOIN inbox d ON d.seq=p.delivery_seq
    WHERE p.answered_seq IS NULL AND p.issue_id IN (SELECT value FROM json_each(?))
      AND COALESCE(json_extract(i.payload,'$.cancelled'),0)=0
      AND COALESCE(json_extract(d.payload,'$.cancelled'),0)=0
    ORDER BY p.input_seq`).all(sources);
  const refs = pending.map(r => `![[inbox:${r.target_actor_id}:${r.input_seq}]]`);
  const wake = !!(refs.length || handoff.mergedIds || handoff.assignment);
  if (!wake && handoff.kind === 'bind') return;

  // Retire the previous delivery, never rewrite the original address or mutation receipt.
  // This also folds an arbitrary chain of handoffs back to the same original quotes.
  const deliveries = JSON.stringify([...new Set(pending.map(r => Number(r.delivery_seq)))]);
  db.prepare(`UPDATE inbox SET drained_at=? WHERE drained_at IS NULL AND seq IN (SELECT value FROM json_each(?))`)
    .run(now, deliveries);
  const payload = JSON.stringify({
    text: [
      `Issue ${issueId} · ${handoff.kind} · ${handoff.prior ?? root.id} → ${target}`,
      handoff.assignment,
      handoff.mergedIds && `Merged from ${handoff.mergedIds.join(', ')}`,
      handoff.branches?.length && `Check outstanding branches before integration: ${handoff.branches.join(', ')}`,
      ...handoff.requests ?? [], handoff.compact?.summary, ...handoff.files,
      refs.length && 'Pending Owner inputs', ...refs,
    ].filter(Boolean).join('\n'),
    issueHandoff: { ...handoff, refs },
  });
  const seq = Number(ctx.stmts.stmtInsertInbox.run(target, 'system', 'message', issueId, payload,
    wake ? 'now' : 'next', now, null, null, now, now, now).lastInsertRowid);
  db.prepare(`UPDATE issue_reply_inputs SET issue_id=?,delivery_seq=? WHERE input_seq IN (SELECT value FROM json_each(?))`)
    .run(issueId, seq, JSON.stringify(pending.map(r => Number(r.input_seq))));
  indexInboxInTx(db, { seq, senderId: 'system', targetActorId: target, kind: 'message', refId: issueId, payload, isNew: true });
  ctx.db.appendSyncAction('inbox', String(seq), 'upsert',
    { seq, senderId: 'system', targetActorId: target, kind: 'message', refId: issueId }, now);
  if (wake) {
    const notify = () => {
      if (ctx.stmts.stmtSelectUndrainedInboxBySeq.get(target, seq)) {
        ctx.scheduler.notifyInboxEnqueued(target, { reason: 'inbox', refId: issueId, inboxSeq: seq, deliverAt: now, now });
      }
    };
    if (tx) tx.onCommit(notify);
    else notify();
  }
}
