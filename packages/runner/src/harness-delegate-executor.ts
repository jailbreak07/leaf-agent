// Sandboxed `delegate:*` RPC transport shell for @leaf/runner.
// Shares attempt-recovery loop, discarded usage conservation, worker lifecycle settlement,
// and direct `@leaf/harness` unsandboxed execution with `harness-turn-executors.ts`.

import type { HarnessSandboxMode } from '../../harness/src/index.ts';
import {
  attachDiscardedAttemptUsagesToError, createRunnerHarnessRegistry,
  getStepCollectorStepsSince, recordDiscardedUsageIfBillable,
  resetStepCollector, resolveEffectiveResumeSessionId, resolveHeadlessOpenSecurity,
  runAttemptWithSessionRecovery, runDirectHarnessDelegateAttempt, settleWorkerLifecycleEnd,
  type DiscardedAttemptUsage, type PreDispatchAbortReason,
  type StructuredTurnFailure, type TurnExecutionOutcome,
} from './harness-turn-executors.ts';
import {
  buildDelegateResumeRecoveryPrompt, detectAccountFatal, detectEndedByCtxPost,
  extractDelegateUsage, extractExternalSessionId,
  type DelegateExecutionResult,
} from './harness-turn-helpers.ts';
import { reconcileKernelAccountFatal } from './provider-error-classifier.ts';
import {
  DEFAULT_DETACHED_CLOSE_TIMEOUT_MS, waitForCloseBounded,
  type PersistentCliSessionHandle,
} from './worker-lifecycle.ts';
import {
  makePreDispatchAbortOutcome,
  prepareDelegateTurnEnvironment,
  runRpcDelegateAttempt,
  type ExecuteDelegateModeContext,
} from './harness-delegate-executor/attempt-runner.ts';
import { createDelegateEventObserver } from './harness-delegate-executor/event-observer.ts';
import {
  collectDelegateDiagText,
  countDelegateBatchToolEvents,
  resolveFinalDelegateUsageAndFailure,
} from './harness-delegate-executor/usage-and-diagnostics.ts';

