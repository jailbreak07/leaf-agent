// Extracted Kernel RPC switchboard routed from `KernelServer.handleRequest`.

import { unlinkSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import {
  chatStopScope,
  formatUnsafeRemoteWorkspaceRootMessage,
  matchUnsafeRemoteWorkspaceRoot,
  redactSecrets,
  resolveCurrentReleaseSha,
  type EventLoopDelayTracker,
  type KeyedLatencyTracker,
} from '../../../platform/src/index.ts';
import {
  collectDeliverableWorkspaceRoots,
  releaseWorkspaceBudgetReservation,
  reserveWorkspaceBudget,
  workspaceTurnReservationId,
} from '../../../store/src/index.ts';
import { cancelExecdActorDelegates } from '../scheduler/command-executors.ts';
import type { NodeRegistry } from '../scheduler/node-registry.ts';
import type { TimerScheduler } from '../scheduler/timers.ts';
import {
  assertRunningTurnAttemptInTx,
  claimTurnAttemptInTx,
  isValidExecutionIdentity,
  isValidTurnId,
  remoteReceiptClaimInTx,
  settleRunningTurnAttemptOnReleaseInTx,
} from '../scheduler/turn-attempts.ts';
import type { TurnScheduler } from '../scheduler/turn-scheduler.ts';
import type { KernelDb } from '../store/db.ts';

interface VerifyAuthorityStatements {
  attempt?: ReturnType<KernelDb['raw']['prepare']>;
  contextGen?: ReturnType<KernelDb['raw']['prepare']>;
  compactBoundary?: ReturnType<KernelDb['raw']['prepare']>;
}

const verifyAuthorityStmtsByRawDb = new WeakMap<object, VerifyAuthorityStatements>();

function getVerifyAuthorityStatements(rawDb: KernelDb['raw']): VerifyAuthorityStatements {
  let cached = verifyAuthorityStmtsByRawDb.get(rawDb);
  if (!cached) {
    cached = {};
    verifyAuthorityStmtsByRawDb.set(rawDb, cached);
  }
  return cached;
}
import { extractLinks, preCheckLocalDeliverablePathsAsync } from '../store/deliverables-sync.ts';
import {
  indexMessageMetaInTx,
  preExtractDeliverableBodiesForPathsAsync,
  preHashDeliverableFilesForPathsAsync,
  type PreExtractedDeliverableBody,
} from '../store/search-index-writer.ts';
import type { GroupCommitQueue, GroupCommitTx, SpendLedgerMap } from '../store/group-commit.ts';
import { extractInboxPayloadText } from '../store/schema.ts';
import {
  execActorGet,
  execActorHold,
  execActorKill,
  execActorList,
  execActorPatch,
  execActorQuarantine,
  execActorResume,
  execActorUpsert,
  preResolveActorWorkspacePaths,
} from './handlers/actors.ts';
import { guardHostLeaseGrant, precomputeHostScope } from './handlers/handler-context.ts';
import { claimDiscoveryProjects } from './handlers/discovery-projects.ts';
import { setAutopilotInTx } from './handlers/autopilot.ts';
import { prepareContentWrite } from './handlers/state-db-quota.ts';
import { cancelPendingChatInTx } from './handlers/context-inbox.ts';
import { restoreWorkspaceInTx } from '../store/workspace-restore.ts';
import { createTraceAnnotation, deleteTraceAnnotation } from './handlers/trace-annotations.ts';
import { deleteHistory, resetWorkspaceHistory } from './handlers/history.ts';
import { appendStoppedApiHistoryInTx, assertBoundaryCommitAuthorized, attachBoundaryCaller } from './handlers/boundary.ts';
import {
  assertCompactCommitAuthorized,
  execCompactCommit,
  execInboxDrain,
  execInboxPost,
  execInboxSeen,
  execNoteCreate,
  preWriteCompactNoteBlobs,
} from './handlers/context.ts';
import { execEngineHalt, execEngineReset, resetEngineWithRuntimeState } from './handlers/engine.ts';
import { makeInvalidParams, type KernelHandlerContext } from './handlers/handler-context.ts';
import {
  assertWorkerCanMutateIssueDep,
  execAtomicIssueSay,
  execIssueClose,
  execIssueCreate,
  execIssueDepAdd,
  execIssueDepRemove,
  execIssueGet,
  execIssueUpdate,
} from './handlers/issues.ts';
import { execIssueOwnerState } from './handlers/issue-owner-state.ts';
import { execIssueRequestList, execIssueRequestResolve } from './handlers/issue-requests.ts';
import {
  execNodeControlRequest,
  isMutatingNodeControlRequest,
  isNodeControlRequest,
} from './handlers/nodes.ts';
import { execNoteListPinnedAll, execNotePin, execNoteUnpin, preWriteNoteTraceBlob } from './handlers/note-pin.ts';
import { execPolicyDiff, execPolicyGet, execPolicySet } from './handlers/policy.ts';
import { execExecutionGate, executionGateBlocks, readDesktopSettings, readExecutionGate } from './handlers/turns.ts';
import { execQueryReleaseTurnOutcomes, execRecordReleaseTurnOutcome } from './handlers/release-outcomes.ts';
import {
  extractCallerIdentity,
  requirePlatformCaller,
} from './handlers/subtree-authz.ts';
import { EXISTING_CONTEXT_READ_OPS, isContextRead } from './context-read.ts';
import { execContextRead, contextReader } from './handlers/context-read.ts';
import { execSqlRead } from './handlers/sql-read.ts';
import { execSystemDiagnostics } from './handlers/system-diagnostics.ts';
import type { KernelTransport } from './transport.ts';
import type {
  KernelRequest,
  NodeControlRequest,
} from './types.ts';

export interface KernelSyncActionEvent {
  seq: number;
  ts: number;
  entityType: string;
  entityId: string;
  op: string;
  payload: unknown;
}

export function readCommittedSyncActionsSince(
  db: KernelDb,
  sinceSeq: number,
  uptoSeq: number,
): KernelSyncActionEvent[] {
  if (uptoSeq <= sinceSeq) return [];
  const rows = db.raw
    .prepare(
      `SELECT seq, ts, entity_type, entity_id, op, payload
       FROM sync_actions WHERE seq > ? AND seq <= ? ORDER BY seq ASC`,
    )
    .all(sinceSeq, uptoSeq) as Array<{
    seq: number;
    ts: number;
    entity_type: string;
    entity_id: string;
    op: string;
    payload: string;
  }>;
  return rows.map((r) => {
    let payload: unknown = r.payload;
    try {
      payload = JSON.parse(r.payload);
    } catch {
      // Keep raw string fallback
    }
    return {
      seq: Number(r.seq),
      ts: Number(r.ts),
      entityType: r.entity_type,
      entityId: r.entity_id,
      op: r.op,
      payload,
    };
  });
}

export interface RpcDispatcherDeps {
  readonly db: KernelDb;
  readonly ctx: KernelHandlerContext;
  readonly queue: GroupCommitQueue;
  readonly ledger: SpendLedgerMap;
  readonly scheduler: TurnScheduler;
  readonly timers: TimerScheduler;
  readonly nodeRegistry: NodeRegistry;
  readonly transport: KernelTransport;
  readonly rpcLatency: KeyedLatencyTracker;
  readonly eventLoopDelay: EventLoopDelayTracker;
  readonly execdSockPath: string | null;
  readonly execdAuthToken: string | undefined;
  readonly getMetrics: () => unknown;
  readonly getBackgroundErrorCounts: () => Record<string, number>;
  readonly syncActorRunningStatus: (
    actorId: string,
    next: 'running' | 'idle',
    now: number,
    tx?: GroupCommitTx,
  ) => void;
  readonly enqueueBoundaryCommit: (
    boundary: Extract<KernelRequest, { op: 'boundary.commit' }>['boundary'],
    connId: string,
  ) => Promise<unknown>;
  readonly hasPendingBoundaryCommitForActor?: (connId: string, actorId: string) => boolean;
  readonly getPendingCommitReservationIds?: () => Set<string> | undefined;
  readonly onBudgetReserve: () => void;
  readonly onBudgetRelease: () => void;
  readonly registerRunnerHello?: (
    connId: string,
    runnerId: string,
    maxConcurrency: number,
  ) => Promise<unknown>;
  readonly isClosed?: () => boolean;
}

const UDS_RECOVERY_WAKEUP_REASONS = new Set<string>([
  'provider_circuit_recovered',
  'capacity_recovered',
  'actor_resumed',
  'disconnect_recovery',
  'lease_expired_recovery',
]);

const NON_DISPATCHABLE_ACTOR_STATUSES = new Set<string>([
  'running',
  'held',
  'exited',
  'killed',
  'closed',
]);

interface PendingUdsWakeup {
  actorId: string;
  reason: string;
  inboxSeq?: number;
  ts: number;
  isRecovery: boolean;
}

interface SchedulerWakeupSubscribers {
  /** Persistent Runner daemons registered via `runner.hello` (receive all due ready + recovery wakeups). */
  readonly runnerConns: Set<string>;
  /** Connections registered only via `turn.acquire` / `live.subscribe` (receive recovery wakeups only). */
  readonly recoveryOnlyConns: Set<string>;
  /** Coalesced pending wakeups keyed by `actorId` within the current event-loop turn. */
  readonly pendingByActor: Map<string, PendingUdsWakeup>;
  flushScheduled: boolean;
}

const wakeupSubscribersByScheduler = new WeakMap<TurnScheduler, SchedulerWakeupSubscribers>();

const UDS_WAKEUP_FLUSH_SLICE_MS = 6;
const RELEASE_SHA_CACHE_TTL_MS = 2_000;

interface CachedReleaseShaEntry {
  cwd: string;
  sha: string;
  expiresAt: number;
}

let cachedFsReleaseSha: CachedReleaseShaEntry | null = null;

function resolveCachedReleaseSha(env: NodeJS.ProcessEnv): string {
  const envSha = env.LEAF_RELEASE_SHA?.trim();
  if (envSha) return envSha;
  const now = Date.now();
  const cwd = process.cwd();
  if (cachedFsReleaseSha && cachedFsReleaseSha.cwd === cwd && now < cachedFsReleaseSha.expiresAt) {
    return cachedFsReleaseSha.sha;
  }
  const sha = resolveCurrentReleaseSha(env);
  cachedFsReleaseSha = { cwd, sha, expiresAt: now + RELEASE_SHA_CACHE_TTL_MS };
  return sha;
}

interface PendingMutationTracker {
  readonly byActor: Map<string, number>;
  globalCount: number;
}

const pendingMutationsByScheduler = new WeakMap<TurnScheduler, PendingMutationTracker>();

function getPendingMutationTracker(scheduler: TurnScheduler): PendingMutationTracker {
  let tracker = pendingMutationsByScheduler.get(scheduler);
  if (!tracker) {
    tracker = { byActor: new Map<string, number>(), globalCount: 0 };
    pendingMutationsByScheduler.set(scheduler, tracker);
  }
  return tracker;
}

function hasPendingMutationForActor(deps: RpcDispatcherDeps, actorId: string): boolean {
  const tracker = pendingMutationsByScheduler.get(deps.scheduler);
  if (!tracker) return false;
  return tracker.globalCount > 0 || (tracker.byActor.get(actorId) ?? 0) > 0;
}

function collectDeliverablePathsFromTexts(
  texts: readonly (string | null | undefined)[],
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>,
): Set<string> {
  const paths = new Set<string>();
  const extractOpts = preCheckedLocalPaths ? { preCheckedLocalPaths } : undefined;
  for (const t of texts) {
    if (!t || !t.includes('[[')) continue;
    for (const link of extractLinks(t, extractOpts)) {
      paths.add(link.path);
    }
  }
  return paths;
}

async function prePrepareDeliverablesAsync(
  deps: RpcDispatcherDeps,
  extractTexts: readonly (string | null | undefined)[],
  hashTexts: readonly (string | null | undefined)[],
): Promise<{
  preExtracted: Map<string, PreExtractedDeliverableBody | null> | undefined;
  preHashed: Map<string, string | null> | undefined;
  preCheckedLocalPaths: Map<string, boolean> | undefined;
}> {
  const allTexts = hashTexts === extractTexts ? extractTexts : [...extractTexts, ...hashTexts];
  const preCheckedLocalPaths = await preCheckLocalDeliverablePathsAsync(allTexts);
  const extractPaths = collectDeliverablePathsFromTexts(extractTexts, preCheckedLocalPaths);
  const hashPaths =
    hashTexts === extractTexts
      ? extractPaths
      : collectDeliverablePathsFromTexts(hashTexts, preCheckedLocalPaths);
  if (extractPaths.size === 0 && hashPaths.size === 0) {
    return { preExtracted: undefined, preHashed: undefined, preCheckedLocalPaths };
  }
  const workspaceRoots = collectDeliverableWorkspaceRoots(deps.ctx.db.raw);
  const [preExtracted, preHashed] = await Promise.all([
    extractPaths.size > 0
      ? preExtractDeliverableBodiesForPathsAsync(extractPaths, { workspaceRoots })
      : Promise.resolve(undefined),
    hashPaths.size > 0
      ? preHashDeliverableFilesForPathsAsync(hashPaths, { workspaceRoots })
      : Promise.resolve(undefined),
  ]);
  if (deps.isClosed?.()) {
    throw Object.assign(new Error('Kernel server is closed'), { code: 'KERNEL_CLOSED' });
  }
  return { preExtracted, preHashed, preCheckedLocalPaths };
}

function trackActorMutation<T>(deps: RpcDispatcherDeps, actorId: string | undefined | null, promise: Promise<T>): Promise<T> {
  const id = typeof actorId === 'string' ? actorId.trim() : '';
  if (!id) return promise;
  const tracker = getPendingMutationTracker(deps.scheduler);
  tracker.byActor.set(id, (tracker.byActor.get(id) ?? 0) + 1);
  return promise.finally(() => {
    const next = (tracker.byActor.get(id) ?? 0) - 1;
    if (next > 0) tracker.byActor.set(id, next);
    else tracker.byActor.delete(id);
  });
}

function trackGlobalMutation<T>(deps: RpcDispatcherDeps, promise: Promise<T>): Promise<T> {
  const tracker = getPendingMutationTracker(deps.scheduler);
  tracker.globalCount += 1;
  return promise.finally(() => {
    tracker.globalCount = Math.max(0, tracker.globalCount - 1);
  });
}

function isActorImmediatelySchedulableForWakeup(
  deps: RpcDispatcherDeps,
  actorId: string,
  now: number,
): boolean {
  try {
    if (!actorId || actorId === 'user') return false;
    const executionGate = readExecutionGate(deps.db, { actorId, soonWakeupMs: deps.scheduler.getSoonWakeupMs() });
    if (executionGateBlocks(executionGate)) return false;
    if (deps.scheduler.isDrainingForActor(actorId, now)) return false;
    if (deps.scheduler.getActiveTurn(actorId) !== undefined) return false;
    if (deps.scheduler.isActorRecovering(actorId)) return false;
    const actorRow = deps.ctx.stmts.stmtSelectActorStatus.get(actorId) as
      | { status?: string }
      | undefined;
    if (!actorRow || NON_DISPATCHABLE_ACTOR_STATUSES.has(actorRow.status ?? '')) return false;
    if (!deps.scheduler.isActorWakeupEligible(actorId, now)) return false;
    return deps.scheduler.hasPendingInbox(actorId, now);
  } catch {
    return false;
  }
}

function pruneClosedSubscriberConns(deps: RpcDispatcherDeps, subs: SchedulerWakeupSubscribers): void {
  for (const connId of [...subs.runnerConns]) {
    if (!deps.transport.hasConnection(connId)) {
      subs.runnerConns.delete(connId);
    }
  }
  for (const connId of [...subs.recoveryOnlyConns]) {
    if (!deps.transport.hasConnection(connId)) {
      subs.recoveryOnlyConns.delete(connId);
    }
  }
}

function enqueueUdsWakeup(
  deps: RpcDispatcherDeps,
  ev: { actorId: string; reason: string; inboxSeq?: number; ts?: number },
): void {
  const subs = wakeupSubscribersByScheduler.get(deps.scheduler);
  if (!subs) return;
  const isRecovery = UDS_RECOVERY_WAKEUP_REASONS.has(ev.reason);
  if (isRecovery) {
    if (subs.runnerConns.size === 0 && subs.recoveryOnlyConns.size === 0) return;
  } else if (subs.runnerConns.size === 0) {
    return;
  }

  const ts = typeof ev.ts === 'number' && Number.isFinite(ev.ts) ? ev.ts : Date.now();
  const prev = subs.pendingByActor.get(ev.actorId);
  if (!prev) {
    subs.pendingByActor.set(ev.actorId, {
      actorId: ev.actorId,
      reason: ev.reason,
      ...(ev.inboxSeq !== undefined ? { inboxSeq: ev.inboxSeq } : {}),
      ts,
      isRecovery,
    });
  } else {
    // Recovery reasons take precedence over routine ready reasons so Runner local cooldowns
    // (e.g. half_open probe wait / manual actor.resume) are never masked by a same-tick 'inbox' wakeup.
    const nextReason = isRecovery || !prev.isRecovery ? ev.reason : prev.reason;
    const nextInboxSeq = ev.inboxSeq !== undefined ? ev.inboxSeq : prev.inboxSeq;
    subs.pendingByActor.set(ev.actorId, {
      actorId: ev.actorId,
      reason: nextReason,
      ...(nextInboxSeq !== undefined ? { inboxSeq: nextInboxSeq } : {}),
      ts: Math.max(prev.ts, ts),
      isRecovery: prev.isRecovery || isRecovery,
    });
  }

  if (subs.flushScheduled) return;
  subs.flushScheduled = true;
  const scheduleFlush = () => {
    setImmediate(() => {
      subs.flushScheduled = false;
      if (deps.isClosed?.()) {
        subs.pendingByActor.clear();
        return;
      }
      const batch = [...subs.pendingByActor.values()];
      subs.pendingByActor.clear();
      if (batch.length === 0) return;

      pruneClosedSubscriberConns(deps, subs);
      if (subs.runnerConns.size === 0 && subs.recoveryOnlyConns.size === 0) return;

      const runnerConns = [...subs.runnerConns];
      const allConns =
        subs.recoveryOnlyConns.size > 0
          ? [...runnerConns, ...subs.recoveryOnlyConns]
          : runnerConns;
      const wallNow = Date.now();
      const sliceT0 = batch.length > 16 ? performance.now() : 0;
      for (let i = 0; i < batch.length; i += 1) {
        if (i > 0 && sliceT0 > 0 && performance.now() - sliceT0 >= UDS_WAKEUP_FLUSH_SLICE_MS) {
          for (let j = i; j < batch.length; j += 1) {
            const rem = batch[j]!;
            if (!subs.pendingByActor.has(rem.actorId)) {
              subs.pendingByActor.set(rem.actorId, rem);
            }
          }
          if (!subs.flushScheduled && subs.pendingByActor.size > 0) {
            subs.flushScheduled = true;
            scheduleFlush();
          }
          return;
        }
        const entry = batch[i]!;
        const targetConns = entry.isRecovery ? allConns : runnerConns;
        if (targetConns.length === 0) continue;
        if (!entry.isRecovery) {
          const checkNow = Math.max(wallNow, entry.ts);
          if (!isActorImmediatelySchedulableForWakeup(deps, entry.actorId, checkNow)) {
            continue;
          }
        }
        const payload = {
          type: 'notify' as const,
          event: 'wakeup' as const,
          actorId: entry.actorId,
          reason: entry.reason,
          ...(entry.inboxSeq !== undefined ? { inboxSeq: entry.inboxSeq } : {}),
        };
        for (const targetConnId of targetConns) {
          deps.transport.sendNotifyToConn(targetConnId, payload);
        }
      }
    });
  };
  scheduleFlush();
}

function registerWakeupSubscriberConn(
  deps: RpcDispatcherDeps,
  connId: string,
  tier: 'runner' | 'recovery_only',
): void {
  if (!connId.startsWith('conn:')) return;
  let subs = wakeupSubscribersByScheduler.get(deps.scheduler);
  if (!subs) {
    subs = {
      runnerConns: new Set<string>(),
      recoveryOnlyConns: new Set<string>(),
      pendingByActor: new Map<string, PendingUdsWakeup>(),
      flushScheduled: false,
    };
    wakeupSubscribersByScheduler.set(deps.scheduler, subs);
    deps.scheduler.onWakeup((ev) => {
      enqueueUdsWakeup(deps, ev);
    });
  }
  if (!deps.transport.hasConnection(connId)) return;
  if (tier === 'runner') {
    subs.recoveryOnlyConns.delete(connId);
    subs.runnerConns.add(connId);
  } else if (!subs.runnerConns.has(connId)) {
    subs.recoveryOnlyConns.add(connId);
  }
}

export function unregisterWakeupSubscriberConn(
  target: TurnScheduler | Pick<RpcDispatcherDeps, 'scheduler'>,
  connId: string,
): void {
  const scheduler = 'scheduler' in target ? target.scheduler : target;
  const subs = wakeupSubscribersByScheduler.get(scheduler);
  if (!subs) return;
  subs.runnerConns.delete(connId);
  subs.recoveryOnlyConns.delete(connId);
}

export function getWakeupSubscriberCounts(scheduler: TurnScheduler): {
  runner: number;
  recoveryOnly: number;
} {
  const subs = wakeupSubscribersByScheduler.get(scheduler);
  return {
    runner: subs?.runnerConns.size ?? 0,
    recoveryOnly: subs?.recoveryOnlyConns.size ?? 0,
  };
}

export async function dispatchKernelRequest(
  deps: RpcDispatcherDeps,
  req: KernelRequest,
  connId: string,
): Promise<unknown> {
  if (isContextRead(req)) return await execContextRead(deps.ctx, req, extractCallerIdentity(req));
  if (req.op === 'sql.query') return execSqlRead(deps.ctx, req, extractCallerIdentity(req));
  if (EXISTING_CONTEXT_READ_OPS.has(req.op) && extractCallerIdentity(req)) {
    contextReader(deps.ctx, req);
  }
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
      requirePlatformCaller(
        deps.ctx.db.raw,
        extractCallerIdentity(req),
        'execution.gate',
      );
      if (typeof req.draining !== 'boolean') {
        throw makeInvalidParams('execution.gate requires a boolean draining field');
      }
      const preReadDesktopSettings = readDesktopSettings(deps.ctx.runtimeEnv, deps.ctx.db.dbPath) ?? null;
      return deps.queue.enqueue((_db, tx) => execExecutionGate(deps.ctx, {
        draining: req.draining,
        ...(typeof req.reason === 'string' ? { reason: req.reason } : {}),
      }, tx, preReadDesktopSettings));
    }

    case 'execution.gate.get': {
      requirePlatformCaller(
        deps.ctx.db.raw,
        extractCallerIdentity(req),
        'execution.gate.get',
      );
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

    case 'runner.drain': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), 'runner.drain');
      if (!deps.transport.hasConnection(connId)) return { ok: false };
      unregisterWakeupSubscriberConn(deps, connId);
      deps.scheduler.beginRunnerDrain(connId);
      return { ok: true };
    }

    case 'runner.hello': {
      requirePlatformCaller(
        deps.ctx.db.raw,
        extractCallerIdentity(req),
        'runner.hello',
      );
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
      return deps.scheduler.setDraining(Boolean(req.draining), rawTtl !== undefined ? { ttlMs: rawTtl } : undefined);
    }

    case 'turn.recover_remote_receipt':
    case 'turn.acquire': {
      registerWakeupSubscriberConn(deps, connId, 'recovery_only');
      // R3-P1-9: Reject blank/whitespace turnId before entering the write queue or mutating any state.
      if (!isValidTurnId(req.turnId)) {
        return { ok: false as const, reason: 'invalid_turn_id' as const, actorId: req.actorId };
      }
      const recovery = req.op === 'turn.recover_remote_receipt' ? req : undefined;
      const acquire = req.op === 'turn.acquire' ? req : undefined;
      const rawLeaseTtl = acquire?.leaseTtlMs;
      const remoteNodeId = typeof req.remoteNodeId === 'string' ? req.remoteNodeId.trim() || undefined : undefined;
      if (
        rawLeaseTtl !== undefined &&
        (typeof rawLeaseTtl !== 'number' || !Number.isFinite(rawLeaseTtl) || rawLeaseTtl <= 0)
      ) {
        const err = new Error(`Invalid turn leaseTtlMs: ${String(rawLeaseTtl)}`) as Error & { code: string };
        err.code = 'INVALID_ARGUMENT';
        throw err;
      }
      if (connId.startsWith('conn:') && !deps.transport.hasConnection(connId)) {
        return { ok: false as const, reason: 'connection_closed' as const, actorId: req.actorId };
      }
      // Fast-fail guaranteed-rejected non-recovery acquires BEFORE entering GroupCommitQueue
      // when no actor/global state mutation is queued ahead of this request. A permitted
      // update-drain handoff must continue through GroupCommitQueue because only that path
      // atomically persists the inbox claim, attempt row, actor status and host/budget grants.
      if (!recovery && !hasPendingMutationForActor(deps, req.actorId)) {
        const fastNow = Date.now();
        const fastPrev = deps.scheduler.getActiveTurn(req.actorId);
        const fastPrevExpired = fastPrev !== undefined && deps.scheduler.isTurnLeaseExpired(fastPrev, fastNow);
        const fastExecutionGate = readExecutionGate(deps.db, { actorId: req.actorId, soonWakeupMs: deps.scheduler.getSoonWakeupMs() });
        const actorDraining = deps.scheduler.isDrainingForActor(req.actorId, fastNow);
        if (executionGateBlocks(fastExecutionGate)) {
          // A durable gate can outlive the in-memory scheduler across a
          // Kernel restart. Re-arm both the hold and its update-drain reason
          // before returning the rejection without touching lease state.
          deps.scheduler.setDraining(true, { reason: fastExecutionGate.reason });
          return deps.scheduler.rejectFastAcquire(req.actorId, 'scheduler_draining');
        }
        if (deps.scheduler.isActorRecovering(req.actorId)) {
          return deps.scheduler.rejectFastAcquire(req.actorId, 'actor_busy');
        }
        if (actorDraining && fastPrev?.turnId !== req.turnId) {
          return deps.scheduler.rejectFastAcquire(req.actorId, 'scheduler_draining');
        }
        if (fastPrev !== undefined && !fastPrevExpired && fastPrev.turnId !== req.turnId) {
          const blocked = deps.scheduler.checkActorSchedulable(req.actorId, fastNow);
          return blocked ?? deps.scheduler.rejectFastAcquire(req.actorId, 'actor_busy');
        }
        if (!fastPrev && typeof req.turnId === 'string' && req.turnId.trim().length > 0) {
          const blocked = deps.scheduler.checkActorSchedulable(req.actorId, fastNow);
          if (blocked) return blocked;
        }
      }
      const resolvedReleaseSha = resolveCachedReleaseSha(deps.ctx.runtimeEnv);
      const releaseSha =
        resolvedReleaseSha === 'dev'
          ? deps.ctx.runtimeEnv.LEAF_BUILD_ID?.trim() || resolvedReleaseSha
          : resolvedReleaseSha;
      deps.scheduler.refreshRuntimeSettingsCache();
      const precomputedHostScope = precomputeHostScope(deps.ctx, req.actorId);
      return deps.queue.enqueue((_db, tx) => {
        // R2-P0-2: Verify socket liveness INSIDE the queue callback (covers normal batch AND
        // batch-fallback retry) so a socket that closed while queued can NEVER mint a ghost
        // in-memory lease or durable running TurnAttempt.
        if (connId.startsWith('conn:') && !deps.transport.hasConnection(connId)) {
          return { ok: false as const, reason: 'connection_closed' as const, actorId: req.actorId };
        }
        const now = Date.now();
        // The durable execution gate is authoritative across all Runner
        // processes and survives Kernel restarts. Check it inside the same
        // serialized write queue as the claim so no new inbox can be drained
        // after panic/update drain commits.
        const executionGate = readExecutionGate(deps.db, { actorId: req.actorId, soonWakeupMs: deps.scheduler.getSoonWakeupMs() });
        if (executionGateBlocks(executionGate)) {
          // Re-arm the scheduler's fast-path hint after its bounded in-memory
          // drain lease expires. Wakeup filtering still consults the durable
          // gate, so this never weakens the cross-process hold.
          deps.scheduler.setDraining(true, { reason: executionGate.reason });
          return { ok: false as const, reason: 'scheduler_draining' as const, actorId: req.actorId };
        }
        const prevTurn = deps.scheduler.getActiveTurn(req.actorId);
        let receipt;
        if (recovery) {
          requirePlatformCaller(deps.db.raw, extractCallerIdentity(req), req.op);
          receipt = remoteReceiptClaimInTx(deps.db.raw, recovery, now);
          if (!receipt) return { ok: false, reason: 'stale_receipt' };
          // A lost grant reply or a second Gateway must never supersede the
          // first delivery. Only its owner (or a disconnected proxy) can renew.
          if (receipt.activeEpoch !== undefined) {
            const hb = deps.scheduler.heartbeatTurn(req.actorId, req.turnId, receipt.activeEpoch,
              { remoteNodeId, ownerConnId: connId, now });
            return hb.ok ? hb : { ok: false, reason: 'actor_busy' };
          }
          if (prevTurn) return { ok: false, reason: 'actor_busy' };
        }
        const prevTurnWasExpired = prevTurn !== undefined && deps.scheduler.isTurnLeaseExpired(prevTurn, now);
        if (
          prevTurnWasExpired &&
          prevTurn &&
          deps.hasPendingBoundaryCommitForActor?.(prevTurn.ownerConnId, req.actorId)
        ) {
          return {
            ok: false as const,
            reason: 'actor_busy' as const,
            actorId: req.actorId,
            activeTurnId: prevTurn.turnId,
          };
        }
        const res = deps.scheduler.tryAcquireTurn(
          req.actorId,
          req.turnId,
          connId,
          now,
          {
            ...(rawLeaseTtl !== undefined ? { leaseTtlMs: rawLeaseTtl } : {}),
            remoteNodeId,
            deferLeaseExpiryCommit: true,
          },
        );
        if (!res.ok) return res;
        const hostScope = guardHostLeaseGrant(deps.ctx, req.actorId, tx, undefined, undefined, precomputedHostScope);
        if (!hostScope) {
          deps.scheduler.restoreActiveTurnOnRollback(req.actorId, res.leaseEpoch, prevTurn, now);
          return { ok: false as const, reason: 'writeback_busy' as const, actorId: req.actorId };
        }
        tx.onRollback?.(() => {
          deps.scheduler.restoreActiveTurnOnRollback(req.actorId, res.leaseEpoch, prevTurn, now);
        });
        if (prevTurnWasExpired && prevTurn) {
          tx.onCommit(() => {
            deps.ctx.turnPhases?.finish(prevTurn, now, 'stalled', 'turn_lease_expired');
            deps.scheduler.recordSupersededLeaseExpiry(prevTurn, now);
            const stillPendingRes = deps.getPendingCommitReservationIds?.();
            deps.ledger.releaseByOwnerAndActor(prevTurn.ownerConnId, req.actorId, stillPendingRes);
            try {
              deps.transport.sendNotifyToConn(prevTurn.ownerConnId, {
                event: 'interrupt',
                actorId: prevTurn.actorId,
                turnId: prevTurn.turnId,
                leaseEpoch: prevTurn.leaseEpoch,
                reason: 'turn_lease_expired',
                payload: {
                  actorId: prevTurn.actorId,
                  turnId: prevTurn.turnId,
                  leaseEpoch: prevTurn.leaseEpoch,
                  reason: 'turn_lease_expired',
                },
              });
              deps.transport.broadcastLive({
                actorId: prevTurn.actorId,
                turnId: prevTurn.turnId,
                kind: 'status',
                ts: now,
                text: 'lease_expired',
                meta: {
                  leaseExpired: true,
                  reason: 'turn_lease_expired',
                  leaseEpoch: prevTurn.leaseEpoch,
                },
              });
            } catch {
              // Best-effort stale executor notification
            }
          });
        }
        const envMaxRaw = deps.ctx.runtimeEnv.LEAF_TURN_RETRY_MAX_ATTEMPTS?.trim();
        const envMax = envMaxRaw ? Number.parseInt(envMaxRaw, 10) : NaN;
        const maxAttempts = receipt?.maxAttempts ?? (
          typeof acquire?.maxAttempts === 'number' && Number.isFinite(acquire.maxAttempts) && acquire.maxAttempts >= 1
            ? Math.floor(acquire.maxAttempts)
            : Number.isFinite(envMax) && envMax >= 1
              ? envMax
              : undefined);
        const claimed = claimTurnAttemptInTx(deps.db.raw, {
          hostScope,
          remoteNodeId,
          remoteReceiptEpoch: recovery?.receiptEpoch,
          releaseSha,
          actorId: req.actorId,
          turnId: req.turnId,
          leaseEpoch: res.leaseEpoch,
          attemptId: res.attemptId,
          ownerConnId: connId,
          now,
          ...(prevTurnWasExpired
            ? {
                priorRunningStatus: 'interrupted' as const,
                priorFailureReason: 'turn_lease_expired_mid_turn',
                priorRecoverySource: 'turn_lease_expired',
              }
            : {}),
          ...(req.inboxSeqs !== undefined ? { explicitInboxSeqs: req.inboxSeqs } : {}),
          maxInboxBatch: recovery?.inboxSeqs.length ?? (typeof acquire?.maxInboxBatch === 'number' ? acquire.maxInboxBatch : undefined),
          ...(maxAttempts !== undefined ? { maxAttempts } : {}),
        });
        const active = deps.scheduler.getActiveTurn(req.actorId);
        if (active) active.claimedRoutes = claimed.routes;
        // The runner can post a reply before its first boundary. Publish the exact
        // claimed inputs now, without draining them before the runner commits.
        if (prevTurn?.leaseEpoch !== res.leaseEpoch) {
          for (const { seq, main_chat } of claimed.routes) {
            if (main_chat) deps.db.appendSyncAction('inbox', String(seq), 'upsert', { seq, receiptOnly: true }, now);
          }
        }
        // Claim a pending local-fs handoff with its turn. Even a runner that
        // exits during setup (before the paid launch check) now settles it.
        if (!remoteNodeId) {
          deps.db.raw.prepare(`UPDATE workspace_budget_reservations SET lease_epoch = ?, expires_at = NULL
            WHERE reservation_id = ? AND lease_epoch IS NULL AND expires_at > ?`)
            .run(res.leaseEpoch, workspaceTurnReservationId(req.actorId, req.turnId), now);
        }
        claimDiscoveryProjects(deps.db.raw, req.actorId, claimed.routes, now);
        deps.syncActorRunningStatus(req.actorId, 'running', now, tx);
        // Older Runners discard the recovery notice when its attempt is zero.
        // Keep this compatibility value on the wire only. attemptNum and the
        // per-seq counters remain authoritative for retry decisions.
        const prior = claimed.priorRetry;
        return {
          ...res,
          claimedInboxSeqs: claimed.claimedInboxSeqs,
          attemptNum: claimed.attemptNum,
          maxAttempts: claimed.maxAttempts,
          seqPriorAttempts: claimed.seqPriorAttempts,
          priorRetry: prior?.interrupted && prior.attempt === 0 ? { ...prior, attempt: 1 } : prior,
        };
      });
    }

    case 'turn.heartbeat': {
      const rawTtl = req.ttlMs;
      if (
        rawTtl !== undefined &&
        (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl) || rawTtl <= 0)
      ) {
        const err = new Error(`Invalid turn heartbeat ttlMs: ${String(rawTtl)}`) as Error & { code: string };
        err.code = 'INVALID_ARGUMENT';
        throw err;
      }
      return deps.scheduler.heartbeatTurn(req.actorId, req.turnId, req.leaseEpoch, {
        ...(rawTtl !== undefined ? { ttlMs: rawTtl } : {}),
        ...(typeof req.progressObserved === 'boolean' ? { progressObserved: req.progressObserved } : {}),
        now: Date.now(),
        ownerConnId: connId,
        remoteNodeId: req.remoteNodeId,
      });
    }

    case 'turn.verify_authority': {
      const actorId = typeof req.actorId === 'string' ? req.actorId.trim() : '';
      const turnId = typeof req.turnId === 'string' ? req.turnId.trim() : '';
      const leaseEpoch =
        typeof req.leaseEpoch === 'number' && Number.isFinite(req.leaseEpoch) && req.leaseEpoch > 0
          ? Math.floor(req.leaseEpoch)
          : null;
      if (!actorId || !turnId || leaseEpoch === null) {
        return { ok: false, reason: 'turn_not_owned' };
      }
      // Priority 1a: verify live in-memory scheduler lease (rejects expired or recovering leases).
      if (!deps.scheduler.hasLiveTurnLease(actorId, turnId, leaseEpoch, Date.now())) {
        return { ok: false, reason: 'turn_not_owned' };
      }
      const stmts = getVerifyAuthorityStatements(deps.db.raw);
      // Priority 1b: verify (actorId, turnId, leaseEpoch) is actively running and not superseded in SQLite.
      const attemptStmt = (stmts.attempt ??= deps.db.raw.prepare(
        `SELECT
           (SELECT status FROM turn_attempts WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ? LIMIT 1) AS attempt_status,
           COALESCE((SELECT MAX(lease_epoch) FROM turn_attempts WHERE actor_id = ?), 0) AS max_epoch`,
      ));
      const ownRow = attemptStmt.get(actorId, turnId, leaseEpoch, actorId) as
        | { attempt_status?: string | null; max_epoch?: number | bigint }
        | undefined;
      const maxEpoch = Number(ownRow?.max_epoch ?? 0);
      if (
        !ownRow ||
        ownRow.attempt_status !== 'running' ||
        !Number.isFinite(maxEpoch) ||
        Math.floor(maxEpoch) > leaseEpoch
      ) {
        return { ok: false, reason: 'turn_not_owned' };
      }
      // Priority 2: verify context_generation and latest compact boundary have not drifted.
      const expectedGen =
        typeof req.expectedContextGeneration === 'number' &&
        Number.isFinite(req.expectedContextGeneration) &&
        req.expectedContextGeneration >= 0
          ? Math.floor(req.expectedContextGeneration)
          : null;
      if (expectedGen !== null) {
        const genStmt = (stmts.contextGen ??= deps.db.raw.prepare(
          `SELECT context_generation FROM actors WHERE id = ? LIMIT 1`,
        ));
        const genRow = genStmt.get(actorId) as { context_generation?: number | bigint } | undefined;
        if (!genRow) {
          return { ok: false, reason: 'turn_not_owned' };
        }
        const liveGen = Number(genRow.context_generation ?? 0);
        if (!Number.isFinite(liveGen) || Math.floor(liveGen) !== expectedGen) {
          return { ok: false, reason: 'context_compacted_conflict' };
        }
      }
      const expectedCompact =
        typeof req.expectedCompactBoundary === 'string' && req.expectedCompactBoundary.trim().length > 0
          ? req.expectedCompactBoundary.trim()
          : null;
      if (expectedCompact !== null) {
        const compactStmt = (stmts.compactBoundary ??= deps.db.raw.prepare(
          `SELECT id FROM messages_meta WHERE actor_id = ? AND kind = 'compact' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        ));
        const cmpRow = compactStmt.get(actorId) as { id?: string } | undefined;
        const liveCompact =
          typeof cmpRow?.id === 'string' && cmpRow.id.trim().length > 0 ? cmpRow.id.trim() : 'genesis';
        if (liveCompact !== expectedCompact) {
          return { ok: false, reason: 'context_compacted_conflict' };
        }
      }
      return { ok: true };
    }

    case 'turn.release': {
      return trackActorMutation(deps, req.actorId, deps.queue.enqueue((_db, tx) => {
        const now = Date.now();
        const prevTurn = deps.scheduler.getActiveTurn(req.actorId);
        const releaseOutcome =
          req.outcome === 'failed' || req.outcome === 'interrupted' ? req.outcome : 'released';
        const res = deps.scheduler.releaseTurn(
          req.actorId,
          req.turnId,
          now,
          req.leaseEpoch,
          true,
          true,
          req.failureReason,
          releaseOutcome,
        );
        if (res.released && prevTurn) {
          tx.onRollback?.(() => {
            deps.scheduler.restoreReleasedTurnOnRollback(prevTurn);
          });
          if (req.stoppedApiHistory && req.turnId === prevTurn.turnId && req.leaseEpoch === prevTurn.leaseEpoch &&
              prevTurn.ownerConnId === connId && !deps.scheduler.isTurnLeaseExpired(prevTurn, now)) {
            appendStoppedApiHistoryInTx(deps.ctx, prevTurn, req.stoppedApiHistory, now);
          }
          settleRunningTurnAttemptOnReleaseInTx(deps.db.raw, {
            actorId: req.actorId,
            turnId: prevTurn.turnId,
            leaseEpoch: prevTurn.leaseEpoch,
            now,
            status: releaseOutcome,
            ...(req.failureReason ? { failureReason: req.failureReason } : {}),
          });
          deps.syncActorRunningStatus(req.actorId, 'idle', now, tx);
          tx.onCommit(() => {
            deps.ctx.turnPhases?.finish(prevTurn, now, releaseOutcome, req.failureReason);
            deps.scheduler.recordProviderTurnOutcome(req.actorId, releaseOutcome, now, {
              turnId: prevTurn.turnId,
              leaseEpoch: prevTurn.leaseEpoch,
              ...(req.failureReason ? { reason: req.failureReason } : {}),
              ...(prevTurn.providerKey ? { provider: prevTurn.providerKey } : {}),
            });
            deps.scheduler.emitPostReleaseNotifications(req.actorId, now);
          });
          return res;
        }
        // Idempotent durable settlement ONLY when NO active turn is held in scheduler,
        // fenced either by exact (turnId, leaseEpoch) or explicit administrative heal (both undefined).
        if (!deps.scheduler.getActiveTurn(req.actorId) && !deps.scheduler.isActorRecovering(req.actorId)) {
          const isExactIdentity = isValidExecutionIdentity(req.turnId, req.leaseEpoch);
          const isAdministrative = req.turnId === undefined && req.leaseEpoch === undefined;
          if (isExactIdentity && typeof req.turnId === 'string' && typeof req.leaseEpoch === 'number') {
            const attemptRow = deps.db.raw
              .prepare(
                `SELECT
                   attempt_id,
                   owner_conn_id,
                   started_at,
                   COALESCE((SELECT MAX(lease_epoch) FROM turn_attempts WHERE actor_id = ?), 0) AS max_epoch
                 FROM turn_attempts
                 WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ?
                 LIMIT 1`,
              )
              .get(req.actorId, req.actorId, req.turnId, req.leaseEpoch) as
              | {
                  attempt_id: string;
                  owner_conn_id: string;
                  started_at: number | bigint;
                  max_epoch: number | bigint;
                }
              | undefined;
            const maxEpoch = attemptRow
              ? Number(attemptRow.max_epoch)
              : Number(
                  (
                    deps.db.raw
                      .prepare(`SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch FROM turn_attempts WHERE actor_id = ?`)
                      .get(req.actorId) as { max_epoch?: number | bigint } | undefined
                  )?.max_epoch ?? 0,
                );
            if (
              req.stoppedApiHistory &&
              attemptRow &&
              maxEpoch === req.leaseEpoch &&
              (attemptRow.owner_conn_id === connId || connId === 'local')
            ) {
              appendStoppedApiHistoryInTx(
                deps.ctx,
                {
                  actorId: req.actorId,
                  turnId: req.turnId!,
                  leaseEpoch: req.leaseEpoch!,
                  attemptId: attemptRow.attempt_id,
                  ownerConnId: attemptRow.owner_conn_id,
                  startedAt: Number(attemptRow.started_at),
                  lastHeartbeatAt: now,
                  leaseTtlMs: 0,
                  expiresAt: now,
                },
                req.stoppedApiHistory,
                now,
              );
            }
            settleRunningTurnAttemptOnReleaseInTx(deps.db.raw, {
              actorId: req.actorId,
              turnId: req.turnId,
              leaseEpoch: req.leaseEpoch,
              now,
              status: releaseOutcome,
              ...(req.failureReason ? { failureReason: req.failureReason } : {}),
            });
            deps.syncActorRunningStatus(req.actorId, 'idle', now, tx);
            if (maxEpoch <= req.leaseEpoch!) {
              tx.onCommit(() => {
                deps.scheduler.emitPostReleaseNotifications(req.actorId, now);
              });
            }
          } else if (isAdministrative) {
            settleRunningTurnAttemptOnReleaseInTx(deps.db.raw, {
              actorId: req.actorId,
              administrativeNoActiveTurn: true,
              now,
              status: 'released',
            });
            deps.syncActorRunningStatus(req.actorId, 'idle', now, tx);
            tx.onCommit(() => {
              deps.scheduler.emitPostReleaseNotifications(req.actorId, now);
            });
          }
        }
        return res;
      }));
    }

    case 'actor.interrupt': {
      requirePlatformCaller(
        deps.ctx.db.raw,
        extractCallerIdentity(req),
        'actor.interrupt',
      );
      const targetId = typeof req.actorId === 'string' ? req.actorId.trim() : '';
      const scope = req.cancelPending;
      // A scoped cancellation is an explicit stop. Preserve free-form input
      // for listeners without letting it select a retry policy or receipt.
      const interruptReason = scope && !chatStopScope(req.reason) ? 'owner_stop' : req.reason ?? 'interrupted';
      const chat = scope && scope !== 'all' && 'issueId' in scope ? { issueId: scope.issueId } : {};
      // Capture the exact lease in the same transaction as cancellation. Notify
      // only after commit, never interrupt a later turn on the same actor.
      const cancellation = scope && targetId
        ? await trackActorMutation(deps, targetId, deps.queue.enqueue(() => cancelPendingChatInTx(deps.ctx, targetId, scope, interruptReason, Date.now())))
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
          return { interrupted: false, reason: 'cancelled', cancelled: cancellation.cancelled,
            ...(cancellation.remoteTurnId ? { turnId: cancellation.remoteTurnId } : {}),
            ...(cancellation.fenced ? { fenced: cancellation.fenced } : {}) };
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

    case 'workspace_budget.reserve':
    case 'workspace_budget.release': {
      const { actorId, turnId } = req;
      if (typeof actorId !== 'string' || !actorId.trim() || !isValidTurnId(turnId)) {
        throw makeInvalidParams('Workspace budget requires an actor and turn');
      }
      const reservationId = workspaceTurnReservationId(actorId, turnId);
      return deps.queue.enqueue(db => {
        requirePlatformCaller(db.raw, extractCallerIdentity(req), req.op);
        if (req.op === 'workspace_budget.release') {
          return { released: releaseWorkspaceBudgetReservation(db.raw, reservationId, connId) };
        }
        const { leaseEpoch, dailyBudgetCents, monthlyBudgetCents, ttlMs } = req;
        if (leaseEpoch !== undefined) {
          if (deps.scheduler.getActiveTurn(actorId)?.ownerConnId !== connId ||
              !deps.scheduler.hasLiveTurnLease(actorId, turnId, leaseEpoch, Date.now())) {
            throw Object.assign(new Error('Workspace budget requires a live turn lease'), { code: 'TURN_NOT_OWNED' });
          }
          assertRunningTurnAttemptInTx(db.raw, actorId, turnId, leaseEpoch);
        }
        return reserveWorkspaceBudget(db.raw, { dailyBudgetCents, monthlyBudgetCents },
          { reservationId, actorId, leaseEpoch, ttlMs, ownerId: connId });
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
      return trackActorMutation(deps, req.actor?.id, deps.queue.enqueue((_db, tx) => {
        const now = Date.now();
        const msg = req.delegation;
        const payload = msg?.payload as Record<string, unknown> | undefined;
        if (msg && (msg.kind !== 'delegate' || msg.targetActorId !== req.actor.id ||
            !req.actor.requireOpenIssue || !req.actor.issueId || msg.refId !== req.actor.issueId ||
            msg.deliverAt != null || msg.readUrgency !== 'now' && msg.readUrgency !== undefined ||
            msg.senderId !== req.actor.parentId || msg.dedupKey ||
            !payload || typeof payload !== 'object' || Array.isArray(payload) ||
            payload.cc || payload.when !== undefined || payload._schedule !== undefined || payload.clientMutationId ||
            ('clientMutationId' in msg && msg.clientMutationId))) {
          throw Object.assign(new Error('Invalid immediate delegation'), { code: 'INVALID_ARGUMENT' });
        }
        if (msg && payload) {
          const rawPreferredNode = payload.preferredNodeId ?? payload.preferred_node_id;
          const hasPreferredNode = typeof rawPreferredNode === 'string' && rawPreferredNode.trim().length > 0;
          const rawCaps = payload.requiredCapabilities ?? payload.required_capabilities;
          const hasRequiredCaps = Array.isArray(rawCaps) && rawCaps.some((c) => typeof c === 'string' && c.trim().length > 0);
          if (hasPreferredNode || hasRequiredCaps) {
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
        }
        checkQuota?.();
        const actor = execActorUpsert(deps.ctx, req.actor, tx, now, caller, preResolvedRealpaths);
        if (!msg) return actor;
        return execInboxPost(deps.ctx, msg, now, tx, 'inbox', caller);
      }));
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
      return trackActorMutation(deps, req.actorId, deps.queue.enqueue((_db, tx) =>
        execActorPatch(deps.ctx, req.actorId, req.patch, tx, Date.now(), caller, preResolvedRealpaths),
      ));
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

    case 'issue.create': {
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

    case 'issue.update': {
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
        const result = (add.length || remove.length) && Object.keys(req.issue).length === 1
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

    case 'issue.close': {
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

    case 'issue.request.resolve': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue(() =>
        execIssueRequestResolve(deps.ctx, req.resolve, Date.now(), caller),
      );
    }

    case 'issue.request.list':
      return execIssueRequestList(deps.ctx, {
        issueId: req.issueId,
        openOnly: req.openOnly,
      });

    case 'history.restore': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return trackGlobalMutation(deps, deps.queue.enqueue((db, tx) => {
        const { uploadsDir, attachmentsDir } = deps.ctx;
        const result = restoreWorkspaceInTx(db, { uploadsDir, attachmentsDir, ...req.target }, hook => tx.onRollback!(hook));
        tx.onCommit(() => {
          deps.scheduler.clearWorkspaceEpochState();
          deps.timers.onHistoryRestored();
        });
        return result;
      })).then(({ issues, messages, publish }) => {
        // GroupCommitQueue reports hook errors out of band. Surface a
        // publication failure to the caller and retain the journal for replay.
        publish?.();
        return { issues, messages };
      });
    }

    case 'cli_history.import': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      const segments = Array.isArray(req.input?.segments) ? req.input.segments : [];
      return deps.queue.enqueue((db) => {
        const insert = db.raw.prepare(`INSERT INTO messages_meta
          (id, actor_id, turn_id, role, kind, summary, created_at, meta)
          VALUES (?, 'root', NULL, 'system', 'cli_history', ?, ?, ?)
          ON CONFLICT(id) DO NOTHING`);
        let imported = 0;
        let skipped = 0;
        for (const segment of segments) {
          if (!segment || (segment.source !== 'claude' && segment.source !== 'codex') ||
              typeof segment.projectPath !== 'string' || typeof segment.projectName !== 'string' ||
              typeof segment.timestamp !== 'string' || typeof segment.text !== 'string') continue;
          const text = redactSecrets(segment.text).slice(0, 64 * 1024);
          const id = 'cli-history-' + createHash('sha256')
            .update(`${segment.source}\0${segment.sessionId ?? ''}\0${segment.timestamp}\0${text}`).digest('hex').slice(0, 40);
          const meta = JSON.stringify({ source: segment.source, projectPath: segment.projectPath,
            projectName: segment.projectName, sessionId: segment.sessionId ?? null, content: text, importedAt: Date.now() });
          const result = insert.run(id, `${segment.projectName}: ${text.slice(0, 180)}`, Date.parse(segment.timestamp) || Date.now(), meta);
          if (result.changes) {
            imported += 1;
            try {
              indexMessageMetaInTx(db.raw, {
                rowid: Number(result.lastInsertRowid ?? 0),
                id,
                role: 'system',
                kind: 'cli_history',
                actorId: 'root',
                summary: `${segment.projectName}: ${text.slice(0, 180)}`,
                meta,
                isNew: true,
              });
            } catch { /* older stores rebuild lexical indexes during migration */ }
          } else skipped += 1;
        }
        return { imported, skipped };
      });
    }

    case 'cli_history.delete': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return deps.queue.enqueue((db) => {
        const clauses = ["kind = 'cli_history'"];
        const args: (string | null)[] = [];
        if (req.input?.source) { clauses.push("json_extract(meta, '$.source') = ?"); args.push(req.input.source); }
        if (req.input?.projectPath) { clauses.push("json_extract(meta, '$.projectPath') = ?"); args.push(req.input.projectPath); }
        const result = db.raw.prepare(`DELETE FROM messages_meta WHERE ${clauses.join(' AND ')}`).run(...args);
        return { deleted: Number(result.changes ?? 0) };
      });
    }

    case 'trace_annotation.create':
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return deps.queue.enqueue(db => createTraceAnnotation(db.raw, req.input));

    case 'trace_annotation.delete':
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return deps.queue.enqueue(db => deleteTraceAnnotation(db.raw, req.annotationId));

    case 'history.delete': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      if (!req.target || typeof req.target !== 'object' || Array.isArray(req.target)) {
        throw makeInvalidParams('history.delete requires a target object');
      }
      // Finish disk removal after commit and surface errors to the caller.
      return deps.queue.enqueue((db, tx) => deleteHistory(db, req.target, tx, deps.ctx.vaultDir?.trim() ?? null))
        .then(result => typeof result === 'function' ? result() : result);
    }

    case 'history.reset': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      if (!req.target || typeof req.target !== 'object' || Array.isArray(req.target)) {
        throw makeInvalidParams('history.reset requires a target object');
      }
      return trackGlobalMutation(deps, deps.queue
        .enqueue((db, tx) => {
          const { uploadsDir, attachmentsDir } = deps.ctx;
          const tracesDir = deps.ctx.tracesDir?.trim() || undefined;
          const outcome = resetWorkspaceHistory(
            db,
            { uploadsDir, attachmentsDir, ...(tracesDir ? { tracesDir } : {}), ...req.target },
            tx,
            {
              activeTurnCount: deps.scheduler.getMetrics().activeTurns,
              vaultDir: deps.ctx.vaultDir?.trim() ?? null,
            },
          );
          tx.onCommit(() => {
            deps.scheduler.clearWorkspaceEpochState();
            deps.timers.onHistoryReset();
            deps.ledger.hydrateFromDb(db);
          });
          return outcome;
        }))
        .then((outcome) => {
          outcome.purge?.();
          return { issues: outcome.issues, messages: outcome.messages };
        });
    }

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
      return deps.queue.enqueue(() =>
        execIssueDepAdd(deps.ctx, req.issueId, req.blockedById, Date.now(), caller),
      );
    }

    case 'issue.dep.remove': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue((_db, tx) =>
        execIssueDepRemove(deps.ctx, req.issueId, req.blockedById, Date.now(), tx, caller),
      );
    }

    case 'autopilot.set': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return deps.queue.enqueue((_db, tx) => setAutopilotInTx(deps.ctx, req, Date.now(), tx));
    }

    case 'inbox.post': {
      const caller = extractCallerIdentity(req);
      const checkQuota = prepareContentWrite(deps.ctx, { create: req.message });
      const enqueue = (prepared?: Awaited<ReturnType<typeof prePrepareDeliverablesAsync>>) =>
        deps.queue.enqueue((_db, tx) => {
          checkQuota();
          const { preExtracted, preHashed, preCheckedLocalPaths } = prepared ?? {};
          return req.message?.issueMutation !== undefined
            ? execAtomicIssueSay(deps.ctx, req.message, Date.now(), tx, caller, preExtracted, preHashed, preCheckedLocalPaths)
            : execInboxPost(deps.ctx, req.message, Date.now(), tx, 'inbox', caller, preExtracted, preHashed, preCheckedLocalPaths);
        });
      const payloadText = extractInboxPayloadText(req.message?.payload);
      return trackActorMutation(deps, req.message?.targetActorId, payloadText?.includes('[[')
        ? prePrepareDeliverablesAsync(deps, [payloadText], [payloadText]).then(enqueue)
        : enqueue());
    }

    case 'inbox.cancelTimer': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      if (!Number.isSafeInteger(req.seq) || req.seq < 1) throw makeInvalidParams('Invalid inbox timer sequence');
      return deps.queue.enqueue((_db, tx) =>
        execInboxDrain(deps.ctx, [req.seq], Date.now(), { cancellation: { tx, listed: true } }),
      );
    }

    case 'inbox.drain': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue((db, tx) => {
        const rawSeqs = Array.isArray(req.seqs) ? req.seqs : [];
        const uniqueSeqs: number[] = [];
        const seen = new Set<number>();
        for (const s of rawSeqs) {
          if (Number.isSafeInteger(s) && s > 0 && !seen.has(s)) {
            seen.add(s);
            uniqueSeqs.push(s);
          }
        }
        const querySeqSet = (seqsToQuery: readonly number[], predicateSql: string): Set<number> => {
          const out = new Set<number>();
          for (let i = 0; i < seqsToQuery.length; i += 500) {
            const chunk = seqsToQuery.slice(i, i + 500);
            const ph = chunk.map(() => '?').join(', ');
            const rows = db.raw
              .prepare(`SELECT seq FROM inbox WHERE seq IN (${ph}) AND ${predicateSql}`)
              .all(...chunk) as Array<{ seq: number | bigint }>;
            for (const row of rows) out.add(Number(row.seq));
          }
          return out;
        };
        const undrainedBefore =
          uniqueSeqs.length > 0 ? querySeqSet(uniqueSeqs, 'drained_at IS NULL') : new Set<number>();
        const res = execInboxDrain(deps.ctx, req.seqs, Date.now(), {
          ownerActorId: req.ownerActorId, caller, lease: req, tx,
          cancellation: req.cancelTimers === true ? { tx, listed: false } : undefined,
        });
        const drainedSeqs: number[] = [];
        if (res.drained > 0 && undrainedBefore.size > 0) {
          const nowDrained = querySeqSet([...undrainedBefore], 'drained_at IS NOT NULL');
          for (const s of uniqueSeqs) {
            if (nowDrained.has(s)) drainedSeqs.push(s);
          }
        }
        return { ...res, drainedSeqs };
      });
    }

    case 'inbox.seen': {
      const caller = extractCallerIdentity(req);
      requirePlatformCaller(deps.ctx.db.raw, caller, 'inbox.seen');
      return deps.queue.enqueue(() => execInboxSeen(deps.ctx, req.seqs, Date.now(), caller));
    }

    case 'note.create': {
      const caller = extractCallerIdentity(req);
      const checkQuota = prepareContentWrite(deps.ctx, { create: req.note });
      const preWrittenBlob = preWriteNoteTraceBlob(deps.ctx, req.note, Date.now(), caller);
      return deps.queue.enqueue(() => {
        checkQuota();
        return execNoteCreate(deps.ctx, req.note, Date.now(), caller, preWrittenBlob);
      }).catch((error: unknown) => {
        // Wait for the final queue result: a rolled-back group may be retried
        // individually. Only undo a new file that no committed trace uses.
        if (preWrittenBlob && !preWrittenBlob.deduplicated &&
            (error as { code?: string })?.code === 'STATE_DB_QUOTA_EXCEEDED') {
          try {
            const ref = deps.ctx.db.raw.prepare('SELECT 1 FROM trace_index WHERE sha256 = ? LIMIT 1');
            if (!ref.get(preWrittenBlob.sha256)) unlinkSync(preWrittenBlob.blobPath);
          } catch {
            // Preserve the quota error. GC can reclaim any remaining orphan.
          }
        }
        throw error;
      });
    }

    case 'note.pin': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue(() =>
        execNotePin(
          deps.ctx,
          { noteId: req.noteId, actorId: req.actorId, scope: req.scope, topic: req.topic },
          Date.now(),
          caller,
        ),
      );
    }

    case 'note.unpin': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue(() =>
        execNoteUnpin(
          deps.ctx,
          {
            noteId: req.noteId,
            actorId: req.actorId,
            reason: req.reason,
            supersededBy: req.supersededBy,
            invalidAt: req.invalidAt,
          },
          Date.now(),
          caller,
        ),
      );
    }

    case 'note.list_pinned_all': {
      const caller = extractCallerIdentity(req);
      return execNoteListPinnedAll(deps.ctx, { limit: req.limit }, caller);
    }

    case 'compact.hint_ack': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      const { actorId, messageId, inputId } = req;
      if (![actorId, messageId, inputId].every(id => typeof id === 'string' && id.trim())) {
        throw makeInvalidParams('compact.hint_ack requires actorId, messageId and inputId');
      }
      // Only promote the exact reservation written by boundary.commit. A newer
      // turn or compact, a retry, and a second ACK must all be harmless.
      return trackActorMutation(deps, actorId, deps.queue.enqueue(db => {
        const result = db.raw.prepare(`
          UPDATE messages_meta
             SET meta = json_remove(json_set(meta, '$.compactHintLevel',
                   json_extract(meta, '$.pendingCompactHint.level')), '$.pendingCompactHint')
           WHERE id = ? AND actor_id = ? AND kind IN ('assistant', 'delegate')
             AND json_valid(meta) AND json_extract(meta, '$.pendingCompactHint.inputId') = ?
             AND json_extract(meta, '$.pendingCompactHint.level') IN ('hint_65', 'hint_80', 'hint_90')
             AND id = (SELECT id FROM messages_meta WHERE actor_id = ? AND kind IN ('assistant', 'delegate', 'compact')
                       ORDER BY created_at DESC, rowid DESC LIMIT 1)
        `).run(messageId, actorId, inputId, actorId);
        return { updated: result.changes === 1 };
      }));
    }

    case 'compact.commit': {
      const caller = extractCallerIdentity(req);
      const normalizedActorId = assertCompactCommitAuthorized(deps.ctx.db.raw, req.compact, caller);
      const compact =
        normalizedActorId && normalizedActorId !== req.compact.actorId
          ? { ...req.compact, actorId: normalizedActorId }
          : req.compact;
      if (compact.turnId !== undefined && compact.leaseEpoch !== undefined) {
        deps.scheduler.touchActiveTurn(compact.actorId, connId, Date.now(), {
          turnId: compact.turnId,
          leaseEpoch: compact.leaseEpoch,
        });
      }
      const preWrittenNoteBlobs = preWriteCompactNoteBlobs(deps.ctx, compact, Date.now(), caller);
      return await deps.queue.enqueue(() =>
        execCompactCommit(deps.ctx, compact, Date.now(), caller, preWrittenNoteBlobs),
      );
    }

    case 'actor.kill': {
      const reason = req.reason ?? 'killed';
      const caller = extractCallerIdentity(req);
      const res = await trackActorMutation(deps, req.actorId, deps.queue.enqueue((_db, tx) =>
        execActorKill(deps.ctx, req.actorId, reason, Date.now(), tx, caller),
      ));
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

    case 'actor.hold': {
      const caller = extractCallerIdentity(req);
      return trackActorMutation(deps, req.actorId, deps.queue.enqueue((_db, tx) =>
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
      ));
    }

    case 'actor.resume': {
      const caller = extractCallerIdentity(req);
      return trackActorMutation(deps, req.actorId, deps.queue.enqueue((_db, tx) => {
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
      }));
    }

    case 'actor.quarantine': {
      const caller = extractCallerIdentity(req);
      return trackActorMutation(deps, req.actorId, deps.queue.enqueue((_db, tx) =>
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
      ));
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

    case 'wait.register': {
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

    case 'wait.cancel': {
      const caller = extractCallerIdentity(req, { allowActorIdFallback: true });
      return deps.queue.enqueue((_db, tx) => deps.timers.execCancelWait(req.waitId, Date.now(), tx, caller));
    }


    case 'engine.halt': {
      const caller = extractCallerIdentity(req);
      requirePlatformCaller(deps.ctx.db.raw, caller, 'engine.halt');
      return trackGlobalMutation(deps, deps.queue.enqueue((_db, tx) =>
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
      ));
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
      const commit = () => trackGlobalMutation(deps, deps.queue.enqueue((_db, tx) =>
        execEngineReset(deps.ctx, req, Date.now(), tx, caller),
      ));
      return req.slotAuthRecovered === true ? commit() : resetEngineWithRuntimeState(deps.ctx, req.engine, commit);
    }

    case 'release.record_turn_outcome': {
      const caller = extractCallerIdentity(req);
      requirePlatformCaller(deps.ctx.db.raw, caller, 'release.record_turn_outcome');
      return deps.queue.enqueue(() =>
        execRecordReleaseTurnOutcome(deps.ctx, req.outcome, Date.now(), caller),
      );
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

    default: {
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
  }
}

function blockerIds(ids: string[] = []): string[] {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim())) {
    throw makeInvalidParams('Blockers must be an array of non-empty issue IDs');
  }
  return ids.map(id => id.trim());
}
