import {
  releaseWorkspaceBudgetReservation,
  reserveWorkspaceBudget,
  workspaceTurnReservationId,
} from '../../../../store/src/index.ts';
import { assertRunningTurnAttemptInTx, isValidTurnId } from '../../scheduler/turn-attempts.ts';
import { setAutopilotInTx } from '../handlers/autopilot.ts';
import { execEngineHalt, execEngineReset, resetEngineWithRuntimeState } from '../handlers/engine.ts';
import { makeInvalidParams, precomputeHostScope } from '../handlers/handler-context.ts';
import {
  execNodeControlRequest,
  isMutatingNodeControlRequest,
  isNodeControlRequest,
} from '../handlers/nodes.ts';
import { execPolicyDiff, execPolicyGet, execPolicySet } from '../handlers/policy.ts';
import { execQueryReleaseTurnOutcomes, execRecordReleaseTurnOutcome } from '../handlers/release-outcomes.ts';
import { extractCallerIdentity, requirePlatformCaller } from '../handlers/subtree-authz.ts';
import { execSystemDiagnostics } from '../handlers/system-diagnostics.ts';
import { execExecutionGate, readDesktopSettings, readExecutionGate } from '../handlers/turns.ts';
import type { KernelRequest, NodeControlRequest } from '../types.ts';
import {
  UNHANDLED_RPC,
  trackGlobalMutation,
  type RpcDispatchResult,
  type RpcDispatcherDeps,
} from './dispatcher-context.ts';
import { registerWakeupSubscriberConn, unregisterWakeupSubscriberConn } from './wakeup-subscribers.ts';

async function handleWaitRegister(
  deps: RpcDispatcherDeps,
  req: Extract<KernelRequest, { op: 'wait.register' }>,
): Promise<unknown> {
  const caller = extractCallerIdentity(req, { allowActorIdFallback: true });
  const targetId =
    req.wait?.waitKind === 'agent' && typeof req.wait?.targetId === 'string'
      ? req.wait.targetId.trim()
      : '';
  const precheckedHasActiveBg =
    targetId && deps.timers.shouldPrecheckActiveBgTasksForAgentWait(targetId)
      ? await deps.timers.checkActorHasActiveBgTasks(targetId)
      : undefined;
  return deps.queue.enqueue((_db, tx) =>
    deps.timers.execRegisterWait(
      req.wait,
      Date.now(),
      tx,
      caller,
      precheckedHasActiveBg !== undefined ? { precheckedHasActiveBg } : undefined,
    ),
  );
}

