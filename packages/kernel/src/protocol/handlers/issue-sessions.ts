import type { GroupCommitTx } from '../../store/group-commit.ts';
import { bindActorIssuesInTx } from './delegate-issue-gate.ts';
import { deliverIssueHandoff } from './issue-handoff.ts';
import { activeLeadIssues, RESUMABLE_ISSUE_SESSION_SQL } from '../../../../store/src/index.ts';
import { statSync } from 'node:fs';
import { reviveIdleWorkerInTx } from '../../store/idle-worker-archive.ts';
import { indexInboxInTx } from '../../store/search-index-writer.ts';
import { makeBadRequest, makeFailedPrecondition, type KernelHandlerContext } from './handler-context.ts';

export function rememberSessionBinding(
  ctx: KernelHandlerContext, issueId: string, actorId: string, role: 'lead' | 'candidate' | 'ephemeral', now: number,
): void {
  const db = ctx.db.raw;
  const prior = db.prepare('SELECT role FROM actor_issue_sessions WHERE actor_id=? AND issue_id=?').get(actorId, issueId) as { role?: string } | undefined;
  // Reusing a worker that already leads or is a candidate on this issue is an
  // idempotent promotion. Other non-helper roles still require an explicit
  // issue update so a one-shot session cannot silently become persistent.
  if (prior?.role !== undefined && prior.role !== 'helper' &&
      !(role === 'lead' && (prior.role === 'lead' || prior.role === 'candidate'))) {
    throw makeFailedPrecondition('Change an existing session via issue.update');
  }
  db.prepare(`UPDATE actor_issue_sessions SET role=?,created_at=?,
      (bound_model,bound_work_dir)=(SELECT model, work_dir FROM actors WHERE id=?)
    WHERE actor_id=? AND issue_id=?`).run(role, now, actorId, actorId, issueId);
}

export function canSpeakForIssue(ctx: KernelHandlerContext, issueId: string, actorId: string): boolean {
  return activeLeadIssues(ctx.db.raw, actorId).has(issueId);
}

function sessionActor(ctx: KernelHandlerContext, issueId: string, actorId: string, now: number) {
  const db = ctx.db.raw;
  const actor = db.prepare(`SELECT a.status,a.model,a.work_dir,b.role,
      (SELECT remote_node_id FROM turn_attempts WHERE actor_id=a.id ORDER BY started_at DESC LIMIT 1) remote,
      json_extract(a.workspace_json,'$.detachedHead') detached
    FROM actors a JOIN actor_issue_sessions b ON b.actor_id=a.id
    WHERE a.id=? AND a.kind='worker' AND b.issue_id=? AND b.role <> 'ephemeral'
      AND (b.role='helper' OR (a.model IS b.bound_model AND a.work_dir IS b.bound_work_dir))
      AND NOT EXISTS (SELECT 1 FROM worktree_leases w WHERE w.actor_id=a.id AND
        (w.status='waiting_node' OR (w.status='active' AND (w.expires_at<=? OR EXISTS (
          SELECT 1 FROM worktree_leases newer WHERE newer.worktree_path=w.worktree_path
          AND newer.lease_epoch>w.lease_epoch)))))`).get(actorId, issueId, now) as
      { status: string; model: string | null; work_dir: string | null; role: string; remote: string | null; detached: string | null } | undefined;
  if (!actor || actor.detached || !['idle','running','waiting','closed','exited'].includes(actor.status)) return null;
  if (!actor.remote && actor.work_dir) {
    try {
      if (!statSync(actor.work_dir).isDirectory()) return null;
    } catch { return null; }
  }
  if (actor.status === 'closed' || actor.status === 'exited') {
    if (ctx.scheduler.getActiveTurn(actorId)) return null;
    // Never revive a kill or an in-flight execution. A successful native
    // turn or retained active view is enough to resume an ended session.
    if (!reviveIdleWorkerInTx(db, actorId, now) && !db.prepare(`UPDATE actors AS a SET status='idle',updated_at=?
      WHERE a.id=? AND ${RESUMABLE_ISSUE_SESSION_SQL}`).run(now, actorId).changes) return null;
    ctx.db.appendSyncAction('actor', actorId, 'upsert', { id: actorId, status: 'idle', updatedAt: now }, now);
  }
  return actor;
}

export function recoverIssueLead(ctx: KernelHandlerContext, issueId: string, actorId: string, now: number) {
  return sessionActor(ctx, issueId, actorId, now)?.role === 'lead';
}

