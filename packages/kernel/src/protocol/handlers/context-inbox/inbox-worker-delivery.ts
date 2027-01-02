import type { GroupCommitTx } from '../../../store/group-commit.ts';
import type { SkippedWorkerIssueBinding, WorkerIssueBindingReceipt } from '../../types.ts';
import type { KernelHandlerContext } from '../handler-context.ts';
import {
  bindActorIssuesInTx,
  inspectExplicitIssueIdsForWorkerMessage,
  resolveAndValidateDelegateInboxIssues,
  selectActorBoundIssueIds,
} from '../delegate-issue-gate.ts';
import { maybePromoteDelegatedIssueToDoing } from '../issues.ts';

export function applyWorkerDelivery(
  ctx: KernelHandlerContext,
  targetActorId: string,
  senderId: string,
  rawKind: string,
  refId: string | null,
  payload: unknown,
  now: number,
  tx?: GroupCommitTx,
): WorkerIssueBindingReceipt | undefined {
  const kind = rawKind.trim().toLowerCase();
  if (targetActorId === 'user' || !['delegate', 'message', 'task'].includes(kind)) return undefined;
  const worker = ctx.db.raw
    .prepare(
      `SELECT kind, status, parent_id, project_id, issue_id FROM actors WHERE id = ? LIMIT 1`,
    )
    .get(targetActorId) as
    | {
        kind: string;
        status: string;
        parent_id: string | null;
        project_id: string | null;
        issue_id: string | null;
      }
    | undefined;
  if (!worker || worker.kind !== 'worker') return undefined;

  if (kind === 'delegate') {
    if (worker.status !== 'idle' && worker.status !== 'running') return undefined;
    const ids = resolveAndValidateDelegateInboxIssues(ctx, { refId, payload }).allIssueIds;
    if (!ids.length) return undefined;
    bindActorIssuesInTx(ctx.db.raw, targetActorId, ids, now, 'add');
    const promotedIssueIds: string[] = [];
    for (const issueId of ids) {
      if (
        maybePromoteDelegatedIssueToDoing(
          ctx,
          {
            kind: 'worker',
            status: worker.status,
            issueId,
            fallbackAssigneeId: worker.parent_id ?? worker.project_id ?? senderId,
          },
          now,
          tx,
        )
      ) {
        promotedIssueIds.push(issueId);
      }
    }
    return { boundIssueIds: ids, promotedIssueIds, skipped: [] };
  }

  if (
    senderId !== 'root' &&
    senderId !== worker.parent_id &&
    !ctx.db.raw.prepare("SELECT 1 FROM actors WHERE id=? AND kind='root'").get(senderId)
  ) {
    return undefined;
  }

  const inspected = inspectExplicitIssueIdsForWorkerMessage(ctx, { refId, payload });
  if (inspected.eligibleIssueIds.length === 0 && inspected.skipped.length === 0) return undefined;

  const existingBound = new Set(selectActorBoundIssueIds(ctx.db.raw, targetActorId, worker.issue_id));
  if (worker.status !== 'idle' && worker.status !== 'running' && worker.status !== 'waiting') {
    const boundIssueIds: string[] = [];
    const skipped: SkippedWorkerIssueBinding[] = [];
    for (const id of inspected.eligibleIssueIds) {
      if (existingBound.has(id)) boundIssueIds.push(id);
      else skipped.push({ issueId: id, reason: 'worker_not_eligible', status: worker.status });
    }
    for (const item of inspected.skipped) {
      if (existingBound.has(item.issueId)) boundIssueIds.push(item.issueId);
      else skipped.push(item);
    }
    return { boundIssueIds, promotedIssueIds: [], skipped };
  }

  const eligibleIds = inspected.eligibleIssueIds;
  if (eligibleIds.length > 0) {
    bindActorIssuesInTx(ctx.db.raw, targetActorId, eligibleIds, now, 'add');
  }
  const promotedIssueIds: string[] = [];
  for (const issueId of eligibleIds) {
    if (
      maybePromoteDelegatedIssueToDoing(
        ctx,
        {
          kind: 'worker',
          status: worker.status,
          issueId,
          fallbackAssigneeId: worker.parent_id ?? worker.project_id ?? senderId,
        },
        now,
        tx,
      )
    ) {
      promotedIssueIds.push(issueId);
    }
  }
  const boundIssueIds = [...eligibleIds];
  const skipped: SkippedWorkerIssueBinding[] = [];
  for (const item of inspected.skipped) {
    if (existingBound.has(item.issueId)) {
      if (!boundIssueIds.includes(item.issueId)) boundIssueIds.push(item.issueId);
    } else {
      skipped.push(item);
    }
  }
  return { boundIssueIds, promotedIssueIds, skipped };
}
