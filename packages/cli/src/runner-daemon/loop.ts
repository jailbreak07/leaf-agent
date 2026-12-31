import { resolveNodeDispatchPolicy } from '../../../platform/src/index.ts';
import {
  createHostTurnExecutor,
  type HostTurnExecutor,
  resolveSettingsFilePath,
} from '../../../runner/src/index.ts';
import { emitJson } from '../runner-daemon-helpers.ts';
import {
  clampMaxConcurrency,
  DEFAULT_RUNNER_MAX_CONCURRENCY,
  RunnerSlotManager,
  type DrainOptions,
  type DrainResult,
} from '../runner-slot-manager.ts';
import {
  pruneTerminalActorTurnState,
  reconcileWorkspaceBudgetWaits,
  type RunnerTurnState,
  type WorkspaceBudgetWaitEntry,
} from '../runner-turn-outcome.ts';
import {
  computeIdlePollBackoffMs,
  computePollErrorBackoffMs,
  resolvePollBounds,
  resolveRunnerOptions,
  type RunnerLoopOptions,
  type RunningRunnerLoop,
} from './options.ts';
import { startRunnerSidecars } from './sidecars.ts';
import { subscribeRunnerSignals } from './signals.ts';
import { createDispatchReaders, createTurnDispatcher } from './dispatch.ts';

export interface RunnerContext {
  opts: RunnerLoopOptions;
  host: HostTurnExecutor;
  slots: RunnerSlotManager;
  dbPath: string;
  runnerId: string;
  settingsPath: string | undefined;
  env: NodeJS.ProcessEnv;
  emit: (event: Record<string, unknown>) => void;
}

const TURN_STATE_PRUNE_SIZE_THRESHOLD = 64;

/**
 * Embeddable multi-slot runner loop shared between standalone `leaf-runner` daemon and `--mode local` inline mode.
 */
