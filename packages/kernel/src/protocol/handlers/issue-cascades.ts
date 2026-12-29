// Event-driven issue close cascades, dependency-unblock notifications,
// issue dependency mutations, and worker delegation auto-promotion.

import type { DatabaseSync } from 'node:sqlite';
import { parseJsonObject } from '../../../../store/src/index.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import {
  isClosedIssueStatus,
  normalizeOwnerSignal,
  parseParticipants,
  resolveEffectiveOwnerSignal,
} from '../../../../store/src/index.ts';
import type { IssueUpdateInput } from '../types.ts';
import { execInboxPost } from './context.ts';
import { makeInvalidArgument, type KernelHandlerContext } from './handler-context.ts';
import {
  makePermissionDeniedError,
  resolveCallerIdentity,
  type KernelCallerIdentity,
} from './subtree-authz.ts';

export function hasOpenOtherActorOwnerRequestsInTx(
  db: DatabaseSync,
  issueId: string,
  callerActorId: string,
): boolean {
  try {
    const row = db
      .prepare(
        `SELECT 1
         FROM owner_requests
         WHERE issue_id = ?
           AND resolved_at IS NULL
           AND sender_id != ?
         LIMIT 1`,
      )
      .get(issueId, callerActorId);
    return Boolean(row);
  } catch {
    return false;
  }
}

export function hasOpenAnyOwnerRequestsInTx(
  db: DatabaseSync,
  issueId: string,
): boolean {
  try {
    const row = db
      .prepare(
        `SELECT 1
         FROM owner_requests
         WHERE issue_id = ?
           AND resolved_at IS NULL
         LIMIT 1`,
      )
      .get(issueId);
    return Boolean(row);
  } catch {
    return false;
  }
}

export function isIssueOwnedByCaller(
  issue: { assignee_id: string | null; created_by: string | null },
  callerActorId: string,
): boolean {
  const normCaller = callerActorId.trim();
  if (!normCaller) return false;
  const assignee = typeof issue.assignee_id === 'string' ? issue.assignee_id.trim() : '';
  if (assignee) {
    return assignee === normCaller;
  }
  const createdBy = typeof issue.created_by === 'string' ? issue.created_by.trim() : '';
  return Boolean(createdBy) && createdBy === normCaller;
}

export function assertWorkerCanMutateIssueDep(
  ctx: KernelHandlerContext,
  issueId: string,
  op: 'issue.dep.add' | 'issue.dep.remove' | 'issue.update',
  caller?: KernelCallerIdentity,
  targetRole: 'issue' | 'upstream blocker' = 'issue',
): void {
  const resolved = resolveCallerIdentity(ctx.db.raw, caller);
  if (!resolved || resolved.isRoot) return;
  const normIssueId = typeof issueId === 'string' ? issueId.trim() : '';
  if (!normIssueId) return;
  const row = ctx.db.raw
    .prepare(
      `SELECT id, status, assignee_id, created_by, owner_exposed_at, owner_signal, meta
       FROM issues WHERE id = ? LIMIT 1`,
    )
    .get(normIssueId) as
    | {
        id: string;
        status: string;
        assignee_id: string | null;
        created_by: string | null;
        owner_exposed_at: number | null;
        owner_signal: string | null;
        meta: string;
      }
    | undefined;
  if (!row) return;
  if (row.owner_exposed_at != null) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolved.callerActorId}" cannot run ${op} on Owner-exposed ${targetRole} "${normIssueId}"`,
    );
  }
  const meta = parseJsonObject(row.meta);
  const hasBlockingOwnerRequests =
    targetRole === 'upstream blocker'
      ? hasOpenAnyOwnerRequestsInTx(ctx.db.raw, row.id)
      : hasOpenOtherActorOwnerRequestsInTx(ctx.db.raw, row.id, resolved.callerActorId);
  if (hasBlockingOwnerRequests) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolved.callerActorId}" cannot run ${op} on ${targetRole} "${normIssueId}" while unresolved owner_requests exist`,
    );
  }
  const existingSignal = normalizeOwnerSignal(row.owner_signal);
  const effectiveSignal = resolveEffectiveOwnerSignal({
    status: row.status,
    owner_signal: row.owner_signal,
    meta,
  });
  if (
    effectiveSignal === 'needs_decision' ||
    (!isClosedIssueStatus(row.status) && existingSignal === 'needs_decision')
  ) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolved.callerActorId}" cannot run ${op} on owner-decision ${targetRole} "${normIssueId}"`,
    );
  }
  if (
    targetRole === 'issue' &&
    !isIssueOwnedByCaller(row, resolved.callerActorId)
  ) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolved.callerActorId}" cannot run ${op} on issue "${normIssueId}" not assigned to or owned by this worker`,
    );
  }
}

