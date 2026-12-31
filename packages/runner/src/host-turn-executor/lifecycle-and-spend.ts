// HostTurnExecutor options, boundary client & release reconciler wiring,
// provider caching, unconfirmed-spend replay controller, and worker close/sweep helpers.

import type { ExecdClient } from '../../../execd/src/index.ts';
import { BoundaryClient } from '../boundary-client.ts';
import { readRuntimeSettings } from '../harness-turn-runner.ts';
import {
  resolveModelProviderFromEnv,
  resolveProviderForActorModel,
  type ActorToolExecutor,
  type RealProviderKind,
} from '../host-turn-env.ts';
import { sweepLiveActorContextTelemetrySidecarsAsync } from '../live-context-telemetry.ts';
import { clearEmittedCompactHints } from '../pi-core/compact.ts';
import type { ModelProvider } from '../pi-core/provider.ts';
import { statProviderKeysSignature } from '../provider-keys-resolver.ts';
import type { runTurnLoop } from '../runner-loop.ts';
import type { RuntimeRegistry, RuntimeRegistryStateChangeEvent } from '../runtime-registry.ts';
import type { ActorRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import {
  DEFAULT_MAX_CONCURRENT_TURN_RELEASES,
  DEFAULT_RELEASE_RECONCILE_INTERVAL_MS,
  DEFAULT_RELEASE_RETRY_BACKOFF_MS,
  TurnReleaseReconciler,
} from '../turn-release-reconciler.ts';
import {
  hasPendingUnconfirmedSpendLedger,
  replayUnconfirmedSpendLedger,
  type ReplayUnconfirmedSpendResult,
} from '../unconfirmed-spend-ledger.ts';
import type { ExplicitCloseReason, PersistentWorkerLifecycleManager } from '../worker-lifecycle.ts';
import { isActorOwnedManagedWorktree } from '../worktree-gc-coordinator.ts';

export interface HostTurnExecutorOptions {
  dbPath: string;
  tracesDir: string;
  socketPath: string;
  workerId: string;
  eventPrefix?: 'runner' | 'node';
  mode?: string;
  policyFilePath?: string;
  provider?: ModelProvider;
  rejectUnconfiguredMockFallback?: boolean;
  runtimeRegistry?: RuntimeRegistry;
  workerLifecycle?: PersistentWorkerLifecycleManager;
  execdClient?: ExecdClient;
  idleSweepIntervalMs?: number;
  releaseRetryBackoffMs?: readonly number[];
  releaseReconcileIntervalMs?: number;
  maxReleaseConcurrency?: number;
  spendReplayIntervalMs?: number;
  worktreeLeaseTtlMs?: number;
  worktreeLeaseHeartbeatMs?: number;
  localNodeId?: string;
  runTurn?: typeof runTurnLoop;
  emit?: (event: Record<string, unknown>) => void;
  onRuntimeStateChange?: (event: RuntimeRegistryStateChangeEvent) => void;
  onSpontaneousEvent?: (actorId: string, record: unknown) => void;
  env?: NodeJS.ProcessEnv;
}

export interface HostProviderResolver {
  readonly providerKind: RealProviderKind | 'mock' | string;
  resolveProvider(effectiveModel: string, settings?: Record<string, unknown>): ModelProvider | undefined;
}

export function createHostProviderResolver(opts: {
  explicitProvider: ModelProvider | undefined;
  dbPath: string;
  env: NodeJS.ProcessEnv;
  explicitEnvProvided: boolean;
}): HostProviderResolver {
  const { explicitProvider, dbPath, env, explicitEnvProvided } = opts;
  let defaultProvider: ModelProvider | undefined;
  let providerKind: RealProviderKind | 'mock' | string = 'mock';
  let lastProviderKeysSignature: string | null = null;
  const providerCache = new Map<string, ModelProvider>();

  const refreshDefaultProviderIfNeeded = (settings: Record<string, unknown>): void => {
    if (explicitProvider) return;
    const active = typeof settings.activeProviderKind === 'string' ? settings.activeProviderKind : '';
    const sig = JSON.stringify([active, statProviderKeysSignature(env, explicitEnvProvided)]);
    const sigChanged = sig !== lastProviderKeysSignature;
    if (defaultProvider && !sigChanged) return;
    if (sigChanged) providerCache.clear();
    const resolved = resolveModelProviderFromEnv(env, { settings, explicitEnvProvided });
    defaultProvider = resolved.provider;
    providerKind = resolved.providerKind;
    lastProviderKeysSignature = sig;
    if (defaultProvider) {
      providerCache.set(defaultProvider.kind, defaultProvider);
    }
  };

  if (explicitProvider) {
    defaultProvider = explicitProvider;
    providerKind = explicitProvider.kind;
    providerCache.set(explicitProvider.kind, explicitProvider);
  } else {
    refreshDefaultProviderIfNeeded(readRuntimeSettings({ env, dbPath }));
  }

  return {
    get providerKind() {
      return providerKind;
    },
    resolveProvider(effectiveModel: string, settings = readRuntimeSettings({ env, dbPath })): ModelProvider | undefined {
      if (explicitProvider) return explicitProvider;
      refreshDefaultProviderIfNeeded(settings);
      return resolveProviderForActorModel(effectiveModel, defaultProvider, providerCache, env, {
        settings, explicitEnvProvided,
      });
    },
  };
}

function parsePositiveTimeoutEnv(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.floor(parsed)) : undefined;
}

