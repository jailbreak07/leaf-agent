import { TurnTrace } from './turn-trace.ts';
import { captureWorldRuntime } from './world-capabilities.ts';
import { turnWorkspaceBudget } from './turn-workspace-budget.ts';
import { discoveryProjectRoots } from './discovery.ts';
import {
  formatAgyToolInputDetail, formatAgyToolOutputDetail, readRuntimeSettings, summarizeAgyToolInput,
} from './harness-turn-helpers.ts';
import type {
  BoundaryMessageInput, BoundaryRequest, BoundarySpendAccountingItem, BoundaryTraceInput, BoundaryViewEntryInput,
  InboxPostInput, TurnAttemptStatus, WaitRegisterInput,
} from '../../kernel/src/index.ts';
import {
  isOwnerInboxMessage,
  isSyntheticInboxKind,
  RELEASE_CANARY_ACTOR_ID,
  type PolicyEffortLevel,
} from '../../platform/src/index.ts';
import {
  BoundaryStale, getBoundaryCommitInterruptedReason, groupOwnerThreads, INTERNAL_WORKLOG_META, LiveEventPublisher,
} from './boundary-client.ts';
import {
  extractInboxPayloadText, formatRecoveryNotice, resolveApiReasoningEffort, resolveDelegateExecutionOptions,
  type DelegateUsage,
} from './harness-turn-runner.ts';
import { resolveWorkerPromptMetadata } from './harness-turn-settlement.ts';
import type { HarnessTurnBaseParams, TurnFailureSettlementTracker } from './harness-turn-types.ts';
import { createToolBatch } from './pi-core/calls.ts';
import { classifyError } from './pi-core/classify.ts';
import {
  clearEmittedCompactHints, compactHintMetadata, consumeOneShotCompactHint, readRuntimeCompactAtTokens,
  resolveCompactThresholds, resolveContextWindowTokens, restoreCompactHints, type EmittableCompactHintLevel,
} from './pi-core/compact.ts';
import {
  clearLiveActorContextTelemetry,
  markLiveActorContextTelemetrySettled,
  recordLiveActorContextTelemetry,
} from './live-context-telemetry.ts';
import {
  extractActiveFrozenHead, resolveOrFreezeSessionHead, toPersistedFrozenHead, type FrozenHead,
  type ToolDeclaration,
} from './pi-core/freeze.ts';
import { ContextWindowExceededError, DEFAULT_AISTUDIO_CONTEXT_WINDOW } from './pi-core/key-pool.ts';
import {
  createDefaultMockProvider, stripApiModelPrefix, type ModelMessage, type ModelResponse, type StreamEvent,
} from './pi-core/provider.ts';
import { prepareApiSystemPrompt } from './prompt-builder.ts';
import { prewarmInboxVideoKeyframes, resolveUploadDir } from './inbox-attachments.ts';
import { queryActorLiveBackgroundCommands } from './world-bg-tasks.ts';
import {
  buildWorldSnapshotWithDigest,
  formatCompactBackgroundControlNotice,
} from './world-snapshot.ts';
import { PROVIDER_KIND_ALIASES, resolveConfiguredProviderModel } from './provider-keys-resolver.ts';
import {
  classifyReleaseTurnOutcome, emitReleaseTurnOutcomeBestEffort, HANDSHAKE_SYSTEM_PROMPT,
} from './release-turn-outcome.ts';
import { drainMidTurnInboxIntoLastToolResult, resolveMidTurnInjectMode } from './step-inbox-drain.ts';
import { ReadOnlyLocalStore, type ActorContextSnapshot, type ActorRecord, type InboxRecord } from './store-ro.ts';
import { BUILTIN_TOOL_DECLARATIONS } from './tools/builtin-tools.ts';
import {
  buildInterruptedTurnRecoveryBanner, evaluateApiRootPlainTextFallback, evaluateApiWorkerParentFallback,
  evaluateZeroDeliveryGuard, findPriorTurnRetryFromStore, isMeaningfulInboxDeliveryKind, isUserStopInterruptReason,
  NON_RETRYABLE_ACTOR_STATUSES, ownerReplyThread, resolveEscalationTargetActorId, resolveTurnRetryPolicy,
  type ZeroDeliveryToolStep,
} from './turn-retry-policy.ts';
import {
  commitBoundaryWithConflictRecovery, computeTurnRetryAndDrainDisposition, flushSpendReconciliationFallback,
  hasAccountableUsage, markUnconfirmedFailureSettlement, readWorkspaceDbEpoch, settleApiTurnRetryFailure, type BuildApiStopHistory,
} from './turn-settlement-core.ts';
import {
  classifyTurnErrorCode, computeEarliestInboxCreatedAtMs, createTurnTimingTracker, mergePromptTruncations,
  type PromptTruncationInfo, type TurnTimingTracker,
} from './turn-telemetry.ts';
import { buildApiStepUsageTelemetry, computeCacheHitRate } from './usage-accounting.ts';
import {
  createStepBoundaryInterruptController, createTurnWatchdog, resolveTurnTimeoutPolicy,
  resolveUserInterruptStepGraceMs, type StepBoundaryInterruptController,
} from './turn-watchdog.ts';
import { ownerReplyProgress } from './owner-reply-progress.ts';
import { runBundledPiTurn } from './api-pi-turn.ts';
import { ApiHarnessDriver, type ApiDispatchTools, type ApiGenerate } from './api-harness-driver.ts';
import { nextApiMemory, pinBaseline } from './api-memory.ts';
import { nextApiWorld } from './api-world.ts';
import { compactApiView } from './api-turn-compact.ts';
import {
  appendPendingInboxStepEntries, buildStepRequestMessages, createApiView, estHeadTokens, hydrateTurnContext,
  reconcilePostToolStepCompaction,
} from './api-turn-context.ts';
import { executeStepToolCalls } from './api-turn-tools.ts';
import {
  ApiReplyStreamProjector,
  hasObservedApiSessionToolCall,
  resolveSingleActiveOwnerReplyThread,
} from './api-reply-stream.ts';
import { createRunnerHarnessRegistry } from './harness-native-registry.ts';
import type { RunnerLoopConfig, RunnerToolExecutor, TurnSummary } from './runner-loop.ts';

