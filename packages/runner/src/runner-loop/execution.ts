import path from 'node:path';
import {
  clampSandboxModeWithRolePolicy,
  extractApiModelFromDelegatePrefix,
  resolveActorRoleModelPolicy,
  validateTaskCwd,
} from '../../../platform/src/index.ts';
import { type BoundaryClient, getBoundaryCommitInterruptedReason, type LiveEventPublisher } from '../boundary-client.ts';
import { selectedDiscoveryProject } from '../discovery.ts';
import { ExecdDisconnectedError, isExecdDisconnectError } from '../execd-disconnect.ts';
import {
  normalizeAgyEffort,
  resolveActorRuntimeMode,
  resolveDelegateExecutionOptions,
  runAgyCliTurn,
  runDelegateTurn,
} from '../harness-turn-runner.ts';
import type { TurnFailureSettlementTracker } from '../harness-turn-types.ts';
import { isReadOnlyReleasePath } from '../host-turn-runtime-env.ts';
import { isQuotaOrRateLimitFailure } from '../local-runtime-env.ts';
import {
  classifyError,
  isFatalActorRequestError,
  isModelPermissionError,
  isSpendCheckpointFailure,
  ProviderHttpError,
} from '../pi-core/classify.ts';
import { readRuntimePolicy, resolveActorModel } from '../prompt-builder.ts';
import { runProviderTurn, type TurnProgress, type TurnSimulation } from '../provider-turn.ts';
import { classifyReleaseTurnOutcome } from '../release-turn-outcome.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import type { priorRetryFromKernelAcquire } from '../turn-retry-policy.ts';
import type {
  ChatStop,
  EmitApiReleaseTurnOutcomeFn,
  MakeSummaryFn,
  RunnerLoopConfig,
  TurnOutcomeRef,
  TurnSummary,
} from './types.ts';

export function formatTurnFailureReason(
  error: unknown,
  phase: 'acquire' | 'provider' | 'commit' | 'turn' = 'turn',
): string {
  if (error instanceof ExecdDisconnectedError) return error.message;
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const msg = raw.trim() || 'unknown_error';
  if (phase === 'turn' && isExecdDisconnectError(error)) {
    return /^execd_disconnected\b/i.test(msg) ? msg : `execd_disconnected: ${msg}`;
  }
  if (phase === 'turn' && error && typeof error === 'object' && 'code' in error) {
    const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code.trim() : '';
    if (
      /^(?:WORKTREE_REJECTED|WRITE_SCOPE_VIOLATION|SANDBOX_ERROR|INVALID_PARAMS|INVALID_REQUEST|METHOD_NOT_FOUND|FRAME_TOO_LARGE|UNAUTHORIZED|CONNECTION_FAILED)$/.test(code) &&
      !msg.startsWith(code)
    ) {
      return `${code}: ${msg}`;
    }
  }
  if (phase === 'acquire') return msg.startsWith('acquire_failed') ? msg : `acquire_failed: ${msg}`;
  if (phase === 'provider') {
    const status = error && typeof error === 'object' && 'status' in error ? Number((error as { status?: unknown }).status) : undefined;
    if (status === 404 || (status === undefined && /^(?:404\b)|\b(?:http\s*404|status(?: code)?[:= ]+404|model_404|model_not_found)\b/i.test(msg))) {
      return msg.startsWith('model_404') ? msg : `model_404: ${msg}`;
    }
    const classified = classifyError(error);
    if (classified.kind === 'context_length') return msg.startsWith('context_length') ? msg : `context_length: ${msg}`;
    if (classified.kind === 'auth') {
      if (isModelPermissionError(classified, msg)) {
        return msg.startsWith('model_access_denied') ? msg : `model_access_denied: ${msg}`;
      }
      return msg.startsWith('auth_error') ? msg : `auth_error: ${msg}`;
    }
    const isIncompleteToolHistory =
      /incomplete tool history|tool_history_incomplete|tool_use.*without.*tool_result|tool_result.*without.*tool_use|unexpected `tool_use_id`/i.test(msg);
    if (classified.kind === 'request' || isIncompleteToolHistory) {
      const detail = isIncompleteToolHistory && !/incomplete_tool_history/i.test(msg) ? `incomplete_tool_history: ${msg}` : msg;
      return detail.startsWith('client_400_non_retryable') ? detail : `client_400_non_retryable: ${detail}`;
    }
    return msg.startsWith('provider_error') ? msg : `provider_error: ${msg}`;
  }
  return msg;
}