export function createHostBoundaryClient(socketPath: string, env: NodeJS.ProcessEnv): BoundaryClient {
  const defaultTimeoutMs = parsePositiveTimeoutEnv(env.LEAF_BOUNDARY_RPC_TIMEOUT_MS);
  const acquireTurnTimeoutMs = parsePositiveTimeoutEnv(env.LEAF_ACQUIRE_TURN_TIMEOUT_MS);
  return new BoundaryClient(socketPath, {
    ...(defaultTimeoutMs !== undefined ? { defaultTimeoutMs } : {}),
    ...(acquireTurnTimeoutMs !== undefined ? { acquireTurnTimeoutMs } : {}),
    env,
  });
}

export function createHostReleaseReconciler(opts: {
  client: BoundaryClient;
  isClosed: () => boolean;
  releaseRetryBackoffMs?: readonly number[];
  releaseReconcileIntervalMs?: number;
  maxReleaseConcurrency?: number;
  eventPrefix: 'runner' | 'node';
  workerId: string;
  emit: (event: Record<string, unknown>) => void;
}): TurnReleaseReconciler {
  const { client, isClosed, eventPrefix, workerId, emit } = opts;
  return new TurnReleaseReconciler({
    client,
    isClosed,
    backoffMs:
      opts.releaseRetryBackoffMs && opts.releaseRetryBackoffMs.length > 0
        ? opts.releaseRetryBackoffMs
        : DEFAULT_RELEASE_RETRY_BACKOFF_MS,
    reconcileIntervalMs: opts.releaseReconcileIntervalMs ?? DEFAULT_RELEASE_RECONCILE_INTERVAL_MS,
    maxConcurrency: opts.maxReleaseConcurrency ?? DEFAULT_MAX_CONCURRENT_TURN_RELEASES,
    onSlowReconcile: (info) => {
      emit({
        event: `${eventPrefix}.turn_release_slow_reconcile`,
        workerId,
        actorId: info.actorId,
        turnId: info.turnId,
        ...(info.leaseEpoch !== undefined ? { leaseEpoch: info.leaseEpoch } : {}),
        attempts: info.attempts,
        reconcileIntervalMs: info.reconcileIntervalMs,
      });
    },
    onRecovered: (info) => {
      emit({
        event: `${eventPrefix}.turn_release_recovered`,
        workerId,
        actorId: info.actorId,
        turnId: info.turnId,
        ...(info.leaseEpoch !== undefined ? { leaseEpoch: info.leaseEpoch } : {}),
        released: info.released,
        attempts: info.attempts,
      });
    },
  });
}

export interface SpendReplayController {
  replayPendingUnconfirmedSpend(): Promise<ReplayUnconfirmedSpendResult | null>;
  scheduleSpendReplayIfNeeded(delayMs?: number): void;
  clearTimer(): void;
}

export function createSpendReplayController(opts: {
  client: BoundaryClient;
  isClosed: () => boolean;
  target: { readonly dbPath: string; readonly socketPath: string; readonly env: NodeJS.ProcessEnv };
  spendReplayIntervalMs: number;
  workerId: string;
  emit: (event: Record<string, unknown>) => void;
}): SpendReplayController {
  const { client, isClosed, target, spendReplayIntervalMs, workerId, emit } = opts;
  let spendReplayTimer: ReturnType<typeof setTimeout> | null = null;
  let spendReplayInFlight = false;

  const scheduleSpendReplayIfNeeded = (delayMs = spendReplayIntervalMs): void => {
    if (isClosed() || !client.isConnected()) return;
    if (spendReplayTimer) return;
    if (!hasPendingUnconfirmedSpendLedger(target)) return;
    const timer = setTimeout(() => {
      if (spendReplayTimer === timer) spendReplayTimer = null;
      void replayPendingUnconfirmedSpend();
    }, Math.max(0, delayMs));
    timer.unref?.();
    spendReplayTimer = timer;
  };

  const replayPendingUnconfirmedSpend = async (): Promise<ReplayUnconfirmedSpendResult | null> => {
    if (isClosed() || !client.isConnected()) return null;
    if (spendReplayInFlight) return null;
    if (!hasPendingUnconfirmedSpendLedger(target)) return null;
    spendReplayInFlight = true;
    try {
      const res = await replayUnconfirmedSpendLedger(client, target, {
        emit: (ev) => emit({ ...ev, workerId }),
      });
      if ((res.remaining > 0 || res.errors.length > 0) && !isClosed() && client.isConnected()) {
        scheduleSpendReplayIfNeeded(spendReplayIntervalMs);
      }
      return res;
    } catch {
      if (!isClosed() && client.isConnected() && hasPendingUnconfirmedSpendLedger(target)) {
        scheduleSpendReplayIfNeeded(spendReplayIntervalMs);
      }
      return null;
    } finally {
      spendReplayInFlight = false;
    }
  };

  return {
    replayPendingUnconfirmedSpend,
    scheduleSpendReplayIfNeeded,
    clearTimer() {
      if (spendReplayTimer) {
        clearTimeout(spendReplayTimer);
        spendReplayTimer = null;
      }
    },
  };
}

