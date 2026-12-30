import type { LocalRuntimeRunnersState } from '../../../platform/src/index.ts';
import type { LeafUpConfig } from '../config.ts';
import type { ReadyInfo, StackExitInfo } from '../supervisor.ts';
import { stopChild, waitForJsonEvent, type ManagedChild } from './managed-child.ts';
import {
  computeRunnerCircuitCooldownMs,
  evaluateRunnerRestartAttempt,
  resolveRunnerRestartPolicy,
} from './runner-policy.ts';

interface SupervisionOptions {
  config: LeafUpConfig;
  baseEnv: NodeJS.ProcessEnv;
  launchRunner: (runnerId: string) => ManagedChild;
  track: (child: ManagedChild) => void;
  untrack: (pid: number, opts: { publish: boolean }) => void;
  publish: () => void;
  onFatal: (info: StackExitInfo) => void;
}

// Track slots from first launch, but only start recovery after the full stack is ready.
export function createChildSupervision(options: SupervisionOptions) {
  const { config, baseEnv, launchRunner, track, untrack, publish, onFatal } = options;
  const runners: ManagedChild[] = [];
  let stopping = false;
  const runnerSlots = new Map<string, number>();
  const readyRunnerPids = new Set<number>();
  const restartPolicy = resolveRunnerRestartPolicy(baseEnv);
  const restartHistory = new Map<string, number[]>();
  const circuitOpenRunners = new Set<string>();
  const circuitOpenCycles = new Map<string, number>();
  const lastRecoveryReadyAt = new Map<string, number>();
  const recoveringRunners = new Set<string>();
  const nextRecoveryAtByRunner = new Map<string, number>();
  const pendingRestartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeRespawns = new Set<Promise<void>>();

  const getActiveRunnerCount = (): number =>
    runners.filter((r) => !r.exited && readyRunnerPids.has(r.pid)).length;

  const buildRunnersState = (): LocalRuntimeRunnersState => {
    const active = getActiveRunnerCount();
    const openIds = [...circuitOpenRunners].sort();
    const circuitOpen = openIds.length > 0;
    const recovering = recoveringRunners.size > 0 || activeRespawns.size > 0;
    let nextRecoveryAt: number | null = null;
    for (const ts of nextRecoveryAtByRunner.values()) {
      if (nextRecoveryAt === null || ts < nextRecoveryAt) {
        nextRecoveryAt = ts;
      }
    }
    const degraded = config.runnerCount > 0 && (active === 0 || circuitOpen);
    return {
      configured: config.runnerCount,
      active,
      degraded,
      circuitOpen,
      circuitOpenRunners: openIds,
      recovering,
      nextRecoveryAt,
    };
  };

  const startRunner = (runnerId: string) => {
    const child = launchRunner(runnerId);
    runnerSlots.set(runnerId, runners.length);
    runners.push(child);
    track(child);
  };

  const markRunnersReady = (): ReadyInfo['runners'] => {
    const runnerInfos: ReadyInfo['runners'] = [];
    for (const r of runners) {
      readyRunnerPids.add(r.pid);
      runnerInfos.push({ id: r.name, pid: r.pid });
    }
    return runnerInfos;
  };

  const cancelRestarts = () => {
    stopping = true;
    for (const timer of pendingRestartTimers.values()) {
      clearTimeout(timer);
    }
    pendingRestartTimers.clear();
    nextRecoveryAtByRunner.clear();
    recoveringRunners.clear();
  };

  const monitor = (ready: ReadyInfo, kernel: ManagedChild, gateway: ManagedChild) => {
    const emitRunnersDegraded = (
      recovering: boolean,
      nowMs: number,
      nextRecoveryAt: number | null,
    ): void => {
      if (getActiveRunnerCount() !== 0) return;
      process.stderr.write(
        `${JSON.stringify({
          event: 'leaf.runners_degraded',
          ts: nowMs,
          remainingRunners: 0,
          totalRunners: config.runnerCount,
          recovering,
          circuitOpenRunners: [...circuitOpenRunners],
          ...(nextRecoveryAt !== null ? { nextRecoveryAt } : {}),
          controlPlaneHealthy: true,
        })}\n`,
      );
    };

    const scheduleRunnerTimer = (runnerId: string, delayMs: number, fn: () => void): void => {
      const existing = pendingRestartTimers.get(runnerId);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        if (pendingRestartTimers.get(runnerId) === timer) {
          pendingRestartTimers.delete(runnerId);
        }
        if (stopping) return;
        fn();
      }, delayMs);
      timer.unref?.();
      pendingRestartTimers.set(runnerId, timer);
    };

    const launchRunnerRespawn = (
      runnerId: string,
      slotIndex: number,
      mode: { readonly kind: 'restart'; readonly attempt: number } | { readonly kind: 'circuit_recovery'; readonly cycle: number },
    ): void => {
      if (stopping) return;
      recoveringRunners.add(runnerId);
      nextRecoveryAtByRunner.delete(runnerId);
      if (mode.kind === 'circuit_recovery') {
        process.stderr.write(
          `${JSON.stringify({
            event: 'leaf.runner_circuit_recovering',
            ts: Date.now(),
            child: runnerId,
            role: 'runner',
            cycle: mode.cycle,
            remainingRunners: getActiveRunnerCount(),
            controlPlaneHealthy: true,
          })}\n`,
        );
        publish();
      }
      const respawnTask = (async () => {
        let newRunner: ManagedChild | null = null;
        try {
          newRunner = launchRunner(runnerId);
          runners[slotIndex] = newRunner;
          track(newRunner);
          await waitForJsonEvent(newRunner, 'runner.ready', config.startupTimeoutMs);
          // stopAll already owns this slot. A second signal can abort its drain.
          if (stopping) return;
          readyRunnerPids.add(newRunner.pid);
          const readyEntry = ready.runners.find((entry) => entry.id === runnerId);
          if (readyEntry) {
            readyEntry.pid = newRunner.pid;
          }
          const recoveredFromCircuitOpen = mode.kind === 'circuit_recovery' || circuitOpenRunners.has(runnerId);
          circuitOpenRunners.delete(runnerId);
          recoveringRunners.delete(runnerId);
          nextRecoveryAtByRunner.delete(runnerId);
          if (recoveredFromCircuitOpen) {
            restartHistory.set(runnerId, []);
            lastRecoveryReadyAt.set(runnerId, Date.now());
          }
          publish();
          process.stderr.write(
            `${JSON.stringify({
              event: 'leaf.runner_restarted',
              ts: Date.now(),
              child: runnerId,
              role: 'runner',
              pid: newRunner.pid,
              attempt: mode.kind === 'restart' ? mode.attempt : 1,
              ...(recoveredFromCircuitOpen
                ? {
                    recoveredFromCircuitOpen: true,
                    ...(mode.kind === 'circuit_recovery' ? { cycle: mode.cycle } : {}),
                  }
                : {}),
              aliveRunners: getActiveRunnerCount(),
            })}\n`,
          );
          watchChild(newRunner);
        } catch (err) {
          recoveringRunners.delete(runnerId);
          if (stopping) return;
          if (newRunner && !newRunner.exited) {
            await stopChild(newRunner, config.shutdownTimeoutMs).catch(() => {});
          }
          if (newRunner) {
            readyRunnerPids.delete(newRunner.pid);
            untrack(newRunner.pid, { publish: false });
          }
          if (stopping) return;
          process.stderr.write(
            `${JSON.stringify({
              event: 'leaf.runner_restart_failed',
              ts: Date.now(),
              child: runnerId,
              role: 'runner',
              attempt: mode.kind === 'restart' ? mode.attempt : 1,
              ...(mode.kind === 'circuit_recovery' ? { recoveryProbe: true, cycle: mode.cycle } : {}),
              error: err instanceof Error ? err.message : String(err),
              remainingRunners: getActiveRunnerCount(),
            })}\n`,
          );
          if (mode.kind === 'circuit_recovery') {
            openRunnerCircuit(runnerId, slotIndex, restartPolicy.maxRestartsInWindow);
          } else {
            scheduleRunnerRestart(runnerId, slotIndex);
          }
        }
      })();
      activeRespawns.add(respawnTask);
      void respawnTask.finally(() => {
        activeRespawns.delete(respawnTask);
        if (!stopping) publish();
      });
    };

    const openRunnerCircuit = (
      runnerId: string,
      slotIndex: number,
      restartsInWindow: number,
    ): void => {
      if (stopping) return;
      const nowMs = Date.now();
      const aliveRunners = getActiveRunnerCount();
      circuitOpenRunners.add(runnerId);
      recoveringRunners.delete(runnerId);
      const cycle = (circuitOpenCycles.get(runnerId) ?? 0) + 1;
      circuitOpenCycles.set(runnerId, cycle);

      const canAutoRecover = restartPolicy.maxRestartsInWindow > 0 && restartPolicy.circuitCooldownMs > 0;
      const cooldownMs = canAutoRecover
        ? computeRunnerCircuitCooldownMs(cycle, restartPolicy)
        : null;
      const nextRecoveryAt = cooldownMs !== null ? nowMs + cooldownMs : null;
      if (nextRecoveryAt !== null) {
        nextRecoveryAtByRunner.set(runnerId, nextRecoveryAt);
      } else {
        nextRecoveryAtByRunner.delete(runnerId);
      }
      publish();

      process.stderr.write(
        `${JSON.stringify({
          event: 'leaf.runner_circuit_open',
          ts: nowMs,
          child: runnerId,
          role: 'runner',
          restartsInWindow,
          maxRestarts: restartPolicy.maxRestartsInWindow,
          windowMs: restartPolicy.restartWindowMs,
          cycle,
          recoveryScheduled: cooldownMs !== null,
          ...(cooldownMs !== null ? { cooldownMs, nextRecoveryAt } : {}),
          remainingRunners: aliveRunners,
          controlPlaneHealthy: true,
        })}\n`,
      );
      emitRunnersDegraded(false, nowMs, nextRecoveryAt);

      if (cooldownMs !== null) {
        scheduleRunnerTimer(runnerId, cooldownMs, () => {
          launchRunnerRespawn(runnerId, slotIndex, { kind: 'circuit_recovery', cycle });
        });
      }
    };

    const scheduleRunnerRestart = (runnerId: string, slotIndex: number): void => {
      if (stopping) return;
      const nowMs = Date.now();
      const lastReadyAt = lastRecoveryReadyAt.get(runnerId);
      const stablePeriodMs = Math.max(restartPolicy.restartWindowMs, restartPolicy.circuitCooldownMs);
      if (lastReadyAt !== undefined && nowMs - lastReadyAt >= stablePeriodMs) {
        circuitOpenCycles.delete(runnerId);
        lastRecoveryReadyAt.delete(runnerId);
      }

      const aliveRunners = getActiveRunnerCount();
      const decision = evaluateRunnerRestartAttempt(restartHistory.get(runnerId) ?? [], nowMs, restartPolicy);
      restartHistory.set(runnerId, decision.recentTimestamps);

      if (decision.action === 'circuit_open') {
        openRunnerCircuit(runnerId, slotIndex, decision.restartsInWindow);
        return;
      }

      recoveringRunners.add(runnerId);
      const nextRecoveryAt = nowMs + decision.backoffMs;
      nextRecoveryAtByRunner.set(runnerId, nextRecoveryAt);
      publish();

      process.stderr.write(
        `${JSON.stringify({
          event: 'leaf.runner_restarting',
          ts: nowMs,
          child: runnerId,
          role: 'runner',
          attempt: decision.attempt,
          maxRestarts: restartPolicy.maxRestartsInWindow,
          backoffMs: decision.backoffMs,
          remainingRunners: aliveRunners,
        })}\n`,
      );
      emitRunnersDegraded(true, nowMs, nextRecoveryAt);

      scheduleRunnerTimer(runnerId, decision.backoffMs, () => {
        launchRunnerRespawn(runnerId, slotIndex, { kind: 'restart', attempt: decision.attempt });
      });
    };

    const watchChild = (managed: ManagedChild): void => {
      void managed.exitPromise.then((exit) => {
        if (stopping) return;
        if (managed.role === 'runner') {
          readyRunnerPids.delete(managed.pid);
        }
        const aliveRunners = getActiveRunnerCount();
        // Runner failures are isolated and self-healed; never tear down healthy kernel/gateway.
        const isFatal = managed.role === 'kernel' || managed.role === 'gateway';
        process.stderr.write(
          `${JSON.stringify({
            event: 'leaf.child_exited',
            ts: Date.now(),
            child: managed.name,
            role: managed.role,
            pid: managed.pid,
            code: exit.code,
            signal: exit.signal,
            ...(exit.error ? { error: exit.error.message } : {}),
            unexpected: true,
            fatal: isFatal,
            ...(managed.role === 'runner' ? { remainingRunners: aliveRunners } : {}),
          })}\n`,
        );
        if (managed.role === 'runner') {
          const slotIndex = runnerSlots.get(managed.name);
          untrack(managed.pid, { publish: slotIndex === undefined });
          if (slotIndex !== undefined) {
            scheduleRunnerRestart(managed.name, slotIndex);
          }
          return;
        }
        const crashReason = `CHILD_EXIT:${managed.name}`;
        const info: StackExitInfo = {
          reason: crashReason,
          unexpected: true,
          child: managed.name,
          role: managed.role,
          code: exit.code,
          signal: exit.signal,
          ...(exit.error ? { error: exit.error.message } : {}),
        };
        onFatal(info);
      });
    };

    watchChild(kernel);
    for (const r of runners) watchChild(r);
    watchChild(gateway);
  };

  return {
    runners,
    startRunner,
    markRunnersReady,
    isReady: (child: ManagedChild) => !child.exited && readyRunnerPids.has(child.pid),
    buildRunnersState,
    monitor,
    cancelRestarts,
    waitForRespawns: () => Promise.allSettled([...activeRespawns]),
  };
}
