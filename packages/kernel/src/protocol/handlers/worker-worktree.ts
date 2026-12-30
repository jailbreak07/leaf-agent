import { parseActorWorkspaceBindingJson } from '../../../../platform/src/index.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import type { KernelRequest } from '../types.ts';
import { execActorHold } from './actors-state.ts';
import { makeInvalidParams, type KernelHandlerContext } from './handler-context.ts';

type WorktreeRequest = Extract<KernelRequest, { op: 'actor.worktree' }>;

// The coordinator holds the host publication lock across this CAS and Git
// removal. Check all bindings, including secondary ones, at the write boundary.
const DETACHABLE = `
  SELECT 1 FROM actors a
  WHERE a.id = ? AND a.kind = 'worker' AND a.status = 'idle' AND a.read_only = 0
    AND a.workspace_json = ? AND a.work_dir = ? AND a.updated_at = ?
    AND EXISTS (SELECT 1 FROM issues WHERE id = a.issue_id AND status IN ('done','cancelled'))
    AND NOT EXISTS (
      SELECT 1 FROM actor_issues ai LEFT JOIN issues i ON i.id = ai.issue_id
      WHERE ai.actor_id = a.id AND (i.id IS NULL OR i.status NOT IN ('done','cancelled'))
    )
    AND NOT EXISTS (SELECT 1 FROM issues WHERE assignee_id = a.id AND status NOT IN ('done','cancelled'))
    AND NOT EXISTS (SELECT 1 FROM owner_requests r WHERE r.resolved_at IS NULL AND
      (r.sender_id = a.id OR r.issue_id = a.issue_id OR r.issue_id IN
       (SELECT issue_id FROM actor_issues WHERE actor_id = a.id)))
    AND NOT EXISTS (SELECT 1 FROM inbox WHERE target_actor_id = a.id AND drained_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM actor_waits WHERE status = 'waiting' AND
      (actor_id = a.id OR (wait_kind = 'agent' AND target_id = a.id)))
    AND NOT EXISTS (SELECT 1 FROM turn_attempts WHERE actor_id = a.id AND status = 'running')
    AND NOT EXISTS (SELECT 1 FROM worktree_leases WHERE status IN ('active','waiting_node')
      AND (actor_id = a.id OR worktree_path = a.work_dir OR branch IN (?, ?)))
    AND NOT EXISTS (
      SELECT 1 FROM actors b WHERE b.id != a.id AND b.status NOT IN ('killed','closed','exited')
        AND (b.parent_id = a.id OR b.work_dir = a.work_dir OR
          substr(b.work_dir, 1, length(a.work_dir)+1) IN (a.work_dir || '/', a.work_dir || char(92)) OR
          json_extract(b.workspace_json, '$.root') = a.work_dir OR
          json_extract(b.workspace_json, '$.branch') IN (?, ?))
    )
`;

export function updateWorkerWorktree(ctx: KernelHandlerContext, req: WorktreeRequest, tx: GroupCommitTx) {
  const { actorId, workspaceJson } = req;
  const ws = parseActorWorkspaceBindingJson(workspaceJson);
  if (!actorId || ws?.kind !== 'worktree') throw makeInvalidParams('Expected a worker worktree binding');
  const db = ctx.db.raw;
  const now = Date.now();
  const detached = JSON.parse(workspaceJson).detachedHead;
  if (req.action === 'detach') {
    const { head, repoKey, treeKey } = req;
    if (detached || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
        ![repoKey, treeKey].every(key => /^\d+:\d+$/.test(key))) return { updated: false };
    const ref = 'refs/heads/' + ws.branch;
    if (ctx.scheduler.getActiveTurn(actorId) ||
        !db.prepare(DETACHABLE).get(actorId, workspaceJson, ws.root, req.updatedAt, ws.branch, ref, ws.branch, ref)) {
      return { updated: false };
    }
    // Keep the binding, scope and original base OID. Publish the recovery
    // anchor before removal, without making this actor appear newly active.
    db.prepare(`UPDATE actors SET workspace_json = json_set(workspace_json,
      '$.detachedHead', ?, '$.detachedRepo', ?, '$.detachedTree', ?) WHERE id = ?`)
      .run(head, repoKey, treeKey, actorId);
  } else {
    if (!detached || !ctx.scheduler.hasLiveTurnLease(actorId, req.turnId, req.leaseEpoch, now) ||
        !db.prepare(`SELECT 1 FROM actors WHERE id = ? AND kind = 'worker' AND status IN ('running','idle')
          AND workspace_json = ? AND work_dir = ?`).get(actorId, workspaceJson, ws.root)) return { updated: false };
    if (req.action === 'hold') {
      const reason = String(req.reason).slice(0, 600);
      db.prepare('UPDATE actors SET status_line = ? WHERE id = ?').run(reason, actorId);
      execActorHold(ctx, actorId, reason, now, { holdReason: 'recovery_gate' }, tx);
      return { updated: true };
    }
    if (req.action !== 'attach') throw makeInvalidParams('Invalid worktree action');
    db.prepare(`UPDATE actors SET workspace_json = json_remove(workspace_json,
      '$.detachedHead', '$.detachedRepo', '$.detachedTree') WHERE id = ?`).run(actorId);
  }
  ctx.db.appendSyncAction('actor', actorId, 'upsert', { id: actorId, workspaceDetached: req.action === 'detach' }, now);
  return { updated: true };
}