export async function startRunnerLoop(opts: RunnerLoopOptions): Promise<RunningRunnerLoop> {
  const {
    env, dbPath, tracesDir, socketPath, runnerId, mode, pollMs, soonWakeupMs, autoDispatch,
    dispatchPaused: initialDispatchPaused, drainGraceMs, abortGraceMs,
  } = resolveRunnerOptions(opts);
  let dispatchPaused = initialDispatchPaused;

  const emit = (obj: Record<string, unknown>) => {
    if (opts.onEvent) {
      try {
        opts.onEvent(obj);
      } catch {
        // Isolate observer callback failures from runner loop
      }
    }
    if (opts.emitLogs !== false) emitJson(obj);
  };

  const host = await createHostTurnExecutor({
    dbPath,
    tracesDir,
    socketPath,
    workerId: runnerId,
    eventPrefix: 'runner',
    mode,
    policyFilePath: opts.policyFilePath,
    provider: opts.provider,
    ...(opts.rejectUnconfiguredMockFallback ? { rejectUnconfiguredMockFallback: true } : {}),
    runtimeRegistry: opts.runtimeRegistry,
    runTurn: opts.runTurn,
    emit,
    env,
  });

  const initialPolicy = host.policyStore.getSnapshot().policy;
  const envMaxConcurrency = env.LEAF_RUNNER_MAX_CONCURRENCY?.trim()
    ? Number.parseInt(env.LEAF_RUNNER_MAX_CONCURRENCY, 10)
    : undefined;
  const maxConcurrency = clampMaxConcurrency(
    opts.maxConcurrency ?? initialPolicy.runnerMaxConcurrency ?? envMaxConcurrency,
    DEFAULT_RUNNER_MAX_CONCURRENCY,
  );
  const activeNodeDispatch = resolveNodeDispatchPolicy(initialPolicy, {
    env,
    fallbackDelayMsOverride: opts.fallbackDelayMs,
  });

  try {
    await host.connect(50, 50);
  } catch (err) {
    await host.close();
    throw err;
  }

  const { store, client, runtimeRegistry, execdClient: sharedExecdClient } = host;
  const readers = createDispatchReaders(store, soonWakeupMs);
  const settingsPath = resolveSettingsFilePath({ settingsPath: opts.settingsPath, dbPath, env });
  const slots = new RunnerSlotManager(maxConcurrency);
  const context = { opts, host, slots, dbPath, runnerId, settingsPath, env, emit };
  const {
    buildRunnerSnapshot, publishRunnerDiagnosticsSnapshot, stopDiagnostics,
    worktreeGcCoordinator, agyHomesGcCoordinator,
  } = startRunnerSidecars(context);
  const turnState: RunnerTurnState = {
    actorCooldownUntil: new Map<string, number>(),
    actorFailures: new Map<string, number>(),
    actorErrorStatusVisible: new Set<string>(),
    actorFastFailoverHops: new Map<string, number>(),
    actorBudgetBlocked: new Map<string, WorkspaceBudgetWaitEntry>(),
  };

  let consecutiveIdleTicks = 0;
  let lastObservedDataVersion = -1;
  const signals = subscribeRunnerSignals(
    context, turnState, initialPolicy, activeNodeDispatch, envMaxConcurrency,
    () => autoDispatch && !dispatchPaused,
    () => { consecutiveIdleTicks = 0; },
  );
  const { applyHotReloadedPolicy, syncPolicyWatchTimer, syncRunnerHello } = signals;

  let drainNotice: Promise<void> | undefined;
  let shutdownDeadline: number | undefined;
  const drainHooks: DrainOptions = {
    drainGraceMs,
    abortGraceMs,
    onDraining: (snapshot, signal) => {
      if (signal !== 'loop_exit') drainNotice = host.beginDrain();
      const ts = Date.now();
      emit({
        event: 'runner.draining', ts, runnerId, pid: process.pid, signal,
        inFlightCount: snapshot.inFlightCount, inFlightActors: snapshot.inFlightActors, drainGraceMs,
      });
      emit({
        event: 'runner.stopping', ts, runnerId, pid: process.pid, signal,
        inFlightCount: snapshot.inFlightCount,
      });
    },
    onAborting: (snapshot, abortReason) => {
      emit({
        event: 'runner.aborting', ts: Date.now(), runnerId, pid: process.pid, reason: abortReason,
        inFlightCount: snapshot.inFlightCount, inFlightActors: snapshot.inFlightActors, abortGraceMs,
      });
    },
    onAbortSlot: async (slot, abortReason) => {
      if (sharedExecdClient) {
        await sharedExecdClient.cancelDelegate({ actorId: slot.actorId, reason: abortReason }).catch(() => {});
      }
    },
  };

  const unsubscribeDisconnect = client.onDisconnect((disconnectReason) => {
    signals.markDisconnected();
    const abortReason = `kernel_uds_disconnected:${disconnectReason}`;
    const abortedActors = slots.abortInFlight(abortReason, drainHooks.onAbortSlot);
    if (abortedActors.length > 0) {
      emit({
        event: 'runner.uds_disconnected', ts: Date.now(), runnerId, pid: process.pid,
        reason: disconnectReason, abortedActors,
      });
    }
  });

  const requestStop = (signal: string) => {
    if (slots.state === 'running') {
      slots.beginDrain(signal, drainHooks);
      return;
    }
    if (slots.state === 'draining') {
      slots.escalateAbort(`runner_${signal.toLowerCase()}`, drainHooks);
    }
  };

  if (runtimeRegistry) {
    emit({
      event: 'runner.runtime_registry.ready',
      ts: Date.now(),
      runnerId,
      pid: process.pid,
      telemetry: runtimeRegistry.getRedactedTelemetry(),
      capabilities: runtimeRegistry.getAggregateCapabilities(),
    });
  }

  emit({
    event: 'runner.ready', ts: Date.now(), runnerId, pid: process.pid,
    mode, providerKind: host.providerKind, maxConcurrency: slots.maxConcurrency,
    nodeDispatchMode: activeNodeDispatch.mode,
    fallbackDelayMs: activeNodeDispatch.fallbackDelayMs,
    ...(runtimeRegistry ? { runtimePolicy: runtimeRegistry.policyName, runtimeCount: runtimeRegistry.listProfiles().length } : {}),
    stateDbPath: dbPath, tracesDir, socketPath,
  });
  publishRunnerDiagnosticsSnapshot();

  let lastReconnectAttemptAt = 0;
  const dispatchCandidates = createTurnDispatcher(context, turnState, pollMs, soonWakeupMs, readers);
  const { pollErrorMaxBackoffMs, idlePollMaxBackoffMs, turnStatePruneIntervalMs } =
    resolvePollBounds(opts, env, pollMs);

  let consecutivePollErrors = 0;
  let lastTurnStatePruneAt = Date.now();
  let lastBudgetReconcileAt = 0;
  const BUDGET_RECONCILE_INTERVAL_MS = 2_000;

  const loopDone = (async () => {
    let drainSummary: DrainResult | null = null;
    try {
      while (slots.state === 'running') {
        let sawCandidates = false;
        let dispatchedAny = false;
        let dbChanged = false;
        let earliestCooldownUntil = Infinity;
        try {
          await applyHotReloadedPolicy();
          if (!client.isConnected()) {
            signals.beginScan();
            consecutiveIdleTicks = 0;
            const reconnectNow = Date.now();
            if (reconnectNow - lastReconnectAttemptAt >= 500) {
              lastReconnectAttemptAt = reconnectNow;
              await host.ensureConnected().catch(() => {});
            }
            if (!client.isConnected()) {
              syncPolicyWatchTimer();
              if (slots.state === 'running') await slots.waitForNextTick(pollMs);
              continue;
            }
          }
          if (signals.runnerHelloDirty) {
            await syncRunnerHello();
          }

          signals.beginScan();
          const currentDataVersion = store.getDataVersion();
          dbChanged = currentDataVersion !== lastObservedDataVersion;
          lastObservedDataVersion = currentDataVersion;

          const now = Date.now();
          const runtimeCooldownUntil = runtimeRegistry?.getEarliestCooldownUntil() ?? null;
          if (runtimeCooldownUntil !== null && runtimeCooldownUntil < earliestCooldownUntil) {
            earliestCooldownUntil = runtimeCooldownUntil;
          }
          if (
            (turnState.actorBudgetBlocked?.size ?? 0) > 0 &&
            now - lastBudgetReconcileAt >= BUDGET_RECONCILE_INTERVAL_MS
          ) {
            lastBudgetReconcileAt = now;
            await reconcileWorkspaceBudgetWaits({
              state: turnState,
              policy: host.policyStore.getSnapshot().policy,
              isLocalProvider: model => host.resolveProvider(model)?.localFree,
              store,
              client,
              runnerId,
              settingsPath: opts.settingsPath,
              dbPath,
              env,
              emit,
              signalWakeup: () => slots.signalWakeup(),
              now,
            });
          }
          if (
            turnState.actorErrorStatusVisible.size > 0 ||
            turnState.actorFailures.size > 0 ||
            (turnState.actorFastFailoverHops?.size ?? 0) > 0 ||
            (turnState.actorBudgetBlocked?.size ?? 0) > 0
          ) {
            if (
              now - lastTurnStatePruneAt >= turnStatePruneIntervalMs ||
              turnState.actorErrorStatusVisible.size >= TURN_STATE_PRUNE_SIZE_THRESHOLD
            ) {
              lastTurnStatePruneAt = now;
              pruneTerminalActorTurnState(turnState, store, slots.getActiveActorIds());
            }
          }

          if (autoDispatch && !dispatchPaused && (slots.canAcceptMore() || slots.canAcceptMore('root'))) {
            const scan = dispatchCandidates(now, signals.activeNodeDispatch);
            sawCandidates = scan.sawCandidates;
            dispatchedAny = scan.dispatchedAny;
            earliestCooldownUntil = Math.min(earliestCooldownUntil, scan.earliestCooldownUntil);
          }

          if (consecutivePollErrors > 0) {
            emit({
              event: 'runner.poll_recovered',
              ts: Date.now(),
              runnerId,
              pid: process.pid,
              recoveredAfterErrors: consecutivePollErrors,
            });
            consecutivePollErrors = 0;
          }
        } catch (err) {
          signals.beginScan();
          consecutiveIdleTicks = 0;
          consecutivePollErrors += 1;
          const backoffMs = computePollErrorBackoffMs(pollMs, consecutivePollErrors, pollErrorMaxBackoffMs);
          emit({
            event: 'runner.poll_error',
            ts: Date.now(),
            runnerId,
            pid: process.pid,
            consecutiveErrors: consecutivePollErrors,
            backoffMs,
            error: err instanceof Error ? err.message : String(err),
          });
          syncPolicyWatchTimer();
          if (slots.state === 'running') {
            await slots.waitForNextTick(backoffMs);
          }
          continue;
        }

        if (slots.state === 'running') {
          syncPolicyWatchTimer();
          const nowAfterTick = Date.now();
          const isIdleTick =
            slots.inFlightCount === 0 &&
            !dispatchedAny &&
            !sawCandidates &&
            !dbChanged &&
            nowAfterTick >= signals.policyHintUntil &&
            (turnState.actorBudgetBlocked?.size ?? 0) === 0;
          if (isIdleTick) {
            consecutiveIdleTicks += 1;
          } else {
            consecutiveIdleTicks = 0;
          }
          let nextWaitMs = computeIdlePollBackoffMs(pollMs, consecutiveIdleTicks, idlePollMaxBackoffMs);
          if (earliestCooldownUntil < Infinity) {
            nextWaitMs = Math.min(nextWaitMs, Math.max(10, earliestCooldownUntil - Date.now()));
          }
          if (!opts.findCandidateActors) {
            const nextDueAt = store.getEmptyCandidatesNextDueAt();
            if (nextDueAt !== null) {
              nextWaitMs = Math.min(nextWaitMs, Math.max(10, nextDueAt - Date.now()));
            }
          }
          let rootWakeTimer: ReturnType<typeof setTimeout> | null = null;
          if (!slots.canAcceptMore() && slots.canAcceptMore('root')) {
            rootWakeTimer = setTimeout(() => {
              slots.signalWakeup();
            }, Math.max(pollMs, 100));
            rootWakeTimer.unref?.();
          }
          try {
            await slots.waitForNextTick(nextWaitMs);
          } finally {
            if (rootWakeTimer !== null) clearTimeout(rootWakeTimer);
          }
        }
      }
    } finally {
      stopDiagnostics();
      signals.stopPolicyWatch();
      worktreeGcCoordinator?.stop();
      agyHomesGcCoordinator?.stop();
      if (slots.state === 'running') slots.beginDrain('loop_exit', drainHooks);
      drainSummary = await slots.awaitDrain(drainHooks);
      const sidecarIdleBudgetMs = Math.min(
        shutdownDeadline === undefined ? Infinity : Math.max(0, shutdownDeadline - performance.now()),
        1_500,
        Math.max(50, Math.floor((drainGraceMs + abortGraceMs) * 0.15)),
      );
      let sidecarIdleTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([
          drainNotice,
          worktreeGcCoordinator?.whenIdle(),
          agyHomesGcCoordinator?.whenIdle(),
        ]),
        new Promise<void>((resolve) => {
          sidecarIdleTimer = setTimeout(resolve, sidecarIdleBudgetMs);
          sidecarIdleTimer.unref?.();
        }),
      ]).finally(() => {
        if (sidecarIdleTimer !== undefined) clearTimeout(sidecarIdleTimer);
      });
      signals.unsubscribe();
      unsubscribeDisconnect();
      signals.unsubscribeRuntimeState?.();
      await host.close(shutdownDeadline);
      emit({
        event: 'runner.stopped', ts: Date.now(), runnerId, pid: process.pid,
        drainedCleanly: drainSummary.drainedCleanly,
        escalatedToAbort: drainSummary.escalatedToAbort,
        abortedActors: drainSummary.abortedActors,
        remainingActors: drainSummary.remainingActors,
        durationMs: drainSummary.durationMs,
      });
    }
  })();

  return {
    runnerId,
    get maxConcurrency() {
      return slots.maxConcurrency;
    },
    done: loopDone,
    getSnapshot: () => buildRunnerSnapshot(),
    setDispatchPaused(paused: boolean, reason?: string): void {
      const next = Boolean(paused);
      if (dispatchPaused === next) return;
      dispatchPaused = next;
      emit({
        event: next ? 'runner.dispatch_paused' : 'runner.dispatch_resumed',
        ts: Date.now(),
        runnerId,
        pid: process.pid,
        ...(reason ? { reason } : {}),
        inFlightCount: slots.inFlightCount,
      });
      if (!next && slots.state === 'running') {
        consecutiveIdleTicks = 0;
        slots.signalWakeup();
      }
    },
    isDispatchPaused: () => dispatchPaused,
    async recycleRuntimeSlot(slotId: string, cli?: string): Promise<number> {
      const hibernated = await host.workerLifecycle.hibernateIdleSlotSessions(slotId, {
        ...(cli ? { cliFamily: cli } : {}),
      });
      return hibernated.length;
    },
    async stop(reason = 'SIGTERM', deadline?: number): Promise<void> {
      shutdownDeadline ??= deadline;
      requestStop(reason);
      await loopDone;
    },
  };
}