export async function dispatchTurnExecution(opts: {
  config: RunnerLoopConfig;
  actor: ActorRecord;
  peekedInbox: InboxRecord[];
  store: ReadOnlyLocalStore;
  client: BoundaryClient;
  turnId: string;
  reserveCents: number;
  sealedCalls: number;
  readTraceBodies: Record<string, { text: string; expired: boolean }>;
  activeLeaseEpoch: number | undefined;
  kernelAttemptNum: number | undefined;
  kernelSeqPriorAttempts: Record<number, number> | undefined;
  kernelPriorRetry: ReturnType<typeof priorRetryFromKernelAcquire> | undefined;
  kernelMaxAttempts: number | undefined;
  failureSettlement: TurnFailureSettlementTracker;
  turnAbort: AbortController;
  progress: TurnProgress;
  live: LiveEventPublisher;
  registerStepBoundaryInterrupt: (fn: (reason: string) => void) => void;
  env: NodeJS.ProcessEnv;
  explicitAcquireInboxSeqs: number[] | undefined;
  turnIssueId: string | null;
  turnWallStartedAt: number;
  drainedInboxSeqs: number[];
  isHandshake: boolean;
  makeSummary: MakeSummaryFn;
  emitApiReleaseTurnOutcome: EmitApiReleaseTurnOutcomeFn;
  simulate?: TurnSimulation;
  onEnterExecution: () => void;
  outcomeRef: TurnOutcomeRef;
}): Promise<TurnSummary> {
  const {
    config, actor, peekedInbox, store, client, turnId, reserveCents, sealedCalls, readTraceBodies,
    activeLeaseEpoch, kernelAttemptNum, kernelSeqPriorAttempts, kernelPriorRetry, kernelMaxAttempts,
    failureSettlement, turnAbort, progress, live, registerStepBoundaryInterrupt, env,
    explicitAcquireInboxSeqs, turnIssueId, turnWallStartedAt, drainedInboxSeqs, isHandshake,
    makeSummary, emitApiReleaseTurnOutcome, simulate, onEnterExecution, outcomeRef,
  } = opts;

  // Bind all harnesses to the same claimed batch, lease and retry policy.
  const runtimePolicy = readRuntimePolicy(env, {
    dbPath: config.dbPath,
    policyFilePath: config.policyFilePath,
  });
  const delegateExecOpts = actor.kind === 'worker'
    ? resolveDelegateExecutionOptions(actor, peekedInbox, store)
    : {};
  const effectiveRole = config.role ?? delegateExecOpts.role;
  const rolePolicy = runtimePolicy
    ? resolveActorRoleModelPolicy(runtimePolicy, actor, effectiveRole)
    : undefined;
  const effectiveSandboxMode = clampSandboxModeWithRolePolicy(
    clampSandboxModeWithRolePolicy(config.sandboxMode, delegateExecOpts.sandboxMode),
    rolePolicy?.sandboxMode,
  );
  const modelOverride = config.model?.trim() || undefined;
  const requestedWorktreeRaw = config.worktreePath?.trim() || undefined;
  // Only the local Owner issue delivery carries an execution directory. Never
  // infer it from mutable issue metadata, text, CCs or other actors' payloads.
  let task = peekedInbox.find(m => m.senderId === 'user' && m.kind === 'issue_say' &&
    m.payload.cc !== true && m.payload.taskCwd !== undefined);
  const hint = peekedInbox.find(m => m.senderId === 'system' && m.kind === 'delivery_hint' &&
    m.payload.taskInputSeq !== undefined);
  if (hint) {
    const seq = hint.payload.taskInputSeq;
    const original = typeof seq === 'number' && Number.isSafeInteger(seq)
      ? store.inbox.getBySeqs(actor.id, [seq], { includeDrained: true })[0] : undefined;
    if (!original || original.senderId !== 'user' || original.kind !== 'issue_say' ||
        original.refId !== hint.refId || original.payload.cc === true || original.seq >= hint.seq) {
      throw new Error('Cannot verify the original task directory for a delivery hint');
    }
    task = original;
  }
  let taskCwd: string | undefined;
  if (task) {
    const checked = validateTaskCwd(task.payload.taskCwd, env);
    if (!checked.ok) throw new Error(checked.reason);
    if (actor.kind !== 'root' || peekedInbox.length !== 1 || requestedWorktreeRaw ||
        actor.workspace?.kind === 'worktree' || (actor.workspace?.kind === 'dir' && actor.workspace.writeScope !== undefined) ||
        isReadOnlyReleasePath(checked.resolved, env)) {
      throw new Error('Cannot apply task directory to a mixed batch, restricted workspace or read-only release');
    }
    taskCwd = checked.resolved;
  }
  const candidate = requestedWorktreeRaw ?? taskCwd ?? selectedDiscoveryProject({ actor, peekedInbox, store, env });
  const worktreeOverride = candidate && !isReadOnlyReleasePath(candidate, env) ? path.resolve(candidate) : undefined;
  const effectiveActorBase =
    modelOverride !== undefined || worktreeOverride !== undefined
      ? {
          ...actor,
          ...(modelOverride !== undefined ? { model: modelOverride } : {}),
          ...(worktreeOverride !== undefined
            ? {
                workDir: worktreeOverride,
                ...(taskCwd
                  ? { workspace: { kind: 'dir' as const, root: taskCwd } }
                  : actor.workspace && (actor.workspace.kind === 'worktree' || actor.workspace.kind === 'dir')
                  ? { workspace: { ...actor.workspace, root: worktreeOverride } }
                  : {}),
              }
            : {}),
        }
      : actor;
  const resolvedModelRaw =
    modelOverride ??
    resolveActorModel(effectiveActorBase.model, env, {
      dbPath: config.dbPath,
      policyFilePath: config.policyFilePath,
      settingsPath: config.settingsPath,
      actor: effectiveActorBase,
      role: effectiveRole,
      policy: runtimePolicy,
    });
  const apiFromDelegate = extractApiModelFromDelegatePrefix(resolvedModelRaw);
  const effectiveResolvedModelRaw = apiFromDelegate ?? resolvedModelRaw;
  const isDelegateModel = !apiFromDelegate && effectiveResolvedModelRaw.startsWith('delegate:');
  const effectiveRuntimeMode = isDelegateModel
    ? undefined
    : resolveActorRuntimeMode(effectiveActorBase, {
        explicit: config.runtimeMode, resolvedModel: effectiveResolvedModelRaw,
        settingsPath: config.settingsPath, dbPath: config.dbPath, env,
        policy: runtimePolicy, role: effectiveRole,
      });
  const commonHarness = {
    actor:
      isDelegateModel && !effectiveActorBase.model?.startsWith('delegate:')
        ? { ...effectiveActorBase, model: effectiveResolvedModelRaw }
        : effectiveActorBase,
    peekedInbox, store, client, turnId, reserveCents, committedSeq: progress.committedSeq, sealedCalls, readTraceBodies,
    leaseEpoch: activeLeaseEpoch, kernelAttemptNum, kernelSeqPriorAttempts, kernelPriorRetry, failureSettlement,
    turnAbort, getInterrupted: () => ({ interrupted: progress.interrupted, reason: progress.interruptReason }),
    live, registerStepBoundaryInterrupt, tracesDir: config.tracesDir, sessionId: config.sessionId, env,
    onEngineHaltAlert: config.onEngineHaltAlert, timeoutMs: config.timeoutMs, timeoutPolicy: config.timeoutPolicy,
    harnessRegistry: config.harnessRegistry, harnessDriverId: config.harnessDriverId, runtimeRegistry: config.runtimeRegistry,
    workerLifecycle: config.workerLifecycle, settingsPath: config.settingsPath, policyFilePath: config.policyFilePath,
    dbPath: config.dbPath, compactAtTokens: config.compactAtTokens, sandboxMode: effectiveSandboxMode,
    ...(effectiveRole ? { role: effectiveRole } : {}),
    ...(config.execdClient ? { execdClient: config.execdClient } : {}),
    retryMaxAttempts: kernelMaxAttempts, retryBackoffMs: config.retryBackoffMs,
    retryMaxSameErrorAttempts: config.retryMaxSameErrorAttempts,
  };
  onEnterExecution();
  if (!isDelegateModel && effectiveRuntimeMode === 'api') {
    live.publishRunning(peekedInbox);
    const apiTurnConfig = {
      ...config,
      ...(simulate && config.createToolExecutor ? { toolExecutor: config.createToolExecutor(taskCwd) } : {}),
      ...(explicitAcquireInboxSeqs !== undefined || taskCwd ? { midTurnInjectMode: 'off' as const } : {}),
    };
    const apiSummary = await runProviderTurn({
      selectedProject: requestedWorktreeRaw || (taskCwd && config.createToolExecutor) ? undefined : worktreeOverride,
      ...commonHarness, progress, config: apiTurnConfig, turnIssueId, turnWallStartedAt, drainedInboxSeqs,
      resolvedModelRaw: effectiveResolvedModelRaw, isHandshake, makeSummary, emitApiReleaseTurnOutcome,
      ...(rolePolicy?.effort ? { roleEffort: rolePolicy.effort } : {}),
    }, simulate);
    outcomeRef.lastStatus = apiSummary.status;
    if (apiSummary.status === 'failed' && apiSummary.reason) {
      outcomeRef.lastFailureReason = apiSummary.reason;
    }
    return apiSummary;
  }
  const explicitHarnessEffort = normalizeAgyEffort(config.reasoningEffort);
  const harnessSummary = isDelegateModel
    ? await runDelegateTurn({ ...commonHarness, skillsDirs: config.skillsDirs, onEvent: config.onEvent, delegateExecutor: config.delegateExecutor, requireSandboxedDelegate: config.requireSandboxedDelegate })
    : await runAgyCliTurn({
        ...commonHarness, runtimeMode: effectiveRuntimeMode, skillsDirs: config.skillsDirs, coreConfigPath: config.coreConfigPath,
        onEvent: config.onEvent, executor: config.agyCliExecutor,
        delegateExecutor: config.delegateExecutor,
        ...(explicitHarnessEffort ? { effort: explicitHarnessEffort } : {}),
      });
  outcomeRef.lastStatus = harnessSummary.status;
  if (harnessSummary.status === 'failed' && harnessSummary.reason) {
    outcomeRef.lastFailureReason = harnessSummary.reason;
  }
  return harnessSummary;
}