// These informational rows share the initiating transaction. They do not
// run request settlement, notification logic, delegation or wakeup hooks.
export function appendPassiveInbox(
  ctx: KernelHandlerContext, targetActorId: string, senderId: string, kind: string,
  refId: string, payload: Record<string, unknown>, now: number,
): number {
  const body = JSON.stringify(payload);
  const clientMutationId = typeof payload.clientMutationId === 'string' ? payload.clientMutationId : null;
  const dedupKey = typeof payload.dedupKey === 'string'
    ? payload.dedupKey
    : clientMutationId ? `cmid:${clientMutationId}:cc` : null;
  const seq = Number(ctx.stmts.stmtInsertInbox.run(targetActorId, senderId, kind, refId, body,
    'next', now, dedupKey, null, now, now, now).lastInsertRowid);
  indexInboxInTx(ctx.db.raw, { seq, senderId, targetActorId, refId, kind, payload: body, isNew: true });
  return ctx.db.appendSyncAction('inbox', String(seq), 'upsert',
    { seq, senderId, targetActorId, kind, refId, cc: payload.cc, clientMutationId: payload.clientMutationId }, now);
}

export function changeIssueLead(
  ctx: KernelHandlerContext, issueId: string, requested: string | null, now: number,
  source: 'delegate' | 'update' | 'fallback' | 'merge' = 'update', tx?: GroupCommitTx, assignment?: string,
): void {
  const db = ctx.db.raw;
  if (requested !== null && (typeof requested !== 'string' || !requested.trim())) throw makeBadRequest('Invalid leadActorId');
  const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
  const actorId = requested?.trim() && requested.trim() !== 'root' && requested.trim() !== rootRow?.id
    ? requested.trim()
    : null;
  const issue = ctx.stmts.stmtSelectIssue.get(issueId) as { lead_actor_id: string | null; lead_epoch: number };
  const prior = issue.lead_actor_id;
  if (actorId === prior) return;
  if (actorId) bindActorIssuesInTx(db, actorId, [issueId], now, 'add');
  const actor = actorId ? sessionActor(ctx, issueId, actorId, now) : null;
  if (actorId && !actor) throw makeBadRequest('Lead must be a recoverable worker bound to this issue');
  const epoch = issue.lead_epoch + 1;
  const kind = source === 'fallback' ? 'fallback' : !actorId ? 'reset' :
    actor?.role === 'candidate' ? 'promotion' : prior || issue.lead_epoch ? 'handoff' : 'bind';
  db.prepare(`UPDATE actor_issue_sessions SET role='archived' WHERE issue_id=? AND role IN ('lead','candidate')`).run(issueId);
  if (actorId) {
    db.prepare(`INSERT INTO actor_issue_sessions(actor_id,issue_id,role,bound_model,bound_work_dir,fenced_attempt,created_at)
      SELECT ?,?, 'lead', a.model,a.work_dir,
        (SELECT attempt_id FROM turn_attempts WHERE actor_id=a.id AND status='running' LIMIT 1),?
      FROM actors a WHERE a.id=?
      ON CONFLICT(actor_id,issue_id) DO UPDATE SET role='lead',bound_model=excluded.bound_model,
        bound_work_dir=excluded.bound_work_dir,fenced_attempt=excluded.fenced_attempt`).run(actorId, issueId, now, actorId);
  }
  ctx.stmts.stmtSetIssueLead.run(actorId, now, issueId);
  db.prepare(`INSERT INTO issue_session_events (issue_id,epoch,at,kind,prior_id,actor_id,model)
    VALUES (?,?,?,?,?,?,?)`).run(issueId, epoch, now, kind, prior, actorId, actor?.model ?? null);
  ctx.db.appendSyncAction('issue', issueId, 'upsert', { id: issueId, leadActorId: actorId, leadEpoch: epoch, kind }, now);
  if (source === 'merge') return;
  const compact = prior ? db.prepare(`SELECT id,summary FROM messages_meta
    WHERE actor_id=? AND kind='compact' AND json_valid(meta) AND (
      json_extract(meta,'$.issue')=? OR json_extract(meta,'$.issueId')=? OR
      (json_array_length(meta,'$.contextSummary.issueIds')=1 AND json_extract(meta,'$.contextSummary.issueIds[0]')=?)
    ) ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(prior, issueId, issueId, issueId) as
      { id: string; summary: string } | undefined : null;
  const files = db.prepare(`SELECT DISTINCT file_path FROM deliverables WHERE source_kind='issue' AND source_id=?
    AND removed_from_source=0 ORDER BY file_path`).all(issueId).map(row => String(row.file_path));
  deliverIssueHandoff(ctx, issueId, { kind, prior, actorId, epoch, compact: compact ?? null, files, assignment }, now, tx);
}
