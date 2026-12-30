import fs from 'node:fs';
import path from 'node:path';
import { resolveNodeDispatchPolicy, type LeafRuntimePolicy, type ResolvedNodeDispatchPolicy } from '../../../platform/src/index.ts';
import { clampMaxConcurrency, DEFAULT_RUNNER_MAX_CONCURRENCY } from '../runner-slot-manager.ts';
import type { RunnerTurnState } from '../runner-turn-outcome.ts';
import type { RunnerContext } from './loop.ts';

const RECOVERY_WAKEUP_REASONS = new Set<string>([
  'provider_circuit_recovered',
  'capacity_recovered',
  'actor_resumed',
  'disconnect_recovery',
  'lease_expired_recovery',
]);

export function clearActorCooldownOnRecoveryWakeup(
  state: Pick<RunnerTurnState, 'actorCooldownUntil' | 'actorBudgetBlocked'>,
  msg: { event?: string; notify?: string; actorId?: unknown; reason?: unknown },
): boolean {
  const legacyNotify = msg.notify;
  if (msg.event !== 'wakeup' && legacyNotify !== 'actor.wakeup') return false;
  const targetActorId = typeof msg.actorId === 'string' ? msg.actorId.trim() : '';
  if (!targetActorId) return false;
  if (state.actorBudgetBlocked?.has(targetActorId)) return false;
  const reason = typeof msg.reason === 'string' ? msg.reason.trim() : '';
  if (!RECOVERY_WAKEUP_REASONS.has(reason)) return false;
  return state.actorCooldownUntil.delete(targetActorId);
}

function nodeDispatchKey(nd: ResolvedNodeDispatchPolicy): string {
  return `${nd.mode}:${nd.fallbackDelayMs}:${nd.canaryActorKinds.join(',')}`;
}

