import { statSync } from 'node:fs';
import { reviveIdleWorkerInTx } from '../../store/idle-worker-archive.ts';
import { indexInboxInTx } from '../../store/search-index-writer.ts';
import { makeBadRequest, makeFailedPrecondition, type KernelHandlerContext } from './handler-context.ts';

export function rememberSessionBinding(
  ctx: KernelHandlerContext, issueId: string, actorId: string, role: 'lead' | 'candidate' | 'ephemeral', now: number,
): void {
  const db = ctx.db.raw;
  const prior = db.prepare('SELECT role FROM actor_issue_sessions WHERE actor_id=? AND issue_id=?').get(actorId, issueId) as { role?: string } | undefined;
  if (prior?.role !== 'helper') {
    throw makeFailedPrecondition('Change an existing session via issue.update');
  }
  db.prepare(`UPDATE actor_issue_sessions SET role=?,created_at=?,
      (bound_model,bound_work_dir)=(SELECT model, work_dir FROM actors WHERE id=?)
    WHERE actor_id=? AND issue_id=?`).run(role, now, actorId, actorId, issueId);
}

// A promotion can occur while an old turn of this very actor is still
// running (A -> B -> A). Never transfer authority into that attempt.
export function canSpeakForIssue(ctx: KernelHandlerContext, issueId: string, actorId: string): boolean {
  return !!ctx.db.raw.prepare(`SELECT 1 FROM issues i
    JOIN actor_issue_sessions b ON b.issue_id=i.id AND b.actor_id=i.lead_actor_id
    JOIN actors a ON a.id=b.actor_id
    WHERE i.id=? AND b.actor_id=? AND b.role='lead' AND a.kind='worker'
      AND a.status IN ('idle','running','waiting') AND a.model IS b.bound_model AND a.work_dir IS b.bound_work_dir
      AND NOT EXISTS (SELECT 1 FROM turn_attempts t WHERE t.actor_id=a.id
        AND t.status='running' AND t.attempt_id=b.fenced_attempt)`).get(issueId, actorId);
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
    if (!reviveIdleWorkerInTx(db, actorId, now) && !db.prepare(`UPDATE actors SET status='idle',updated_at=?
      WHERE id=? AND hold_reason IS NULL AND status IN ('closed','exited')
        AND NOT EXISTS (SELECT 1 FROM turn_attempts WHERE actor_id=? AND status='running')
        AND NOT EXISTS (SELECT 1 FROM worktree_leases WHERE actor_id=? AND status IN ('active','waiting_node'))
        AND (EXISTS (SELECT 1 FROM view_entries WHERE actor_id=? AND active=1)
          OR EXISTS (SELECT 1 FROM messages_meta WHERE actor_id=? AND role='assistant'
            AND json_valid(meta) AND length(coalesce(json_extract(meta,'$.externalSessionId'),
              json_extract(meta,'$.conversationId'),json_extract(meta,'$.agySessionId')))>0))`)
      .run(now, actorId, actorId, actorId, actorId, actorId).changes) return null;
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
  source: 'delegate' | 'update' | 'fallback' = 'update',
): void {
  const db = ctx.db.raw;
  if (requested !== null && (typeof requested !== 'string' || !requested.trim())) throw makeBadRequest('Invalid leadActorId');
  const actorId = requested?.trim() ?? null;
  const issue = ctx.stmts.stmtSelectIssue.get(issueId) as { lead_actor_id: string | null; lead_epoch: number };
  const prior = issue.lead_actor_id;
  if (actorId === prior) return;
  const actor = actorId ? sessionActor(ctx, issueId, actorId, now) : null;
  if (actorId && !actor) throw makeBadRequest('Lead must be a recoverable worker bound to this issue');
  const epoch = issue.lead_epoch + 1;
  const kind = source === 'fallback' ? 'fallback' : !actorId ? 'reset' :
    actor?.role === 'candidate' ? 'promotion' : prior || issue.lead_epoch ? 'handoff' : 'bind';
  db.prepare(`UPDATE actor_issue_sessions SET role='archived' WHERE issue_id=? AND role IN ('lead','candidate')`).run(issueId);
  if (actorId) {
    db.prepare(`INSERT INTO actor_issues(actor_id,issue_id,created_at) VALUES (?,?,?)
      ON CONFLICT(actor_id,issue_id) DO NOTHING`).run(actorId, issueId, now);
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
  if (kind === 'bind') return;
  const root = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
  if (!root) throw makeFailedPrecondition('No coordinator for issue handoff');
  const compact = prior ? db.prepare(`SELECT id,summary FROM messages_meta WHERE actor_id=? AND kind='compact'
    ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(prior) : null;
  const files = db.prepare(`SELECT DISTINCT file_path FROM deliverables WHERE source_kind='issue' AND source_id=?
    AND removed_from_source=0 ORDER BY file_path`).all(issueId).map(row => row.file_path);
  const refs = db.prepare(`SELECT target_actor_id,seq FROM inbox WHERE ref_id=? AND sender_id='user'
    AND kind='issue_say' AND json_valid(payload) AND COALESCE(json_extract(payload,'$.cc'),0)=0
    ORDER BY seq DESC LIMIT 6`).all(issueId).reverse().map(row => `![[inbox:${row.target_actor_id}:${row.seq}]]`);
  appendPassiveInbox(ctx, actorId ?? root.id, 'system', 'message', issueId, {
    text: [`Issue ${issueId} · ${kind} · ${prior ?? root.id} → ${actorId ?? root.id}`,
      compact?.summary, ...files, ...refs].filter(Boolean).join('\n'),
    issueHandoff: { kind, prior, actorId, epoch, compact: compact ?? null, files, refs },
  }, now);
}
