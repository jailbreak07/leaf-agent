import {
  chatStopScope,
  formatUnsafeRemoteWorkspaceRootMessage,
  matchUnsafeRemoteWorkspaceRoot,
} from '../../../../platform/src/index.ts';
import { cancelExecdActorDelegates } from '../../scheduler/command-executors.ts';
import {
  execActorGet,
  execActorHold,
  execActorKill,
  execActorList,
  execActorPatch,
  execActorQuarantine,
  execActorResume,
  execActorUpsert,
  precomputeActorHostBindings,
  preResolveActorWorkspacePaths,
} from '../handlers/actors.ts';
import { assertBoundaryCommitAuthorized, attachBoundaryCaller } from '../handlers/boundary.ts';
import { cancelPendingChatInTx } from '../handlers/context-inbox.ts';
import { execInboxPost } from '../handlers/context.ts';
import { prepareContentWrite } from '../handlers/state-db-quota.ts';
import { extractCallerIdentity, requirePlatformCaller } from '../handlers/subtree-authz.ts';
import { updateWorkerWorktree } from '../handlers/worker-worktree.ts';
import type { KernelRequest } from '../types.ts';
import {
  UNHANDLED_RPC,
  trackActorMutation,
  type RpcDispatchResult,
  type RpcDispatcherDeps,
} from './dispatcher-context.ts';
import { enqueueUdsWakeup } from './wakeup-subscribers.ts';

async function handleActorInterrupt(
  deps: RpcDispatcherDeps,
  req: Extract<KernelRequest, { op: 'actor.interrupt' }>,
): Promise<unknown> {
  requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), 'actor.interrupt');
  const targetId = typeof req.actorId === 'string' ? req.actorId.trim() : '';
  const scope = req.cancelPending;
  // A scoped cancellation is an explicit stop. Preserve free-form input
  // for listeners without letting it select a retry policy or receipt.
  const interruptReason = scope && !chatStopScope(req.reason) ? 'owner_stop' : req.reason ?? 'interrupted';
  const chat = scope && scope !== 'all' && 'issueId' in scope ? { issueId: scope.issueId } : {};
  // Capture the exact lease in the same transaction as cancellation. Notify
  // only after commit, never interrupt a later turn on the same actor.
  const cancellation =
    scope && targetId
      ? await trackActorMutation(
          deps,
          targetId,
          deps.queue.enqueue(() => cancelPendingChatInTx(deps.ctx, targetId, scope, interruptReason, Date.now())),
        )
      : null;
  const active = cancellation ? cancellation.active : deps.scheduler.getActiveTurn(targetId);
  if (targetId && (active || !cancellation)) {
    deps.transport.broadcastLive({
      actorId: targetId,
      ...(active ? { turnId: active.turnId } : {}),
      kind: 'status',
      ts: Date.now(),
      text: 'interrupted',
      meta: {
        interrupt: true,
        controlOp: 'actor.interrupt',
        ...chat,
        reason: interruptReason,
      },
    });
  }
  if (!active) {
    if (cancellation && (cancellation.cancelled || cancellation.fenced)) {
      return {
        interrupted: false,
        reason: 'cancelled',
        cancelled: cancellation.cancelled,
        ...(cancellation.remoteTurnId ? { turnId: cancellation.remoteTurnId } : {}),
        ...(cancellation.fenced ? { fenced: cancellation.fenced } : {}),
      };
    }
    return { interrupted: false, reason: 'no_active_turn' };
  }
  const sent = deps.transport.sendNotifyToConn(active.ownerConnId, {
    event: 'interrupt',
    actorId: targetId,
    turnId: active.turnId,
    leaseEpoch: active.leaseEpoch,
    reason: interruptReason,
    payload: {
      actorId: targetId,
      turnId: active.turnId,
      leaseEpoch: active.leaseEpoch,
      reason: req.reason ?? interruptReason,
      ...(cancellation ? { cancelledInboxSeqs: cancellation.selected, ...chat } : {}),
    },
  });
  if (!sent) return { interrupted: false, reason: 'socket_closed' };
  return { interrupted: true, turnId: active.turnId, leaseEpoch: active.leaseEpoch };
}

