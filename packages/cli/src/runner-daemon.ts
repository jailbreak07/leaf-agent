// Persistent OS child-process leaf-runner worker daemon.
// Connects read-only to state.db + traces/ (zero read IPC) and over Unix Socket to leaf-kernel.
// Shares HostTurnExecutor with `leaf node connect` and supports Stage 3 hot-standby fallback
// via `LEAF_RUNNER_FALLBACK_DELAY_MS` + `policy.runtimePolicy.nodeDispatch`.

import {
  applyGlobalFetchProxyFromEnv,
  isMainModuleUrl,
} from '../../platform/src/index.ts';
import {
  DEFAULT_SOON_WAKEUP_MS,
  resolveRunnerMaxAccountsPerProxy,
} from '../../runner/src/index.ts';
import {
  buildToolRuntimeEnv,
  computeActorInboxWaitMs,
  computeFailureBackoffMs,
  createActorToolExecutor,
  createEngineHaltAlertHandler,
  createShutdownEscalationController,
  evaluateRunnerFallbackEligibility,
  findCandidateActorsWithPendingInbox,
  findNextActorWithPendingInbox,
  installEscalatingShutdownListener,
  isExecdDisconnectedReason,
  isFatalClient400Reason,
  isLocalNonProviderFailureReason,
  isPermanentFailureReason,
  isProviderCircuitBreakerReason,
  isProviderHttpFailureReason,
  isRateLimitBackoffReason,
  isSlotAuthBackoffReason,
  isReadOnlyReleasePath,
  isSchedulerSkipReason,
  MAX_FAILURE_BACKOFF_MS,
  PAIRED_STDIN_SIGTERM_GRACE_MS,
  PERMANENT_FAILURE_BACKOFF_MS,
  quarantineActor,
  resolveActorWorktreeRoot,
  resolveModelProviderFromEnv,
  resolveProviderForActorModel,
  resolveReadOnlyReleasePaths,
  type ActorToolExecutor,
  type CreateActorToolExecutorOptions,
  type RunnerFallbackEligibility,
  type ToolRuntimeEnvOptions,
} from './runner-daemon-helpers.ts';
import {
  clampMaxConcurrency,
  DEFAULT_ABORT_GRACE_MS,
  DEFAULT_DRAIN_GRACE_MS,
  DEFAULT_RUNNER_MAX_CONCURRENCY,
  RunnerSlotManager,
  type DrainOptions,
  type DrainResult,
  type InFlightTurnSlot,
  type RunnerLifecycleState,
  type RunnerSlotManagerSnapshot,
  type TurnSlotPhase,
} from './runner-slot-manager.ts';
import { pruneTerminalActorTurnState } from './runner-turn-outcome.ts';
import { startRunnerLoop } from './runner-daemon/loop.ts';

export {
  DEFAULT_IDLE_POLL_MAX_BACKOFF_MS,
  DEFAULT_POLL_ERROR_MAX_BACKOFF_MS,
  computeIdlePollBackoffMs,
  computePollErrorBackoffMs,
  type RunnerLoopOptions,
  type RunnerMemorySnapshot,
  type RunnerDiagnosticsSnapshot,
  type RunningRunnerLoop,
} from './runner-daemon/options.ts';
export { clearActorCooldownOnRecoveryWakeup } from './runner-daemon/signals.ts';
export { startRunnerLoop };

export {
  buildToolRuntimeEnv,
  clampMaxConcurrency,
  computeActorInboxWaitMs,
  computeFailureBackoffMs,
  createActorToolExecutor,
  createEngineHaltAlertHandler,
  createShutdownEscalationController,
  DEFAULT_ABORT_GRACE_MS,
  DEFAULT_DRAIN_GRACE_MS,
  DEFAULT_RUNNER_MAX_CONCURRENCY,
  DEFAULT_SOON_WAKEUP_MS,
  evaluateRunnerFallbackEligibility,
  findCandidateActorsWithPendingInbox,
  findNextActorWithPendingInbox,
  isExecdDisconnectedReason,
  isFatalClient400Reason,
  isLocalNonProviderFailureReason,
  isPermanentFailureReason,
  isProviderCircuitBreakerReason,
  isProviderHttpFailureReason,
  isRateLimitBackoffReason,
  isSlotAuthBackoffReason,
  isReadOnlyReleasePath,
  isSchedulerSkipReason,
  MAX_FAILURE_BACKOFF_MS,
  PAIRED_STDIN_SIGTERM_GRACE_MS,
  PERMANENT_FAILURE_BACKOFF_MS,
  quarantineActor,
  resolveActorWorktreeRoot,
  resolveModelProviderFromEnv,
  resolveProviderForActorModel,
  resolveReadOnlyReleasePaths,
  resolveRunnerMaxAccountsPerProxy,
  pruneTerminalActorTurnState,
  RunnerSlotManager,
  type ActorToolExecutor,
  type CreateActorToolExecutorOptions,
  type DrainOptions,
  type DrainResult,
  type InFlightTurnSlot,
  type RunnerFallbackEligibility,
  type RunnerLifecycleState,
  type RunnerSlotManagerSnapshot,
  type ToolRuntimeEnvOptions,
  type TurnSlotPhase,
};

export async function runRunnerDaemon(): Promise<void> {
  await applyGlobalFetchProxyFromEnv(process.env);
  const dbPath = process.env.LEAF_STATE_DB;
  const tracesDir = process.env.LEAF_TRACES_DIR;
  const socketPath = process.env.LEAF_KERNEL_SOCK;
  const runnerId = process.env.LEAF_RUNNER_ID || `runner-${process.pid}`;

  if (!dbPath || !tracesDir || !socketPath) {
    process.stderr.write(
      `${JSON.stringify({
        event: 'runner.error', ts: Date.now(), runnerId,
        error: 'missing required env vars: LEAF_STATE_DB, LEAF_TRACES_DIR, LEAF_KERNEL_SOCK',
      })}\n`,
    );
    process.exit(2);
  }

  const explicitMockMode =
    process.env.LEAF_MODEL_PROVIDER?.trim().toLowerCase() === 'mock' ||
    process.env.LEAF_TEST_FORCE_DRIVER?.trim().toLowerCase() === 'mock';
  const running = await startRunnerLoop({
    dbPath,
    tracesDir,
    socketPath,
    runnerId,
    rejectUnconfiguredMockFallback: !explicitMockMode,
    env: process.env,
    emitLogs: true,
  });

  const uninstallShutdown = installEscalatingShutdownListener((sig) => {
    void running.stop(sig);
  });
  try {
    await running.done;
  } finally {
    uninstallShutdown();
  }
}

if (isMainModuleUrl(import.meta.url)) {
  runRunnerDaemon()
    .then(() => process.exit(0))
    .catch((err) => {
      process.stderr.write(
        `${JSON.stringify({
          event: 'runner.fatal', ts: Date.now(), pid: process.pid,
          error: err instanceof Error ? err.message : String(err),
        })}\n`,
      );
      process.exit(1);
    });
}