export async function executeDelegateMode(ctx: ExecuteDelegateModeContext): Promise<TurnExecutionOutcome> {
  const {
    params, rawCli, delegateModel, effort, env, localRuntime,
    delegateExec, resumeSessionId, prompt, timeoutMs, watchdog, stepInterrupt, toolKeys, stepCollector, toolNameByCallId,
  } = ctx;

  const prep = await prepareDelegateTurnEnvironment(ctx);
  if (prep.kind === 'early_return') {
    return prep.outcome;
  }
  const { prepared } = prep;
  const {
    turnStartedAt, stepCheckpoint, preAttemptSentMaxSeq, effectiveSandboxMode, isReadOnlyDelegateTurn,
    seedHomeDir, upstreamProxyUrl, ephemeralHome, slotReauthEpoch, preTurnPersistedWatermark,
    beginInfo, effectiveWtInfo, issueDeliverablesDirs, runtimeEnv, delegateAuthEnv,
    hasRootToken, rootTokenExpiresAtMs,
  } = prepared;

  let retainedSessionHandle: PersistentCliSessionHandle | null = null;
  let retainedProcessExited = false;
  let capturedSessionId: string | null = null;
  let lifecycleSettled = false;
  const discardedAttemptUsages: DiscardedAttemptUsage[] = ctx.discardedAttemptUsages ?? [];
  const pendingAttempt: { current: { res: DelegateExecutionResult; ownerSid: string | null } | null } = { current: null };

  let preDispatchAborted: PreDispatchAbortReason | null = null;
  try {
    if (beginInfo?.detachedClosePromise) {
      await waitForCloseBounded(beginInfo.detachedClosePromise, ctx.workerLifecycle?.closeTimeoutMs ?? DEFAULT_DETACHED_CLOSE_TIMEOUT_MS, params.turnAbort.signal);
    }
    const postCloseCheck = ctx.verifyPreDispatch?.();
    if (postCloseCheck && !postCloseCheck.ok) {
      preDispatchAborted = postCloseCheck.reason;
      return makePreDispatchAbortOutcome(postCloseCheck.reason, turnStartedAt);
    }
    const effectiveResumeSessionId = resolveEffectiveResumeSessionId({ forceFreshSession: ctx.forceFreshSession, resumeSessionId, beginInfo });
    ctx.onSessionId?.(effectiveResumeSessionId);
    const buildFreshDelegatePrompt = (): string =>
      ctx.buildFreshPrompt
        ? ctx.buildFreshPrompt()
        : buildDelegateResumeRecoveryPrompt(params.store, params.actor.id, ctx.recoveryBasePrompt ?? prompt, {
            ...(ctx.compactBoundary ? { compactBoundary: ctx.compactBoundary } : {}),
            ...(ctx.contextWindowTokens !== undefined ? { contextWindowTokens: ctx.contextWindowTokens } : {}),
            onTruncation: ctx.onTruncation, env,
          });
    const resumeClearedToFresh = Boolean(resumeSessionId) && effectiveResumeSessionId === null;
    const initialAttemptPrompt =
      effectiveResumeSessionId === null && (resumeClearedToFresh || (Boolean(ctx.buildFreshPrompt) && !prompt.includes('<leaf-system-context>')))
        ? buildFreshDelegatePrompt() : prompt;

    let lastPromptRejectCode: string | undefined;
    let directStructuredFailure: StructuredTurnFailure | null = null;
    let directSawStepUsage: boolean | undefined;
    let directLastStepContextTokens = 0;
    let directContextWindowTokens: number | undefined;
    let directPromptDispatched: boolean | undefined;
    let directSawSubstantiveTurnOutput: boolean | undefined;

    const observer = createDelegateEventObserver({
      params,
      hasDelegateExec: Boolean(delegateExec),
      workerLifecycle: ctx.workerLifecycle,
      watchdog,
      stepInterrupt,
      toolKeys,
      stepCollector,
      toolNameByCallId,
      timingTracker: ctx.timingTracker,
      onStepContextTokens: ctx.onStepContextTokens,
      onLiveContextTokens: ctx.onLiveContextTokens,
      onNativeCompaction: ctx.onNativeCompaction,
      onSessionId: ctx.onSessionId,
    });

    const runAttempt = async (resumeSid: string | null, attemptPrompt: string, allowWarmReuse: boolean): Promise<DelegateExecutionResult> => {
      const attemptStartedAt = Date.now();
      lastPromptRejectCode = undefined;
      directStructuredFailure = null;
      directSawStepUsage = undefined;
      directLastStepContextTokens = 0;
      directContextWindowTokens = undefined;
      directPromptDispatched = undefined;
      directSawSubstantiveTurnOutput = undefined;
      observer.beginAttempt();

      if (delegateExec) {
        return runRpcDelegateAttempt({
          ctx,
          prepared,
          delegateExec,
          observer,
          resumeSid,
          attemptPrompt,
          allowWarmReuse,
          attemptStartedAt,
          onPreDispatchAbort: (reason) => { preDispatchAborted = reason; },
        });
      }

      const hasPerTurnLease = Boolean(params.turnId && params.leaseEpoch !== undefined);
      const reusableWarmHandle = allowWarmReuse && beginInfo?.reusedWarmSession && beginInfo.sessionHandle?.session &&
        (!hasPerTurnLease || typeof beginInfo.sessionHandle.updateTurnEnv === 'function' || typeof beginInfo.sessionHandle.updateTurnLeaseProxy === 'function')
        ? beginInfo.sessionHandle : null;
      const clampedMode: HarnessSandboxMode = isReadOnlyDelegateTurn ? 'read_only' : effectiveSandboxMode;
      const direct = await runDirectHarnessDelegateAttempt({
        params, rawCli, delegateModel, effort, timeoutMs,
        ...(ctx.subagents !== undefined ? { subagents: ctx.subagents } : {}), effectiveSandboxMode: clampedMode,
        ...(issueDeliverablesDirs.length > 0 ? { additionalWritableDirs: issueDeliverablesDirs } : {}),
        strictIsolationPolicy: ctx.strictIsolationPolicy, workerLifecycle: ctx.workerLifecycle, reusableWarmHandle,
        wtInfo: effectiveWtInfo, env, runtimeEnv: delegateAuthEnv ? { ...runtimeEnv, ...delegateAuthEnv } : runtimeEnv,
        localRuntime, reauthEpoch: slotReauthEpoch, seedHomeDir, ephemeralHome, upstreamProxyUrl, compactBoundary: ctx.compactBoundary,
        compactSeq: ctx.compactSeq, hasRootToken, rootTokenExpiresAtMs, resumeSid, attemptPrompt, attemptStartedAt,
        watchdog, stepInterrupt, watchdogTimedOutReason: ctx.watchdogTimedOutReason, timingTracker: ctx.timingTracker,
        registry: params.harnessRegistry ?? createRunnerHarnessRegistry(env),
        resolveSecurity: (drv) => resolveHeadlessOpenSecurity(drv, { sandboxMode: clampedMode, env, strictIsolationPolicy: ctx.strictIsolationPolicy }),
        onDelegateEvent: observer.onDelegateEvent, onStepContextTokens: ctx.onStepContextTokens,
        onLiveContextTokens: ctx.onLiveContextTokens, onSessionId: ctx.onSessionId,
        onNativeCompaction: ctx.onNativeCompaction,
        onUnreturnedUsage: (u, sid) => { if (u) pendingAttempt.current = { res: { exitCode: 1, text: '', usage: u }, ownerSid: sid }; },
        verifyPreDispatch: ctx.verifyPreDispatch,
      });
      if (direct.preDispatchAbortReason) {
        preDispatchAborted = direct.preDispatchAbortReason;
      }
      retainedSessionHandle = direct.retainedSessionHandle;
      retainedProcessExited = direct.retainedProcessExited;
      lastPromptRejectCode = direct.lastPromptRejectCode;
      directStructuredFailure = direct.structuredFailure ?? null;
      directSawStepUsage = direct.sawStepUsage;
      directLastStepContextTokens = direct.lastStepContextTokens;
      directContextWindowTokens = direct.contextWindowTokens;
      directPromptDispatched = direct.promptDispatched;
      directSawSubstantiveTurnOutput = direct.sawSubstantiveTurnOutput;
      return direct.result;
    };

    let delegateRes: DelegateExecutionResult;
    let clearMismatchedSessionId = false, recoveredToFreshSession = false;
    let recoveredUsageOwnerSessionId: string | null = null;
    try {
      const recovery = await runAttemptWithSessionRecovery({
        env, actorId: params.actor.id, turnId: params.turnId, leaseEpoch: params.leaseEpoch, workerLifecycle: ctx.workerLifecycle,
        turnAbortSignal: params.turnAbort.signal, watchdogTimedOutReason: ctx.watchdogTimedOutReason,
        effectiveResumeSessionId, initialAttemptPrompt, allowRecovery: true, allowSilentMismatchCheck: true, runAttempt,
        verifyPreDispatch: ctx.verifyPreDispatch,
        isPreDispatchAborted: (dRes) => preDispatchAborted ?? dRes.preDispatchAbortReason,
        getRetainedHandle: () => retainedSessionHandle,
        clearRetainedHandle: (ex) => {
          retainedSessionHandle = null;
          retainedProcessExited = ex;
        },
        getCapturedSessionId: (dRes) => extractExternalSessionId(dRes),
        getFailureSignals: (dRes) => ({
          exitCode: dRes.exitCode, aborted: Boolean(dRes.aborted), timedOut: Boolean(dRes.timedOut), rawForMatchers: dRes,
          hasAccountFatal: Boolean(reconcileKernelAccountFatal({
            existing: detectAccountFatal(dRes, { errorRules: localRuntime?.errorRules, env }),
            exitCode: dRes.exitCode, timedOut: Boolean(dRes.timedOut || ctx.watchdogTimedOutReason()),
            text: typeof dRes.error === 'string' ? dRes.error : '', stderr: dRes.stderr ?? '',
            ...(localRuntime?.errorRules?.length ? { rules: localRuntime.errorRules } : {}), env,
          })),
        }),
        hasSideEffects: (dRes, startedAt) =>
          Math.max(
            observer.getState().toolCallsCount,
            countDelegateBatchToolEvents(dRes.events),
            getStepCollectorStepsSince(stepCollector, stepCheckpoint).filter((s) => s.kind === 'tool').length,
          ) > 0 ||
          detectEndedByCtxPost(dRes, params.store, params.actor.id, startedAt, {
            ...(preAttemptSentMaxSeq !== undefined ? { preTurnSentMaxSeq: preAttemptSentMaxSeq } : {}),
            turnId: params.turnId,
          }),
        onDiscardAttempt: (dRes, ownerSid) => {
          recordDiscardedUsageIfBillable(discardedAttemptUsages, extractDelegateUsage(dRes), ownerSid);
          pendingAttempt.current = null;
        },
        onResetAttempt: () => {
          if (typeof params.live?.resetStream === 'function') params.live.resetStream();
          observer.resetForRetry();
          lastPromptRejectCode = undefined;
          directStructuredFailure = null;
          toolNameByCallId.clear();
          resetStepCollector(stepCollector, stepCheckpoint);
          watchdog.resetSetup?.();
          ctx.timingTracker?.resetAttempt();
        },
        buildFreshPrompt: buildFreshDelegatePrompt, onSessionId: ctx.onSessionId,
        onAttemptResult: (dRes, ownerSid) => { pendingAttempt.current = { res: dRes, ownerSid }; },
      });
      delegateRes = recovery.result;
      clearMismatchedSessionId = recovery.resumeSessionMismatched;
      recoveredToFreshSession = recovery.recoveredToFreshSession;
      recoveredUsageOwnerSessionId = recovery.usageOwnerSessionId;
      const finalAbortReason = preDispatchAborted ?? recovery.preDispatchAbortReason ?? delegateRes.preDispatchAbortReason;
      if (finalAbortReason) {
        return makePreDispatchAbortOutcome(finalAbortReason, turnStartedAt);
      }
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code === 'ABORTED' && (params.turnAbort.signal.aborted || params.getInterrupted().interrupted || stepInterrupt.wasTriggered())) {
        const obs = observer.getState();
        const abortedSid = obs.eventCapturedSessionId ?? effectiveResumeSessionId;
        delegateRes = {
          exitCode: null, signal: 'SIGTERM', timedOut: Boolean(ctx.watchdogTimedOutReason()), aborted: !ctx.watchdogTimedOutReason(),
          durationMs: Date.now() - turnStartedAt, text: '', stderr: '',
          ...(abortedSid ? { externalSessionId: abortedSid } : {}),
          ...(obs.accumulatedEventUsage ? { usage: obs.accumulatedEventUsage } : obs.lastUsageEvent ? { events: [obs.lastUsageEvent] } : {}),
        };
        pendingAttempt.current = null;
      } else throw err;
    }

    const obs = observer.getState();
    const primaryText = (delegateRes.text ?? '').trim();
    const stderr = (delegateRes.stderr ?? '').trim();
    const resolvedToolCallsCount = Math.max(
      obs.toolCallsCount,
      countDelegateBatchToolEvents(delegateRes.events),
      getStepCollectorStepsSince(stepCollector, stepCheckpoint).filter((s) => s.kind === 'tool').length,
    );
    const {
      usage, resolvedSawStepUsage, resolvedLastStepContextTokens,
      resolvedContextWindowTokens, resolvedStructuredFailure,
    } = resolveFinalDelegateUsageAndFailure({
      delegateRes,
      rawCli,
      resolvedToolCallsCount,
      resumedSession: Boolean(effectiveResumeSessionId) && !recoveredToFreshSession && !clearMismatchedSessionId,
      accumulatedEventUsage: obs.accumulatedEventUsage,
      lastUsageEvent: obs.lastUsageEvent,
      sawStaleUsageEvent: obs.sawStaleUsageEvent,
      directSawStepUsage,
      directLastStepContextTokens,
      directContextWindowTokens,
      directStructuredFailure,
      eventSawStepUsage: obs.eventSawStepUsage,
      eventLastStepContextTokens: obs.eventLastStepContextTokens,
      eventExplicitContextTokens: obs.eventExplicitContextTokens,
      eventContextWindowTokens: obs.eventContextWindowTokens,
      eventStructuredFailure: obs.eventStructuredFailure,
    });
    const rawCapturedSid = extractExternalSessionId(delegateRes) ?? obs.eventCapturedSessionId;
    const usageOwnerSessionId = clearMismatchedSessionId ? (recoveredUsageOwnerSessionId ?? rawCapturedSid) : rawCapturedSid;
    capturedSessionId = clearMismatchedSessionId ? null : rawCapturedSid;
    const accountFatal = delegateRes.aborted && !delegateRes.accountFatal ? null : detectAccountFatal(delegateRes, { errorRules: localRuntime?.errorRules, env });

    const settled = await settleWorkerLifecycleEnd({
      workerLifecycle: ctx.workerLifecycle, actorId: params.actor.id, turnId: params.turnId, leaseEpoch: params.leaseEpoch,
      capturedSessionId, retainedSessionHandle, retainedProcessExited, persistedSessionWatermark: preTurnPersistedWatermark,
      accountFatal, aborted: Boolean(delegateRes.aborted),
      turnAbortSignal: params.turnAbort.signal, timedOut: Boolean(delegateRes.timedOut),
      watchdogTimedOutReason: ctx.watchdogTimedOutReason, getInterruptedReason: () => params.getInterrupted().reason,
    });
    lifecycleSettled = settled.lifecycleSettled;
    retainedSessionHandle = settled.retainedSessionHandle;
    retainedProcessExited = settled.retainedProcessExited;
    pendingAttempt.current = null;

    const resolvedPromptDispatched = directPromptDispatched !== undefined ? directPromptDispatched : obs.rpcPromptDispatched;
    return {
      exitCode: delegateRes.exitCode, timedOut: Boolean(delegateRes.timedOut), aborted: Boolean(delegateRes.aborted),
      durationMs: delegateRes.durationMs || Date.now() - turnStartedAt, primaryText,
      diagText: collectDelegateDiagText(delegateRes, primaryText), stderr, capturedSessionId, usageOwnerSessionId,
      ...(clearMismatchedSessionId ? { resumeSessionMismatched: true } : {}),
      ...(recoveredToFreshSession ? { recoveredToFreshSession: true } : {}),
      usage, ...(discardedAttemptUsages.length > 0 ? { discardedAttemptUsages } : {}),
      lastStepContextTokens: resolvedLastStepContextTokens, sawStepUsage: resolvedSawStepUsage, accountFatal,
      ...(resolvedContextWindowTokens !== undefined ? { contextWindowTokens: resolvedContextWindowTokens } : {}),
      ...(obs.nativeCompaction ? { nativeCompaction: obs.nativeCompaction } : {}),
      promptDispatched: resolvedPromptDispatched,
      ...(directSawSubstantiveTurnOutput !== undefined ? { sawSubstantiveTurnOutput: directSawSubstantiveTurnOutput } : {}),
      ...(delegateRes.exitCode !== 0 && resolvedStructuredFailure ? { structuredFailure: resolvedStructuredFailure } : {}),
      endedByCtxPost: detectEndedByCtxPost(delegateRes, params.store, params.actor.id, turnStartedAt, {
        ...(ctx.preTurnSentMaxSeq !== undefined ? { preTurnSentMaxSeq: ctx.preTurnSentMaxSeq } : {}),
        turnId: params.turnId,
        senderKind: params.actor.kind,
        parentId: params.actor.parentId,
      }),
      streamEventsCount: obs.streamEventsCount, toolCallsCount: resolvedToolCallsCount,
      ...(lastPromptRejectCode ? { promptRejectCode: lastPromptRejectCode } : {}),
      ...(delegateRes.sessionRetained && delegateRes.retainedSessionKey ? { retainedDelegateSessionKey: delegateRes.retainedSessionKey } : {}),
      ...(delegateRes.sessionRetained && delegateRes.runId ? { retainedDelegateRunId: delegateRes.runId } : {}),
      ...(settled.lifecycleState ? { lifecycleState: settled.lifecycleState } : {}),
      ...(settled.activeBackgroundTasks !== undefined ? { activeBackgroundTasks: settled.activeBackgroundTasks } : {}),
    };
  } catch (err) {
    if (pendingAttempt.current) {
      recordDiscardedUsageIfBillable(discardedAttemptUsages, extractDelegateUsage(pendingAttempt.current.res), pendingAttempt.current.ownerSid);
      pendingAttempt.current = null;
    }
    attachDiscardedAttemptUsagesToError(err, discardedAttemptUsages);
    throw err;
  } finally {
    if (ctx.workerLifecycle && !lifecycleSettled) {
      lifecycleSettled = true;
      await ctx.workerLifecycle.onTurnEnd(params.actor.id, {
        turnId: params.turnId, leaseEpoch: params.leaseEpoch, sessionId: capturedSessionId,
        sessionHandle: retainedSessionHandle, processExited: retainedProcessExited,
        persistedSessionWatermark: preTurnPersistedWatermark,
      }).catch(() => {});
    }
  }
}
