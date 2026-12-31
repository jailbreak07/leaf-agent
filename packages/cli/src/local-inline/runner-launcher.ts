import { readEnvVar, redactSecrets } from '../../../platform/src/index.ts';
import { errorMessage } from '../cli-output.ts';
import type { LeafUpConfig } from '../config.ts';
import type { RunningRunnerLoop } from '../runner-daemon.ts';
import type { StackExitInfo } from '../supervisor.ts';
import type { InlineDispatchGate } from './dispatch-gate.ts';
import type { InlineWorktreeGcHandle } from './types.ts';

export interface LaunchInlineRunnerOptions {
  config: LeafUpConfig;
  inlineEnv: NodeJS.ProcessEnv;
  explicitMockMode: boolean;
  dispatchGate: InlineDispatchGate;
  runnerInfos: Array<{ id: string; pid: number }>;
  isStopping: () => boolean;
  setRunner: (runner: RunningRunnerLoop) => void;
  getWorktreeGcCoordinator: () => InlineWorktreeGcHandle | null;
  onUnexpectedExit: (info: StackExitInfo) => void;
}

export async function launchInlineRunner(opts: LaunchInlineRunnerOptions): Promise<void> {
  const {
    config,
    inlineEnv,
    explicitMockMode,
    dispatchGate,
    runnerInfos,
    isStopping,
    setRunner,
    getWorktreeGcCoordinator,
    onUnexpectedExit,
  } = opts;
  const shutdownReserveMs = Math.min(
    config.shutdownTimeoutMs,
    Math.max(1_000, Math.floor(config.shutdownTimeoutMs * 0.1)),
  );
  const runnerShutdownBudgetMs = Math.max(100, config.shutdownTimeoutMs - shutdownReserveMs);
  // OAR's child envelope needs a 1.5s SIGTERM grace window. Keep the inline
  // abort phase at least that long so the runner does not force-kill its
  // supervisor before the envelope can reap the external CLI group.
  const defaultInlineAbortMs = Math.min(
    Math.max(1_500, Math.floor(runnerShutdownBudgetMs * 0.35)),
    Math.max(0, runnerShutdownBudgetMs - 100),
  );
  const defaultInlineDrainMs = Math.max(100, runnerShutdownBudgetMs - defaultInlineAbortMs);
  const hasExplicitDrainMs = Boolean(readEnvVar(inlineEnv, 'LEAF_RUNNER_DRAIN_MS')?.trim());
  const hasExplicitAbortMs = Boolean(readEnvVar(inlineEnv, 'LEAF_RUNNER_ABORT_GRACE_MS')?.trim());

  const { startRunnerLoop } = await import('../runner-daemon.ts');
  if (isStopping()) return;
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (isStopping()) return;
  const { runTurnLoop } = await import('../../../runner/src/index.ts');
  if (isStopping()) return;
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (isStopping()) return;
  const initialPause = dispatchGate.refreshDesktopHold();
  const activeRunner = await startRunnerLoop({
    dbPath: config.stateDbPath,
    tracesDir: config.tracesDir,
    socketPath: config.socketPath,
    runnerId: 'runner-inline-1',
    mode: config.mode,
    pollMs: config.runnerPollMs,
    ...(!hasExplicitDrainMs ? { drainGraceMs: defaultInlineDrainMs } : {}),
    ...(!hasExplicitAbortMs ? { abortGraceMs: defaultInlineAbortMs } : {}),
    ...(config.explicitRunnerMaxConcurrency !== undefined
      ? { maxConcurrency: config.explicitRunnerMaxConcurrency }
      : {}),
    autoDispatch: inlineEnv.LEAF_RUNNER_AUTO_DISPATCH === '1',
    initialDispatchPaused: initialPause.paused,
    findCandidateActors: dispatchGate.findInlineCandidateActors,
    runTurn: (turnCfg) =>
      runTurnLoop({
        ...turnCfg,
        resolveAcquireInboxSeqs: turnCfg.resolveAcquireInboxSeqs ?? dispatchGate.resolveInlineAcquireInboxSeqs,
      }),
    rejectUnconfiguredMockFallback: !explicitMockMode,
    worktreeGcIntervalMs: 0,
    env: inlineEnv,
    emitLogs: false,
    onEvent: (ev) => {
      const eventName = typeof ev.event === 'string' ? ev.event : '';
      const status = typeof ev.status === 'string' ? ev.status : '';
      const reason = typeof ev.reason === 'string' ? ev.reason : typeof ev.error === 'string' ? ev.error : '';
      if (
        eventName === 'runner.turn_error' ||
        (eventName === 'runner.turn' &&
          (status === 'failed' || reason === 'pi_ai_not_installed' || ev.circuitBroken === true))
      ) {
        const actorLabel = typeof ev.actorId === 'string' ? ev.actorId : 'root';
        const detail = typeof ev.failureDetail === 'string' ? ` — ${ev.failureDetail}` : '';
        const cleanReason = redactSecrets((reason || status || 'turn failed') + detail);
        process.stderr.write(`[leaf runner] actor=${actorLabel} ${status || 'error'}: ${cleanReason}\n`);
      }
    },
  });
  setRunner(activeRunner);
  const latestPause = dispatchGate.refreshDesktopHold();
  if (latestPause.paused !== initialPause.paused || latestPause.reason !== initialPause.reason) {
    activeRunner.setDispatchPaused(latestPause.paused, latestPause.reason);
  } else if (latestPause.paused) {
    activeRunner.setDispatchPaused(true, latestPause.reason);
  }
  void activeRunner.done.then(
    () => {
      if (isStopping()) return;
      process.stderr.write(`[leaf runner] inline runner ${activeRunner.runnerId} exited unexpectedly\n`);
      onUnexpectedExit({
        reason: `CHILD_EXIT:${activeRunner.runnerId}`,
        unexpected: true,
        child: activeRunner.runnerId,
        role: 'runner',
      });
    },
    (err) => {
      const cleanErr = redactSecrets(errorMessage(err));
      process.stderr.write(`[leaf runner] inline runner ${activeRunner.runnerId} failed: ${cleanErr}\n`);
      if (isStopping()) return;
      onUnexpectedExit({
        reason: `CHILD_EXIT:${activeRunner.runnerId}`,
        unexpected: true,
        child: activeRunner.runnerId,
        role: 'runner',
        error: cleanErr,
      });
    },
  );
  runnerInfos.push({ id: activeRunner.runnerId, pid: process.pid });
  getWorktreeGcCoordinator()?.activate();
}