const DEFAULT_TOOLS: ToolDeclaration[] = [
  {
    name: 'bash', description: 'Run a shell command',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
  {
    name: 'post', description: 'Post a message to parent or user',
    parameters: {
      type: 'object',
      properties: { to: { type: 'string' }, body: { type: 'string' } },
      required: ['to', 'body'],
    },
  },
];

function buildMaxStepsEscalationAlert(params: {
  store: ReadOnlyLocalStore;
  actor: Pick<ActorRecord, 'id' | 'name' | 'kind' | 'parentId'>;
  turnId: string;
  maxSteps: number;
  issueId?: string | null;
  pendingDrainSeqs: readonly number[];
}): InboxPostInput {
  const targetActorId = resolveEscalationTargetActorId(params.store, params.actor);
  const seqKey = params.pendingDrainSeqs.slice(0, 32).join(',') || params.turnId;
  const label = params.actor.name && params.actor.name !== params.actor.id ? `${params.actor.name} (${params.actor.id})` : params.actor.id;
  const isUserTarget = targetActorId === 'user' || targetActorId === 'owner';
  const text = isUserTarget
    ? params.actor.kind === 'root'
      ? `本轮任务步骤过多（已达单轮 ${params.maxSteps} 步上限），系统已自动暂停并恢复待命，不会继续空转。你可以直接发下一条消息让我接着处理，或把任务拆小一点。`
      : `后台任务因单轮步骤达到上限（${params.maxSteps} 步）已自动暂停，不会继续消耗资源。如需继续，可以重新发起该任务。`
    : `ALERT: ${label} hit maxSteps (${params.maxSteps}) without completing its turn; marked non-retryable and placed on hold (ctx actor resume ${params.actor.id} after inspection).`;
  return {
    targetActorId, senderId: params.actor.id, kind: 'alert', readUrgency: 'now',
    dedupKey: `max_steps_reached:${params.actor.id}:${seqKey}${params.issueId ? ':' + params.issueId : ''}`,
    ...(params.issueId ? { refId: params.issueId } : {}),
    payload: {
      ...(params.issueId ? { issueId: params.issueId } : {}),
      event: 'turn.max_steps_reached', priority: 'high', actorId: params.actor.id,
      actorName: params.actor.name, parentId: params.actor.parentId, reason: 'max_steps_reached',
      maxSteps: params.maxSteps, nonRetryable: true, inboxSeqs: [...params.pendingDrainSeqs], text,
    },
  };
}

function attachStepTimingAndMaxStepsMeta(
  assistantStepMsg: BoundaryMessageInput,
  timingTracker: TurnTimingTracker,
  totalToolCallsCount: number,
  promptTruncations: readonly PromptTruncationInfo[],
  hitMaxSteps: boolean,
): void {
  if (!assistantStepMsg.meta) return;
  const stepTiming = timingTracker.finalize({ toolCallCountFloor: totalToolCallsCount });
  assistantStepMsg.meta.timing = stepTiming;
  assistantStepMsg.meta.durationMs = stepTiming.turnWallMs;
  const trunc = mergePromptTruncations(promptTruncations);
  if (trunc) assistantStepMsg.meta.promptTruncation = trunc;
  if (hitMaxSteps) {
    assistantStepMsg.meta.maxStepsReached = true;
    assistantStepMsg.meta.nonRetryable = true;
    assistantStepMsg.meta.errorCode = 'max_steps_reached';
  }
}

export interface TurnProgress {
  stepsCompleted: number;
  committedSeq: number;
  totalToolCallsCount: number;
  apiStreamEventsCount: number;
  interrupted: boolean;
  interruptReason?: string;
  finalReplyText?: string;
  failurePhase: 'acquire' | 'provider' | 'commit' | 'turn';
  apiStepInterrupt?: StepBoundaryInterruptController;
  buildStopHistory?: BuildApiStopHistory;
  settleApiTerminalFailure?: (code: 'auth_error' | 'model_access_denied' | 'model_404' | 'spend_checkpoint_failed', detail?: string) => Promise<Partial<TurnSummary>>;
  settleApiRetry?: (isAbort: boolean, reason: string, isQuotaOrRateLimit: boolean, httpStatus?: number) => Promise<Partial<TurnSummary>>;
  getRecordedTurnUsage?: () => DelegateUsage | undefined;
}

export interface ApiTurnContext extends HarnessTurnBaseParams {
  selectedProject?: string;
  progress: TurnProgress;
  config: RunnerLoopConfig;
  live: LiveEventPublisher;
  registerStepBoundaryInterrupt: NonNullable<HarnessTurnBaseParams['registerStepBoundaryInterrupt']>;
  turnIssueId?: string | null;
  turnWallStartedAt: number;
  failureSettlement: TurnFailureSettlementTracker;
  drainedInboxSeqs: number[];
  resolvedModelRaw: string;
  roleEffort?: PolicyEffortLevel;
  env: NodeJS.ProcessEnv;
  isHandshake: boolean;
  makeSummary: (status: TurnSummary['status'], extra?: Partial<TurnSummary>) => TurnSummary;
  emitApiReleaseTurnOutcome: (
    outcome: Parameters<typeof emitReleaseTurnOutcomeBestEffort>[1]['outcomeClass'],
    failureKind?: string | null, replyExcerpt?: string | null,
  ) => Promise<void>;
}

const tokenFields = ['inputTokens', 'uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;

class WorkspaceBudgetBlocked extends Error {
  readonly code = 'WORKSPACE_BUDGET_BLOCKED';
}

function usageTotals() {
  return { calls: 0, inputTokens: 0, uncachedInputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costCents: 0 };
}

function addUsage(total: ReturnType<typeof usageTotals>, usage: ReturnType<typeof buildApiStepUsageTelemetry>, cost: number) {
  total.calls++;
  total.costCents = Math.round((total.costCents + cost) * 1e6) / 1e6;
  for (const key of tokenFields) {
    total[key] += usage[key];
  }
  total.totalTokens = total.inputTokens + total.outputTokens;
}

function makeAbortError(reason: unknown): Error {
  const msg = typeof reason === 'string' && reason.trim() ? reason.trim() : 'The operation was aborted';
  const err = new Error(msg);
  err.name = 'AbortError';
  return err;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(makeAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export async function runApiHarnessTurn(ctx: ApiTurnContext): Promise<TurnSummary> {
  const { progress, config, store, client, actor, live, turnAbort, registerStepBoundaryInterrupt,
    turnId, turnIssueId, turnWallStartedAt, leaseEpoch: activeLeaseEpoch, failureSettlement, peekedInbox,
    drainedInboxSeqs, readTraceBodies, retryMaxAttempts: kernelMaxAttempts, kernelAttemptNum, kernelPriorRetry,
    kernelSeqPriorAttempts, resolvedModelRaw, env, isHandshake, reserveCents, makeSummary, emitApiReleaseTurnOutcome } = ctx;
  const { crashAt } = config;
  const trace = new TurnTrace(actor, ctx.tracesDir, peekedInbox, turnIssueId);
  const traceFailure = async () => {
    if (!trace.requests.length) return {};
    const msg: BoundaryMessageInput = {
      id: `msg:${turnId}:trace:${progress.committedSeq}`, role: 'assistant', kind: 'error', meta: { failed: true },
    };
    await trace.attach(msg);
    return { messages: [msg] };
  };
  // Freeze the workspace generation before any provider work. Every fallback and
  // telemetry sample from this turn carries this value across a concurrent reset.
  const frozenDbEpoch = readWorkspaceDbEpoch(store.db);
  const spilledTraceIds: string[] = [];
  const apiToolSteps: ZeroDeliveryToolStep[] = [];
  let totalToolErrorsCount = 0;
  // Drain once so a setup error won't loop. A hint alone must not mark the request as read.
  const commitSetupFailure = async (
    idempotencyPrefix: string,
    reason: string,
    hintText: string,
  ): Promise<TurnSummary> => {
    const cliInboxSeqs = peekedInbox
      .filter((item) => item.payload?.source === 'cli')
      .map((item) => item.seq);
    const hasNonCliInbox = peekedInbox.some((item) => item.payload?.source !== 'cli');
    const cliOnly = cliInboxSeqs.length > 0 && !hasNonCliInbox;
    const holdForAutoResume = reason === 'model_not_configured' && !cliOnly;
    const drainSeqs = holdForAutoResume ? cliInboxSeqs : peekedInbox.map((i) => i.seq);
    const effectiveHintText =
      cliOnly && reason === 'model_not_configured'
        ? '尚未完成模型或编程助手配置，本次命令未执行。请先运行 `leaf setup` 完成配置后再重新执行。'
        : hintText;
    const replyTarget = actor.kind === 'root' || !actor.parentId ? 'user' : actor.parentId;
    // One turn can drain multiple questions. Reply once per originating thread,
    // ignoring passive copies and keeping ordinary chat on its own channel.
    const threads = new Set(groupOwnerThreads(peekedInbox).keys());
    if (!threads.size && !peekedInbox.every(item => item.payload?.cc === true)) threads.add(null);
    const outboundInbox = Array.from(threads, issueId => ({
      targetActorId: replyTarget,
      senderId: actor.id,
      kind: issueId ? 'issue_say' : 'message',
      ...(issueId ? { refId: issueId } : {}),
      readUrgency: 'now',
      payload: {
        text: effectiveHintText,
        reason,
        tag: reason,
        ...(cliOnly ? { terminalFailure: true } : {}),
        ...(issueId ? { issueId } : {}),
      },
    } satisfies InboxPostInput));
    for (const outbound of outboundInbox) trace.observeOutbound(outbound);
    const commitReply = await client.commitBoundary({
      ...await traceFailure(),
      actorId: config.actorId,
      turnId,
      ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
      idempotencyKey: `${idempotencyPrefix}:${config.sessionId}:${progress.committedSeq + 1}`,
      ...(holdForAutoResume
        ? (drainSeqs.length > 0 ? { drainInboxSeqs: drainSeqs } : {})
        : { actorStatus: 'idle', drainInboxSeqs: drainSeqs }),
      outboundInbox,
      turnAttemptSettlement: { status: 'failed', hadProgress: false, stepsCompleted: 0, failureReason: reason },
      ...(holdForAutoResume
        ? {
            // Keep the original non-CLI inbox rows pending while setup is incomplete.
            // The fatal quarantine makes the root quiescent, and the
            // settings/CLI setup resume path can wake it once a usable runtime
            // is ready.
            quarantine: { fatal: true, reason, countTowardsGlobalCb: false },
          }
        : {}),
    });
    progress.committedSeq = commitReply.seq;
    if (drainSeqs.length > 0) drainedInboxSeqs.push(...drainSeqs);
    progress.stepsCompleted = 0;
    progress.finalReplyText = effectiveHintText;
    await emitApiReleaseTurnOutcome('local_fault', reason, effectiveHintText);
    return makeSummary('failed', {
      reason,
      finalReplyText: effectiveHintText,
      retryAfterMs: 0,
      ...(holdForAutoResume ? { apiConfigHeld: true } : {}),
    });
  };

  // 4c. Guard against silent DeterministicMockProvider fallback in live local-inline desktop sessions
  //     when no API key and no native CLI runtime have been configured yet.
  const rawActorModelLower = (actor.model ?? '').trim().toLowerCase();
  const explicitMockRequested =
    rawActorModelLower === 'mock' ||
    rawActorModelLower.startsWith('mock/') ||
    env.LEAF_MODEL_PROVIDER?.trim().toLowerCase() === 'mock' ||
    env.LEAF_TEST_FORCE_DRIVER?.trim().toLowerCase() === 'mock';
  if (
    !config.provider &&
    !isHandshake &&
    !explicitMockRequested &&
    (config.rejectUnconfiguredMockFallback === true || env.LEAF_REJECT_MOCK_FALLBACK === '1')
  ) {
    return await commitSetupFailure(
      'unconfigured',
      'model_not_configured',
      '尚未完成模型或编程助手配置；完成配置或登录后将自动继续处理这条消息。',
    );
  }

  const provider = config.provider ?? createDefaultMockProvider(config);

  let effectiveApiModelRaw = resolvedModelRaw;
  // Older Settings saves removed just "api:" from the actor. Require the
  // matching full route on disk before treating a slash as routing syntax.
  if ((actor.kind === 'root') && effectiveApiModelRaw.includes('/') &&
      !/^api:/i.test(effectiveApiModelRaw) && effectiveApiModelRaw === actor.model) {
    const settings = readRuntimeSettings({ settingsPath: config.settingsPath, dbPath: config.dbPath ?? store.dbPath, env });
    const saved = settings[`model.${actor.kind}`];
    if (typeof saved === 'string' && /^api:/i.test(saved.trim()) && stripApiModelPrefix(saved) === effectiveApiModelRaw) {
      effectiveApiModelRaw = saved;
    }
  }

  // 4d. NEVER send placeholder sentinel `mock/leaf-agent` to a real upstream HTTP API provider.
  //     Resolve from provider-keys.json `model` or official provider default; if still unset
  //     (e.g. custom relay or Ollama with 0 pulled models), return an actionable Chinese hint.
  const lowerResolvedApiModel = effectiveApiModelRaw.trim().toLowerCase();
  const isSentinelMockApiModel =
    lowerResolvedApiModel === 'mock' || lowerResolvedApiModel.startsWith('mock/');
  const isBareApiPlaceholderModel =
    lowerResolvedApiModel === 'api' ||
    (lowerResolvedApiModel.startsWith('api:') &&
      !lowerResolvedApiModel.includes('/') &&
      Boolean(PROVIDER_KIND_ALIASES[lowerResolvedApiModel.slice('api:'.length).trim()]));
  if (
    provider.kind !== 'mock' &&
    (isSentinelMockApiModel || isBareApiPlaceholderModel) &&
    !isHandshake &&
    !explicitMockRequested
  ) {
    const normalizedKind = PROVIDER_KIND_ALIASES[provider.kind.trim().toLowerCase()];
    const fallbackApiModel = normalizedKind
      ? resolveConfiguredProviderModel(normalizedKind, env, config.env !== undefined)
      : undefined;
    if (fallbackApiModel) {
      effectiveApiModelRaw = fallbackApiModel;
    } else {
      return await commitSetupFailure(
        'missing-model',
        'model_name_required',
        '尚未设置具体模型名称，暂时无法发起模型调用（尚未向自定义端点发起连接）。\n\n请打开「设置」填写可用的模型名称（例如 Ollama 已拉取的 `qwen3:8b` / `llama3.2`，或服务商提供的模型 ID），保存后重新发送消息。',
      );
    }
  }

  const resolvedModel = stripApiModelPrefix(effectiveApiModelRaw, provider.kind);
  // OAR Pi is the default API execution path. Keep an explicit `0` escape
  // hatch for legacy diagnostics and category-A provider unit tests while
  // making API-key, custom-base-URL, and keyless local turns sandboxed by
  // default.
  const controlledPiAvailable = config.execdClient !== undefined &&
    config.delegateExecutor !== undefined &&
    (config.execdClient as unknown) === (config.delegateExecutor as unknown);
  if (env.LEAF_API_VIA_OAR_PI !== '0' && controlledPiAvailable && provider.kind !== 'mock' &&
      !isHandshake && !explicitMockRequested) {
    return runBundledPiTurn(ctx, trace, provider, resolvedModel);
  }

  // Hydrate active view_entries and read referenced tool traces locally
  progress.apiStepInterrupt = createStepBoundaryInterruptController(resolveUserInterruptStepGraceMs(env), (reason) => {
    // A follow-up may arrive while the provider is still unwinding an explicit stop.
    if (turnAbort.signal.aborted && isUserStopInterruptReason(progress.interruptReason)) return;
    progress.interrupted = true;
    progress.interruptReason = reason;
    if (!turnAbort.signal.aborted) turnAbort.abort(reason);
  });
  registerStepBoundaryInterrupt((reason) => {
    if (
      reason === 'user_input_interrupt' &&
      resolveMidTurnInjectMode({
        explicit: config.midTurnInjectMode,
        settingsPath: config.settingsPath,
        dbPath: config.dbPath,
        env,
      }) === 'tool_result_note'
    ) {
      return;
    }
    progress.apiStepInterrupt!.requestInterrupt(reason);
  });
  await prewarmInboxVideoKeyframes(peekedInbox, store.actors.get(config.actorId) ?? undefined, resolveUploadDir({ dbPath: store.dbPath, env }));
  const hydrated = hydrateTurnContext({ trace, store, actorId: config.actorId, peekedInbox, readTraceBodies, env });
  const { modelMessages, viewMetaSnapshots } = hydrated;
  const view = createApiView(hydrated);

  const apiPendingSeqs = peekedInbox.map((i) => i.seq);
  const apiRetryPolicy = resolveTurnRetryPolicy({
    maxAttempts: kernelMaxAttempts,
    backoffMs: config.retryBackoffMs,
    maxConsecutiveSameErrorAttempts: config.retryMaxSameErrorAttempts,
    env,
  });
  const apiPriorRetry =
    kernelPriorRetry !== undefined
      ? kernelPriorRetry
      : findPriorTurnRetryFromStore(store, config.actorId, apiPendingSeqs);
  const apiCurrentAttempt =
    kernelAttemptNum !== undefined ? kernelAttemptNum : (apiPriorRetry?.attempt ?? 0) + 1;
  const apiFailedPriorSeqs = apiPriorRetry
    ? apiPriorRetry.inboxSeqs.filter((s) => apiPendingSeqs.includes(s))
    : [];
  if (actor.kind === 'root' && apiFailedPriorSeqs.length) {
    const pending = store.inbox.retryReplyStates(actor.id, apiFailedPriorSeqs).flatMap(state => state.pending);
    const consumed = store.inbox.getBySeqs(actor.id, pending, { includeDrained: true }).filter(row => row.drainedAt !== null);
    if (consumed.length) live.publishRunning(consumed);
  }
  const apiRecoveryBanner = apiPriorRetry
    ? `${formatRecoveryNotice({ reason: 'turn_retry' })}\n${buildInterruptedTurnRecoveryBanner({
        attempt: apiCurrentAttempt, maxAttempts: apiRetryPolicy.maxAttempts,
        priorReason: apiPriorRetry.reason,
        inboxSeqs: apiFailedPriorSeqs.length > 0 ? apiFailedPriorSeqs : apiPendingSeqs,
        interrupted: apiPriorRetry.interrupted,
        ...(apiPriorRetry.perSeqPrior ? { perSeqPrior: apiPriorRetry.perSeqPrior } : {}),
      })}`
    : null;

  if (crashAt === 'after_peek_before_reserve') process.kill(process.pid, 'SIGKILL');

  // 5. Byte-exact session head restore/verify (or fresh freeze on new session / compact / rotation)
  const { compactAnchorId, stored: rawStoredFrozenHead } = extractActiveFrozenHead(viewMetaSnapshots);
  // Older heads only recorded the workspace in the leading identity block.
  const storedWorkDir = rawStoredFrozenHead?.workDir !== undefined
    ? rawStoredFrozenHead.workDir
    : rawStoredFrozenHead?.system.split('\n\n', 1)[0]?.match(/^- Working directory: (.+)$/m)?.[1] ?? null;
  const storedFrozenHead = isHandshake || storedWorkDir !== (actor.workDir || null) ? null : rawStoredFrozenHead;
  const resolvedTools = isHandshake
    ? []
    : (config.tools ?? (config.toolExecutor ? BUILTIN_TOOL_DECLARATIONS : DEFAULT_TOOLS));
  const apiPromptTruncations: PromptTruncationInfo[] = [];
  const apiTimingTracker = createTurnTimingTracker({
    turnStartedAtMs: turnWallStartedAt,
    earliestInboxCreatedAtMs: computeEarliestInboxCreatedAtMs(peekedInbox),
  });
  const effectiveApiSandboxMode = ctx.sandboxMode ?? config.sandboxMode;
  const apiWorkerMeta = resolveWorkerPromptMetadata(actor, store, { sandboxMode: effectiveApiSandboxMode });
  const preparePrompt = (model: string) =>
    isHandshake
      ? { pinnedNotesHash: undefined, deliverablesDirs: [] as string[], build: () => HANDSHAKE_SYSTEM_PROMPT }
      : prepareApiSystemPrompt({
          actor, model, store, env,
          workerScope: apiWorkerMeta.workerScope,
          sandboxMode: effectiveApiSandboxMode,
          skillsDirs: config.skillsDirs, coreConfigPath: config.coreConfigPath,
          onTruncation: (info) => apiPromptTruncations.push(info),
        });
  // Only sample pins at turn/compact boundaries, never between tool steps.
  // Visible changes append to the turn, leaving the system and cache key intact.
  let prompt = preparePrompt(resolvedModel);
  const storedWorkerDeliverablesDirs =
    actor.kind === 'worker' && storedFrozenHead
      ? Array.from(
          (storedFrozenHead.system.split(/\n\n<(?:user-profile|memory|skills)>/, 1)[0] ?? storedFrozenHead.system).matchAll(
            /^- Deliverables dir(?: \([^)]+\))?: (.+)$/gm,
          ),
          (m) => m[1]!,
        )
      : null;
  const workerDeliverablesMatch =
    storedWorkerDeliverablesDirs === null ||
    (storedWorkerDeliverablesDirs.length === prompt.deliverablesDirs.length &&
      storedWorkerDeliverablesDirs.every((dir, idx) => dir === prompt.deliverablesDirs[idx]));
  const canReuseStoredSystem = storedFrozenHead?.spec.model === resolvedModel
    && workerDeliverablesMatch;
  const assembledSystem = canReuseStoredSystem ? storedFrozenHead.system : prompt.build();
  // Some callers reuse the same base ID across turns. Never assign its old
  // provider cache key to a different system prompt in the active history.
  const fallbackSessionId = rawStoredFrozenHead && viewMetaSnapshots.some((entry) => entry.meta?.sessionId === config.sessionId)
    ? `${config.sessionId}:t${turnId}` : config.sessionId;
  let frozenResolved = resolveOrFreezeSessionHead({
    actorId: config.actorId, fallbackSessionId, model: resolvedModel,
    system: assembledSystem, tools: resolvedTools, toolChoice: 'auto', stored: storedFrozenHead,
  });
  if (!frozenResolved.restored && canReuseStoredSystem) {
    frozenResolved = resolveOrFreezeSessionHead({
      actorId: config.actorId, fallbackSessionId, model: resolvedModel,
      system: prompt.build(), tools: resolvedTools, toolChoice: 'auto', stored: null,
    });
  }
  let frozen = frozenResolved.head;
  let effectiveSessionId = frozen.spec.sessionId;
  let activeCompactAnchorId = compactAnchorId;
  let frozenPersisted = frozenResolved.restored && canReuseStoredSystem;
  // A new model/tool/workspace head already contains the current pins. Never
  // reapply a superseded head's memory changes over this new snapshot.
  for (let i = modelMessages.length - 1; i >= 0; --i) {
    const memory = modelMessages[i]!.apiMemory;
    if (memory && (!frozenPersisted || memory.sessionId !== effectiveSessionId)) modelMessages.splice(i, 1);
  }
  // Resolve the model window before constructing any assistant metadata. Every
  // persisted assistant row carries this value when known, so actor.ps can use
  // the newest row directly instead of replaying the actor's full history.
  const contextWindowTokens = resolveContextWindowTokens({
    explicit: config.contextWindowTokens, env, providerKind: provider.kind, model: frozen.spec.model, defaultAiStudioWindow: DEFAULT_AISTUDIO_CONTEXT_WINDOW,
  });

  const resetFrozenHeadAfterCompact = (fallbackSessionId: string, anchorId: string): FrozenHead => {
    prompt = preparePrompt(frozen.spec.model);
    const freshHead = resolveOrFreezeSessionHead({
      actorId: config.actorId, fallbackSessionId, model: frozen.spec.model,
      system: prompt.build(), tools: frozen.tools, toolChoice: frozen.spec.toolChoice, stored: null,
    });
    frozen = freshHead.head;
    effectiveSessionId = frozen.spec.sessionId;
    activeCompactAnchorId = anchorId;
    frozenPersisted = false;
    return frozen;
  };

  let pendingDrainSeqs = peekedInbox.map((i) => i.seq);
  let pendingMidTurnDrainSeqs: number[] = [];
  const claimedInboxBySeq = new Map<number, InboxRecord>(peekedInbox.map((rec) => [rec.seq, rec]));
  // A question can arrive while the model is generating an earlier reply.
  // Only posts after the first request that includes that question can count.
  const sampledAfter = new Map<number, number>();
  const replyProgress = (
    sent = store.inbox.sentSince(actor.id, turnWallStartedAt), outbound?: InboxPostInput[], pendingWaits?: WaitRegisterInput[],
  ) =>
    ownerReplyProgress({
      store, actor, turnId, leaseEpoch: activeLeaseEpoch, startedAt: turnWallStartedAt,
      inputs: peekedInbox, retrySeqs: apiFailedPriorSeqs, sampledAfter, sent, outbound, pendingWaits,
    });
  const seenInboxSeqs = new Set<number>(pendingDrainSeqs);

  // Derive pending inbox claims from ALL undrained seqs (initial turn claims AND
  // unsampled mid-turn injected updates) so Step 2+ rebase or intermediate external compact always
  // re-presents still-undrained claims until a task model call actually samples them!
  const resolvePendingInboxRecords = (): InboxRecord[] => {
    const seqSet = new Set<number>([
      ...pendingDrainSeqs,
      ...pendingMidTurnDrainSeqs,
      ...view.pendingInboxPersist.map((u) => u.seq),
    ]);
    if (seqSet.size === 0) return [];
    const seqs = [...seqSet].sort((a, b) => a - b);
    const bySeq = new Map(store.inbox.getBySeqs(config.actorId, seqs).map(r => [r.seq, r]));
    return seqs.map(s => bySeq.get(s) ?? claimedInboxBySeq.get(s)).filter((r): r is InboxRecord => Boolean(r));
  };

  const failureTargets = (failedSeqs: number[]) => {
    const root = actor.kind === 'root';
    // A later step can fail after the original questions were drained, or after new input arrived.
    let threads = groupOwnerThreads(root ? peekedInbox : []);
    if (root && pendingMidTurnDrainSeqs.length) {
      const pendingThreads = groupOwnerThreads(resolvePendingInboxRecords());
      if (pendingThreads.size) threads = pendingThreads;
    }
    const failed = new Set(failedSeqs);
    return threads.size
      ? Array.from(threads, ([issueId, rows]) => ({ issueId, seqs: rows.map(row => row.seq).filter(seq => failed.has(seq)) }))
      : [{ issueId: turnIssueId, seqs: failedSeqs }];
  };

  progress.settleApiTerminalFailure = async (code, detail) => {
    // Console can resend a failed message but cannot resume a held root. Background
    // assignments stay pending for the parent to resume after fixing configuration.
    // A checkpoint failure follows a potentially paid call. Replaying the
    // message after a cooldown could charge it again, even on a worker.
    const accounting = code === 'spend_checkpoint_failed';
    const drain = actor.kind === 'root' || accounting;
    const failedSeqs = [...new Set([...pendingDrainSeqs, ...pendingMidTurnDrainSeqs])];
    const targets = failureTargets(failedSeqs);
    const targetActorId = resolveEscalationTargetActorId(store, actor);
    const reason = accounting
      ? '本地用量记账未获确认，模型请求可能已产生费用'
      : code === 'model_404'
        ? '模型或聊天接口未找到（404），请检查设置中的 API 地址和模型名称'
        : code === 'model_access_denied'
          ? '当前密钥无权调用所选模型（403），请切换其他可用模型或检查服务商后台的模型权限'
          : 'API 认证失败（401），请检查设置中的密钥是否正确或已过期';
    const text = accounting
      ? `${actor.name || actor.id} 的${reason}。已停止自动重试，请先核对费用。`
      : drain
        ? `${reason}。已停止重试，修正后请重新发送消息。`
        : `${actor.name || actor.id} 已暂停。${reason}。修正后请恢复该任务，无需重发。`;
    const failureReason = detail ?? `${code}: ${reason}`;
    // Commit the disposition and alert under the same lease before releasing
    // the actor. A separate daemon-side backoff would allow a second claim.
    const commitTerminal = async (payload: BoundaryRequest) => {
      const submit = () => commitBoundaryWithConflictRecovery({
        client, store, actorId: actor.id, abortOnActorStatuses: NON_RETRYABLE_ACTOR_STATUSES, payload,
      });
      // A lost reply can hide a successful commit. Retry with the identical
      // key and payload while the lease is active, never after interruption.
      const result = await submit();
      return accounting && result.outcome === 'failed' ? submit() : result;
    };
    const terminalOutbound: InboxPostInput[] = targets.map(({ issueId, seqs }) => ({
      targetActorId, senderId: actor.id, kind: 'alert', readUrgency: 'now',
      dedupKey: `api-config:${actor.id}:${code}:${seqs.slice(0, 32).join(',') || turnId}:${issueId ?? 'main'}`,
      ...(issueId ? { refId: issueId } : {}),
      payload: {
        event: drain ? 'turn.retry_exhausted' : 'runner.actor.fatal_held', priority: 'high',
        actorId: actor.id, actorKind: actor.kind, tag: code, reason, text,
        ...(drain ? { inboxSeqs: seqs, attempts: apiCurrentAttempt, maxAttempts: apiRetryPolicy.maxAttempts }
          : { held: true, severity: 'critical' }),
        ...(issueId ? { issueId } : {}),
      },
    }));
    for (const outbound of terminalOutbound) trace.observeOutbound(outbound);
    const terminal: BoundaryRequest = {
      ...await traceFailure(),
      actorId: actor.id, turnId, ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
      idempotencyKey: `api-config:${actor.id}:${turnId}`, expectedSyncSeq: view.actorSyncSeq,
      turnAttemptSettlement: { status: drain && !accounting ? 'exhausted' : 'failed', failureReason: failureReason.slice(0, 240) },
      ...(drain
        ? { actorStatus: 'idle', drainInboxSeqs: failedSeqs }
        : { quarantine: { fatal: true, reason, countTowardsGlobalCb: false } }),
      outboundInbox: terminalOutbound,
    };
    let result = await commitTerminal(terminal);
    if (accounting && result.outcome === 'failed') {
      // A failing alert insert rolls back the drain too. Keep the failure
      // visible in the attempt ledger even when the inbox cannot accept alerts.
      result = await commitTerminal({
        ...terminal, idempotencyKey: `spend-stop:${actor.id}:${turnId}`, outboundInbox: undefined,
        turnAttemptSettlement: { status: 'failed', failureReason: `alert_unconfirmed: ${failureReason}`.slice(0, 240) },
      });
      console.warn(`[leaf-runner] spend_checkpoint_alert_unconfirmed actor=${actor.id} turn=${turnId} drain=${result.outcome}`);
    }
    if (result.outcome !== 'committed') {
      markUnconfirmedFailureSettlement(failureSettlement, { outcome: 'failed', reason: failureReason });
      return { reason: failureReason };
    }
    progress.committedSeq = result.reply.seq;
    if (drain) {
      drainedInboxSeqs.push(...failedSeqs);
      if (accounting) return { reason: failureReason, retryExhausted: true };
      return { reason: failureReason, retryExhausted: true, retryAttempt: apiCurrentAttempt, retryMaxAttempts: apiRetryPolicy.maxAttempts };
    }
    await client.request({ op: 'actor.patch', actorId: actor.id, patch: {
      statusLine: `[${code === 'model_404' || code === 'model_access_denied' ? code : 'turn_failed'}] ${reason}`,
    } }).catch(() => {});
    return { reason: failureReason, apiConfigHeld: true };
  };

  const assistantSessionMeta = (persistHead: boolean) => ({
    turnId, runtimeMode: 'api', model: frozen.spec.model, ...(turnIssueId ? { issueId: turnIssueId } : {}),
    sessionId: effectiveSessionId, prefixHash: frozen.spec.prefixHash,
    ...(contextWindowTokens > 0 ? { contextWindowTokens } : {}),
    ...(!frozenPersisted && persistHead
      ? { frozenHead: toPersistedFrozenHead(
          frozen, activeCompactAnchorId, actor.workDir || null, prompt.pinnedNotesHash,
          'memories' in prompt ? pinBaseline(prompt.memories()) : undefined,
        ) }
      : {}),
  });
  // The provider can throw on cancellation without ever returning a ModelResponse.
  // Keep only the current task stream, never reasoning, tool arguments or compact output.
  let partialText = '';
  const singleOwnerReplyThread = resolveSingleActiveOwnerReplyThread(peekedInbox, isSyntheticInboxKind);
  const isPlainTextStreamProvider = provider.localFree === true;
  let observedSessionToolCall = hasObservedApiSessionToolCall(viewMetaSnapshots, frozen.spec.model);
  const replyStream = new ApiReplyStreamProjector({
    live,
    actorId: actor.id,
    actorKind: actor.kind,
    isHandshake,
    defaultReplyIssueId: singleOwnerReplyThread.hasSingleOwnerThread
      ? singleOwnerReplyThread.issueId
      : (turnIssueId ?? null),
    canStreamPlainTextStep: () =>
      actor.kind === 'root' &&
      !isHandshake &&
      actor.id !== RELEASE_CANARY_ACTOR_ID &&
      isPlainTextStreamProvider &&
      !observedSessionToolCall &&
      singleOwnerReplyThread.hasSingleOwnerThread &&
      progress.stepsCompleted === 0 &&
      progress.totalToolCallsCount === 0 &&
      totalToolErrorsCount === 0 &&
      apiToolSteps.length === 0 &&
      !store.inbox.sentSince(actor.id, turnWallStartedAt).some((m) => isMeaningfulInboxDeliveryKind(m.kind)),
  });
  let kernelCancelledStop: { reason: string; seqs: number[]; issueId?: string | null } | null = null;
  let userStopReplyEmitted = false;
  const emitUserStopReplyIfNeeded = async (
    candidateSeqs: readonly number[],
    explicitStopIssueId?: string | null,
  ): Promise<void> => {
    if (
      userStopReplyEmitted ||
      isHandshake ||
      actor.id === RELEASE_CANARY_ACTOR_ID ||
      (actor.kind !== 'root')
    ) {
      return;
    }
    const uniqueSeqs = [...new Set(candidateSeqs)].filter((s) => Number.isInteger(s) && s > 0);
    if (uniqueSeqs.length === 0) return;
    const drainedRows = store.inbox
      .getBySeqs(actor.id, uniqueSeqs, { includeDrained: true })
      .filter((r) => r.drainedAt != null);
    const activeOwnerRows = drainedRows.filter(
      (r) =>
        isOwnerInboxMessage({ senderId: r.senderId, kind: r.kind }) &&
        r.payload?.cc !== true &&
        !isSyntheticInboxKind(r.kind) &&
        r.payload?.cancelled !== true &&
        r.payload?.cancelled !== 1,
    );
    if (activeOwnerRows.length === 0) return;
    const threads = groupOwnerThreads(activeOwnerRows);
    if (threads.size === 0) return;
    userStopReplyEmitted = true;
    const sentDuringTurn = store.inbox.sentSince(actor.id, turnWallStartedAt);
    const undrainedThreads = groupOwnerThreads(
      store.inbox
        .peek(actor.id, 64)
        .filter(
          (r) =>
            isOwnerInboxMessage({ senderId: r.senderId, kind: r.kind }) &&
            r.payload?.cc !== true &&
            !isSyntheticInboxKind(r.kind),
        ),
    );
    for (const [issueId, rows] of threads) {
      if (explicitStopIssueId !== undefined && issueId !== (explicitStopIssueId ?? null)) continue;
      const maxStoppedSeq = Math.max(...rows.map((r) => r.seq));
      const visiblePartial = replyStream.getVisiblePartial(issueId).trimEnd();
      // Don't synthesize a receipt for a post whose destination is pending or belongs elsewhere.
      if (!visiblePartial && replyStream.blocksStopFallback(issueId)) continue;
      const hasNewerQueuedOwnerMsg = (undrainedThreads.get(issueId) ?? []).some((r) => r.seq > maxStoppedSeq);
      if (hasNewerQueuedOwnerMsg) continue;
      const alreadyReplied = sentDuringTurn.some(
        (m) => ownerReplyThread(m) === issueId && (m.seq === undefined || m.seq > maxStoppedSeq),
      );
      if (!visiblePartial && alreadyReplied) continue;
      const text = visiblePartial ? `${visiblePartial}\n\n*（已停止回复）*` : '*（已停止回复）*';
      await client
        .postInbox({
          targetActorId: 'user',
          senderId: actor.id,
          kind: issueId ? 'issue_say' : 'message',
          readUrgency: 'now',
          ...(issueId ? { refId: issueId } : {}),
          dedupKey: `api_user_stop_reply:${actor.id}:${turnId}:${issueId ?? 'main'}`,
          payload: {
            text,
            turnId,
            stopped: true,
            ...(issueId ? { issueId } : {}),
          },
        })
        .catch(() => {});
    }
  };
  const buildStopHistory = progress.buildStopHistory = (seqs: readonly number[]) => {
    const selected = new Set(seqs);
    const messages: BoundaryMessageInput[] = [];
    const viewEntries: BoundaryViewEntryInput[] = [];
    const { contextGeneration, viewWatermarkPos } = view.snapshot;
    const nextPos = appendPendingInboxStepEntries(
      view.pendingInboxPersist.filter(item => selected.has(item.seq)), messages, viewEntries, viewWatermarkPos + 1,
    );
    const stopIssueId = turnIssueId ?? null;
    const scopedReplyPartial = replyStream.getVisiblePartial(stopIssueId);
    const stopPartial = replyStream.blocksStopFallback(stopIssueId)
      ? scopedReplyPartial
      : (partialText || scopedReplyPartial);
    if (stopPartial) {
      const id = `msg:${turnId}:partial`;
      const tokenCount = Math.ceil(Buffer.byteLength(stopPartial, 'utf8') / 4);
      messages.push({
        id, role: 'assistant', kind: 'assistant', summary: stopPartial, tokenCount,
        meta: { ...assistantSessionMeta(true), aborted: true, stopReason: 'aborted', toolCalls: [] },
      });
      viewEntries.push({ entryId: id, entryKind: 'assistant', position: nextPos, active: true, tokenCount });
    }
    return { messages, viewEntries, expectedContextGeneration: contextGeneration, expectedViewWatermark: viewWatermarkPos };
  };

  const settleApiRetry = progress.settleApiRetry = async (
    isAbort: boolean, reason: string, isQuotaOrRateLimit: boolean, httpStatus?: number,
  ): Promise<Partial<TurnSummary>> => {
    const errorCode = classifyTurnErrorCode({
      mode: 'api', aborted: isAbort, failed: !isAbort,
      isQuotaOrRateLimit, interruptReason: isAbort ? reason : undefined,
      reason, httpStatus, streamEventsCount: progress.apiStreamEventsCount,
    });
    const minRetryMatch = !isAbort ? /;\s*earliest retry in (\d+)ms\b/i.exec(reason) : null;
    const minRetryMs = minRetryMatch ? Number.parseInt(minRetryMatch[1]!, 10) : 0;
    const effectiveRetryPolicy =
      minRetryMs > 0
        ? { ...apiRetryPolicy, backoffMs: apiRetryPolicy.backoffMs.map((ms) => Math.max(ms, minRetryMs)) }
        : apiRetryPolicy;
    const settled = await settleApiTurnRetryFailure({
      ownerReplyState: actor.kind === 'root' ? replyProgress()?.state : undefined,
      trace, actor, peekedInbox, pendingDrainSeqs, store, client, buildStopHistory,
      sessionId: config.sessionId, turnId,
      ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
      committedSeq: progress.committedSeq, actorSyncSeq: view.actorSyncSeq,
      currentAttempt: apiCurrentAttempt,
      ...(kernelSeqPriorAttempts ? { seqPriorAttempts: kernelSeqPriorAttempts } : {}),
      retryPolicy: effectiveRetryPolicy, priorRetry: apiPriorRetry ?? null,
      hadProgress: progress.stepsCompleted > 0 || progress.totalToolCallsCount > 0,
      detail: reason, isAbort, reason, isQuotaOrRateLimit, issueId: turnIssueId, errorCode,
      timing: apiTimingTracker.finalize({ toolCallCountFloor: progress.totalToolCallsCount }),
      promptTruncation: mergePromptTruncations(apiPromptTruncations),
    });
    progress.committedSeq = settled.committedSeq;
    if (settled.drainedSeqs.length > 0) drainedInboxSeqs.push(...settled.drainedSeqs);
    if (settled.committed && isAbort && isUserStopInterruptReason(reason)) {
      await emitUserStopReplyIfNeeded([...drainedInboxSeqs, ...settled.drainedSeqs]);
    }
    if (!settled.committed) {
      failureSettlement.unconfirmed = true;
      failureSettlement.outcome = isAbort ? 'interrupted' : 'failed';
      failureSettlement.reason = reason.slice(0, 240);
    }
    return {
      ...(settled.retryAfterMs !== undefined ? { retryAfterMs: settled.retryAfterMs } : {}),
      ...(settled.quarantinedAtCommit
        ? {
            quarantinedAtCommit: true,
            ...(settled.quarantinedBackoffMs !== undefined ? { quarantinedBackoffMs: settled.quarantinedBackoffMs } : {}),
          }
        : {}),
      ...(settled.retryAttempt !== undefined
        ? {
            retryAttempt: settled.retryAttempt,
            retryMaxAttempts: settled.retryMaxAttempts,
            retryExhausted: settled.retryExhausted,
            ...(settled.retryCircuitBreakerTripped ? { retryCircuitBreakerTripped: true } : {}),
          }
        : {}),
    };
  };

  const envMaxSteps = Number.parseInt(env.LEAF_RUNNER_MAX_STEPS ?? '', 10);
  const maxLoopSteps = Math.max(1, config.maxSteps ?? config.mockSteps ?? (Number.isFinite(envMaxSteps) && envMaxSteps > 0 ? envMaxSteps : 64));
  const apiReasoningEffort = resolveApiReasoningEffort({
    explicit: config.reasoningEffort,
    roleEffort: ctx.roleEffort,
    settingsPath: config.settingsPath,
    dbPath: config.dbPath,
    env,
  });
  const getCompactThresholds = () =>
    resolveCompactThresholds({
      contextWindowTokens,
      compactAtTokens: readRuntimeCompactAtTokens({
        explicit: config.compactAtTokens, settingsPath: config.settingsPath, policyFilePath: config.policyFilePath, dbPath: config.dbPath, env,
      }),
    });

  const compactHintsEmitted: EmittableCompactHintLevel[] = [];
  const compactHintScopeKey = `${config.dbPath}::${config.actorId}`;
  restoreCompactHints(store, config.actorId, compactHintScopeKey, activeCompactAnchorId || 'genesis');
  const rehydrateAfterCompact = (opts: {
    preservePending: boolean;
    sessionTag: string;
    fallbackCompactBoundaryId?: string;
    extraTailMessages?: readonly ModelMessage[];
    minSyncSeq?: number;
  }) => {
    clearEmittedCompactHints(compactHintScopeKey);
    const rehydrated = hydrateTurnContext({
      trace, store,
      actorId: config.actorId,
      peekedInbox: opts.preservePending ? resolvePendingInboxRecords() : [],
      hiddenStopEntryIds: view.hiddenStopEntryIds,
      readTraceBodies,
      env,
    });
    let freshMessages: ModelMessage[] = rehydrated.modelMessages;
    if (freshMessages.length === 0 && opts.fallbackCompactBoundaryId) {
      const compactMsg = store.messages.get(opts.fallbackCompactBoundaryId);
      const fallbackCompact = `${formatRecoveryNotice({ reason: 'compact_handoff', boundary: opts.fallbackCompactBoundaryId, tsMs: compactMsg?.createdAt })}\n<compact-handoff>\nContext compacted.\n</compact-handoff>`;
      trace.handoff(fallbackCompact);
      freshMessages = [{ role: 'user', content: fallbackCompact }];
    }
    modelMessages.splice(0, modelMessages.length, ...freshMessages, ...(opts.extraTailMessages ?? []));
    if (opts.preservePending) {
      view.pendingInboxPersist = rehydrated.pendingInboxPersist;
    }
    view.snapshot = rehydrated.snapshot;
    resetFrozenHeadAfterCompact(opts.sessionTag, view.snapshot.compactBoundaryId);
    view.nextViewPos = view.snapshot.viewWatermarkPos + 1;
    view.actorSyncSeq =
      opts.minSyncSeq !== undefined
        ? Math.max(opts.minSyncSeq, view.snapshot.actorVersion)
        : view.snapshot.actorVersion;
    return rehydrated;
  };
  const turn = usageTotals();
  let lastContextTokens = 0;
  let skipInterruptRetrySettlement = false;
  const interrupt = (reason: string, skipRetry = true) => {
    progress.interrupted = true;
    progress.interruptReason = reason;
    skipInterruptRetrySettlement = skipRetry;
    return 'stop' as const;
  };
  const buildTurnUsageSummary = (): DelegateUsage | undefined => turn.calls ? {
    inputTokens: turn.inputTokens, outputTokens: turn.outputTokens, totalTokens: turn.totalTokens,
    ...(turn.cacheReadTokens ? { cacheReadTokens: turn.cacheReadTokens } : {}),
    ...(turn.cacheWriteTokens ? { cacheWriteTokens: turn.cacheWriteTokens } : {}),
    ...(lastContextTokens ? { contextTokens: lastContextTokens } : {}),
    costCents: turn.costCents,
  } : undefined;
  progress.getRecordedTurnUsage = buildTurnUsageSummary;

  const onStreamEvent = (ev: StreamEvent) => {
    watchdog.onActivity();
    progress.apiStreamEventsCount++;
    if (ev.type === 'thinking_delta' || ev.type === 'text_delta' || ev.type === 'tool_call_delta') {
      apiTimingTracker.markFirstStreamEvent();
    }
    if (ev.type === 'stream_reset') {
      partialText = '';
      replyStream.onStreamReset();
    } else if (ev.type === 'thinking_delta') replyStream.onThinkingDelta(ev.text);
    else if (ev.type === 'text_delta') {
      partialText += ev.text;
      replyStream.onTextDelta(ev.text);
    } else if (ev.type === 'tool_call_delta') {
      observedSessionToolCall = true;
      replyStream.onToolCallDelta(ev.callId, ev.tool, ev.argsDelta);
    }
    if (config.onEvent) { try { config.onEvent(ev); } catch { /* Non-blocking event sink */ } }
  };

  // Honor unified turn timeout policy (`timeoutMs`, `effort`, `timeoutPolicy`, env)
  // and wire TurnWatchdog so stalled API providers or tools cannot be kept alive indefinitely
  // by lease heartbeats.
  const inboxExecOpts = resolveDelegateExecutionOptions(actor, peekedInbox, store);
  const isPersistentEffort = inboxExecOpts.effort === 'persistent';
  const effectiveHardTimeoutMs = inboxExecOpts.timeoutMs ?? ctx.timeoutMs ?? config.timeoutMs;
  const timeoutPolicy =
    ctx.timeoutPolicy ??
    config.timeoutPolicy ??
    resolveTurnTimeoutPolicy(env, {
      ...(effectiveHardTimeoutMs !== undefined ? { hardTurnTimeoutMs: effectiveHardTimeoutMs } : {}),
      ...(isPersistentEffort ? { persistent: true } : {}),
    });
  const minPolicyTimeoutMs = Math.min(
    timeoutPolicy.setupTimeoutMs,
    timeoutPolicy.idleNoOutputTimeoutMs,
    timeoutPolicy.activeToolGraceMs,
    timeoutPolicy.hardTurnTimeoutMs,
  );
  const watchdogAbort = new AbortController();
  const watchdog = createTurnWatchdog(
    timeoutPolicy,
    (reason) => {
      progress.interrupted = true;
      progress.interruptReason = reason;
      if (!watchdogAbort.signal.aborted) watchdogAbort.abort(reason);
      if (!turnAbort.signal.aborted) turnAbort.abort(reason);
    },
    { checkIntervalMs: Math.max(25, Math.min(1_000, Math.floor(minPolicyTimeoutMs / 4))) },
  );

  // Unique per-execution accounting scope so two executions sharing the same
  // `sessionId` (even with different `initialBatchSeq`) can NEVER collide on `accountingId`.
  const acctExecScope = `${config.sessionId}:${turnId}:e${activeLeaseEpoch ?? 0}`;

  // Durably checkpoint billable provider spend BEFORE any subsequent provider call.
  // Throws a tagged `SPEND_CHECKPOINT_FAILED` error on non-interrupt SQL/RPC failures so the
  // turn aborts immediately instead of swallowing the error and calling the provider again.
  const checkpointSpendItemOrThrow = async (
    item: BoundarySpendAccountingItem,
  ): Promise<{ ok: true } | { ok: false; interruptReason: string }> => {
    if (!hasAccountableUsage(item)) return { ok: true };
    try {
      const chkReply = await client.commitBoundary({
        actorId: config.actorId,
        turnId,
        ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
        idempotencyKey: `acct-checkpoint:${item.accountingId}`,
        spendItems: [item],
      });
      view.actorSyncSeq = Math.max(view.actorSyncSeq, chkReply.seq);
      return { ok: true };
    } catch (chkErr) {
      const chkInt = getBoundaryCommitInterruptedReason(chkErr);
      if (chkInt) {
        return { ok: false, interruptReason: chkInt };
      }
      const wrapped = new Error(
        `Durable spend checkpoint failed for ${item.accountingId}: ${chkErr instanceof Error ? chkErr.message : String(chkErr)}`,
      ) as Error & { code?: string; cause?: unknown };
      wrapped.code = 'SPEND_CHECKPOINT_FAILED';
      wrapped.cause = chkErr;
      throw wrapped;
    }
  };

  const summarize = (status: TurnSummary['status'], extra: Partial<TurnSummary> = {}) => {
    const usage = buildTurnUsageSummary();
    return makeSummary(status, {
      sessionId: effectiveSessionId, finalReplyText: progress.finalReplyText, frozenPrefixHash: frozen.spec.prefixHash,
      ...(usage ? { usage } : {}), ...extra,
    });
  };

  const workspace = turnWorkspaceBudget(ctx, provider.localFree ? 'local_free' : 'billed');
  const executeStep = async (step: number, invoke: ApiGenerate, dispatch: ApiDispatchTools): Promise<'continue' | 'stop' | TurnSummary> => {
    if (progress.interrupted || turnAbort.signal.aborted) {
      const abortReason = progress.interruptReason ?? (typeof turnAbort.signal.reason === 'string' ? turnAbort.signal.reason : 'interrupted');
      const retryExtra = await settleApiRetry(true, abortReason, false);
      return summarize('interrupted', { reason: abortReason, ...retryExtra });
    }

    const reason = await workspace.reserve();
    if (reason) return summarize('blocked', { reason, workspaceBudgetBlocked: true });

    if (actor.kind === 'root' && pendingMidTurnDrainSeqs.length) {
      live.publishRunning(store.inbox.getBySeqs(actor.id, pendingMidTurnDrainSeqs));
      const through = store.inbox.latestSeq();
      for (const seq of pendingMidTurnDrainSeqs) if (!sampledAfter.has(seq)) sampledAfter.set(seq, through);
    }
    const reservationId = `${acctExecScope}:step:${step}`;
    const reserve = await client.reserveBudget(config.actorId, reservationId, reserveCents);
    if (!reserve.ok) return summarize('blocked', { reason: reserve.reason ?? 'budget_exceeded' });

    let settledByCommit = false;

    const stepUsage = usageTotals(), compact = usageTotals(), discarded = usageTotals();
    const stepSpendItems: BoundarySpendAccountingItem[] = [];
    // Preparation can yield to another worker's settlement, even before the
    // first request. Check immediately before dispatch, including retries.
    let dispatchedAt = 0;
    const beforeDispatch = () => {
      const blocked = workspace.check();
      if (blocked) throw new WorkspaceBudgetBlocked(blocked);
      dispatchedAt = Date.now();
    };
    const withAccounting = (
      onFailedAttemptUsage: (usage: ModelResponse['usage']) => Promise<void>,
      compactRequest = false,
    ): ApiGenerate => async request => {
      // Keep the initial check for providers without attempt hooks. pi-ai also
      // invokes beforeAttempt for each retry within this same logical call.
      beforeDispatch();
      let sealUsage: (() => Promise<void>) | undefined;
      if ('memories' in prompt) trace.memories = prompt.memories();
      let current = trace.api(request, compactRequest);
      try {
        const response = await invoke({
          ...request, onFailedAttemptUsage,
          beforeAttempt: seal => {
            if (sealUsage) {
              beforeDispatch();
              current = trace.api(request, compactRequest);
            }
            sealUsage = seal;
          },
          onEvent: event => {
            trace.apiEvent(current, event);
            request.onEvent?.(event);
          },
          onPayload: async (payload, model) => {
            const next = await request.onPayload?.(payload, model);
            // The SDK model object also contains transport credentials.
            const { headers: _headers, apiKey: _apiKey, ...body } = next ?? payload;
            current.historyAndTools.payload = JSON.parse(JSON.stringify(body));
            return next;
          },
        });
        trace.apiResult(current, response);
        return response;
      } catch (err) {
        // Join the same checkpoint on every exit, including external aborts and
        // watchdog races. A failed checkpoint takes precedence over cancellation.
        await sealUsage?.();
        throw err;
      }
    };
    const recordSpend = (usage: ModelResponse['usage'], kind: BoundarySpendAccountingItem['kind'], suffix: string) => {
      const telemetry = buildApiStepUsageTelemetry(usage);
      const rawCost = usage.rawCostCents ?? usage.costCents;
      const item: BoundarySpendAccountingItem = {
        accountingId: `acct:${acctExecScope}:s${step}:${suffix}`, kind, costCents: usage.costCents,
        inputTokens: telemetry.inputTokens, outputTokens: telemetry.outputTokens,
        ...(rawCost > 0 || (usage.billingMode && telemetry.totalTokens > 0) ? {
          apiUsage: {
            costMicrocents: Math.round(rawCost * 1e6), occurredAt: dispatchedAt,
            ...(usage.billingMode === 'local_free' ? { localFree: true } : {}),
            ...(usage.pricingUnknown ? { pricingUnknown: true } : {}),
            model: frozen.spec.model, ...(turnIssueId ? { issueId: turnIssueId } : {}),
            cacheReadTokens: telemetry.cacheReadTokens, cacheWriteTokens: telemetry.cacheWriteTokens,
          },
        } : {}),
      };
      stepSpendItems.push(item);
      addUsage(turn, telemetry, rawCost);
      addUsage(stepUsage, telemetry, rawCost);
      return { telemetry, item, rawCost };
    };
    const checkpoint = async (item: BoundarySpendAccountingItem) => {
      const chk = await checkpointSpendItemOrThrow(item);
      if (!chk.ok) {
        progress.interrupted = true;
        progress.interruptReason = chk.interruptReason;
        throw Object.assign(new Error(chk.interruptReason), { code: 'SPEND_CHECKPOINT_FAILED' });
      }
    };
    const checkpointCompact = async (usage: ModelResponse['usage']) => {
      const { telemetry, item, rawCost } = recordSpend(usage, 'auto_compact', `cmp${view.autoCompactCount}:c${compact.calls + 1}`);
      addUsage(compact, telemetry, rawCost);
      await checkpoint(item);
    };
    const generate = withAccounting(async usage => {
      const { item } = recordSpend(usage, 'main', `failed${stepUsage.calls + 1}`);
      await checkpoint(item);
    });
    const runAutoCompact = (
      stepRecoveryBanner: string | null,
      reactive = false,
      worldBlockForBudget: string | null = null,
    ) => compactApiView({
      ctx, trace, view, modelMessages, frozen, contextWindowTokens, compactHintScopeKey, resetFrozenHeadAfterCompact,
      resolvePendingInboxRecords, providerKind: provider.kind, step, stepRecoveryBanner, reactive,
      worldBlockForBudget,
      generate: withAccounting(checkpointCompact, true), checkpoint: checkpointCompact,
    });
    try {
      // 6a. Context pressure check + model invocation with single auto-compact retry
      const stepRecoveryBanner = step === 1 ? apiRecoveryBanner : null;
      const sampleWorld = async () => {
        if (isHandshake) return null;
        const backgroundCommands = await queryActorLiveBackgroundCommands({
          actor, execdClient: config.execdClient, delegateExecutor: config.delegateExecutor, env,
        });
        return buildWorldSnapshotWithDigest(store, actor, {
          runtime: actor.kind === 'root' ? captureWorldRuntime(ctx) : undefined,
          ...(backgroundCommands ? { backgroundCommands } : {}),
        });
      };
      const hadCompactWithoutPostCompactAssistant = Boolean(
        activeCompactAnchorId && activeCompactAnchorId !== 'genesis' && !frozenPersisted &&
          !modelMessages.some((m) => m.role === 'assistant'),
      );
      let compactedThisStep = false;
      // A normal tool continuation observes neither SQLite world churn nor
      // execd. A reset head needs a baseline even when compact ran as a tool.
      let stepWorldSnap = step === 1 || !frozenPersisted || pendingMidTurnDrainSeqs.length
        ? await sampleWorld() : null;
      let worldUpdate = nextApiWorld(modelMessages, stepWorldSnap, view.snapshot.compactBoundaryId);
      let memoryUpdate = step === 1 && frozenPersisted && storedFrozenHead && 'memories' in prompt
        ? nextApiMemory(modelMessages, storedFrozenHead, view.snapshot.compactBoundaryId, prompt.memories())
        : undefined;
      let notices: ModelMessage[] = [];
      const estTokens = estHeadTokens(
        buildStepRequestMessages(modelMessages, worldUpdate?.content, memoryUpdate?.content, stepRecoveryBanner),
        frozen,
      );
      const pressure = consumeOneShotCompactHint({
        scopeKey: compactHintScopeKey,
        compactBoundary: activeCompactAnchorId || 'genesis',
        currentTokens: estTokens,
        contextWindowTokens,
        thresholds: getCompactThresholds(),
      });
      let stepCompactHint: string | null = null;
      const hasVisibleHistory = store.view.entries(config.actorId, true)
        .some(entry => !view.hiddenStopEntryIds.has(entry.entryId));
      // Never proactively summarize away a fitting initial inbox batch when there is zero
      // prior active-view history to compact — send the fitting batch verbatim so standalone
      // Owner STOP/directives are never lost before the model sees them.
      const skipProactiveEmptyHistoryCompact =
        step === 1 &&
        !hasVisibleHistory &&
        estTokens <= contextWindowTokens;
      if (pressure.level === 'auto_100' && !skipProactiveEmptyHistoryCompact) {
        stepWorldSnap ??= await sampleWorld();
        await runAutoCompact(stepRecoveryBanner, false, stepWorldSnap?.block ?? null);
        compactedThisStep = true;
      } else if (
        (pressure.level === 'hint_65' || pressure.level === 'hint_80' || pressure.level === 'hint_90') &&
        pressure.hintText
      ) {
        stepCompactHint = pressure.hintText;
        compactHintsEmitted.push(pressure.level);
      }

      const sampleLiveSnapshot = () => store.readActorContextSnapshot(config.actorId);
      // Bind preRequestSnapshot strictly to the exact atomic snapshot captured
      // when `modelMessages` / `FrozenHead` were hydrated (or committed by runAutoCompact / prior step).
      // NEVER independently re-sample contextGeneration after hydration.
      let preRequestSnapshot: ActorContextSnapshot = view.snapshot;
      view.actorSyncSeq = preRequestSnapshot.actorVersion;

      let stepModelCallSeq = 0;
      const callModel = async (): Promise<ModelResponse> => {
        partialText = '';
        replyStream.resetForStep();
        progress.failurePhase = 'provider';
        stepModelCallSeq += 1;
        apiTimingTracker.markSpawnReady();
        apiTimingTracker.markPromptDispatched();
        // Rebase only after a view change. A discarded attempt never advances history.
        if (compactedThisStep || stepModelCallSeq > 1) {
          if (stepModelCallSeq > 1 && !compactedThisStep) stepWorldSnap = await sampleWorld();
          memoryUpdate = undefined;
          worldUpdate = nextApiWorld(modelMessages, stepWorldSnap, preRequestSnapshot.compactBoundaryId);
        }
        trace.worldSnapshot = worldUpdate?.content ?? null;
        const stepCompactBgNotice =
          !isHandshake && (compactedThisStep || hadCompactWithoutPostCompactAssistant)
            ? formatCompactBackgroundControlNotice(stepWorldSnap)
            : null;
        notices = buildStepRequestMessages([], stepRecoveryBanner, stepCompactHint, stepCompactBgNotice);
        const history = [...modelMessages];
        if (worldUpdate) history.push(worldUpdate);
        if (memoryUpdate) history.push(memoryUpdate);
        history.push(...notices);
        const result = await generate({
          model: frozen.spec.model, sessionId: effectiveSessionId, system: frozen.system,
          messages: history,
          tools: frozen.tools, toolChoice: frozen.spec.toolChoice, stream: true, onEvent: onStreamEvent,
          ...(apiReasoningEffort ? { reasoningEffort: apiReasoningEffort } : {}),
        });
        if (result.timing?.firstEventAtMs != null) apiTimingTracker.markFirstStreamEvent(result.timing.firstEventAtMs);
        if (result.stopReason === 'aborted' && !turnAbort.signal.aborted) turnAbort.abort('provider_aborted');
        progress.failurePhase = 'turn';
        if (isUserStopInterruptReason(progress.interruptReason) && !result.text && partialText) {
          return { ...result, text: partialText };
        }
        return result;
      };

      let response: ModelResponse;
      try {
        response = await callModel();
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const isMissingPiAi =
          (err && typeof err === 'object' && (err as { code?: unknown }).code === 'PI_AI_NOT_INSTALLED') ||
          /Cannot resolve @earendil-works\/pi-ai/i.test(errMsg);
        if (isMissingPiAi && progress.stepsCompleted === 0 && !isHandshake && !turnAbort.signal.aborted) {
          return await commitSetupFailure(
            'missing-pi-ai',
            'pi_ai_not_installed',
            '当前已配置 API 模式，但缺少可选依赖包 `@earendil-works/pi-ai`，暂时无法调用模型 API。\n\n请在终端运行 `npm install @earendil-works/pi-ai`（或设置环境变量 `LEAF_PI_AI_PATH`）后重启 `leaf up`；或者运行 `leaf setup --runtime auto` 改用本机已登录的编程 CLI（Claude Code / Codex / Antigravity / OpenCode / Devin）。',
          );
        }
        const isCtxExceeded = err instanceof ContextWindowExceededError || classifyError(err).kind === 'context_length';
        if (!isCtxExceeded || compactedThisStep || turnAbort.signal.aborted) throw err;
        partialText = '';
        replyStream.resetForStep();
        stepWorldSnap ??= await sampleWorld();
        await runAutoCompact(stepRecoveryBanner, true, stepWorldSnap?.block ?? null);
        compactedThisStep = true; stepCompactHint = null;
        preRequestSnapshot = view.snapshot;
        view.actorSyncSeq = preRequestSnapshot.actorVersion;
        response = await callModel();
      }

      const recordDiscardedStaleUsage = ({ telemetry, item, rawCost }: ReturnType<typeof recordSpend>) => {
        addUsage(discarded, telemetry, rawCost);
        item.kind = 'discarded_stale';
        return item;
      };
      // Register main provider response's stable accountingId BEFORE `sampleLiveSnapshot()` so even
      // `SQLITE_BUSY` during snapshot sampling (or 2x STALE / handshake failure) can NEVER leak spend.
      let currentMainSpend = recordSpend(response.usage, 'main', `call${stepModelCallSeq}`);

      // A generation change invalidates the response. Checkpoint its spend
      // before rehydrating undrained claims and sampling once more.
      let postModelSnapshot = sampleLiveSnapshot();
      const compactedDuringModelCall = () => postModelSnapshot.contextGeneration !== preRequestSnapshot.contextGeneration ||
        (postModelSnapshot.compactBoundaryId !== 'genesis' && postModelSnapshot.compactBoundaryId !== preRequestSnapshot.compactBoundaryId);
      if (compactedDuringModelCall() && !progress.interrupted && !turnAbort.signal.aborted) {
        partialText = '';
        replyStream.resetForStep();
        const discardedItem = recordDiscardedStaleUsage(currentMainSpend);
        const chk = await checkpointSpendItemOrThrow(discardedItem);
        if (!chk.ok) return interrupt(chk.interruptReason);
        const rehydrated = rehydrateAfterCompact({
          preservePending: true,
          sessionTag: `${config.sessionId}:c${step}:rehydrate`,
        });
        preRequestSnapshot = rehydrated.snapshot;
        stepCompactHint = null;

        response = await callModel();
        currentMainSpend = recordSpend(response.usage, 'main', `call${stepModelCallSeq}`);
        postModelSnapshot = sampleLiveSnapshot();
      }

      // A second generation change releases the batch without dispatch or drain.
      if (compactedDuringModelCall()) {
        recordDiscardedStaleUsage(currentMainSpend);
        const nextBatchSeq = progress.committedSeq + 1;
        try {
          const acctReply = await client.commitBoundary({
            actorId: config.actorId,
            turnId,
            ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
            idempotencyKey: `batch:${config.sessionId}:${nextBatchSeq}`,
            expectedSyncSeq: postModelSnapshot.actorVersion,
            expectedContextGeneration: postModelSnapshot.contextGeneration,
            reservationId,
            actualCostCents: stepUsage.costCents,
            ...(stepSpendItems.length > 0 ? { spendItems: [...stepSpendItems] } : {}),
            actorStatus: 'idle',
            turnAttemptSettlement: {
              status: 'released',
              hadProgress: progress.stepsCompleted > 0 || progress.totalToolCallsCount > 0,
              stepsCompleted: progress.stepsCompleted,
              failureReason: 'compacted_during_model_call',
            },
          });
          settledByCommit = true;
          progress.committedSeq = nextBatchSeq;
          view.actorSyncSeq = acctReply.seq;
        } catch (acctErr) {
          const acctInt = getBoundaryCommitInterruptedReason(acctErr);
          if (!acctInt && !(acctErr instanceof BoundaryStale)) {
            throw acctErr;
          }
        }
        return interrupt('context_compacted_conflict');
      }

      const mainUsageTelemetry = currentMainSpend.telemetry;
      const stepCostCents = stepUsage.costCents;
      const mainSpendItem = currentMainSpend.item;

      // A length limit invalidates the entire batch, even calls with complete arguments.
      if (response.stopReason === 'length' && response.toolCalls.length > 0) {
        response = { ...response, toolCalls: [] };
      }
      progress.totalToolCallsCount += response.toolCalls.length;
      if (response.toolCalls.length > 0) {
        observedSessionToolCall = true;
      }
      if (isHandshake && response.toolCalls.length > 0) {
        progress.finalReplyText = response.text;
        const nextBatchSeq = progress.committedSeq + 1;
        try {
          const hsReply = await client.commitBoundary({
            actorId: config.actorId,
            turnId,
            ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
            idempotencyKey: `batch:${config.sessionId}:${nextBatchSeq}`,
            reservationId,
            actualCostCents: stepCostCents,
            spendItems: [...stepSpendItems],
            actorStatus: 'idle',
            drainInboxSeqs: pendingDrainSeqs.length > 0 ? pendingDrainSeqs : undefined,
            turnAttemptSettlement: {
              status: 'failed',
              hadProgress: false,
              stepsCompleted: 0,
              failureReason: 'tool_call_during_handshake',
            },
          });
          settledByCommit = true;
          progress.committedSeq = nextBatchSeq;
          view.actorSyncSeq = hsReply.seq;
          if (pendingDrainSeqs.length > 0) {
            drainedInboxSeqs.push(...pendingDrainSeqs);
            pendingDrainSeqs = [];
          }
        } catch {
          failureSettlement.unconfirmed = true;
          failureSettlement.outcome = 'failed';
          failureSettlement.reason = 'tool_call_during_handshake';
        }
        await emitApiReleaseTurnOutcome('local_fault', 'tool_call_during_handshake', response.text);
        return summarize('failed', {
          reason: 'tool_call_during_handshake',
          ...(progress.apiStreamEventsCount > 0 ? { streamEventsCount: progress.apiStreamEventsCount } : {}),
        });
      }

      // Scope reused session IDs to the execution while keeping retries idempotent.
      const initialBatchOffset = Math.max(0, Math.floor(config.initialBatchSeq ?? 0));
      const baseAssistantId = `msg:${config.sessionId}:a${step}`;
      const existingAssistant = store.messages.get(baseAssistantId);
      const msgScopeSuffix =
        initialBatchOffset > 0 || (existingAssistant && existingAssistant.turnId !== turnId)
          ? `t${turnId}:e${activeLeaseEpoch ?? 0}:b${initialBatchOffset}`
          : '';
      const assistantId = msgScopeSuffix ? `msg:${config.sessionId}:${msgScopeSuffix}:a${step}` : baseAssistantId;
      const preStepCompactId = preRequestSnapshot.compactBoundaryId;
      const preStepContextGeneration = preRequestSnapshot.contextGeneration;
      const batch = createToolBatch(assistantId);
      const stepMessages: BoundaryMessageInput[] = [];
      const stepViewEntries: BoundaryViewEntryInput[] = [];
      const isStepInterruptedPreTool = progress.interrupted || turnAbort.signal.aborted;
      const isOutputTruncated = !isStepInterruptedPreTool && response.stopReason === 'length';
      if (!isOutputTruncated && view.pendingInboxPersist.length > 0) {
        view.nextViewPos = appendPendingInboxStepEntries(view.pendingInboxPersist, stepMessages, stepViewEntries, view.nextViewPos);
      }
      lastContextTokens = mainUsageTelemetry.contextTokens;
      if (!isHandshake && lastContextTokens > 0) {
        recordLiveActorContextTelemetry({
          actorId: config.actorId,
          dbPath: config.dbPath,
          contextTokens: lastContextTokens,
          contextWindowTokens,
          compactBoundary: activeCompactAnchorId || 'genesis',
          turnId,
          ...(frozenDbEpoch ? { dbEpoch: frozenDbEpoch } : {}),
          env,
        });
      }
      // Sum all billable calls, but context occupancy is only the last prompt.
      const usageTelemetry = { ...mainUsageTelemetry };
      if (stepUsage.calls > 1) {
        for (const key of tokenFields) usageTelemetry[key] = stepUsage[key];
        usageTelemetry.totalTokens = stepUsage.totalTokens;
        usageTelemetry.cacheHitRate = computeCacheHitRate(usageTelemetry);
      }
      const stepBillingMode = response.usage.billingMode;
      const completed = !isOutputTruncated && response.stopReason !== 'aborted';
      const replay = completed && response.replay;
      const assistantStepMsg: BoundaryMessageInput = {
        id: assistantId, role: 'assistant', kind: 'assistant',
        summary: response.text, tokenCount: response.usage.outputTokens, costCents: stepCostCents,
        meta: {
          ...assistantSessionMeta(!isOutputTruncated),
          ...compactHintMetadata(compactHintScopeKey, activeCompactAnchorId || 'genesis'),
          ...(stepBillingMode ? { billingMode: stepBillingMode } : {}),
          ...(stepBillingMode === 'local_free' ? { localFree: true } : {}),
          stopReason: response.stopReason,
          ...(isOutputTruncated
            ? {
                outputTruncated: true,
                failed: true,
                errorCode: 'output_truncated' as const,
              }
            : {}),
          toolCalls: response.toolCalls,
          ...(replay ? { replay } : {}),
          ...(completed && worldUpdate ? { apiWorld: worldUpdate } : {}),
          ...(completed && memoryUpdate ? { apiMemory: memoryUpdate } : {}),
          ...(completed && notices.length ? {
            apiNotices: { boundary: preStepCompactId, texts: notices.map(m => m.content) },
          } : {}),
          usage: usageTelemetry, contextTokens: usageTelemetry.contextTokens,
          inputTokens: usageTelemetry.inputTokens, uncachedInputTokens: usageTelemetry.uncachedInputTokens,
          outputTokens: usageTelemetry.outputTokens, cacheReadTokens: usageTelemetry.cacheReadTokens,
          cacheWriteTokens: usageTelemetry.cacheWriteTokens, cacheHitRate: usageTelemetry.cacheHitRate,
          ...(compact.calls ? { autoCompactUsage: compact } : {}),
          ...(discarded.calls ? { discardedStaleCallUsage: discarded } : {}),
        },
      };
      stepMessages.push(assistantStepMsg);
      if (!isOutputTruncated) {
        stepViewEntries.push({
          entryId: assistantId, entryKind: 'assistant', position: view.nextViewPos++, active: true, tokenCount: response.usage.outputTokens,
        });
        if (completed) {
          if (worldUpdate) modelMessages.push(worldUpdate);
          if (memoryUpdate) modelMessages.push(memoryUpdate);
          modelMessages.push(...notices);
        }
        modelMessages.push({ role: 'assistant', content: response.text,
          ...(replay ? { replay } : {}), toolCalls: response.toolCalls });
      }

      // 6c. Execute tool calls with live + timing telemetry
      const stepTraces: BoundaryTraceInput[] = [];
      const stepOutboundInbox: InboxPostInput[] = [];
      const stepWaits: WaitRegisterInput[] = [];
      live.flush();
      const baseToolExecutor = config.toolExecutor;
      if (crashAt === 'after_reserve_before_commit' && step === 1) process.kill(process.pid, 'SIGKILL');
      // Spend must be durable before arming the tool lease.
      if (response.toolCalls.length > 0) {
        const mainChk = await checkpointSpendItemOrThrow(mainSpendItem);
        if (!mainChk.ok) {
          return interrupt(mainChk.interruptReason);
        }
      }
      // Arm authoritative execution lease on tool executor strictly inside `try/finally`.
      const toolRuntimeEnv = baseToolExecutor?.runtime?.env;
      const prevToolTurnId = toolRuntimeEnv?.LEAF_TURN_ID;
      const prevToolLeaseEpoch = toolRuntimeEnv?.LEAF_LEASE_EPOCH;
      const liveToolExec = baseToolExecutor
        ? ({
            executeCall: async (b, tc, sig) => {
              const rawArgs = tc.args && typeof tc.args === 'object' ? (tc.args as Record<string, unknown>) : tc.args;
              const toolDetail = formatAgyToolInputDetail(tc.tool, undefined, rawArgs);
              const toolSummary = summarizeAgyToolInput(tc.tool, rawArgs);
              live.emit({
                kind: 'tool_start', toolName: tc.tool, ...(toolDetail ? { text: toolDetail } : {}),
                meta: { callId: tc.callId, ...(toolSummary ? { summary: toolSummary } : {}) },
              });
              apiTimingTracker.onToolStart(tc.callId);
              watchdog.onToolStart(tc.callId);
              progress.apiStepInterrupt?.onToolStart(tc.callId);
              try {
                const toolSignal = sig ?? turnAbort.signal;
                const out = await raceWithAbort(baseToolExecutor.executeCall(b, tc, toolSignal), watchdogAbort.signal);
                const boundedOutput = formatAgyToolOutputDetail(undefined, out.record.text);
                if (out.record.isError) {
                  totalToolErrorsCount += 1;
                }
                apiToolSteps.push({
                  kind: 'tool',
                  status: out.record.isError ? 'error' : 'done',
                  toolName: tc.tool,
                  ...(toolSummary ? { summary: toolSummary } : {}),
                  ...(toolDetail ? { detail: toolDetail } : {}),
                  ...(boundedOutput ? { output: boundedOutput } : {}),
                });
                const exitCode = typeof out.record.meta?.exitCode === 'number'
                  ? out.record.meta.exitCode : out.record.isError ? 1 : 0;
                live.emit({
                  kind: 'tool_end', toolName: tc.tool, exitCode,
                  ...(boundedOutput ? { text: boundedOutput } : {}),
                  meta: { callId: tc.callId, isError: out.record.isError },
                });
                return out;
              } finally {
                watchdog.onToolEnd(tc.callId);
                apiTimingTracker.onToolEnd(tc.callId);
                progress.apiStepInterrupt?.onToolEnd(tc.callId);
              }
            },
          } satisfies RunnerToolExecutor)
        : undefined;
      let toolOutcome: Awaited<ReturnType<typeof executeStepToolCalls>>;
      try {
        if (typeof baseToolExecutor?.setExecutionLease === 'function') {
          baseToolExecutor.setExecutionLease({
            turnId,
            ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
          }, discoveryProjectRoots(ctx), ctx.selectedProject);
        } else if (toolRuntimeEnv) {
          toolRuntimeEnv.LEAF_TURN_ID = turnId;
          if (activeLeaseEpoch !== undefined) {
            toolRuntimeEnv.LEAF_LEASE_EPOCH = String(activeLeaseEpoch);
          }
        }
        if (!liveToolExec) {
          for (const tc of response.toolCalls) {
            const rawArgs = tc.args && typeof tc.args === 'object' ? (tc.args as Record<string, unknown>) : tc.args;
            const toolDetail = formatAgyToolInputDetail(tc.tool, undefined, rawArgs);
            const toolSummary = summarizeAgyToolInput(tc.tool, rawArgs);
            live.emit({
              kind: 'tool_start', toolName: tc.tool, ...(toolDetail ? { text: toolDetail } : {}),
              meta: { callId: tc.callId, ...(toolSummary ? { summary: toolSummary } : {}) },
            });
            apiTimingTracker.onToolStart(tc.callId);
            watchdog.onToolStart(tc.callId);
          }
        }
        toolOutcome = await executeStepToolCalls({
          sessionId: config.sessionId,
          ...(msgScopeSuffix ? { msgScopeSuffix } : {}),
          trace, step, batch, dispatch, toolCalls: response.toolCalls, toolExecutor: liveToolExec,
          turnAbort, getInterrupted: () => ({ interrupted: progress.interrupted, reason: progress.interruptReason }),
          stepMessages, stepViewEntries, stepTraces, stepOutboundInbox, stepWaits, spilledTraceIds,
          modelMessages, nextViewPos: view.nextViewPos, execdReconnectBackoffMs: config.execdReconnectBackoffMs,
          onExecdReconnect: (info) =>
            live.emit({ kind: 'status', text: 'reconnecting_execd', toolName: info.tool, meta: info }),
        });
      } finally {
        if (!liveToolExec) {
          for (const tc of response.toolCalls) {
            watchdog.onToolEnd(tc.callId);
            apiTimingTracker.onToolEnd(tc.callId);
            live.emit({ kind: 'tool_end', toolName: tc.tool, exitCode: progress.interrupted ? 1 : 0, meta: { callId: tc.callId } });
          }
        }
        if (typeof baseToolExecutor?.setExecutionLease === 'function') {
          try { baseToolExecutor.setExecutionLease(null); } catch { /* ignore */ }
        }
        if (toolRuntimeEnv) {
          if (prevToolTurnId === undefined) delete toolRuntimeEnv.LEAF_TURN_ID;
          else toolRuntimeEnv.LEAF_TURN_ID = prevToolTurnId;
          if (prevToolLeaseEpoch === undefined) delete toolRuntimeEnv.LEAF_LEASE_EPOCH;
          else toolRuntimeEnv.LEAF_LEASE_EPOCH = prevToolLeaseEpoch;
        }
      }
      view.nextViewPos = toolOutcome.nextViewPos;
      const { endedByPost } = toolOutcome;

      const reconcileCompaction = () => reconcilePostToolStepCompaction({
        store, actorId: config.actorId, turnId, leaseEpoch: activeLeaseEpoch,
        hasToolCalls: response.toolCalls.length > 0, pendingInboxPersist: view.pendingInboxPersist,
        preStepCompactId, preStepContextGeneration, assistantStepMsg, stepViewEntries,
      });
      const postToolCompact = reconcileCompaction();
      let { compactedByTool, postStepCompactId } = postToolCompact;
      if (compactedByTool) view.actorSyncSeq = postToolCompact.postStepActorVersion;
      const commitExpectedContextGeneration = compactedByTool ? postToolCompact.postStepContextGeneration : preStepContextGeneration;
      const commitExpectedViewWatermark = compactedByTool ? undefined : preRequestSnapshot.viewWatermarkPos;

      const isFinalStep = endedByPost || response.toolCalls.length === 0;
      const isStepInterrupted = progress.interrupted || turnAbort.signal.aborted;
      const isOutputTruncatedFinal = isOutputTruncated && !isStepInterrupted;
      const hitMaxSteps = !isFinalStep && !isStepInterrupted && step === maxLoopSteps;
      attachStepTimingAndMaxStepsMeta(assistantStepMsg, apiTimingTracker, progress.totalToolCallsCount, apiPromptTruncations, hitMaxSteps);
      if (hitMaxSteps) {
        for (const { issueId, seqs } of failureTargets([...pendingDrainSeqs, ...pendingMidTurnDrainSeqs])) {
          stepOutboundInbox.push(buildMaxStepsEscalationAlert({
            store, actor, turnId, maxSteps: maxLoopSteps, issueId, pendingDrainSeqs: seqs,
          }));
        }
      }
      const OUTPUT_TRUNCATED_REASON = 'output_truncated';
      const OUTPUT_TRUNCATED_DETAIL = 'Model output truncated: reached max output tokens limit (stopReason=length)';
      const truncatedDisposition =
        isOutputTruncatedFinal && !isHandshake
          ? computeTurnRetryAndDrainDisposition({
              store,
              actor,
              peekedInbox,
              pendingDrainSeqs,
              retryPolicy: apiRetryPolicy,
              priorRetry: apiPriorRetry ?? null,
              currentAttempt: apiCurrentAttempt,
              seqPriorAttempts: kernelSeqPriorAttempts,
              recoverySource: 'runner_loop',
              accountFatal: null,
              isQuotaOrRateLimit: false,
              effectiveInterrupted: false,
              effectiveTimedOut: false,
              exitCode: 1,
              turnSucceeded: false,
              reason: OUTPUT_TRUNCATED_REASON,
              detail: OUTPUT_TRUNCATED_DETAIL,
              alertDetail: OUTPUT_TRUNCATED_DETAIL,
              errorCode: 'output_truncated',
              hadProgress: progress.stepsCompleted > 0 || progress.totalToolCallsCount > 0,
              observedProgressSteps: progress.stepsCompleted,
              isHandshake: false,
            })
          : null;
      if (isOutputTruncatedFinal && truncatedDisposition) {
        if (assistantStepMsg.meta && truncatedDisposition.turnRetryMeta) {
          assistantStepMsg.meta.turnRetry = truncatedDisposition.turnRetryMeta;
          if (actor.kind === 'root') assistantStepMsg.meta.ownerReplyState = replyProgress()?.state;
        }
        stepOutboundInbox.push(...truncatedDisposition.retryExhaustedAlerts);
      }
      if (isFinalStep && !isStepInterrupted && !isOutputTruncatedFinal) {
        const apiSentSinceStart = store.inbox.sentSince(actor.id, turnWallStartedAt);
        let ownerProgress = replyProgress(apiSentSinceStart, stepOutboundInbox, stepWaits);
        const apiRootPlainTextFallback = evaluateApiRootPlainTextFallback({
          actor,
          turnId,
          providerKind: provider.kind,
          providerLocalFree: provider.localFree,
          stopReason: response.stopReason,
          peekedInbox,
          ownerProgress,
          sentDuringTurn: ownerProgress?.sent ?? apiSentSinceStart,
          pendingOutboundInbox: ownerProgress?.outbound ?? stepOutboundInbox,
          replyText: response.text,
          totalToolCallsCount: progress.totalToolCallsCount,
          toolErrorCount: totalToolErrorsCount,
          toolSteps: apiToolSteps,
          isHandshake,
          compactedByTool,
          endedByPost,
        });
        if (apiRootPlainTextFallback) {
          stepOutboundInbox.push(apiRootPlainTextFallback);
          if (assistantStepMsg.meta) {
            assistantStepMsg.meta.rootPlainTextFallback = true;
          }
          ownerProgress = replyProgress(apiSentSinceStart, stepOutboundInbox, stepWaits);
        }
        const apiZeroDelivery = evaluateZeroDeliveryGuard({
          actor,
          turnId,
          peekedInbox,
          ownerProgress,
          pendingDrainSeqs,
          sentDuringTurn: ownerProgress?.sent ?? apiSentSinceStart,
          pendingOutboundInbox: ownerProgress?.outbound ?? stepOutboundInbox,
          replyText: response.text,
          toolErrorCount: totalToolErrorsCount,
          toolSteps: apiToolSteps,
          isHandshake,
          endedByPost,
          issueId: turnIssueId,
        });
        if (apiZeroDelivery.triggered) {
          if (apiZeroDelivery.alerts?.length) {
            stepOutboundInbox.push(...apiZeroDelivery.alerts);
          }
          if (apiZeroDelivery.deliveryHint) {
            stepOutboundInbox.push(apiZeroDelivery.deliveryHint);
          }
          if (assistantStepMsg.meta) {
            assistantStepMsg.meta.zeroDeliveryGuard = true;
            if (apiZeroDelivery.reason) assistantStepMsg.meta.zeroDeliveryReason = apiZeroDelivery.reason;
            if (totalToolErrorsCount > 0) assistantStepMsg.meta.toolErrorCount = totalToolErrorsCount;
            if (apiZeroDelivery.failedWriteback) assistantStepMsg.meta.failedWriteback = apiZeroDelivery.failedWriteback;
          }
        }
        const resolvedParentIds =
          actor.parentId === 'root'
            ? apiSentSinceStart
                .filter((m) => store.actors.get(m.targetActorId)?.kind === 'root')
                .map((m) => m.targetActorId)
            : undefined;
        const apiParentFallback = evaluateApiWorkerParentFallback({
          actor,
          turnId,
          peekedInbox,
          sentDuringTurn: apiSentSinceStart,
          pendingOutboundInbox: stepOutboundInbox,
          replyText: response.text,
          isHandshake,
          compactedByTool,
          endedByPost,
          zeroDeliveryTriggered: apiZeroDelivery.triggered,
          issueId: turnIssueId,
          resolvedParentIds,
        });
        if (apiParentFallback) {
          stepOutboundInbox.push(apiParentFallback);
          if (assistantStepMsg.meta) {
            assistantStepMsg.meta.workerParentFallback = true;
          }
        }
      }
      // Observe step outbound issue bindings before attaching the step trace so
      // final-step deliveries/fallbacks/alerts always appear in `contextSummary.issueIds`.
      for (const outbound of stepOutboundInbox) trace.observeOutbound(outbound);
      // Drain only updates sampled by this request. New arrivals belong to the next step.
      await trace.attach(assistantStepMsg);
      const sampledMidTurnSeqsThisStep = [...pendingMidTurnDrainSeqs];
      const midTurnDrain =
        !compactedByTool && !isFinalStep && !hitMaxSteps && !isStepInterrupted
          ? drainMidTurnInboxIntoLastToolResult({
              mode: config.midTurnInjectMode, settingsPath: config.settingsPath, dbPath: config.dbPath, env,
              actorId: config.actorId, trace, store, seenInboxSeqs, modelMessages, stepMessages, readTraceBodies,
            })
          : { mode: 'off' as const, drainedSeqs: [] as number[], injectedCount: 0 };
      const truncatedDrainSeqs: number[] = isOutputTruncatedFinal
        ? isHandshake
          ? [...pendingDrainSeqs]
          : [...(truncatedDisposition?.effectiveDrainInboxSeqs ?? [])]
        : [];
      let drainPendingOnCommit =
        !isStepInterrupted &&
        !isOutputTruncatedFinal &&
        (isFinalStep || (hitMaxSteps && actor.kind === 'root'));
      const commitDrainSeqs = isOutputTruncatedFinal
        ? [
            ...new Set([
              ...truncatedDrainSeqs,
              ...(isHandshake || !truncatedDisposition?.preserveInbox ? sampledMidTurnSeqsThisStep : []),
            ]),
          ]
        : [
            ...(drainPendingOnCommit ? pendingDrainSeqs : []),
            ...(!isStepInterrupted ? sampledMidTurnSeqsThisStep : []),
          ];
      const nextBatchSeq = progress.committedSeq + 1;
      const hitMaxStepsPerSeqStatus: Record<string, TurnAttemptStatus> | undefined =
        hitMaxSteps && drainPendingOnCommit && pendingDrainSeqs.length > 0
          ? Object.fromEntries(pendingDrainSeqs.map((s) => [String(s), 'completed' as const]))
          : undefined;

      const truncatedAtomicQuarantineBackoffMs =
        isOutputTruncatedFinal &&
        !isHandshake &&
        truncatedDisposition &&
        !truncatedDisposition.retryExhausted &&
        !truncatedDisposition.isLiveHeld &&
        !truncatedDisposition.isLiveTerminal &&
        typeof truncatedDisposition.retryAfterMs === 'number' &&
        Number.isFinite(truncatedDisposition.retryAfterMs) &&
        truncatedDisposition.retryAfterMs > 0
          ? Math.floor(truncatedDisposition.retryAfterMs)
          : undefined;
      // 6d. Atomic boundary commit with conflict-class BoundaryStale handling
      const commitPayload: BoundaryRequest = {
        actorId: config.actorId,
        turnId,
        ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
        idempotencyKey: `batch:${config.sessionId}:${nextBatchSeq}`,
        expectedSyncSeq: view.actorSyncSeq,
        expectedContextGeneration: commitExpectedContextGeneration,
        ...(stepViewEntries.length > 0 && commitExpectedViewWatermark !== undefined
          ? { expectedViewWatermark: commitExpectedViewWatermark }
          : {}),
        reservationId,
        actualCostCents: stepCostCents,
        spendItems: [...stepSpendItems],
        actorStatus: isOutputTruncatedFinal
          ? 'idle'
          : isFinalStep || hitMaxSteps || isStepInterrupted
            ? (hitMaxSteps && actor.kind !== 'root' ? 'held' : 'idle')
            : 'running',
        turnAttemptSettlement: isOutputTruncatedFinal
          ? (isHandshake
              ? {
                  status: 'failed',
                  hadProgress: false,
                  stepsCompleted: 0,
                  failureReason: OUTPUT_TRUNCATED_REASON,
                }
              : truncatedDisposition!.turnAttemptSettlement)
          : hitMaxSteps ? {
            status: 'released', perSeqStatus: hitMaxStepsPerSeqStatus,
            hadProgress: true, stepsCompleted: progress.stepsCompleted + 1, failureReason: 'max_steps_reached',
          } : isFinalStep && !isStepInterrupted ? {
            status: 'completed', hadProgress: true, stepsCompleted: progress.stepsCompleted + 1,
          } : undefined,
        messages: stepMessages,
        viewEntries: stepViewEntries.length > 0 ? stepViewEntries : undefined,
        traces: stepTraces.length > 0 ? stepTraces : undefined,
        drainInboxSeqs: commitDrainSeqs.length > 0 ? commitDrainSeqs : undefined,
        outboundInbox: stepOutboundInbox.length > 0 ? stepOutboundInbox : undefined,
        waits: stepWaits.length > 0 ? stepWaits : undefined,
        ...(truncatedAtomicQuarantineBackoffMs !== undefined
          ? {
              quarantine: {
                reason: OUTPUT_TRUNCATED_REASON,
                fatal: false,
                backoffMs: truncatedAtomicQuarantineBackoffMs,
                countTowardsGlobalCb: false,
              },
            }
          : {}),
      };
      let preservePendingInboxOnCommit = false;
      const commitRes = await commitBoundaryWithConflictRecovery({
        client,
        store,
        actorId: config.actorId,
        payload: commitPayload,
        compactContext: {
          preBoundaryCompactId: preStepCompactId,
          observedCompactId: postStepCompactId,
          preContextGeneration: preStepContextGeneration,
          alreadySelfCompacted: compactedByTool,
          turnId,
          leaseEpoch: activeLeaseEpoch,
        },
        onContextGenerationConflict: ({ error, latestCompactId }) => {
          compactedByTool = true;
          postStepCompactId = latestCompactId;
          if (midTurnDrain.drainedSeqs.length > 0) {
            for (const cancelledSeq of midTurnDrain.drainedSeqs) {
              seenInboxSeqs.delete(cancelledSeq);
            }
            midTurnDrain.drainedSeqs.length = 0;
            for (let mi = stepMessages.length - 1; mi >= 0; mi -= 1) {
              if (stepMessages[mi]?.meta?.midTurnInjected === true) {
                stepMessages.splice(mi, 1);
              }
            }
          }
          drainPendingOnCommit = false;
          preservePendingInboxOnCommit = true;
          if (response.toolCalls.length === 0) {
            const canRerunInLoop = step < maxLoopSteps && !progress.interrupted && !turnAbort.signal.aborted;
            return {
              mode: 'accounting_only',
              continueInLoop: canRerunInLoop,
              hadProgress: progress.stepsCompleted > 0 || progress.totalToolCallsCount > 0,
              stepsCompleted: progress.stepsCompleted,
            };
          }
          if (assistantStepMsg.meta) {
            delete assistantStepMsg.meta.compactedInTurn;
            assistantStepMsg.meta.staleContextConflict = true;
            assistantStepMsg.meta.preRequestContextGeneration = preStepContextGeneration;
            if (error.latestContextGeneration !== undefined) {
              assistantStepMsg.meta.postStepContextGeneration = error.latestContextGeneration;
            }
            assistantStepMsg.meta.compactBoundaryId = postStepCompactId;
            delete assistantStepMsg.meta.frozenHead;
          }
          const isEndingConflictStep = isFinalStep || hitMaxSteps || progress.interrupted || turnAbort.signal.aborted;
          return {
            mode: 'preserve_messages',
            continueInLoop: !isEndingConflictStep,
            hadProgress: true,
            stepsCompleted: progress.stepsCompleted + 1,
          };
        },
        onActorVersionConflict: () => {
          if (compactedByTool) return undefined;
          const retryCompact = reconcileCompaction();
          if (retryCompact.compactedByTool) {
            compactedByTool = true;
            postStepCompactId = retryCompact.postStepCompactId;
            return {
              expectedContextGeneration: retryCompact.postStepContextGeneration,
              clearViewEntries: true,
            };
          }
          return undefined;
        },
      });
      if (commitRes.outcome === 'interrupted') {
        return interrupt(commitRes.reason, false);
      }
      if (commitRes.outcome === 'repeated_context_conflict') {
        return interrupt(commitRes.reason);
      }
      if (commitRes.outcome === 'failed') {
        throw commitRes.error;
      }
      const { reply: commitReply, staleCompactRehydrateContinue, viewWatermarkRebased } = commitRes;
      partialText = '';
      replyStream.resetForStep();
      if (commitRes.rebasedNextViewPos !== undefined) {
        view.nextViewPos = commitRes.rebasedNextViewPos;
      }

      settledByCommit = true;
      trace.requests.length = 0;
      clearLiveActorContextTelemetry({ actorId: config.actorId, dbPath: config.dbPath, turnId, env });
      progress.committedSeq = nextBatchSeq;
      view.actorSyncSeq = commitReply.seq;
      if (commitRes.compactConflictAborted) {
        return interrupt('context_compacted_conflict');
      }
      if (!staleCompactRehydrateContinue) {
        if (isOutputTruncatedFinal) {
          if (truncatedDrainSeqs.length > 0) {
            drainedInboxSeqs.push(...truncatedDrainSeqs);
            const drainedSet = new Set(truncatedDrainSeqs);
            pendingDrainSeqs = pendingDrainSeqs.filter((s) => !drainedSet.has(s));
          }
          if ((isHandshake || !truncatedDisposition?.preserveInbox) && sampledMidTurnSeqsThisStep.length > 0) {
            drainedInboxSeqs.push(...sampledMidTurnSeqsThisStep);
            const sampledSet = new Set(sampledMidTurnSeqsThisStep);
            pendingMidTurnDrainSeqs = pendingMidTurnDrainSeqs.filter((s) => !sampledSet.has(s));
            view.unsampledMidTurnUpdates = view.unsampledMidTurnUpdates.filter((u) => !sampledSet.has(u.seq));
          }
        } else {
          if (drainPendingOnCommit && pendingDrainSeqs.length > 0) { drainedInboxSeqs.push(...pendingDrainSeqs); pendingDrainSeqs = []; }
          if (!isStepInterrupted && !preservePendingInboxOnCommit && sampledMidTurnSeqsThisStep.length > 0) {
            drainedInboxSeqs.push(...sampledMidTurnSeqsThisStep);
            const sampledSet = new Set(sampledMidTurnSeqsThisStep);
            pendingMidTurnDrainSeqs = pendingMidTurnDrainSeqs.filter((s) => !sampledSet.has(s));
            view.unsampledMidTurnUpdates = view.unsampledMidTurnUpdates.filter((u) => !sampledSet.has(u.seq));
          }
          if (midTurnDrain.drainedSeqs.length > 0) {
            pendingMidTurnDrainSeqs.push(...midTurnDrain.drainedSeqs);
            if (midTurnDrain.injectedUpdates && midTurnDrain.injectedUpdates.length > 0) {
              view.unsampledMidTurnUpdates.push(...midTurnDrain.injectedUpdates);
            }
          }
          if (!preservePendingInboxOnCommit && view.pendingInboxPersist.length > 0) view.pendingInboxPersist = [];
          progress.stepsCompleted += 1;
        }
      }
      if (compactedByTool) {
        const shouldRehydrate = staleCompactRehydrateContinue || (!isFinalStep && !hitMaxSteps);
        if (shouldRehydrate) {
          rehydrateAfterCompact({
            preservePending: preservePendingInboxOnCommit,
            sessionTag: `${config.sessionId}:c${step}`,
            fallbackCompactBoundaryId: postStepCompactId,
            minSyncSeq: view.actorSyncSeq,
          });
        } else {
          clearEmittedCompactHints(compactHintScopeKey);
          resetFrozenHeadAfterCompact(`${config.sessionId}:c${step}`, postStepCompactId);
          view.snapshot = sampleLiveSnapshot();
          view.nextViewPos = view.snapshot.viewWatermarkPos + 1;
        }
      } else if (viewWatermarkRebased && !isFinalStep && !hitMaxSteps) {
        // Rehydrate `modelMessages` from the fresh authoritative active view so
        // Step N+1 sees concurrent notes. If an intermediate compaction landed between commitReply
        // and rehydration, enter compact reconciliation preserving still-unconsumed claims.
        const rehydrated = hydrateTurnContext({
          trace, store, actorId: config.actorId, peekedInbox: [], hiddenStopEntryIds: view.hiddenStopEntryIds, readTraceBodies, env,
        });
        const intermediateCompactLanded =
          rehydrated.snapshot.contextGeneration !== commitExpectedContextGeneration ||
          (rehydrated.snapshot.compactBoundaryId !== 'genesis' &&
            rehydrated.snapshot.compactBoundaryId !== preStepCompactId);
        if (intermediateCompactLanded) {
          preservePendingInboxOnCommit = true;
          const extraMidTurnPreserved: ModelMessage[] = [];
          if (midTurnDrain.drainedSeqs.length > 0) {
            const activeEntryIds = new Set(store.view.entries(config.actorId, true).map((ve) => ve.entryId));
            for (const sm of stepMessages) {
              if (sm.meta?.midTurnInjected === true && !activeEntryIds.has(sm.id) && sm.summary) {
                extraMidTurnPreserved.push({ role: 'user', content: sm.summary });
              }
            }
          }
          rehydrateAfterCompact({
            preservePending: true,
            sessionTag: `${config.sessionId}:c${step}:rebase-compact`,
            extraTailMessages: extraMidTurnPreserved,
            minSyncSeq: commitReply.seq,
          });
        } else {
          frozenPersisted = true;
          modelMessages.splice(0, modelMessages.length, ...rehydrated.modelMessages);
          view.snapshot = rehydrated.snapshot;
          view.nextViewPos = view.snapshot.viewWatermarkPos + 1;
          view.actorSyncSeq = Math.max(commitReply.seq, view.snapshot.actorVersion);
        }
      } else {
        if (!isOutputTruncatedFinal) frozenPersisted = true;
        const authoritativeWm =
          typeof commitReply.activeWatermarkPos === 'number' && Number.isFinite(commitReply.activeWatermarkPos)
            ? commitReply.activeWatermarkPos
            : stepViewEntries.length > 0
              ? view.nextViewPos - 1
              : view.snapshot.viewWatermarkPos;
        view.snapshot = {
          actorVersion: commitReply.seq,
          contextGeneration: commitExpectedContextGeneration,
          compactBoundaryId: preStepCompactId,
          viewWatermarkPos: authoritativeWm,
        };
        view.nextViewPos = authoritativeWm + 1;
      }

      if (staleCompactRehydrateContinue) {
        return 'continue';
      }

      if (progress.interrupted || turnAbort.signal.aborted) {
        if (!progress.interrupted) {
          progress.interrupted = true;
          progress.interruptReason = typeof turnAbort.signal.reason === 'string' ? turnAbort.signal.reason : 'interrupted';
        }
        return 'stop';
      }
      if (isOutputTruncatedFinal) {
        const truncatedClassified = classifyReleaseTurnOutcome({
          status: 'failed',
          failed: true,
          reason: OUTPUT_TRUNCATED_REASON,
          errorCode: 'output_truncated',
          failureKind: OUTPUT_TRUNCATED_REASON,
          stepsCompleted: progress.stepsCompleted,
          streamEventsCount: progress.apiStreamEventsCount,
        });
        await emitApiReleaseTurnOutcome(
          truncatedClassified.outcomeClass,
          truncatedClassified.failureKind,
          response.text,
        );
        return summarize('failed', {
          reason: OUTPUT_TRUNCATED_REASON,
          ...(truncatedDisposition?.retryAfterMs !== undefined ? { retryAfterMs: truncatedDisposition.retryAfterMs } : {}),
          ...(truncatedAtomicQuarantineBackoffMs !== undefined
            ? { quarantinedAtCommit: true, quarantinedBackoffMs: truncatedAtomicQuarantineBackoffMs }
            : {}),
          ...(truncatedDisposition?.retryableFailure
            ? {
                retryAttempt: apiCurrentAttempt,
                retryMaxAttempts: apiRetryPolicy.maxAttempts,
                retryExhausted: truncatedDisposition.retryExhausted,
                ...(truncatedDisposition.retryCircuitBreakerTripped ? { retryCircuitBreakerTripped: true } : {}),
              }
            : {}),
          ...(spilledTraceIds.length > 0 ? { spilledTraceIds } : {}),
          ...(compactHintsEmitted.length > 0 ? { compactHintsEmitted } : {}),
          ...(view.compactNoteId ? { autoCompacted: true, compactNoteId: view.compactNoteId } : {}),
          ...(progress.apiStreamEventsCount > 0 ? { streamEventsCount: progress.apiStreamEventsCount } : {}),
        });
      }
      if (isFinalStep || hitMaxSteps) {
        progress.finalReplyText = response.text;
        if (hitMaxSteps && !progress.interrupted) { progress.interrupted = true; progress.interruptReason = 'max_steps_reached'; }
        return 'stop';
      }
    } catch (err) {
      if (err instanceof WorkspaceBudgetBlocked) {
        return summarize('blocked', { reason: err.message, workspaceBudgetBlocked: true });
      }
      throw err;
    } finally {
      const totalStepSpendItemsCost = stepSpendItems.reduce((acc, item) => acc + item.costCents, 0);
      let retainReservationForUnconfirmedSpend = false;
      if (!settledByCommit && stepSpendItems.some(hasAccountableUsage)) {
        const fb = await flushSpendReconciliationFallback({
          client,
          source: 'api',
          actorId: config.actorId,
          sessionId: config.sessionId,
          turnId,
          ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
          ...(frozenDbEpoch ? { dbEpoch: frozenDbEpoch } : {}),
          reservationId,
          idempotencyKey: `acct-fallback:${acctExecScope}:step:${step}`,
          totalCostCents: totalStepSpendItemsCost,
          spendItems: [...stepSpendItems],
          ledgerTarget: { dbPath: config.dbPath, socketPath: config.socketPath, env, ...(frozenDbEpoch ? { dbEpoch: frozenDbEpoch } : {}) },
        });
        if (fb.confirmed && fb.reply) {
          settledByCommit = true;
          view.actorSyncSeq = fb.reply.seq;
          progress.committedSeq += 1;
        } else if (!fb.confirmed) {
          retainReservationForUnconfirmedSpend = fb.retainReservation;
          if (!failureSettlement.unconfirmed || !fb.ledgerPersisted) {
            markUnconfirmedFailureSettlement(failureSettlement, {
              error: fb.error,
              reason: fb.failureReasonTag ?? undefined,
              outcome: !fb.ledgerPersisted ? 'failed' : (fb.interruptedReason ? 'interrupted' : 'failed'),
            });
          }
        }
      }
      if (!settledByCommit && !retainReservationForUnconfirmedSpend) {
        await client.releaseBudget(reservationId).catch(() => {});
      }
      if (!settledByCommit && !isHandshake) {
        markLiveActorContextTelemetrySettled({ actorId: config.actorId, dbPath: config.dbPath, turnId, env });
      }
    }

    return 'continue';
  };

  const driver = ctx.harnessRegistry?.get('api') ?? createRunnerHarnessRegistry(env).get('api');
  if (!(driver instanceof ApiHarnessDriver)) {
    watchdog.dispose();
    throw new Error('API runtime requires ApiHarnessDriver');
  }
  const unsubscribeStopNotify = client.onNotify((notify) => {
    if (notify.event !== 'interrupt' || kernelCancelledStop) return;
    const p = notify.payload as
      | { actorId?: string; turnId?: string; leaseEpoch?: number; reason?: string; cancelledInboxSeqs?: number[]; issueId?: string | null }
      | undefined;
    const notifyActorId = p?.actorId ?? (typeof notify.actorId === 'string' ? notify.actorId : undefined);
    if (notifyActorId && notifyActorId !== config.actorId) return;
    const notifyTurnId = p?.turnId ?? (typeof notify.turnId === 'string' ? notify.turnId : undefined);
    if (notifyTurnId && notifyTurnId !== turnId) return;
    const notifyLeaseEpoch =
      typeof p?.leaseEpoch === 'number' && Number.isFinite(p.leaseEpoch)
        ? p.leaseEpoch
        : typeof notify.leaseEpoch === 'number' && Number.isFinite(notify.leaseEpoch)
          ? notify.leaseEpoch
          : undefined;
    if (notifyLeaseEpoch !== undefined && activeLeaseEpoch !== undefined && notifyLeaseEpoch !== activeLeaseEpoch) return;
    if (Array.isArray(p?.cancelledInboxSeqs)) {
      kernelCancelledStop = {
        reason: notify.reason ?? p?.reason ?? 'owner_stop',
        seqs: p.cancelledInboxSeqs,
        issueId: p.issueId,
      };
    }
  });
  let earlySummary: TurnSummary | undefined;
  try {
    const session = await driver.open({
      cwd: actor.workDir ?? process.cwd(), model: resolvedModel, provider, contextWindow: contextWindowTokens,
      maxSteps: maxLoopSteps, sessionId: effectiveSessionId, signal: turnAbort.signal,
      transaction: {
        controller: turnAbort,
        step: async (step, generate, dispatch) => {
          const guardedGenerate: ApiGenerate = async (req) => {
            const res = await raceWithAbort(
              generate({
                ...req,
                ...(req.onEvent
                  ? {
                      onEvent: (ev: StreamEvent) => {
                        watchdog.onActivity();
                        req.onEvent!(ev);
                      },
                    }
                  : {}),
              }),
              watchdogAbort.signal,
            );
            watchdog.onActivity();
            return res;
          };
          const result = await executeStep(step, guardedGenerate, dispatch);
          if (result === 'continue') return result;
          if (result !== 'stop') earlySummary = result;
          return {
            outcome: progress.interrupted || turnAbort.signal.aborted ? 'cancelled'
              : earlySummary && earlySummary.status !== 'completed' ? 'failed' : 'completed',
            finalText: progress.finalReplyText,
          };
        },
      },
    });
    try {
      const accepted = await session.prompt({ inputId: turnId, text: '', signal: turnAbort.signal });
      if (!accepted.ok) throw new Error(accepted.message);
    } finally {
      await session.dispose();
    }
  } finally {
    unsubscribeStopNotify();
    watchdog.dispose();
    const cancelledStop = kernelCancelledStop as { reason: string; seqs: number[]; issueId?: string | null } | null;
    const stopReason =
      cancelledStop?.reason ??
      progress.interruptReason ??
      (typeof turnAbort.signal.reason === 'string' ? turnAbort.signal.reason : undefined);
    if (isUserStopInterruptReason(stopReason)) {
      if (cancelledStop) {
        await emitUserStopReplyIfNeeded(cancelledStop.seqs, cancelledStop.issueId);
      } else if (pendingDrainSeqs.length === 0 && drainedInboxSeqs.length > 0) {
        await emitUserStopReplyIfNeeded(drainedInboxSeqs);
      }
    }
  }
  if (earlySummary) {
    return earlySummary;
  }

  const interruptRetryExtra =
    progress.interrupted && !kernelCancelledStop && !skipInterruptRetrySettlement && pendingDrainSeqs.length > 0 && progress.interruptReason !== 'max_steps_reached'
      ? await settleApiRetry(true, progress.interruptReason ?? 'interrupted', false)
      : {};

  const finalApiStatus: TurnSummary['status'] = progress.interrupted ? 'interrupted' : 'completed';
  const finalClassified = classifyReleaseTurnOutcome({
    status: finalApiStatus, aborted: progress.interrupted,
    reason: progress.interrupted ? (progress.interruptReason ?? 'interrupted') : undefined,
    stepsCompleted: progress.stepsCompleted, streamEventsCount: progress.apiStreamEventsCount,
  });
  await emitApiReleaseTurnOutcome(finalClassified.outcomeClass, finalClassified.failureKind, progress.finalReplyText ?? null);

  return summarize(finalApiStatus, {
    ...(progress.interrupted ? { reason: progress.interruptReason ?? 'interrupted' } : {}), ...interruptRetryExtra,
    ...(spilledTraceIds.length > 0 ? { spilledTraceIds } : {}),
    ...(compactHintsEmitted.length > 0 ? { compactHintsEmitted } : {}),
    ...(view.compactNoteId ? { autoCompacted: true, compactNoteId: view.compactNoteId } : {}),
    ...(progress.apiStreamEventsCount > 0 ? { streamEventsCount: progress.apiStreamEventsCount } : {}),
  });
}