/** Stage 4 explicit close/cancel/merge entrypoint: tears down persistent worker process + delegate + worktree archive. */
export async function closeHostWorker(
  deps: {
    isClosed: () => boolean;
    workerLifecycle: PersistentWorkerLifecycleManager;
    store: ReadOnlyLocalStore;
    execdClient: ExecdClient | undefined;
    env: NodeJS.ProcessEnv;
    cancelDelegate: (actorId: string, reason: string, opts?: { terminal?: boolean }) => Promise<void>;
  },
  actorId: string,
  reason: ExplicitCloseReason = 'actor_closed',
): Promise<void> {
  clearEmittedCompactHints(actorId);
  await deps.cancelDelegate(actorId, reason, { terminal: true });
  let rec = deps.workerLifecycle.get(actorId);
  if (!rec && !deps.execdClient && deps.workerLifecycle.hasWorktreeArchiveHandler() && !deps.isClosed()) {
    let actor: ActorRecord | undefined;
    try { actor = deps.store.actors.get(actorId); } catch { actor = undefined; }
    const actorWorktreePath = actor?.workspace?.kind === 'worktree' ? actor.workspace.root : (actor?.workDir ?? null);
    if (actor?.kind === 'worker' && actorWorktreePath && isActorOwnedManagedWorktree(actorId, actorWorktreePath, { env: deps.env })) {
      deps.workerLifecycle.seedWorktreeForClose(
        actorId,
        actorWorktreePath,
        actor.workspace?.kind === 'worktree' ? actor.workspace.branch : null,
      );
      rec = deps.workerLifecycle.get(actorId);
    }
  }
  let archivedViaLifecycle = false;
  if (rec) {
    const res = await deps.workerLifecycle.closeWorker(actorId, { reason, skipOnWorkerClosed: true }).catch(() => null);
    archivedViaLifecycle = Boolean(res?.worktreeArchived);
  }
  if ((!rec || !rec.worktreeRoot) && !archivedViaLifecycle && deps.execdClient && !deps.isClosed()) {
    let actor: ActorRecord | undefined;
    try { actor = deps.store.actors.get(actorId); } catch { return; }
    const workDir =
      rec?.worktreeRoot ??
      (actor?.workspace?.kind === 'worktree' ? actor.workspace.root : (actor?.workDir ?? null));
    if (actor?.kind === 'worker' && workDir && isActorOwnedManagedWorktree(actorId, workDir, { env: deps.env })) {
      await deps.execdClient.archiveAndRemoveWorktree({ actorId, worktreePath: workDir, reason }).catch(() => {});
    }
  }
}

export async function runHostPeriodicWorkerSweep(deps: {
  workerLifecycle: PersistentWorkerLifecycleManager;
  store: ReadOnlyLocalStore;
  env: NodeJS.ProcessEnv;
  closeWorker: (actorId: string, reason?: ExplicitCloseReason) => Promise<void>;
  evictExitedWorker: (actorId: string) => Promise<void>;
}): Promise<void> {
  for (const rec of deps.workerLifecycle.list()) {
    if (rec.state === 'closed') continue;
    const actor = deps.store.actors.get(rec.actorId);
    if (actor?.status === 'closed' && deps.store.actors.isIdleArchive(rec.actorId)) continue;
    if (!actor || actor.status === 'closed' || actor.status === 'killed') {
      await deps.closeWorker(rec.actorId, !actor || actor.status === 'killed' ? 'actor_cancelled' : 'actor_closed').catch(() => {});
    } else if (actor.status === 'exited') {
      await deps.evictExitedWorker(rec.actorId).catch(() => {});
    }
  }
  await deps.workerLifecycle.sweepIdleWorkers().catch(() => {});
  await sweepLiveActorContextTelemetrySidecarsAsync(deps.store.dbPath, { env: deps.env }).catch(() => {});
}

export async function closeHostExecutorResources(deps: {
  workerLifecycle: PersistentWorkerLifecycleManager;
  activeToolExecutors: Set<ActorToolExecutor>;
  execdClient: ExecdClient | undefined;
  piExecd: Promise<{ close: (deadline?: number) => Promise<void> }> | undefined;
  shutdownDeadline?: number;
  client: BoundaryClient;
  store: ReadOnlyLocalStore;
}): Promise<void> {
  await deps.workerLifecycle.shutdown().catch(() => {});
  const trackedExecutors = [...deps.activeToolExecutors];
  deps.activeToolExecutors.clear();
  await Promise.allSettled(
    trackedExecutors.map((ex) => (ex.forceClose ? ex.forceClose() : (ex.close?.() ?? Promise.resolve()))),
  );
  await deps.execdClient?.close().catch(() => {});
  await deps.piExecd?.then((server) => server.close(deps.shutdownDeadline)).catch(() => {});
  await deps.client.close().catch(() => {});
  deps.store.close();
}
