import { execIssueMerge } from '../handlers/issue-merge.ts';
import { makeInvalidParams } from '../handlers/handler-context.ts';
import { execIssueOwnerState } from '../handlers/issue-owner-state.ts';
import { execIssueRequestList, execIssueRequestResolve } from '../handlers/issue-requests.ts';
import {
  assertWorkerCanMutateIssueDep,
  execIssueClose,
  execIssueCreate,
  execIssueDepAdd,
  execIssueDepRemove,
  execIssueGet,
  execIssueUpdate,
} from '../handlers/issues.ts';
import { prepareContentWrite } from '../handlers/state-db-quota.ts';
import { extractCallerIdentity, requirePlatformCaller } from '../handlers/subtree-authz.ts';
import type { KernelRequest } from '../types.ts';
import {
  UNHANDLED_RPC,
  prePrepareDeliverablesAsync,
  type RpcDispatchResult,
  type RpcDispatcherDeps,
} from './dispatcher-context.ts';

function blockerIds(ids: string[] = []): string[] {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim())) {
    throw makeInvalidParams('Blockers must be an array of non-empty issue IDs');
  }
  return ids.map((id) => id.trim());
}

async function handleIssueCreate(
  deps: RpcDispatcherDeps,
  req: Extract<KernelRequest, { op: 'issue.create' }>,
): Promise<unknown> {
  const checkQuota = prepareContentWrite(deps.ctx, { create: req.issue });
  const add = blockerIds(req.addBlockers);
  const caller = extractCallerIdentity(req);
  const texts: string[] = [];
  if (typeof req.issue?.body === 'string' && req.issue.body.includes('[[')) texts.push(req.issue.body);
  if (req.issue?.meta && typeof req.issue.meta.result === 'string' && req.issue.meta.result.includes('[[')) {
    texts.push(req.issue.meta.result);
  }
  const { preExtracted, preHashed, preCheckedLocalPaths } =
    texts.length > 0
      ? await prePrepareDeliverablesAsync(deps, texts, texts)
      : { preExtracted: undefined, preHashed: undefined, preCheckedLocalPaths: undefined };
  return deps.queue.enqueue((_db, tx) => {
    checkQuota();
    const now = Date.now();
    const created = execIssueCreate(
      deps.ctx,
      req.issue,
      now,
      preExtracted,
      caller,
      tx,
      preHashed,
      preCheckedLocalPaths,
    );
    for (const blocker of add) execIssueDepAdd(deps.ctx, created.id, blocker, now, caller);
    return created;
  });
}

async function handleIssueUpdate(
  deps: RpcDispatcherDeps,
  req: Extract<KernelRequest, { op: 'issue.update' }>,
): Promise<unknown> {
  const checkQuota = prepareContentWrite(deps.ctx, { update: req.issue });
  const add = blockerIds(req.addBlockers);
  const remove = blockerIds(req.removeBlockers);
  const caller = extractCallerIdentity(req);
  const extractTexts: string[] = [];
  const hashTexts: string[] = [];
  if (typeof req.issue?.body === 'string' && req.issue.body.includes('[[')) {
    extractTexts.push(req.issue.body);
    hashTexts.push(req.issue.body);
  } else if (req.issue?.body === undefined && typeof req.issue?.id === 'string') {
    try {
      const existing = deps.ctx.stmts.stmtSelectIssue.get(req.issue.id) as
        | { body?: string; meta?: string }
        | undefined;
      if (existing?.body && existing.body.includes('[[')) extractTexts.push(existing.body);
      if (existing?.meta && existing.meta.includes('[[')) extractTexts.push(existing.meta);
    } catch {
      // ignore read error
    }
  }
  if (req.issue?.meta && typeof req.issue.meta.result === 'string' && req.issue.meta.result.includes('[[')) {
    extractTexts.push(req.issue.meta.result);
    hashTexts.push(req.issue.meta.result);
  }
  const resultPatch = req.issue?.metaPatch?.result;
  if (typeof resultPatch === 'string' && resultPatch.includes('[[')) {
    extractTexts.push(resultPatch);
    hashTexts.push(resultPatch);
  }
  if (typeof req.issue?.closeSummary === 'string' && req.issue.closeSummary.includes('[[')) {
    extractTexts.push(req.issue.closeSummary);
    hashTexts.push(req.issue.closeSummary);
  }
  const { preExtracted, preHashed, preCheckedLocalPaths } =
    extractTexts.length > 0 || hashTexts.length > 0
      ? await prePrepareDeliverablesAsync(deps, extractTexts, hashTexts)
      : { preExtracted: undefined, preHashed: undefined, preCheckedLocalPaths: undefined };
  return deps.queue.enqueue((_db, tx) => {
    checkQuota();
    const now = Date.now();
    if (add.length > 0) {
      assertWorkerCanMutateIssueDep(deps.ctx, req.issue.id, 'issue.dep.add', caller);
    }
    if (remove.length > 0) {
      assertWorkerCanMutateIssueDep(deps.ctx, req.issue.id, 'issue.dep.remove', caller);
      for (const blocker of remove) {
        assertWorkerCanMutateIssueDep(deps.ctx, blocker, 'issue.dep.remove', caller, 'upstream blocker');
      }
    }
    // Dependency-only edits must not touch issue fields, timestamps or owner signals.
    const result =
      (add.length || remove.length) && Object.keys(req.issue).length === 1
        ? { id: req.issue.id, seq: null }
        : execIssueUpdate(
            deps.ctx,
            req.issue,
            now,
            tx,
            preExtracted,
            caller,
            false,
            preHashed,
            preCheckedLocalPaths,
          );
    for (const blocker of add) execIssueDepAdd(deps.ctx, result.id, blocker, now, caller);
    for (const blocker of remove) execIssueDepRemove(deps.ctx, result.id, blocker, now, tx, caller);
    return result;
  });
}

