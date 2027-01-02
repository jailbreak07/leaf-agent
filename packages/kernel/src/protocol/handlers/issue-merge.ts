import { isClosedIssueStatus, requireValidIssueId } from '../../../../store/src/index.ts';
import { indexDeliverableRowInTx } from '../../store/deliverables-sync/rows.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import type { IssueMergeInput } from '../types.ts';
import { makeFailedPrecondition, makeInvalidParams, type KernelHandlerContext } from './handler-context.ts';
import { deliverIssueHandoff, resolveIssueIdRedirect } from './issue-handoff.ts';
import { changeIssueLead, recoverIssueLead } from './issue-sessions.ts';
import { execIssueUpdate } from './issues.ts';
import { requirePlatformCaller, type KernelCallerIdentity } from './subtree-authz.ts';

function linkDeliverables(ctx: KernelHandlerContext, sourceId: string, targetId: string, files: Set<string>) {
  const db = ctx.db.raw;
  // Keep old URLs, provenance and the canonical FTS body intact. The new
  // index entry is independent of subsequent edits to the destination body.
  const rows = db.prepare(`SELECT rowid,* FROM deliverables WHERE source_kind='issue' AND source_id=?
    AND removed_from_source=0 ORDER BY at DESC,rowid DESC`).all(sourceId);
  for (const row of rows) {
    const filePath = String(row.file_path);
    files.add(filePath);
    const added = db.prepare(`INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,
        file_role,message_id,from_actor,produced_by_actor_id,at,from_feed,title,human_exposed_at,content_hash,version_hash)
      SELECT source_kind,?,(SELECT COALESCE(MAX(file_n),-1)+1 FROM deliverables WHERE source_kind='issue' AND source_id=?),
        file_path,file_name,file_format,file_role,'merge:'||source_id||':'||message_id,from_actor,produced_by_actor_id,
        at,from_feed,title,human_exposed_at,content_hash,version_hash FROM deliverables WHERE rowid=?
        AND NOT EXISTS (SELECT 1 FROM deliverables WHERE source_kind='issue' AND source_id=? AND file_path=?
          AND removed_from_source=0) RETURNING rowid,file_n`).get(targetId, targetId, row.rowid, targetId, filePath);
    if (added) indexDeliverableRowInTx(db, {
      rowid: Number(added.rowid), sourceKind: 'issue', sourceId: targetId, fileN: Number(added.file_n),
      filePath, fileName: String(row.file_name), fromActor: String(row.from_actor), title: String(row.title),
      preExtractedBody: null,
    });
  }
}

export function execIssueMerge(
  ctx: KernelHandlerContext, input: IssueMergeInput, now: number, tx: GroupCommitTx, caller?: KernelCallerIdentity,
) {
  const db = ctx.db.raw;
  requirePlatformCaller(db, caller, 'issue.merge');
  const targetId = requireValidIssueId(input?.targetId);
  if (!targetId || !Array.isArray(input.sourceIds) || !input.sourceIds.length) {
    throw makeInvalidParams('issue.merge requires sourceIds[] and targetId');
  }
  const target = ctx.stmts.stmtSelectIssue.get(targetId);
  if (!target || isClosedIssueStatus(String(target.status)) || resolveIssueIdRedirect(ctx, targetId) !== targetId) {
    throw makeFailedPrecondition('Merge destination must be an open issue');
  }
  const mergedIds: string[] = [];
  for (const raw of input.sourceIds) {
    const id = requireValidIssueId(raw);
    if (!id || id === targetId || !ctx.stmts.stmtSelectIssueIdExists.get(id)) {
      throw makeInvalidParams('Each source must exist and differ from the destination');
    }
    const destination = resolveIssueIdRedirect(ctx, id);
    if (destination === targetId || mergedIds.includes(id)) continue;
    if (destination !== id) throw makeFailedPrecondition(`${id} already merged into ${destination}`);
    mergedIds.push(id);
  }
  if (!mergedIds.length) return { targetId, mergedIds, seq: null };
  const root = ctx.stmts.stmtSelectRootActor.get();
  if (!root) throw makeFailedPrecondition('No coordinator for issue merge');
  let actorId = target.lead_actor_id as string | null;
  if (actorId && !recoverIssueLead(ctx, targetId, actorId, now)) {
    changeIssueLead(ctx, targetId, null, now, 'fallback', tx);
    actorId = null;
  }
  const files = new Set<string>();
  const requests: string[] = [];
  const branches = new Set<string>();
  let expose = false;
  for (const id of mergedIds) {
    const source = ctx.stmts.stmtSelectIssue.get(id)!;
    expose ||= source.owner_exposed_at != null;
    for (const q of db.prepare(`SELECT request_num,summary FROM owner_requests
        WHERE issue_id=? AND resolved_at IS NULL ORDER BY request_num`).all(id)) {
      requests.push(`${id} Q${q.request_num} closed by merge. Review before reissuing: ${q.summary}`);
    }
    for (const row of db.prepare(`SELECT a.id,json_extract(a.workspace_json,'$.branch') branch,w.branch leased
        FROM actors a LEFT JOIN worktree_leases w ON w.actor_id=a.id
        WHERE a.issue_id=? OR EXISTS (SELECT 1 FROM actor_issues b WHERE b.actor_id=a.id AND b.issue_id=?)`).all(id, id)) {
      for (const branch of [row.branch, row.leased]) if (branch) branches.add(`${id} ${row.id} ${branch}`);
    }
    linkDeliverables(ctx, id, targetId, files);
    changeIssueLead(ctx, id, null, now, 'merge', tx);
    execIssueUpdate(ctx, {
      id, status: 'done', deferUntil: null, updatedBy: String(root.id),
      metaPatch: { mergedInto: targetId, mergedAt: now }, unsetMeta: ['stage', 'snooze', 'revisitAt'],
      closeSummary: `Merged into ${targetId}`,
    }, now, tx);
    db.prepare(`UPDATE owner_requests SET resolved_at=?,resolved_reason='issue_closed',resolved_by=?
      WHERE issue_id=? AND resolved_at IS NULL`).run(now, root.id, id);
    // Flatten pointers so late replies cost one indexed lookup even after repeated merges.
    db.prepare('UPDATE issue_merges SET target_id=? WHERE target_id=?').run(targetId, id);
    db.prepare('INSERT INTO issue_merges(source_id,target_id,merged_at) VALUES(?,?,?)').run(id, targetId, now);
  }
  if (expose) ctx.stmts.stmtLatchIssueOwnerExposed.run(now, targetId);
  db.prepare('UPDATE issues SET updated_at=? WHERE id=?').run(now, targetId);
  const epoch = Number(ctx.stmts.stmtSelectIssue.get(targetId)!.lead_epoch);
  deliverIssueHandoff(ctx, targetId, {
    kind: 'merge', actorId, prior: null, epoch, mergedIds, branches: [...branches], files: [...files], requests,
  }, now, tx);
  const seq = ctx.db.appendSyncAction('issue', targetId, 'upsert', { id: targetId, mergedIds, updatedAt: now }, now);
  return { targetId, mergedIds, seq };
}