export async function settleTurnExecutionFailure(opts: {
  error: unknown;
  progress: TurnProgress;
  turnAbort: AbortController;
  turnAcquired: boolean;
  isHandshake: boolean;
  stopped: ChatStop | undefined;
  failureSettlement: TurnFailureSettlementTracker;
  outcomeRef: TurnOutcomeRef;
  emitApiReleaseTurnOutcome: EmitApiReleaseTurnOutcomeFn;
  makeSummary: MakeSummaryFn;
}): Promise<TurnSummary> {
  const {
    error, progress, turnAbort, turnAcquired, isHandshake, stopped,
    failureSettlement, outcomeRef, emitApiReleaseTurnOutcome, makeSummary,
  } = opts;
  outcomeRef.lastStatus = 'failed';
  const checkpointFailed = isSpendCheckpointFailure(error);
  if (checkpointFailed) progress.failurePhase = 'commit';
  const boundaryIntReason = getBoundaryCommitInterruptedReason(error);
  const isAbort =
    boundaryIntReason !== null ||
    (!(error instanceof ExecdDisconnectedError) &&
      !(error instanceof ProviderHttpError) &&
      (progress.interrupted || turnAbort.signal.aborted || (!checkpointFailed && error instanceof Error && error.message.includes('aborted'))));
  outcomeRef.lastStatus = isAbort ? 'interrupted' : 'failed';
  const abortReason = typeof turnAbort.signal.reason === 'string' ? turnAbort.signal.reason : undefined;
  const reason = isAbort && !checkpointFailed
    ? (boundaryIntReason ?? progress.interruptReason ?? abortReason ?? (error instanceof Error ? error.message : 'interrupted'))
    : formatTurnFailureReason(error, progress.failurePhase);
  if (!isAbort) outcomeRef.lastFailureReason = reason;
  const classified = isAbort ? null : classifyError(error);
  const isQuotaOrRateLimit =
    !checkpointFailed && !isAbort &&
    (classified?.kind === 'throttle' || classified?.status === 429 ||
      isQuotaOrRateLimitFailure(reason, error instanceof Error ? error.message : ''));
  const isNonTransientApiError = checkpointFailed ||
    !isAbort &&
    (classified?.status === 404 || classified?.kind === 'auth' || classified?.kind === 'request' ||
      isFatalActorRequestError(error) || /^(?:model_404|model_access_denied|auth_error|client_400_non_retryable):/i.test(reason));
  const isRejectedUpstream401 =
    !isAbort && classified?.kind === 'auth' && classified?.status === 401 &&
    !/\bno\s+api\s+key\b|\bmissing\s+(?:api[_ ]?key|credentials?)\b/i.test(reason);

  const catchOutcome = checkpointFailed
    ? { outcomeClass: 'local_fault' as const, failureKind: 'spend_checkpoint_failed' }
    : classifyReleaseTurnOutcome({
      status: isAbort ? 'interrupted' : 'failed', failed: !isAbort, aborted: isAbort,
      isNonTransientApiError: isNonTransientApiError && !isRejectedUpstream401, isQuotaOrRateLimit,
      httpStatus: classified?.status, credential: isRejectedUpstream401 ? 'rejected' : undefined,
      reason, error, stepsCompleted: progress.stepsCompleted, streamEventsCount: progress.apiStreamEventsCount,
    });
  if (turnAcquired) {
    await emitApiReleaseTurnOutcome(catchOutcome.outcomeClass, catchOutcome.failureKind, progress.finalReplyText ?? reason);
  }
  const effectiveFailureReason =
    failureSettlement.unconfirmed &&
    typeof failureSettlement.reason === 'string' &&
    failureSettlement.reason.startsWith('spend_accounting_ledger_write_failed:')
      ? failureSettlement.reason
      : reason;
  let retryExtra: Partial<TurnSummary> = {};
  // Only the outer provider failure reaches here, after any credential failover.
  const configFailure = classified?.kind === 'throttle' ? undefined
    : classified?.status === 404 ? 'model_404'
    : classified?.kind === 'auth' ? (isModelPermissionError(classified, reason) ? 'model_access_denied' : 'auth_error')
    : classified?.status === undefined && reason.startsWith('model_404:') ? 'model_404'
    : classified?.status === undefined && reason.startsWith('model_access_denied:') ? 'model_access_denied'
    : undefined;
  if (checkpointFailed && progress.settleApiTerminalFailure && turnAcquired) {
    retryExtra = await progress.settleApiTerminalFailure('spend_checkpoint_failed', effectiveFailureReason);
  } else if (configFailure && progress.settleApiTerminalFailure && turnAcquired && !isHandshake &&
      !isAbort && !progress.interrupted && !failureSettlement.unconfirmed && progress.failurePhase === 'provider') {
    retryExtra = await progress.settleApiTerminalFailure(configFailure);
  } else if (isQuotaOrRateLimit && classified?.retryAfterMs !== undefined) {
    retryExtra = { retryAfterMs: classified.retryAfterMs };
  } else if (!stopped && progress.settleApiRetry && turnAcquired && !isNonTransientApiError) {
    retryExtra = await progress.settleApiRetry(isAbort, effectiveFailureReason, isQuotaOrRateLimit, classified?.status);
  } else if (!stopped && turnAcquired && !failureSettlement.unconfirmed) {
    // Ensure any unhandled failure (including Harness exceptions or non-transient API
    // failures before settlement) carries explicit failed/interrupted settlement into finally releaseTurn.
    failureSettlement.unconfirmed = true;
    failureSettlement.outcome = isAbort ? 'interrupted' : 'failed';
    failureSettlement.reason = effectiveFailureReason.slice(0, 240);
  }
  if (!isAbort) outcomeRef.lastFailureReason = retryExtra.reason ?? effectiveFailureReason;
  const catchUsage = progress.getRecordedTurnUsage?.();
  return makeSummary(isAbort ? 'interrupted' : 'failed', {
    reason: effectiveFailureReason,
    finalReplyText: progress.finalReplyText,
    ...(catchUsage ? { usage: catchUsage } : {}),
    ...retryExtra,
  });
}