async function handleIssueClose(
  deps: RpcDispatcherDeps,
  req: Extract<KernelRequest, { op: 'issue.close' }>,
): Promise<unknown> {
  const caller = extractCallerIdentity(req);
  const closeTexts: string[] = [];
  if (typeof req.close?.summary === 'string' && req.close.summary.includes('[[')) {
    closeTexts.push(req.close.summary);
  }
  const { preExtracted, preHashed, preCheckedLocalPaths } =
    closeTexts.length > 0
      ? await prePrepareDeliverablesAsync(deps, closeTexts, closeTexts)
      : { preExtracted: undefined, preHashed: undefined, preCheckedLocalPaths: undefined };
  return deps.queue.enqueue((_db, tx) =>
    execIssueClose(
      deps.ctx,
      req.close,
      Date.now(),
      tx,
      caller,
      preExtracted,
      preHashed,
      preCheckedLocalPaths,
    ),
  );
}

export function dispatchIssuesRpc(
  deps: RpcDispatcherDeps,
  req: KernelRequest,
): RpcDispatchResult {
  switch (req.op) {
    case 'issue.get': {
      const extReq = req as {
        issueId: string;
        idempotencyKey?: unknown;
        idempotencyActorId?: unknown;
        callerActorId?: unknown;
      };
      const checkActor =
        typeof extReq.idempotencyActorId === 'string'
          ? extReq.idempotencyActorId
          : typeof extReq.callerActorId === 'string'
            ? extReq.callerActorId
            : undefined;
      return execIssueGet(deps.ctx, req.issueId, {
        idempotencyKey: typeof extReq.idempotencyKey === 'string' ? extReq.idempotencyKey : undefined,
        callerActorId: checkActor,
      });
    }

    case 'issue.create':
      return handleIssueCreate(deps, req);

    case 'issue.update':
      return handleIssueUpdate(deps, req);

    case 'issue.merge': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue((_db, tx) => execIssueMerge(deps.ctx, req.merge, Date.now(), tx, caller));
    }

    case 'issue.close':
      return handleIssueClose(deps, req);

    case 'issue.request.resolve': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue(() => execIssueRequestResolve(deps.ctx, req.resolve, Date.now(), caller));
    }

    case 'issue.request.list':
      return execIssueRequestList(deps.ctx, {
        issueId: req.issueId,
        openOnly: req.openOnly,
      });

    case 'issue.owner_state': {
      const caller = extractCallerIdentity(req);
      requirePlatformCaller(deps.ctx.db.raw, caller, 'issue.owner_state');
      const input = req.state ?? {
        issueId: req.issueId ?? '',
        ...(req.lastReadSeq !== undefined ? { lastReadSeq: req.lastReadSeq } : {}),
        ...(req.lastReadAt !== undefined ? { lastReadAt: req.lastReadAt } : {}),
        ...(req.manualUnread !== undefined ? { manualUnread: req.manualUnread } : {}),
        ...(req.fullDismiss !== undefined ? { fullDismiss: req.fullDismiss } : {}),
        ...(req.starred !== undefined ? { starred: req.starred } : {}),
        ...(req.tabSeen !== undefined ? { tabSeen: req.tabSeen } : {}),
      };
      return deps.queue.enqueue(() => execIssueOwnerState(deps.ctx, input, Date.now(), caller));
    }

    case 'issue.dep.add': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue(() => execIssueDepAdd(deps.ctx, req.issueId, req.blockedById, Date.now(), caller));
    }

    case 'issue.dep.remove': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue((_db, tx) =>
        execIssueDepRemove(deps.ctx, req.issueId, req.blockedById, Date.now(), tx, caller),
      );
    }

    default:
      return UNHANDLED_RPC;
  }
}