export function maybeEmitUnblocked(
  ctx: KernelHandlerContext,
  dep: {
    id: string;
    title: string;
    assignee_id: string | null;
    created_by?: string | null;
    participants?: string;
  },
  triggerBlockerId: string,
  now: number,
  tx?: GroupCommitTx,
): void {
  const openBlockers = Number((ctx.stmts.stmtCountOpenBlockers.get(dep.id) as { c: number }).c);
  if (openBlockers > 0) return;

  const target = ctx.scheduler.resolveIssueNotificationTarget(
    dep.assignee_id,
    dep.created_by,
    parseParticipants(dep.participants),
  );
  if (!target) return;

  const blockers = ctx.stmts.stmtBlockersMeta.all(dep.id) as Array<{
    id: string;
    status: string;
    meta: string;
  }>;
  const notPlannedBlockers: string[] = [];
  for (const b of blockers) {
    if (b.status === 'cancelled') {
      notPlannedBlockers.push(b.id);
      continue;
    }
    const m = parseJsonObject(b.meta);
    if (
      m.closeReason === 'not_planned' ||
      m.reason === 'not_planned' ||
      m.closeReason === 'cancelled'
    ) {
      notPlannedBlockers.push(b.id);
    }
  }

  execInboxPost(
    ctx,
    {
      targetActorId: target,
      senderId: 'harness',
      kind: 'issue.unblocked',
      refId: dep.id,
      payload: {
        issueId: dep.id,
        lastBlockerId: triggerBlockerId,
        notPlannedBlockers,
        cancelledBlockers: notPlannedBlockers,
      },
      dedupKey: `unblocked:${dep.id}`,
    },
    now,
    tx,
    'issue.unblocked',
  );
}

export function handleIssueClosedCascadesInTx(
  ctx: KernelHandlerContext,
  closedIssueId: string,
  parentId: string | null,
  now: number,
  tx?: GroupCommitTx,
): void {
  // 0. Fire any actor_waits waiting on this issue
  if (tx) {
    ctx.timers.onIssueClosed(closedIssueId, now, tx);
  }

  // 1. blockedBy all-closed auto-wakeup for downstream open issues
  const dependents = ctx.stmts.stmtDependentIssues.all(closedIssueId) as Array<{
    id: string;
    title: string;
    status: string;
    assignee_id: string | null;
    created_by: string | null;
    participants: string;
  }>;
  for (const dep of dependents) {
    maybeEmitUnblocked(ctx, dep, closedIssueId, now, tx);
  }

  // 2. Last open child closed -> notify parent assignee/created_by/participants/root
  if (!parentId) return;
  const parent = ctx.stmts.stmtSelectIssue.get(parentId) as
    | {
        id: string;
        title: string;
        status: string;
        assignee_id: string | null;
        created_by: string | null;
        participants: string;
      }
    | undefined;
  if (!parent || isClosedIssueStatus(parent.status)) return;

  const openChildren = Number(
    (ctx.stmts.stmtCountOpenChildren.get(parentId) as { c: number }).c,
  );
  if (openChildren !== 0) return;

  const target = ctx.scheduler.resolveIssueNotificationTarget(
    parent.assignee_id,
    parent.created_by,
    parseParticipants(parent.participants),
  );
  if (!target) return;

  const children = (
    ctx.stmts.stmtSelectChildren.all(parentId) as Array<{
      id: string;
      title: string;
      status: string;
      meta: string;
    }>
  ).map((c) => {
    const parsedMeta = parseJsonObject(c.meta);
    return {
      id: c.id,
      title: c.title,
      status: c.status,
      closeReason:
        parsedMeta.closeReason ??
        parsedMeta.reason ??
        (c.status === 'cancelled' ? 'not_planned' : 'completed'),
      result: parsedMeta.result ?? null,
    };
  });

  execInboxPost(
    ctx,
    {
      targetActorId: target,
      senderId: 'harness',
      kind: 'issue.children_closed',
      refId: parent.id,
      payload: { parentId: parent.id, lastClosedChildId: closedIssueId, children },
      dedupKey: `children_closed:${parent.id}`,
    },
    now,
    tx,
    'issue.children_closed',
  );
}

export function promoteDelegatedIssueToDoingInTx(
  ctx: KernelHandlerContext,
  opts: {
    kind: string;
    status: string;
    issueId: string | null;
    fallbackAssigneeId: string | null;
  },
  now: number,
  tx: GroupCommitTx | undefined,
  resolveDefaultCreator: (ctx: KernelHandlerContext) => string,
  updateIssue: (
    ctx: KernelHandlerContext,
    issue: IssueUpdateInput,
    now: number,
    tx?: GroupCommitTx,
  ) => { id: string; seq: number },
): boolean {
  if (opts.kind !== 'worker' || !opts.issueId) return false;
  if (opts.status !== 'idle' && opts.status !== 'running') return false;
  const existing = ctx.stmts.stmtSelectIssue.get(opts.issueId) as
    | { id: string; status: string; assignee_id: string | null; defer_until?: number | null; owner_signal: string | null; meta: string }
    | undefined;
  if (!existing) return false;
  const meta = JSON.parse(existing.meta) ?? {};
  if (resolveEffectiveOwnerSignal({ ...existing, meta }) === 'needs_decision' ||
      hasOpenAnyOwnerRequestsInTx(ctx.db.raw, existing.id)) return false;
  const needsPromote = existing.status === 'todo';
  const needsDeferClear = existing.status === 'doing' && existing.defer_until != null;
  if (!needsPromote && !needsDeferClear) return false;
  const existingAssignee = typeof existing.assignee_id === 'string' ? existing.assignee_id.trim() : '';
  const fallbackAssignee = existingAssignee
    ? undefined
    : (opts.fallbackAssigneeId?.trim() || resolveDefaultCreator(ctx));
  updateIssue(
    ctx,
    {
      id: existing.id,
      status: 'doing',
      ...(fallbackAssignee !== undefined ? { assigneeId: fallbackAssignee } : {}),
    },
    now,
    tx,
  );
  return true;
}