async function handleActorKill(
  deps: RpcDispatcherDeps,
  req: Extract<KernelRequest, { op: 'actor.kill' }>,
): Promise<unknown> {
  const reason = req.reason ?? 'killed';
  const caller = extractCallerIdentity(req);
  const res = await trackActorMutation(
    deps,
    req.actorId,
    deps.queue.enqueue((_db, tx) => execActorKill(deps.ctx, req.actorId, reason, Date.now(), tx, caller)),
  );
  const execdCancelled = await cancelExecdActorDelegates(
    deps.execdSockPath,
    deps.execdAuthToken,
    res.actorId,
    reason,
    4_000,
    { terminal: true },
  );
  return { ...res, execdCancelled };
}

export function dispatchActorsRpc(
  deps: RpcDispatcherDeps,
  req: KernelRequest,
  connId: string,
): RpcDispatchResult {
  switch (req.op) {
    case 'actor.interrupt':
      return handleActorInterrupt(deps, req);

    case 'actor.upsert': {
      const checkQuota = req.delegation && prepareContentWrite(deps.ctx, { create: req.delegation });
      const caller = extractCallerIdentity(req);
      const preResolvedRealpaths =
        req.actor?.workspace && req.actor.workspace !== null && req.actor.workDir !== undefined
          ? preResolveActorWorkspacePaths([
              req.actor.workDir,
              'root' in req.actor.workspace ? req.actor.workspace.root : null,
            ])
          : undefined;
      const scopes = precomputeActorHostBindings(deps.ctx, req.actor?.id, req.actor);
      return trackActorMutation(
        deps,
        req.actor?.id,
        deps.queue.enqueue((_db, tx) => {
          const now = Date.now();
          const msg = req.delegation;
          const payload = msg?.payload as Record<string, unknown> | undefined;
          if (
            msg &&
            (msg.kind !== 'delegate' ||
              msg.targetActorId !== req.actor.id ||
              !req.actor.requireOpenIssue ||
              !req.actor.issueId ||
              msg.refId !== req.actor.issueId ||
              msg.deliverAt != null ||
              (msg.readUrgency !== 'now' && msg.readUrgency !== undefined) ||
              msg.senderId !== req.actor.parentId ||
              msg.dedupKey ||
              !payload ||
              typeof payload !== 'object' ||
              Array.isArray(payload) ||
              payload.cc ||
              payload.when !== undefined ||
              payload._schedule !== undefined ||
              payload.clientMutationId ||
              ('clientMutationId' in msg && msg.clientMutationId))
          ) {
            throw Object.assign(new Error('Invalid immediate delegation'), { code: 'INVALID_ARGUMENT' });
          }
          if (msg && payload) {
            const candidateWorkDir =
              typeof req.actor.workDir === 'string' && req.actor.workDir.trim()
                ? req.actor.workDir
                : req.actor.workspace && req.actor.workspace.kind !== 'none' && typeof req.actor.workspace.root === 'string'
                  ? req.actor.workspace.root
                  : null;
            if (candidateWorkDir) {
              const unsafeRoot = matchUnsafeRemoteWorkspaceRoot(candidateWorkDir);
              if (unsafeRoot) {
                throw Object.assign(
                  new Error(formatUnsafeRemoteWorkspaceRootMessage(candidateWorkDir, unsafeRoot)),
                  { code: 'INVALID_ARGUMENT' },
                );
              }
            }
          }
          checkQuota?.();
          const actor = execActorUpsert(deps.ctx, req.actor, tx, now, caller, preResolvedRealpaths, scopes);
          if (!msg) return actor;
          return execInboxPost(deps.ctx, msg, now, tx, 'inbox', caller);
        }),
      );
    }

    case 'actor.worktree': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return trackActorMutation(
        deps,
        req.actorId,
        deps.queue.enqueue((_db, tx) => updateWorkerWorktree(deps.ctx, req, tx)),
      );
    }

    case 'actor.patch': {
      const caller = extractCallerIdentity(req);
      let preResolvedRealpaths: Map<string, string | null> | undefined;
      if (req.patch && (req.patch.workspace !== undefined || req.patch.workDir !== undefined)) {
        const pathCandidates: Array<string | null | undefined> = [
          req.patch.workDir,
          req.patch.workspace && req.patch.workspace !== null && 'root' in req.patch.workspace
            ? req.patch.workspace.root
            : null,
        ];
        if (typeof req.actorId === 'string' && req.actorId.trim()) {
          try {
            const existingRow = deps.ctx.stmts.stmtSelectActorById.get(req.actorId.trim()) as
              | { workspace_json?: string | null; work_dir?: string | null }
              | undefined;
            if (existingRow?.work_dir) pathCandidates.push(existingRow.work_dir);
            if (typeof existingRow?.workspace_json === 'string' && existingRow.workspace_json) {
              const parsed = JSON.parse(existingRow.workspace_json) as { root?: unknown };
              if (typeof parsed?.root === 'string') pathCandidates.push(parsed.root);
            }
          } catch {
            // ignore pre-read error; handler will validate authoritatively inside tx
          }
        }
        preResolvedRealpaths = preResolveActorWorkspacePaths(pathCandidates);
      }
      const scopes = precomputeActorHostBindings(deps.ctx, req.actorId, req.patch);
      return trackActorMutation(
        deps,
        req.actorId,
        deps.queue.enqueue((_db, tx) =>
          execActorPatch(deps.ctx, req.actorId, req.patch, tx, Date.now(), caller, preResolvedRealpaths, scopes),
        ),
      );
    }

    case 'actor.get': {
      const caller = extractCallerIdentity(req);
      return execActorGet(deps.ctx, req.actorId, caller);
    }

    case 'actor.list': {
      const caller = extractCallerIdentity(req);
      return execActorList(deps.ctx, req.filter, caller);
    }

    case 'boundary.commit': {
      const caller = extractCallerIdentity(req);
      assertBoundaryCommitAuthorized(deps.ctx.db.raw, req.boundary, caller);
      const boundary = caller ? attachBoundaryCaller(req.boundary, caller) : req.boundary;
      return trackActorMutation(deps, boundary.actorId, deps.enqueueBoundaryCommit(boundary, connId));
    }

    case 'actor.kill':
      return handleActorKill(deps, req);

    case 'actor.hold': {
      const caller = extractCallerIdentity(req);
      return trackActorMutation(
        deps,
        req.actorId,
        deps.queue.enqueue((_db, tx) =>
          execActorHold(
            deps.ctx,
            req.actorId,
            req.reason,
            Date.now(),
            {
              ...(req.holdReason !== undefined ? { holdReason: req.holdReason } : {}),
              ...(req.placementInboxSeq !== undefined ? { placementInboxSeq: req.placementInboxSeq } : {}),
              ...(req.circuitBroken !== undefined ? { circuitBroken: req.circuitBroken } : {}),
              ...(caller ? { caller } : {}),
            },
            tx,
          ),
        ),
      );
    }

    case 'actor.resume': {
      const caller = extractCallerIdentity(req);
      return trackActorMutation(
        deps,
        req.actorId,
        deps.queue.enqueue((_db, tx) => {
          const now = Date.now();
          const res = execActorResume(
            deps.ctx,
            req.actorId,
            now,
            {
              ...(req.resetCircuit !== undefined ? { resetCircuit: req.resetCircuit } : {}),
              ...(caller ? { caller } : {}),
            },
            tx,
          );
          if (res.status === 'idle') {
            tx.onCommit(() => {
              // Notify connected Runners directly so they drop stale local actorCooldownUntil
              // without duplicating execActorResume's single scheduler.onWakeup (requirePendingInbox: true).
              enqueueUdsWakeup(deps, {
                actorId: res.actorId,
                reason: 'actor_resumed',
                ts: now,
              });
            });
          }
          return res;
        }),
      );
    }

    case 'actor.quarantine': {
      const caller = extractCallerIdentity(req);
      return trackActorMutation(
        deps,
        req.actorId,
        deps.queue.enqueue((_db, tx) =>
          execActorQuarantine(
            deps.ctx,
            req.actorId,
            req.reason,
            Boolean(req.fatal),
            req.backoffMs,
            Date.now(),
            req.countTowardsGlobalCb,
            req.faultDomain,
            caller,
            tx,
            req.provider,
          ),
        ),
      );
    }

    default:
      return UNHANDLED_RPC;
  }
}
