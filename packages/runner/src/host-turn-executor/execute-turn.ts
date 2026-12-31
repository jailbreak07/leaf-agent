// Single-turn host execution orchestration: pre-turn reconciliation, policy/sandbox/model
// resolution, worktree lease guarding, tool executor wiring, and post-turn settlement.

import crypto from 'node:crypto';
import path from 'node:path';
import type { ExecdClient, SandboxDriver } from '../../../execd/src/index.ts';
import { resolveActorProviderCircuitKey } from '../../../kernel/src/scheduler/engine-health/normalization.ts';
import {
  clampSandboxModeWithRolePolicy,
  resolveActorRoleModelPolicy,
  shouldRequireSandboxedDelegate,
  type PolicyStore,
} from '../../../platform/src/index.ts';
import type { BoundaryClient } from '../boundary-client.ts';
import {
  readRuntimeSettings,
  resolveDelegateExecutionOptions,
  type EngineHaltAlertEvent,
} from '../harness-turn-runner.ts';
import {
  createActorToolExecutor,
  isReadOnlyReleasePath,
  resolveActorWorktreeRoot,
  type ActorToolExecutor,
} from '../host-turn-env.ts';
import { findOwningCoordinatorWorkDir, provisionActorIssueDeliverablesDirs } from '../issue-deliverables.ts';
import type { ModelProvider, StreamEvent } from '../pi-core/provider.ts';
import { resolveActorModel, type runTurnLoop, type TurnSummary } from '../runner-loop.ts';
import type { RuntimeRegistry } from '../runtime-registry.ts';
import type { ActorRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import type { TurnReleaseObligation } from '../turn-release-reconciler.ts';
import { hasPendingUnconfirmedSpendLedger } from '../unconfirmed-spend-ledger.ts';
import type { ExplicitCloseReason, PersistentWorkerLifecycleManager } from '../worker-lifecycle.ts';
import { acquireAndTrackWorktreeLease } from './worktree-lease.ts';

export interface HostExecuteTurnInput {
  actorId: string;
  sessionId: string;
  turnId?: string;
  worktreePath?: string;
  /** True when the caller (e.g. LocalFsTurnTransportAdapter / Gateway) already manages the worktree_lease. */
  worktreeLeaseManaged?: boolean;
  model?: string;
  assignedCapabilities?: readonly string[];
  sandboxMode?: 'read_only' | 'workspace_write' | 'full_access';
  timeoutMs?: number;
  externalSignal?: AbortSignal;
  onEvent?: (event: StreamEvent) => void;
  wrapProvider?: (
    effectiveProvider: ModelProvider | undefined,
    ctx: { actorId: string; actorRow: ActorRecord | null; effectiveModel: string; provider: string },
  ) => ModelProvider | undefined;
  onPhaseChange?: (phase: 'running' | 'settling') => void;
}

export interface HostExecuteTurnResult {
  readonly summary: TurnSummary;
  readonly actorRow: ActorRecord | null;
  readonly effectiveModel: string;
  readonly provider: string;
  readonly worktreeRoot: string;
  readonly durationMs: number;
}

export interface HostTurnExecutionContext {
  readonly dbPath: string;
  readonly tracesDir: string;
  readonly socketPath: string;
  readonly workerId: string;
  readonly mode: string;
  readonly policyFilePath: string;
  readonly policyStore: PolicyStore;
  readonly store: ReadOnlyLocalStore;
  readonly client: BoundaryClient;
  readonly sandbox: SandboxDriver;
  readonly execdClient: ExecdClient | undefined;
  readonly runtimeRegistry: RuntimeRegistry | undefined;
  readonly workerLifecycle: PersistentWorkerLifecycleManager;
  readonly env: NodeJS.ProcessEnv;
  readonly eventPrefix: 'runner' | 'node';
  readonly rejectUnconfiguredMockFallback: boolean;
  readonly executeTurnFn: typeof runTurnLoop;
  readonly onEngineHaltAlert: (alert: EngineHaltAlertEvent) => void;
  readonly spendReplayIntervalMs: number;
  readonly worktreeLeaseTtlMs: number;
  readonly worktreeLeaseHeartbeatMs: number;
  readonly localNodeId: string;
  readonly unconfirmedSpendLedgerTarget: {
    readonly dbPath: string;
    readonly socketPath: string;
    readonly env: NodeJS.ProcessEnv;
  };
  readonly activeToolExecutors: Set<ActorToolExecutor>;
  readonly emit: (event: Record<string, unknown>) => void;
  readonly isClosed: () => boolean;
  readonly ensureConnected: () => Promise<void>;
  readonly resolveProvider: (effectiveModel: string, settings?: Record<string, unknown>) => ModelProvider | undefined;
  readonly getBundledPiExecutor: () => Promise<ExecdClient>;
  readonly closeWorker: (actorId: string, reason?: ExplicitCloseReason) => Promise<void>;
  readonly evictExitedWorker: (actorId: string) => Promise<void>;
  readonly cancelDelegate: (actorId: string, reason: string, opts?: { terminal?: boolean }) => Promise<void>;
  readonly enqueueUnconfirmedTurnRelease: (info: TurnReleaseObligation) => void;
  readonly scheduleSpendReplayIfNeeded: (delayMs?: number) => void;
}

export async function executeHostTurn(
  host: HostTurnExecutionContext,
  req: HostExecuteTurnInput,
): Promise<HostExecuteTurnResult> {
  const startedAt = Date.now();
  const actorRow = host.store.actors.get(req.actorId) ?? null;
  if (actorRow && ((actorRow.status === 'closed' && !host.store.actors.isIdleArchive(req.actorId)) || actorRow.status === 'killed')) {
    await host.closeWorker(req.actorId, actorRow.status === 'killed' ? 'actor_cancelled' : 'actor_closed');
  } else if (actorRow?.kind === 'worker' && actorRow.status === 'exited') {
    await host.evictExitedWorker(req.actorId);
  }
  const requestedWorktreeRaw = req.worktreePath?.trim() || undefined;
  const requestedWorktreeOverride =
    requestedWorktreeRaw && !isReadOnlyReleasePath(requestedWorktreeRaw, host.env)
      ? path.resolve(requestedWorktreeRaw)
      : undefined;
  const requestedWorkDir = requestedWorktreeOverride ?? actorRow?.workDir ?? null;
  const requestedWorktreeRoot =
    requestedWorktreeOverride ??
    (actorRow?.workspace?.kind === 'worktree' ? actorRow.workspace.root : null) ??
    requestedWorkDir;
  const worktreeRoot = resolveActorWorktreeRoot(requestedWorktreeRoot, host.env);

  const pendingForActor = actorRow?.kind === 'worker' ? host.store.inbox.peek(req.actorId, 20) : undefined;
  const runtimePolicy = host.policyStore.getSnapshot().policy;
  const delegateExecOpts = actorRow?.kind === 'worker'
    ? resolveDelegateExecutionOptions(actorRow, pendingForActor ?? [], host.store)
    : {};
  const rolePolicy = actorRow
    ? resolveActorRoleModelPolicy(runtimePolicy, actorRow, delegateExecOpts.role)
    : undefined;
  const effectiveSandboxMode = clampSandboxModeWithRolePolicy(
    clampSandboxModeWithRolePolicy(req.sandboxMode, delegateExecOpts.sandboxMode),
    rolePolicy?.sandboxMode,
  );
  const deliverablesDirs =
    effectiveSandboxMode === 'read_only' || !actorRow
      ? []
      : provisionActorIssueDeliverablesDirs({
          actor: actorRow,
          store: host.store,
          env: host.env,
        });
  const deliverablesDir = deliverablesDirs[0] ?? null;
  const settingsPath = host.env.LEAF_SETTINGS_PATH ? path.resolve(host.env.LEAF_SETTINGS_PATH) : undefined;
  const requestedModel = req.model?.trim() || undefined;
  const effectiveModel =
    requestedModel ||
    resolveActorModel(actorRow?.model, host.env, {
      dbPath: host.dbPath,
      policyFilePath: host.policyFilePath,
      settingsPath,
      actor: actorRow,
      role: delegateExecOpts.role,
      policy: runtimePolicy,
    });
  const runtimeSettings = readRuntimeSettings({
    ...(settingsPath ? { settingsPath } : {}),
    dbPath: host.dbPath,
    env: host.env,
  });
  const providerKey = resolveActorProviderCircuitKey(
    { id: req.actorId, kind: actorRow?.kind ?? 'worker', model: requestedModel ?? actorRow?.model ?? null },
    { resolvedModel: effectiveModel, settings: runtimeSettings, env: host.env },
  );
  const baseProvider = host.resolveProvider(effectiveModel, runtimeSettings);
  const provider = req.wrapProvider
    ? req.wrapProvider(baseProvider, { actorId: req.actorId, actorRow, effectiveModel, provider: providerKey })
    : baseProvider;

  const lease = await acquireAndTrackWorktreeLease({
    actorId: req.actorId,
    turnId: req.turnId,
    actorRow,
    requestedWorktreeOverride,
    worktreeLeaseManaged: req.worktreeLeaseManaged,
    externalSignal: req.externalSignal,
    client: host.client,
    ensureConnected: host.ensureConnected,
    isClosed: host.isClosed,
    localNodeId: host.localNodeId,
    worktreeLeaseTtlMs: host.worktreeLeaseTtlMs,
    worktreeLeaseHeartbeatMs: host.worktreeLeaseHeartbeatMs,
    eventPrefix: host.eventPrefix,
    workerId: host.workerId,
    emit: host.emit,
    env: host.env,
  });
  if (!lease.ok) {
    const summary: TurnSummary = {
      status: 'busy',
      reason: lease.reason,
      actorId: req.actorId,
      sessionId: req.sessionId,
      turnId: req.turnId ?? `${lease.turnIdPrefix}-${crypto.randomUUID()}`,
      stepsCompleted: 0,
      drainedInboxSeqs: [],
      readTraceBodies: {},
      sealedCalls: 0,
      storeStats: host.store.stats(),
      ipcSent: Object.fromEntries(host.client.sent),
      committedSeq: 0,
    };
    return { summary, actorRow, effectiveModel, provider: providerKey, worktreeRoot, durationMs: Math.max(0, Date.now() - startedAt) };
  }

  const { effectiveExternalSignal } = lease;

  let toolExecutor: ActorToolExecutor | undefined;
  const createToolExecutor = (taskCwd?: string) => {
    toolExecutor = createActorToolExecutor({
      dbPath: host.dbPath, tracesDir: host.tracesDir, socketPath: host.socketPath,
      actorId: req.actorId, actorKind: actorRow?.kind ?? null,
      parentId: actorRow?.parentId ?? null, projectId: actorRow?.projectId ?? null,
      coordinatorWorkDir: actorRow && findOwningCoordinatorWorkDir(actorRow, host.store, host.env),
      actorWorkDir: taskCwd ?? requestedWorkDir,
      actorWorktreeRoot: taskCwd ?? requestedWorktreeRoot,
      ...(actorRow?.workspace?.kind === 'worktree' && (!requestedWorktreeOverride || requestedWorktreeOverride === actorRow.workspace.root)
        ? { writeScope: [...actorRow.workspace.writeScope] }
        : {}),
      deliverablesDir,
      ...(deliverablesDirs.length > 0 ? { deliverablesDirs } : {}),
      sandboxMode: effectiveSandboxMode, sandbox: host.sandbox,
      execdClient: host.execdClient, mode: host.mode, runnerId: host.workerId, env: host.env,
    });
    host.activeToolExecutors.add(toolExecutor);
    return toolExecutor;
  };

  const onAbort = () => {
    const reason = typeof effectiveExternalSignal?.reason === 'string' ? effectiveExternalSignal.reason : 'turn_cancelled';
    void host.cancelDelegate(req.actorId, reason);
  };
  if (effectiveExternalSignal) {
    if (effectiveExternalSignal.aborted) onAbort();
    else effectiveExternalSignal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    req.onPhaseChange?.('running');
    const summary = await host.executeTurnFn({
      dbPath: host.dbPath, tracesDir: host.tracesDir, socketPath: host.socketPath,
      actorId: req.actorId, sessionId: req.sessionId,
      ...(req.turnId ? { turnId: req.turnId } : {}),
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(requestedWorktreeOverride ? { worktreePath: requestedWorktreeOverride } : {}),
      ...(effectiveSandboxMode ? { sandboxMode: effectiveSandboxMode } : {}),
      ...(req.assignedCapabilities ? { assignedCapabilities: req.assignedCapabilities } : {}),
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      policyFilePath: host.policyFilePath, provider, createToolExecutor,
      ...(host.rejectUnconfiguredMockFallback ? { rejectUnconfiguredMockFallback: true } : {}),
      ...(settingsPath ? { settingsPath } : {}),
      ...(host.execdClient ? { delegateExecutor: host.execdClient, execdClient: host.execdClient }
        : { getBundledPiExecutor: host.getBundledPiExecutor }),
      requireSandboxedDelegate: shouldRequireSandboxedDelegate({
        sandboxMode: host.sandbox.mode,
        env: host.env,
      }),
      onEngineHaltAlert: host.onEngineHaltAlert,
      ...(host.runtimeRegistry ? { runtimeRegistry: host.runtimeRegistry } : {}),
      workerLifecycle: host.workerLifecycle, existingStore: host.store, existingClient: host.client,
      onUnconfirmedTurnRelease: host.enqueueUnconfirmedTurnRelease,
      externalSignal: effectiveExternalSignal, env: host.env, ...(req.onEvent ? { onEvent: req.onEvent } : {}),
    });
    req.onPhaseChange?.('settling');
    const settledActor = host.store.actors.get(req.actorId);
    if (settledActor?.kind === 'worker') {
      if (
        ((settledActor.status === 'closed' && !host.store.actors.isIdleArchive(req.actorId)) || settledActor.status === 'killed') &&
        host.workerLifecycle.get(req.actorId)?.state !== 'closed'
      ) {
        await host.closeWorker(req.actorId, settledActor.status === 'killed' ? 'actor_cancelled' : 'actor_closed').catch(() => {});
      } else if (settledActor.status === 'exited') {
        await host.evictExitedWorker(req.actorId).catch(() => {});
      }
    }
    return { summary, actorRow, effectiveModel, provider: providerKey, worktreeRoot, durationMs: Math.max(0, Date.now() - startedAt) };
  } finally {
    await lease.releaseAndCleanup();
    if (!host.isClosed() && host.client.isConnected() && hasPendingUnconfirmedSpendLedger(host.unconfirmedSpendLedgerTarget)) {
      host.scheduleSpendReplayIfNeeded(host.spendReplayIntervalMs);
    }
    effectiveExternalSignal?.removeEventListener('abort', onAbort);
    const executor = toolExecutor;
    if (executor) {
      if (host.isClosed()) {
        host.activeToolExecutors.delete(executor);
        await (executor.forceClose ? executor.forceClose() : executor.close?.())?.catch(() => {});
      } else if (typeof executor.closeTurnIfIdle === 'function') {
        const idle = await executor.closeTurnIfIdle(() => { host.activeToolExecutors.delete(executor); }).catch(() => true);
        if (idle) host.activeToolExecutors.delete(executor);
      } else {
        host.activeToolExecutors.delete(executor);
        await executor.close?.().catch(() => {});
      }
    }
  }
}