function assertNoIssueDepCycle(
  ctx: KernelHandlerContext,
  issueId: string,
  blockedById: string,
): void {
  if (!issueId || !blockedById) {
    throw makeInvalidArgument('issue.dep.add requires non-empty issueId and blockedById');
  }
  if (issueId === blockedById) {
    throw makeInvalidArgument(
      `Cannot add issue dependency: issue "${issueId}" cannot be blocked by itself (cycle detected: ${issueId} -> ${blockedById})`,
      { issueId, blockedById, cycle: [issueId, blockedById] },
    );
  }

  for (const id of [issueId, blockedById]) {
    if (!ctx.stmts.stmtSelectIssue.get(id)) {
      throw Object.assign(new Error(`Issue not found: ${id}`), { code: 'NOT_FOUND' });
    }
  }

  // BFS from blockedById following existing `issue_id -> blocked_by_id` edges.
  // If issueId is reachable from blockedById, adding `issueId -> blockedById` closes a cycle.
  const stmtBlockers = ctx.db.raw.prepare(
    `SELECT blocked_by_id FROM issue_deps WHERE issue_id = ?`,
  );
  const parent = new Map<string, string>();
  const visited = new Set<string>([blockedById]);
  const queue: string[] = [blockedById];
  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++]!;
    const rows = stmtBlockers.all(curr) as Array<{ blocked_by_id: string }>;
    for (const r of rows) {
      const next = r.blocked_by_id;
      if (!next) continue;
      if (next === issueId) {
        const tail: string[] = [curr];
        let cursor = curr;
        while (parent.has(cursor)) {
          cursor = parent.get(cursor)!;
          tail.push(cursor);
        }
        tail.reverse();
        const cycle = [issueId, ...tail, issueId];
        throw makeInvalidArgument(
          `Cannot add issue dependency: cycle detected (${cycle.join(' -> ')})`,
          { issueId, blockedById, cycle },
        );
      }
      if (!visited.has(next)) {
        visited.add(next);
        parent.set(next, curr);
        queue.push(next);
      }
    }
  }
}

export function execIssueDepAdd(
  ctx: KernelHandlerContext,
  issueId: string,
  blockedById: string,
  now: number,
  caller?: KernelCallerIdentity,
): { seq: number } {
  const normIssueId = typeof issueId === 'string' ? issueId.trim() : '';
  const normBlockedById = typeof blockedById === 'string' ? blockedById.trim() : '';
  assertWorkerCanMutateIssueDep(ctx, normIssueId, 'issue.dep.add', caller);
  assertNoIssueDepCycle(ctx, normIssueId, normBlockedById);
  ctx.stmts.stmtAddIssueDep.run(normIssueId, normBlockedById, now);
  const seq = ctx.db.appendSyncAction(
    'issue_dep',
    `${normIssueId}:${normBlockedById}`,
    'upsert',
    { issueId: normIssueId, blockedById: normBlockedById },
    now,
  );
  return { seq };
}

export function execIssueDepRemove(
  ctx: KernelHandlerContext,
  issueId: string,
  blockedById: string,
  now: number,
  tx?: GroupCommitTx,
  caller?: KernelCallerIdentity,
): { seq: number } {
  const normIssueId = typeof issueId === 'string' ? issueId.trim() : '';
  const normBlockedById = typeof blockedById === 'string' ? blockedById.trim() : '';
  assertWorkerCanMutateIssueDep(ctx, normIssueId, 'issue.dep.remove', caller);
  assertWorkerCanMutateIssueDep(ctx, normBlockedById, 'issue.dep.remove', caller, 'upstream blocker');
  const res = ctx.stmts.stmtRemoveIssueDep.run(normIssueId, normBlockedById);
  const seq = ctx.db.appendSyncAction(
    'issue_dep',
    `${normIssueId}:${normBlockedById}`,
    'delete',
    { issueId: normIssueId, blockedById: normBlockedById },
    now,
  );
  if (Number(res.changes) > 0) {
    const issueRow = ctx.stmts.stmtSelectIssue.get(normIssueId) as
      | {
          id: string;
          title: string;
          status: string;
          assignee_id: string | null;
          created_by: string | null;
          participants: string;
        }
      | undefined;
    if (issueRow && !isClosedIssueStatus(issueRow.status)) {
      maybeEmitUnblocked(ctx, issueRow, normBlockedById, now, tx);
    }
  }
  return { seq };
}