export function subscribeRunnerSignals(
  { host, slots, runnerId, opts, env, settingsPath, emit }: RunnerContext,
  turnState: RunnerTurnState,
  initialPolicy: LeafRuntimePolicy,
  activeNodeDispatch: ResolvedNodeDispatchPolicy,
  envMaxConcurrency: number | undefined,
  canDispatch: () => boolean,
  resetIdle: () => void,
) {
  const { client, runtimeRegistry } = host;
  let lastNodeDispatchKey = nodeDispatchKey(activeNodeDispatch);
  // Runtime slot releases and cooldown transitions should wake all local runners
  // immediately, while the bounded cooldown timer below handles processes that
  // do not receive the transition event.
  const unsubscribeRuntimeState = runtimeRegistry?.onStateChange(() => slots.signalWakeup());
  let runnerHelloDirty = true;
  let runnerHelloInFlight: Promise<void> | null = null;
  const syncRunnerHello = (): Promise<void> => {
    if (!runnerHelloDirty || !client.isConnected()) return Promise.resolve();
    if (runnerHelloInFlight) return runnerHelloInFlight;
    runnerHelloInFlight = (async () => {
      try {
        const res = await client.request<{ ok?: boolean }>({
          op: 'runner.hello',
          runnerId,
          maxConcurrency: slots.maxConcurrency,
        });
        if (res?.ok !== false) {
          runnerHelloDirty = false;
        }
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'UNKNOWN_OP' || code === 'INVALID_REQUEST') {
          // Rolling upgrade against an older Kernel without runner.hello: avoid tight-loop retries.
          runnerHelloDirty = false;
        }
      } finally {
        runnerHelloInFlight = null;
      }
    })();
    return runnerHelloInFlight;
  };
  void syncRunnerHello();

  let wakeupSignaledBeforeScan = false;
  const deferredSlotWakeups = new Set<string>();
  const signalCoalescedWakeup = (): void => {
    resetIdle();
    if (wakeupSignaledBeforeScan) return;
    wakeupSignaledBeforeScan = true;
    slots.signalWakeup();
  };
  let policyHintUntil = 0;
  const policyWatchers = new Map<string, fs.FSWatcher>();
  const watchedPolicyDirs = new Map<string, Set<string>>();

  const watchPolicyFile = (filePath: string | undefined): void => {
    if (!filePath || !filePath.trim()) return;
    const resolved = path.resolve(filePath.trim());
    const dir = path.dirname(resolved);
    const base = path.basename(resolved);
    let names = watchedPolicyDirs.get(dir);
    if (!names) {
      names = new Set<string>();
      watchedPolicyDirs.set(dir, names);
    }
    names.add(base);
    if (policyWatchers.has(dir)) return;
    try {
      const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
        if (slots.state !== 'running') return;
        const rawName = typeof filename === 'string' ? filename : filename ? String(filename) : '';
        const tracked = watchedPolicyDirs.get(dir);
        if (
          rawName &&
          tracked &&
          !tracked.has(rawName) &&
          ![...tracked].some((name) => rawName.startsWith(`${name}.`))
        ) {
          return;
        }
        policyHintUntil = Date.now() + 400;
        resetIdle();
        slots.signalWakeup();
      });
      watcher.on('error', () => {
        // Best-effort hint watcher; main loop still polls policy on every tick.
      });
      policyWatchers.set(dir, watcher);
    } catch {
      // Directory may not exist yet or fs.watch unsupported; main loop still refreshes policy.
    }
  };
  watchPolicyFile(settingsPath);
  watchPolicyFile(host.policyStore.policyPath);
  watchPolicyFile(initialPolicy.runtimePolicy?.scheduleConfigPath?.trim() || env.LEAF_RUNTIME_SHIFT_SCHEDULE_FILE?.trim());

  const unsubscribe = client.onNotify((msg) => {
    const legacyNotify = (msg as unknown as { notify?: string }).notify;
    if (msg.event === 'wakeup' || legacyNotify === 'actor.wakeup') {
      clearActorCooldownOnRecoveryWakeup(turnState, msg as {
        event?: string;
        notify?: string;
        actorId?: unknown;
        reason?: unknown;
      });
      if (!canDispatch() || slots.state !== 'running') return;
      const targetActorId = typeof msg.actorId === 'string' ? msg.actorId.trim() : '';
      if (targetActorId) {
        const activeSlot = slots.getSlot(targetActorId);
        if (activeSlot) {
          if (!deferredSlotWakeups.has(targetActorId)) {
            deferredSlotWakeups.add(targetActorId);
            void activeSlot.promise.finally(() => {
              deferredSlotWakeups.delete(targetActorId);
              if (canDispatch() && slots.state === 'running') {
                const until = turnState.actorCooldownUntil.get(targetActorId);
                if (until === undefined || until <= Date.now()) {
                  signalCoalescedWakeup();
                }
              }
            });
          }
          return;
        }
        const cooldownUntil = turnState.actorCooldownUntil.get(targetActorId);
        if (cooldownUntil !== undefined && cooldownUntil > Date.now()) {
          return;
        }
      }
      signalCoalescedWakeup();
    }
  });

  const applyHotReloadedPolicy = async (): Promise<void> => {
    const { snapshot: snap } = await host.refreshPolicy();
    watchPolicyFile(snap.policy.runtimePolicy?.scheduleConfigPath?.trim() || env.LEAF_RUNTIME_SHIFT_SCHEDULE_FILE?.trim());
    if (opts.maxConcurrency === undefined) {
      const desired = clampMaxConcurrency(
        snap.policy.runnerMaxConcurrency ?? envMaxConcurrency,
        DEFAULT_RUNNER_MAX_CONCURRENCY,
      );
      if (desired !== slots.maxConcurrency) {
        const prev = slots.maxConcurrency;
        slots.setMaxConcurrency(desired);
        resetIdle();
        runnerHelloDirty = true;
        await syncRunnerHello();
        emit({
          event: 'runner.policy.reloaded', ts: Date.now(), runnerId, pid: process.pid,
          revision: snap.revision, field: 'runnerMaxConcurrency', previous: prev, next: desired,
        });
      }
    }
    const nextNodeDispatch = resolveNodeDispatchPolicy(snap.policy, {
      env,
      fallbackDelayMsOverride: opts.fallbackDelayMs,
    });
    const nextNdKey = nodeDispatchKey(nextNodeDispatch);
    if (nextNdKey !== lastNodeDispatchKey) {
      const prevMode = activeNodeDispatch.mode;
      const prevDelay = activeNodeDispatch.fallbackDelayMs;
      activeNodeDispatch = nextNodeDispatch;
      lastNodeDispatchKey = nextNdKey;
      emit({
        event: 'runner.policy.reloaded', ts: Date.now(), runnerId, pid: process.pid,
        revision: snap.revision, field: 'runtimePolicy.nodeDispatch',
        previous: { mode: prevMode, fallbackDelayMs: prevDelay },
        next: { mode: nextNodeDispatch.mode, fallbackDelayMs: nextNodeDispatch.fallbackDelayMs },
      });
      resetIdle();
      slots.signalWakeup();
    }
  };

  let policyWatchTimer: ReturnType<typeof setInterval> | null = null;
  const syncPolicyWatchTimer = (): void => {
    // Only run the 250ms sidecar policy timer while normal slots are saturated (when the main
    // loop parks in waitForNextTick without a poll timer). When idle, the main loop already
    // invokes applyHotReloadedPolicy() on each backed-off tick with zero extra wakeups.
    const shouldWatch = slots.state === 'running' && !slots.canAcceptMore();
    if (shouldWatch && policyWatchTimer === null) {
      policyWatchTimer = setInterval(() => {
        if (slots.state === 'running') {
          void applyHotReloadedPolicy().catch((err) => {
            emit({
              event: 'runner.policy_reload_error',
              ts: Date.now(),
              runnerId,
              pid: process.pid,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }, 250);
      policyWatchTimer.unref?.();
    } else if (!shouldWatch && policyWatchTimer !== null) {
      clearInterval(policyWatchTimer);
      policyWatchTimer = null;
    }
  };

  function stopPolicyWatch(): void {
    for (const watcher of policyWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // ignore watcher close error
      }
    }
    policyWatchers.clear();
    watchedPolicyDirs.clear();
    if (policyWatchTimer !== null) {
      clearInterval(policyWatchTimer);
      policyWatchTimer = null;
    }
  }

  return {
    applyHotReloadedPolicy,
    syncPolicyWatchTimer,
    stopPolicyWatch,
    get activeNodeDispatch() { return activeNodeDispatch; },
    get policyHintUntil() { return policyHintUntil; },
    get runnerHelloDirty() { return runnerHelloDirty; },
    markDisconnected() { runnerHelloDirty = true; },
    syncRunnerHello,
    beginScan() { wakeupSignaledBeforeScan = false; },
    unsubscribe,
    unsubscribeRuntimeState,
  };
}