export function dispatchRuntimeControlRpc(
  deps: RpcDispatcherDeps,
  req: KernelRequest,
  connId: string,
): RpcDispatchResult {
  switch (req.op) {
    case 'ping': {
      const now = Date.now();
      return { ts: now, seq: deps.db.getLatestSyncSeq(), atomicIssueDeps: true, atomicIssueMutations: true };
    }

    case 'live.subscribe':
      deps.transport.subscribeLive(connId);
      registerWakeupSubscriberConn(deps, connId, 'recovery_only');
      return { ok: true };

    case 'live.publish':
      if (req.event && typeof req.event === 'object') {
        if (typeof req.event.actorId === 'string' && req.event.actorId.trim().length > 0) {
          deps.scheduler.touchActiveTurn(req.event.actorId.trim(), connId, Date.now());
        }
        deps.transport.broadcastLive(req.event);
      }
      return { ok: true };

    case 'metrics':
      return deps.getMetrics();

    case 'execution.gate': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), 'execution.gate');
      if (typeof req.draining !== 'boolean') {
        throw makeInvalidParams('execution.gate requires a boolean draining field');
      }
      const preReadDesktopSettings = readDesktopSettings(deps.ctx.runtimeEnv, deps.ctx.db.dbPath) ?? null;
      return deps.queue.enqueue((_db, tx) =>
        execExecutionGate(
          deps.ctx,
          {
            draining: req.draining,
            ...(typeof req.reason === 'string' ? { reason: req.reason } : {}),
          },
          tx,
          preReadDesktopSettings,
        ),
      );
    }

    case 'execution.gate.get': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), 'execution.gate.get');
      return readExecutionGate(deps.db);
    }

    case 'system.diagnostics': {
      const caller = extractCallerIdentity(req);
      return execSystemDiagnostics(
        deps.ctx,
        {
          actorId: req.actorId,
          gatewayUrl: req.gatewayUrl,
          timeoutMs: req.timeoutMs,
          probeGateway: req.probeGateway,
          probeExecd: req.probeExecd,
          refresh: req.refresh,
          execdSockPath: deps.execdSockPath,
          execdAuthToken: deps.execdAuthToken,
        },
        caller,
      );
    }

    case 'scheduler.metrics':
      return {
        ...deps.scheduler.getMetrics(),
        backgroundErrorCounts: deps.getBackgroundErrorCounts(),
        rpcLatency: deps.rpcLatency.snapshot(),
        eventLoopDelay: deps.eventLoopDelay.snapshot(),
      };

    case 'scheduler.setDraining': {
      requirePlatformCaller(
        deps.ctx.db.raw,
        extractCallerIdentity(req),
        'scheduler.setDraining',
      );
      const rawTtl = req.ttlMs;
      if (
        rawTtl !== undefined &&
        (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl) || rawTtl <= 0)
      ) {
        const err = new Error(`Invalid draining ttlMs: ${String(rawTtl)}`) as Error & { code: string };
        err.code = 'INVALID_ARGUMENT';
        throw err;
      }
      return deps.scheduler.setDraining(
        Boolean(req.draining),
        rawTtl !== undefined ? { ttlMs: rawTtl } : undefined,
      );
    }

    case 'runner.drain': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), 'runner.drain');
      if (!deps.transport.hasConnection(connId)) return { ok: false };
      unregisterWakeupSubscriberConn(deps, connId);
      deps.scheduler.beginRunnerDrain(connId);
      return { ok: true };
    }

    case 'runner.hello': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), 'runner.hello');
      const runnerId = typeof req.runnerId === 'string' ? req.runnerId.trim() : '';
      if (!runnerId) {
        throw makeInvalidParams('runner.hello requires a non-empty runnerId');
      }
      if (
        typeof req.maxConcurrency !== 'number' ||
        !Number.isInteger(req.maxConcurrency) ||
        req.maxConcurrency < 1
      ) {
        throw makeInvalidParams(`Invalid runner.hello maxConcurrency: ${String(req.maxConcurrency)}`);
      }
      if (!deps.registerRunnerHello) {
        registerWakeupSubscriberConn(deps, connId, 'runner');
        return { ok: true, totalMaxConcurrency: req.maxConcurrency, runnerCount: 1 };
      }
      registerWakeupSubscriberConn(deps, connId, 'runner');
      return deps.registerRunnerHello(connId, runnerId, req.maxConcurrency);
    }

    case 'workspace_budget.reserve':
    case 'workspace_budget.release': {
      const { actorId, turnId } = req;
      if (typeof actorId !== 'string' || !actorId.trim() || !isValidTurnId(turnId)) {
        throw makeInvalidParams('Workspace budget requires an actor and turn');
      }
      const reservationId = workspaceTurnReservationId(actorId, turnId);
      return deps.queue.enqueue((db) => {
        requirePlatformCaller(db.raw, extractCallerIdentity(req), req.op);
        if (req.op === 'workspace_budget.release') {
          return { released: releaseWorkspaceBudgetReservation(db.raw, reservationId, connId) };
        }
        const { leaseEpoch, dailyBudgetCents, monthlyBudgetCents, ttlMs } = req;
        if (leaseEpoch !== undefined) {
          if (
            deps.scheduler.getActiveTurn(actorId)?.ownerConnId !== connId ||
            !deps.scheduler.hasLiveTurnLease(actorId, turnId, leaseEpoch, Date.now())
          ) {
            throw Object.assign(new Error('Workspace budget requires a live turn lease'), {
              code: 'TURN_NOT_OWNED',
            });
          }
          assertRunningTurnAttemptInTx(db.raw, actorId, turnId, leaseEpoch);
        }
        return reserveWorkspaceBudget(
          db.raw,
          { dailyBudgetCents, monthlyBudgetCents },
          { reservationId, actorId, leaseEpoch, ttlMs, ownerId: connId },
        );
      });
    }

    case 'budget.reserve': {
      deps.onBudgetReserve();
      const now = Date.now();
      deps.scheduler.touchActiveTurn(req.actorId, connId, now);
      return deps.ledger.reserve(req.actorId, req.reservationId, req.amountCents, now, connId);
    }

    case 'budget.release':
      deps.onBudgetRelease();
      return deps.ledger.releaseReservation(req.reservationId);

    case 'autopilot.set': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return deps.queue.enqueue((_db, tx) => setAutopilotInTx(deps.ctx, req, Date.now(), tx));
    }

    case 'policy.get':
      return execPolicyGet(deps.ctx, { actorId: req.actorId, rootToken: req.rootToken });

    case 'policy.diff':
      return execPolicyDiff(deps.ctx, req);

    case 'policy.set':
      return execPolicySet(deps.ctx, req);

    case 'wait.get': {
      const waitId = typeof req.waitId === 'string' ? req.waitId.trim() : '';
      if (!waitId) {
        const err = new Error('wait.get requires non-empty waitId') as Error & { code: string };
        err.code = 'BAD_REQUEST';
        throw err;
      }
      const row = deps.db.raw
        .prepare(`SELECT id, actor_id, wait_kind, target_id, status FROM actor_waits WHERE id = ?`)
        .get(waitId) as
        | {
            id: string;
            actor_id: string;
            wait_kind: string;
            target_id: string | null;
            status: string;
          }
        | undefined;
      return row
        ? {
            id: row.id,
            actorId: row.actor_id,
            waitKind: row.wait_kind,
            targetId: row.target_id,
            status: row.status,
          }
        : null;
    }

    case 'wait.register':
      return handleWaitRegister(deps, req);

    case 'wait.cancel': {
      const caller = extractCallerIdentity(req, { allowActorIdFallback: true });
      return deps.queue.enqueue((_db, tx) => deps.timers.execCancelWait(req.waitId, Date.now(), tx, caller));
    }

    case 'engine.halt': {
      const caller = extractCallerIdentity(req);
      requirePlatformCaller(deps.ctx.db.raw, caller, 'engine.halt');
      return trackGlobalMutation(
        deps,
        deps.queue.enqueue((_db, tx) =>
          execEngineHalt(
            deps.ctx,
            {
              engine: req.engine,
              reason: req.reason,
              errorCode: req.errorCode,
              trippedByActor: req.trippedByActor,
            },
            Date.now(),
            tx,
            caller,
          ),
        ),
      );
    }

    case 'engine.status':
      return req.engine !== undefined
        ? {
            ...deps.scheduler.getEngineStatus(req.engine),
            providerCircuit: deps.scheduler.getProviderCircuitStatus(req.engine),
          }
        : {
            engines: deps.scheduler.listEngineHealth(),
            providerCircuits: deps.scheduler.listProviderCircuits(),
          };

    case 'engine.reset': {
      const caller = extractCallerIdentity(req);
      requirePlatformCaller(deps.ctx.db.raw, caller, 'engine.reset');
      const commit = () =>
        trackGlobalMutation(
          deps,
          deps.queue.enqueue((_db, tx) => execEngineReset(deps.ctx, req, Date.now(), tx, caller)),
        );
      return req.slotAuthRecovered === true ? commit() : resetEngineWithRuntimeState(deps.ctx, req.engine, commit);
    }

    case 'release.record_turn_outcome': {
      const caller = extractCallerIdentity(req);
      requirePlatformCaller(deps.ctx.db.raw, caller, 'release.record_turn_outcome');
      return deps.queue.enqueue(() => execRecordReleaseTurnOutcome(deps.ctx, req.outcome, Date.now(), caller));
    }

    case 'release.query_turn_outcomes': {
      const flatReq = req as unknown as Record<string, unknown>;
      const query =
        req.query ?? {
          ...(typeof flatReq.releaseSha === 'string' ? { releaseSha: flatReq.releaseSha } : {}),
          ...(typeof flatReq.sinceMs === 'number' ? { sinceMs: flatReq.sinceMs } : {}),
          ...(typeof flatReq.actorId === 'string' ? { actorId: flatReq.actorId } : {}),
          ...(typeof flatReq.isHandshake === 'boolean' ? { isHandshake: flatReq.isHandshake } : {}),
          ...(typeof flatReq.limit === 'number' ? { limit: flatReq.limit } : {}),
        };
      return execQueryReleaseTurnOutcomes(deps.ctx, query);
    }

    default:
      return UNHANDLED_RPC;
  }
}

export function dispatchFallbackRpc(deps: RpcDispatcherDeps, req: KernelRequest): unknown {
  if (isNodeControlRequest(req.op)) {
    const nodeReq = req as NodeControlRequest;
    const caller = extractCallerIdentity(req);
    if (isMutatingNodeControlRequest(req.op)) {
      const precomputedHostScope =
        nodeReq.op === 'worktree_lease.acquire'
          ? precomputeHostScope(deps.ctx, nodeReq.actorId, nodeReq.worktreePath)
          : undefined;
      return deps.queue.enqueue((_db, tx) =>
        execNodeControlRequest(deps.ctx, nodeReq, Date.now(), tx, caller, precomputedHostScope),
      );
    }
    return execNodeControlRequest(deps.ctx, nodeReq, Date.now(), undefined, caller);
  }
  const opName = (req as { op?: string }).op ?? 'unknown';
  if (opName === 'actor.move') {
    const err = new Error(
      'Operation "actor.move" has been retired; Leaf Agent uses a flat root + worker architecture.',
    ) as Error & { code: string };
    err.code = 'RETIRED_OP';
    throw err;
  }
  throw new Error(`Unknown op: ${opName}`);
}