export async function recycleInlineRuntimeSlot(opts: {
  slotId: string;
  cli?: string;
  inlineEnv: NodeJS.ProcessEnv;
  getRunner: () => RunningRunnerLoop | null;
  getRunnerStarting: () => Promise<void> | undefined;
}): Promise<{ recycledCount: number }> {
  const { slotId, cli, inlineEnv, getRunner, getRunnerStarting } = opts;
  let recycledCount = 0;
  const errors: string[] = [];
  const runnerStarting = getRunnerStarting();
  if (runnerStarting && !getRunner()) {
    await runnerStarting.catch(() => {});
  }
  const activeRunner = getRunner();
  if (activeRunner) {
    try {
      recycledCount += await activeRunner.recycleRuntimeSlot(slotId, cli);
    } catch (err: unknown) {
      errors.push(`runner: ${errorMessage(err)}`);
    }
  }
  const execdSock = inlineEnv.LEAF_EXECD_SOCK?.trim();
  if (execdSock) {
    let execd: { close: () => Promise<void> } | null = null;
    try {
      const { createExecdClient } = await import('../../../execd/src/index.ts');
      const client = createExecdClient({
        socketPath: execdSock,
        authToken: inlineEnv.LEAF_EXECD_AUTH_TOKEN,
        env: inlineEnv,
      });
      execd = client;
      const res = await client.evictRuntime(slotId, cli);
      recycledCount += res.evictedImmediate;
    } catch (err: unknown) {
      errors.push(`execd: ${errorMessage(err)}`);
    } finally {
      await execd?.close().catch(() => {});
    }
  }
  if (errors.length > 0) {
    throw new Error(errors.join('; '));
  }
  return { recycledCount };
}
