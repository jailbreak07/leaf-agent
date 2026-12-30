// Sandboxed `delegate:*` RPC transport shell for @leaf/runner.
// Shares attempt-recovery loop, discarded usage conservation, worker lifecycle settlement,
// and direct `@leaf/harness` unsandboxed execution with `harness-turn-executors.ts`.

import { randomUUID } from 'node:crypto';
import type { HarnessAttemptContextGuard, CompactHintSteerer } from './harness-context-guard.ts';
import { DELEGATE_AUTH_KEYS, type DelegateEvent, type ExecdClient } from '../../execd/src/index.ts';
import { resolveCredentialSyncPaths, validContextWindow, type ClassifiedFailure, type HarnessSandboxMode } from '../../harness/src/index.ts';
import { inspectDirectoryPath, parseRootTokenExpiresAtMs } from './harness-child-env.ts';
import {
  attachDiscardedAttemptUsagesToError, captureStepCollectorCheckpoint, createRunnerHarnessRegistry,
  getStepCollectorStepsSince, recordDiscardedUsageIfBillable,
  resetStepCollector, resolveEffectiveResumeSessionId, resolveHeadlessOpenSecurity, resolveSlotReauthEpoch,
  runAttemptWithSessionRecovery, runDirectHarnessDelegateAttempt, settleWorkerLifecycleEnd,
  structuredFailurePriority, toStructuredTurnFailure,
  type DiscardedAttemptUsage, type PreDispatchAbortReason, type PreDispatchVerifier,
  type StructuredTurnFailure, type TurnExecutionOutcome,
} from './harness-turn-executors.ts';
import {
  buildDelegateResumeRecoveryPrompt, buildDelegateRuntimeEnv, completedNativeCompaction, detectAccountFatal, detectEndedByCtxPost,
  extractDelegateUsage, extractExternalSessionId, forwardDelegateEventToLive, isResumeSessionNotFoundFailure,
  isSessionInUseFailure, nonEmpty, parseAgyStreamObject, type AgyEffortLevel, type DelegateExecutionResult,
  type DelegateExecutor, type DelegateUsage, type TurnStepCollector,
} from './harness-turn-helpers.ts';
import type { DelegateTurnParams } from './harness-turn-runner.ts';
import { inboxImageUrls, prewarmInboxVideoKeyframes } from './inbox-attachments.ts';
import { discoveryProjectRoots } from './discovery.ts';
import { applyWorkerEnvHygiene, resolveActorReadOnlyRoots, resolveLocalExecutionSandboxPolicy } from './host-turn-env.ts';
import { ensureRootDeliverablesDirSync } from '../../platform/src/index.ts';
import { selectedRootWorkspace, findOwningCoordinatorWorkDir, provisionActorIssueDeliverablesDirs } from './issue-deliverables.ts';
import type { LocalRuntimeConfig } from './local-runtime-env.ts';
import { reconcileKernelAccountFatal } from './provider-error-classifier.ts';
import { startRunnerCtxProxy } from './runner-ctx-proxy.ts';
import { readPersistedSessionWatermark } from './session-watermark.ts';
import type { PromptTruncationInfo, TurnTimingTracker } from './turn-telemetry.ts';
import type { ActiveToolKeyTracker, StepBoundaryInterruptController, TurnWatchdogHandle } from './turn-watchdog.ts';
import { isCumulativeSessionUsage } from './usage-accounting.ts';
import {
  DEFAULT_DETACHED_CLOSE_TIMEOUT_MS, waitForCloseBounded,
  type PersistentCliSessionHandle, type PersistentWorkerLifecycleManager,
} from './worker-lifecycle.ts';

function asExecdClientForBg(exec: DelegateExecutor | null): ExecdClient | undefined {
  const c = exec as unknown as Partial<ExecdClient> | null;
  return c && typeof c.bgList === 'function' && typeof c.bgStatus === 'function' && typeof c.bgExtend === 'function' && typeof c.bgKill === 'function'
    ? (exec as unknown as ExecdClient) : undefined;
}

const FIRST_STREAM_EVENT_TYPES = new Set(['text', 'final_text', 'thinking_delta', 'thinking', 'tool_started', 'tool_use']);
const OTHER_STREAM_EVENT_TYPES = new Set(['tool_updated', 'tool_ended', 'tool_result', 'tool_stdout', 'step_update']);

function countDelegateStreamEvent(
  ev: unknown,
  timingTracker?: TurnTimingTracker,
  onBeforeFirstStreamEvent?: () => void,
): number {
  if (!ev || typeof ev !== 'object') return 0;
  const rec = ev as Record<string, unknown>;
  const t = typeof rec.type === 'string' ? rec.type : '';
  const evTs = typeof rec.ts === 'number' ? rec.ts : typeof rec.receivedAt === 'number' ? rec.receivedAt : undefined;
  if ((t === 'text_delta' && rec.provisional !== true) || FIRST_STREAM_EVENT_TYPES.has(t)) {
    onBeforeFirstStreamEvent?.();
    timingTracker?.markFirstStreamEvent(evTs);
    return 1;
  }
  if (OTHER_STREAM_EVENT_TYPES.has(t)) return 1;
  if (t === 'json' && rec.data && typeof rec.data === 'object') {
    let count = 0;
    for (const re of parseAgyStreamObject(rec.data as Record<string, unknown>, { nowMs: evTs }).events) {
      if ((re.type === 'text_delta' && !re.provisional) || re.type === 'thinking_delta' || re.type === 'tool_started') {
        count += 1; onBeforeFirstStreamEvent?.(); timingTracker?.markFirstStreamEvent(evTs);
      } else if (re.type === 'tool_updated' || re.type === 'tool_ended') count += 1;
    }
    return count;
  }
  return 0;
}

function countDelegateBatchToolEvents(events: readonly unknown[] | undefined): number {
  if (!Array.isArray(events) || events.length === 0) return 0;
  let starts = 0, ends = 0;
  for (const rawEv of events) {
    if (!rawEv || typeof rawEv !== 'object') continue;
    const ev = rawEv as Record<string, unknown>;
    const t = typeof ev.type === 'string' ? ev.type : '';
    if (t === 'tool_start' || t === 'tool_started' || t === 'tool_use' || t === 'tool_call') starts += 1;
    else if (t === 'tool_end' || t === 'tool_ended' || t === 'tool_result') ends += 1;
    else if (t === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
      const st = (ev.step_update as Record<string, unknown>).step_type;
      if (st === 'tool' || st === 'tool_call' || st === 'tool_use') starts += 1;
      else if (st === 'tool_result') ends += 1;
    }
  }
  return Math.max(starts, ends);
}

function extractEventSessionId(ev: unknown): string | null {
  if (!ev || typeof ev !== 'object') return null;
  const rec = ev as Record<string, unknown>;
  if (Array.isArray(rec.agentPath) && rec.agentPath.length > 0) return null;
  if (rec.type === 'session_opened') return nonEmpty(rec.externalSessionId);
  if (rec.type === 'session') return nonEmpty(rec.sessionId) ?? nonEmpty(rec.conversationId) ?? nonEmpty(rec.externalSessionId);
  if (rec.type === 'init') return nonEmpty(rec.conversation_id) ?? nonEmpty(rec.session_id) ?? nonEmpty(rec.conversationId) ?? nonEmpty(rec.sessionId);
  if (rec.type === 'step_update') {
    const su = rec.step_update && typeof rec.step_update === 'object' ? (rec.step_update as Record<string, unknown>) : null;
    return nonEmpty(rec.conversation_id) ?? nonEmpty(rec.session_id) ?? nonEmpty(su?.conversation_id) ?? nonEmpty(su?.session_id);
  }
  if (rec.type === 'json' && rec.data && typeof rec.data === 'object') {
    const d = rec.data as Record<string, unknown>;
    const su = d.step_update && typeof d.step_update === 'object' ? (d.step_update as Record<string, unknown>) : null;
    return nonEmpty(d.externalSessionId) ?? nonEmpty(d.conversationId) ?? nonEmpty(d.conversation_id) ??
      nonEmpty(d.sessionId) ?? nonEmpty(d.session_id) ?? nonEmpty(su?.conversation_id) ?? nonEmpty(su?.session_id);
  }
  return null;
}

function collectDelegateDiagText(res: DelegateExecutionResult, primaryText: string): string {
  const delegateError = typeof res.error === 'string' ? res.error.trim() : '';
  const stderr = (res.stderr ?? '').trim();
  const eventErrors: string[] = [];
  for (const e of res.events ?? []) {
    if (!e || typeof e !== 'object') continue;
    if ((e.type === 'error' || e.type === 'account_fatal') && typeof e.message === 'string' && e.message.trim()) {
      eventErrors.push(e.message.trim());
    } else if (e.type === 'turn_ended' && e.failure && typeof e.failure === 'object') {
      const m = (e.failure as Record<string, unknown>).message;
      if (typeof m === 'string' && m.trim()) eventErrors.push(m.trim());
    }
  }
  const fallbackJson = !primaryText && !delegateError && eventErrors.length === 0
    ? (res.events ?? []).filter((e) => e && e.type === 'json' && e.data && typeof e.data === 'object').slice(-3).map((e) => JSON.stringify(e.data)).join('\n')
    : '';
  const diagParts: string[] = [];
  const push = (s: string) => { if (s && !diagParts.includes(s)) diagParts.push(s); };
  push(delegateError);
  for (const m of eventErrors) push(m);
  push(fallbackJson);
  push(stderr);
  return diagParts.join('\n');
}

export async function executeDelegateMode(ctx: {
  params: DelegateTurnParams; rawCli: string; engine: string; delegateModel?: string; expectedEffectiveModel?: string | null;
  effort?: AgyEffortLevel; subagents?: boolean; sandboxMode?: HarnessSandboxMode; strictIsolationPolicy?: boolean;
  workerLifecycle?: PersistentWorkerLifecycleManager; forceFreshSession?: boolean;
  wtInfo: { worktreeRoot: string; delegateCwd: string; writeScope?: string[]; baseRepo?: string; branch?: string };
  env: NodeJS.ProcessEnv; localRuntime: LocalRuntimeConfig | null; delegateExec: DelegateExecutor | null;
  resumeSessionId?: string | null; prompt: string; recoveryBasePrompt?: string; buildFreshPrompt?: () => string;
  compactBoundary?: string; compactSeq?: number; contextWindowTokens?: number; timeoutMs: number; watchdog: TurnWatchdogHandle;
  stepInterrupt: StepBoundaryInterruptController; toolKeys: ActiveToolKeyTracker; stepCollector: TurnStepCollector;
  toolNameByCallId: Map<string, string>; watchdogTimedOutReason: () => string | null; timingTracker?: TurnTimingTracker;
  onTruncation?: (info: PromptTruncationInfo) => void; onStepContextTokens?: HarnessAttemptContextGuard['onStepContextTokens'];
  onLiveContextTokens?: (contextTokens: number, contextWindowTokens?: number) => void;
  onNativeCompaction?: (event: { id?: string }) => void;
  onSessionId?: (sessionId: string | null) => void; discardedAttemptUsages?: DiscardedAttemptUsage[];
  preTurnSentMaxSeq?: number;
  expectedContextGeneration?: number | null;
  verifyPreDispatch?: PreDispatchVerifier;
}): Promise<TurnExecutionOutcome> {
  const {
    params, rawCli, engine, delegateModel, effort, wtInfo, env, localRuntime,
    delegateExec, resumeSessionId, prompt, timeoutMs, watchdog, stepInterrupt, toolKeys, stepCollector, toolNameByCallId,
  } = ctx;

  const sandboxPolicy = resolveLocalExecutionSandboxPolicy({
    mode: env.LEAF_MODE, env, requestedSandboxMode: ctx.sandboxMode, strictIsolationPolicy: ctx.strictIsolationPolicy,
  });
  const isReadOnlyWriteScope = Array.isArray(wtInfo.writeScope) && wtInfo.writeScope.length === 0;
  const effectiveSandboxMode: HarnessSandboxMode = isReadOnlyWriteScope ? 'read_only' : sandboxPolicy.harnessSandboxMode;
  const seedHomeDir = localRuntime ? (nonEmpty(localRuntime.seedHomeDir) ?? undefined) : (nonEmpty(params.seedHomeDir) ?? undefined);
  const upstreamProxyUrl = localRuntime ? (nonEmpty(localRuntime.upstreamProxyUrl) ?? undefined) : (nonEmpty(params.upstreamProxyUrl) ?? undefined);
  const rawEnvEphemeral = env.LEAF_DELEGATE_EPHEMERAL_HOME?.trim().toLowerCase();
  const ephemeralHome: boolean | undefined = params.ephemeralHome !== undefined
    ? params.ephemeralHome
    : rawEnvEphemeral === '1' || rawEnvEphemeral === 'true' ? true
      : rawEnvEphemeral === '0' || rawEnvEphemeral === 'false' ? false : undefined;

  const turnStartedAt = Date.now();
  const stepCheckpoint = captureStepCollectorCheckpoint(stepCollector);
  const preAttemptSentMaxSeq = typeof params.store?.inbox?.sentSince === 'function'
    ? params.store.inbox.sentSince(params.actor.id, turnStartedAt).reduce(
        (maxSeq, m) => (typeof m.seq === 'number' && m.seq > maxSeq ? m.seq : maxSeq),
        ctx.preTurnSentMaxSeq ?? 0,
      )
    : ctx.preTurnSentMaxSeq;
  const makePreDispatchAbortOutcome = (reason: PreDispatchAbortReason): TurnExecutionOutcome => ({
    exitCode: null, timedOut: false, aborted: true, durationMs: Date.now() - turnStartedAt,
    primaryText: '', diagText: reason, stderr: '', capturedSessionId: null,
    lastStepContextTokens: 0, sawStepUsage: false, accountFatal: null, endedByCtxPost: false,
    streamEventsCount: 0, toolCallsCount: 0, promptDispatched: false, sawSubstantiveTurnOutput: false,
    preDispatchAbortReason: reason,
  });
  const preBeginCheck = ctx.verifyPreDispatch?.();
  if (preBeginCheck && !preBeginCheck.ok) {
    return makePreDispatchAbortOutcome(preBeginCheck.reason);
  }
  const slotReauthEpoch = resolveSlotReauthEpoch(params.dbPath ?? params.store.dbPath, env, localRuntime?.id, rawCli);
  const preTurnWatermarkRes = readPersistedSessionWatermark(params.store, params.actor.id, {
    beforeLeaseEpochExclusive: params.leaseEpoch ?? null,
    requirePersistedDb: Boolean(ctx.workerLifecycle || delegateExec),
  });
  const preTurnPersistedWatermark = preTurnWatermarkRes.status === 'unverifiable' ? null : preTurnWatermarkRes.watermark;
  const beginInfo = ctx.workerLifecycle?.beginTurn(params.actor.id, {
    turnId: params.turnId, leaseEpoch: params.leaseEpoch ?? null,
    requiresPerTurnLeaseEnv: Boolean(params.turnId && params.leaseEpoch !== undefined),
    driverId: rawCli, continuationKey: rawCli, runtimeId: localRuntime?.id ?? null,
    worktreeRoot: wtInfo.worktreeRoot, worktreeBranch: wtInfo.branch ?? null, fallbackWorkDir: null,
    resumeSessionId, compactBoundary: ctx.compactBoundary ?? null, compactSeq: ctx.compactSeq ?? null,
    hasRootToken: false, model: delegateModel ?? null, effort: effort ?? null,
    subagents: ctx.subagents ?? null, sandboxMode: effectiveSandboxMode,
    reauthEpoch: slotReauthEpoch,
    persistedSessionWatermark: preTurnPersistedWatermark,
    persistedSessionWatermarkStatus: preTurnWatermarkRes.status,
    forceFreshSession: ctx.forceFreshSession, nowMs: turnStartedAt,
  });
  const effectiveWtInfo = beginInfo?.worktreeRebound && beginInfo.worktreeRoot
    ? { ...wtInfo, worktreeRoot: beginInfo.worktreeRoot, delegateCwd: beginInfo.worktreeRoot } : wtInfo;
  if (
    params.actor.workspace?.kind === 'worktree' ||
    Boolean(effectiveWtInfo.branch || effectiveWtInfo.baseRepo) ||
    (!delegateExec && Boolean(params.actor.workDir?.trim() || params.actor.workspace?.kind === 'dir'))
  ) {
    const rootCheck = inspectDirectoryPath(effectiveWtInfo.worktreeRoot);
    const cwdCheck =
      effectiveWtInfo.delegateCwd === effectiveWtInfo.worktreeRoot
        ? rootCheck
        : inspectDirectoryPath(effectiveWtInfo.delegateCwd);
    const failedCheck = !rootCheck.ok ? rootCheck : !cwdCheck.ok ? cwdCheck : null;
    if (failedCheck) {
      const detail = failedCheck.code ? `${failedCheck.kind}:${failedCheck.code}` : failedCheck.kind;
      const reason = `worktree_missing: assigned delegate worktree for actor "${params.actor.id}" is unavailable (${detail}): ${failedCheck.path} (refusing to fall back to baseRepo or process.cwd())`;
      if (beginInfo?.detachedClosePromise) {
        await waitForCloseBounded(
          beginInfo.detachedClosePromise,
          ctx.workerLifecycle?.closeTimeoutMs ?? DEFAULT_DETACHED_CLOSE_TIMEOUT_MS,
          params.turnAbort.signal,
        ).catch(() => {});
      }
      if (ctx.workerLifecycle) {
        await ctx.workerLifecycle.onTurnEnd(params.actor.id, {
          turnId: params.turnId,
          leaseEpoch: params.leaseEpoch,
          sessionId: resumeSessionId ?? null,
          sessionHandle: null,
          processExited: false,
        }).catch(() => {});
      }
      return {
        exitCode: 1,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - turnStartedAt,
        primaryText: '',
        diagText: reason,
        stderr: reason,
        capturedSessionId: null,
        lastStepContextTokens: 0,
        sawStepUsage: false,
        accountFatal: null,
        endedByCtxPost: false,
        streamEventsCount: 0,
        toolCallsCount: 0,
        promptDispatched: false,
        sawSubstantiveTurnOutput: false,
      };
    }
  }
  // Build runtimeEnv AFTER beginTurn() using effectiveWtInfo.worktreeRoot so LEAF_WORKTREE_ROOT never retains a deleted worktree.
  const rawRuntimeEnv = buildDelegateRuntimeEnv(params, effectiveWtInfo.worktreeRoot, env);
  const isReadOnlyDelegateTurn = effectiveSandboxMode === 'read_only' || (Array.isArray(effectiveWtInfo.writeScope) && effectiveWtInfo.writeScope.length === 0);
  const persistent = isReadOnlyDelegateTurn ? undefined : selectedRootWorkspace(params.actor, params.store, env, true);
  const rootReportsDir =
    !isReadOnlyDelegateTurn && persistent
      ? ensureRootDeliverablesDirSync(persistent, { hostHomeDir: env.HOME ?? env.USERPROFILE })
      : null;
  const issueDeliverablesDirs = isReadOnlyDelegateTurn
    ? []
    : persistent
      ? (rootReportsDir ? [rootReportsDir] : [])
      : provisionActorIssueDeliverablesDirs({ actor: params.actor, store: params.store, env });
  const issueDeliverablesDir = issueDeliverablesDirs[0] ?? null;
  if (issueDeliverablesDir) rawRuntimeEnv.LEAF_DELIVERABLES_DIR = issueDeliverablesDir;

  const runtimeEnv = applyWorkerEnvHygiene(rawRuntimeEnv, {
    actorId: params.actor.id,
    baseTmpDir: env.LEAF_WORKER_TMP_ROOT,
    ...(delegateExec ? { omitTmpDir: true } : {}),
  });
  // Extract explicitly authorized provider auth keys supplied via runtimeEnv or params.delegateAuthEnv (never ambient host env).
  const explicitAuth: Record<string, string> = {};
  for (const src of [runtimeEnv, params.delegateAuthEnv]) {
    if (!src) continue;
    for (const [k, v] of Object.entries(src)) {
      const upper = k.toUpperCase();
      if (typeof v === 'string' && v.trim() && DELEGATE_AUTH_KEYS.has(upper)) explicitAuth[upper] = v.trim();
    }
  }
  const delegateAuthEnv = Object.keys(explicitAuth).length > 0 ? explicitAuth : undefined;
  const hasRootToken = Boolean(runtimeEnv.LEAF_ROOT_TOKEN);
  const rootTokenExpiresAtMs = parseRootTokenExpiresAtMs(runtimeEnv.LEAF_ROOT_TOKEN);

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
      return makePreDispatchAbortOutcome(postCloseCheck.reason);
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

    let streamEventsCount = 0, toolCallsCount = 0;
    let lastPromptRejectCode: string | undefined;
    let directStructuredFailure: StructuredTurnFailure | null = null;
    let eventStructuredFailure: StructuredTurnFailure | null = null;
    const recordRpcStructuredFailure = (raw: unknown): void => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const rec = raw as Partial<ClassifiedFailure>;
      if (typeof rec.kind !== 'string' || typeof rec.message !== 'string') return;
      const candidate = toStructuredTurnFailure(rec as ClassifiedFailure);
      if (!candidate) return;
      if (eventStructuredFailure && structuredFailurePriority(candidate) < structuredFailurePriority(eventStructuredFailure)) return;
      eventStructuredFailure = candidate;
    };
    let directSawStepUsage: boolean | undefined;
    let directLastStepContextTokens = 0, eventLastStepContextTokens = 0, eventExplicitContextTokens = 0;
    let sawStaleUsageEvent = false;
    let directContextWindowTokens: number | undefined;
    let directPromptDispatched: boolean | undefined;
    let directSawSubstantiveTurnOutput: boolean | undefined;
    let rpcPromptDispatched = false;
    let rpcSpawnReadySeen = false;
    let rpcSentAtMs = 0;
    let eventContextWindowTokens: number | undefined;
    let eventSawStepUsage = false;
    let streamedCompactions = 0;
    let steer: CompactHintSteerer | undefined;
    let nativeCompaction: TurnExecutionOutcome['nativeCompaction'];
    let eventCapturedSessionId: string | null = null;
    let lastUsageEvent: Record<string, unknown> | null = null;
    let accumulatedEventUsage: DelegateUsage | null = null;

    const foldDelegateEventUsage = (rec: Record<string, unknown>): void => {
      const isStale = rec.stale === true;
      if (isStale) sawStaleUsageEvent = true;
      const rawParsed = extractDelegateUsage({ exitCode: 0, text: '', events: [rec] });
      if (!rawParsed) return;
      const topKind =
        rec.usageKind === 'step' || rec.usageKind === 'turn_total' || rec.usageKind === 'cumulative_session'
          ? rec.usageKind
          : undefined;
      const topCtx =
        !isStale && typeof rec.contextTokens === 'number' && Number.isFinite(rec.contextTokens) && rec.contextTokens > 0
          ? Math.floor(rec.contextTokens)
          : undefined;
      const parsed: DelegateUsage = {
        ...rawParsed,
        ...(rawParsed.usageKind === undefined && topKind !== undefined ? { usageKind: topKind } : {}),
        ...((rawParsed.contextTokens === undefined || rawParsed.contextTokens <= 0) && topCtx !== undefined
          ? { contextTokens: topCtx }
          : {}),
      };
      const prev = accumulatedEventUsage;
      const prevPosCtx =
        prev?.contextTokens !== undefined && prev.contextTokens > 0 ? prev.contextTokens : undefined;
      const parsedPosCtx =
        !isStale && parsed.contextTokens !== undefined && parsed.contextTokens > 0
          ? parsed.contextTokens
          : undefined;
      if (parsed.usageKind === 'step') {
        if (!prev || prev.usageKind !== 'step') {
          accumulatedEventUsage = {
            ...parsed,
            ...(parsedPosCtx === undefined && prevPosCtx !== undefined ? { contextTokens: prevPosCtx } : {}),
          };
          return;
        }
        const addOpt = (a?: number, b?: number) =>
          a !== undefined || b !== undefined ? (a ?? 0) + (b ?? 0) : undefined;
        const thinkingTokens = addOpt(prev.thinkingTokens, parsed.thinkingTokens);
        const cacheReadTokens = addOpt(prev.cacheReadTokens, parsed.cacheReadTokens);
        const cacheWriteTokens = addOpt(prev.cacheWriteTokens, parsed.cacheWriteTokens);
        const totalTokens = addOpt(prev.totalTokens, parsed.totalTokens);
        const costCents =
          prev.costCents !== undefined || parsed.costCents !== undefined
            ? Math.round(((prev.costCents ?? 0) + (parsed.costCents ?? 0)) * 1e6) / 1e6
            : undefined;
        const contextTokens = parsedPosCtx ?? prevPosCtx;
        const inputTokensIncludesCache =
          parsed.inputTokensIncludesCache === prev.inputTokensIncludesCache
            ? parsed.inputTokensIncludesCache
            : prev.inputTokensIncludesCache === undefined
              ? parsed.inputTokensIncludesCache
              : parsed.inputTokensIncludesCache === undefined
                ? prev.inputTokensIncludesCache
                : undefined;
        accumulatedEventUsage = {
          inputTokens: prev.inputTokens + parsed.inputTokens,
          outputTokens: prev.outputTokens + parsed.outputTokens,
          ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          ...(typeof inputTokensIncludesCache === 'boolean' ? { inputTokensIncludesCache } : {}),
          usageKind: 'step',
          ...(costCents !== undefined ? { costCents } : {}),
          ...(parsed.billingMode !== undefined
            ? { billingMode: parsed.billingMode }
            : prev.billingMode !== undefined
              ? { billingMode: prev.billingMode }
              : {}),
        };
        return;
      }
      const isContextOnlyUpdate =
        parsedPosCtx !== undefined &&
        parsed.inputTokens === 0 &&
        parsed.outputTokens === 0 &&
        (parsed.cacheReadTokens ?? 0) === 0 &&
        (parsed.cacheWriteTokens ?? 0) === 0 &&
        (parsed.thinkingTokens ?? 0) === 0 &&
        (parsed.costCents ?? 0) === 0;
      if (isContextOnlyUpdate && prev) {
        accumulatedEventUsage = {
          ...prev,
          contextTokens: parsedPosCtx,
          ...(parsed.billingMode !== undefined ? { billingMode: parsed.billingMode } : {}),
        };
        return;
      }
      accumulatedEventUsage = {
        ...parsed,
        ...(parsedPosCtx === undefined && prevPosCtx !== undefined ? { contextTokens: prevPosCtx } : {}),
      };
    };

    const ensureRpcSpawnFallback = (): void => {
      if (!rpcPromptDispatched || rpcSpawnReadySeen) return;
      rpcSpawnReadySeen = true;
      const fallbackTs = rpcSentAtMs > 0 ? rpcSentAtMs : Date.now();
      ctx.timingTracker?.markSpawnReady(fallbackTs, { measured: false });
      ctx.timingTracker?.markPromptDispatched(fallbackTs, { force: true });
    };

    const onDelegateEvent = (ev: unknown) => {
      // Delegate events use the harness protocol, while the transport heartbeat
      // consumes the runner's StreamEvent shape. Forward the progress-bearing
      // subset so local-fs delegates keep their lease alive during long turns.
      const delegateRecord = ev && typeof ev === 'object' ? ev as Record<string, unknown> : undefined;
      const delegateType = typeof delegateRecord?.type === 'string' ? delegateRecord.type : '';
      if (delegateRecord) {
        if (
          (delegateType === 'text' || delegateType === 'text_delta' || delegateType === 'final_text' || delegateType === 'assistant_text') &&
          typeof delegateRecord.text === 'string'
        ) {
          params.onEvent?.({ type: 'text_delta', text: delegateRecord.text });
        } else if ((delegateType === 'thinking' || delegateType === 'thinking_delta') && typeof delegateRecord.text === 'string') {
          params.onEvent?.({ type: 'thinking_delta', text: delegateRecord.text });
        } else if (
          delegateType === 'tool_start' || delegateType === 'tool_started' || delegateType === 'tool_end' ||
          delegateType === 'tool_ended' || delegateType === 'tool_activity' || delegateType === 'tool_call' ||
          delegateType === 'tool_use' || delegateType === 'tool_result' || delegateType === 'tool_stdout' ||
          delegateType === 'step_update'
        ) {
          params.onEvent?.({
            type: 'tool_call_delta',
            callId: typeof delegateRecord.callId === 'string' ? delegateRecord.callId : '',
            ...(typeof delegateRecord.toolName === 'string'
              ? { tool: delegateRecord.toolName }
              : typeof delegateRecord.name === 'string'
                ? { tool: delegateRecord.name }
                : {}),
            argsDelta: '',
          });
        } else if (delegateType === 'usage' || delegateType === 'usage_updated') {
          params.onEvent?.({ type: 'usage', usage: (delegateRecord.usage ?? {}) as never });
        }
      }
      if (ev && typeof ev === 'object') {
        const earlyType = typeof (ev as Record<string, unknown>).type === 'string' ? ((ev as Record<string, unknown>).type as string) : '';
        if (earlyType === 'runtime_phase') {
          const { phase, driver } = ev as { phase: string; driver: string };
          watchdog.onRuntimeEvent?.(phase, driver);
          return; // Execd diagnostics must not affect liveness, progress or live output.
        }
        if (earlyType && earlyType !== 'tool_activity') watchdog.onRuntimeEvent?.(earlyType);
        if (earlyType === 'compaction_updated') {
          streamedCompactions++;
          const completion = completedNativeCompaction(ev);
          if (completion) { nativeCompaction = completion; ctx.onNativeCompaction?.(completion); }
          ctx.workerLifecycle?.observeEvent(params.actor.id, ev);
          forwardDelegateEventToLive(ev, params.live);
          return;
        }
        if (earlyType === 'tool_activity') {
          watchdog.onToolActivity?.(ev as Extract<DelegateEvent, { type: 'tool_activity' }>);
          return;
        }
        if (earlyType === 'admission_queued') {
          watchdog.onActivity({ admissionQueued: true });
          return;
        }
        if (earlyType === 'admission_acquired') {
          watchdog.onActivity({ admissionAcquired: true });
          return;
        }
      }
      if (rpcPromptDispatched && ev && typeof ev === 'object') {
        const rec = ev as Record<string, unknown>;
        const t = typeof rec.type === 'string' ? rec.type : '';
        const evTs = typeof rec.ts === 'number' && Number.isFinite(rec.ts)
          ? rec.ts
          : typeof rec.receivedAt === 'number' && Number.isFinite(rec.receivedAt)
            ? rec.receivedAt
            : Date.now();
        if (t === 'session_ready') {
          const readyAt = typeof rec.readyAtMs === 'number' && Number.isFinite(rec.readyAtMs) ? rec.readyAtMs : evTs;
          const measured = rec.measured !== false;
          if (!rpcSpawnReadySeen) {
            rpcSpawnReadySeen = true;
            ctx.timingTracker?.markSpawnReady(readyAt, { measured });
            ctx.timingTracker?.markPromptDispatched(readyAt, { force: true });
          }
          watchdog.onActivity({ setupOnly: true });
          return;
        }
        if (t === 'prompt_accepted') {
          const acceptedAt = typeof rec.acceptedAtMs === 'number' && Number.isFinite(rec.acceptedAtMs) ? rec.acceptedAtMs : evTs;
          if (!rpcSpawnReadySeen) {
            rpcSpawnReadySeen = true;
            ctx.timingTracker?.markSpawnReady(acceptedAt, { measured: true });
          }
          ctx.timingTracker?.markPromptDispatched(acceptedAt, { force: true });
          watchdog.onActivity({ setupOnly: true });
          return;
        }
        if (t === 'error' && rec.failure && typeof rec.failure === 'object') {
          recordRpcStructuredFailure(rec.failure);
        }
        if (!rpcSpawnReadySeen && streamEventsCount === 0 && (t === 'session' || t === 'session_opened' || t === 'init')) {
          rpcSpawnReadySeen = true;
          ctx.timingTracker?.markSpawnReady(evTs, { measured: true });
          ctx.timingTracker?.markPromptDispatched(evTs, { force: true });
        }
      }
      const streamDelta = countDelegateStreamEvent(ev, ctx.timingTracker, ensureRpcSpawnFallback);
      const evType =
        ev && typeof ev === 'object' && typeof (ev as Record<string, unknown>).type === 'string'
          ? ((ev as Record<string, unknown>).type as string)
          : '';
      const isProgressEvent =
        streamDelta > 0 ||
        evType === 'artifact' ||
        evType === 'artifact_produced' ||
        evType === 'assistant_text' ||
        evType === 'result' ||
        evType === 'usage' ||
        evType === 'usage_updated' ||
        evType === 'tool_start' ||
        evType === 'tool_call' ||
        evType === 'tool_end';
      watchdog.onActivity(isProgressEvent ? undefined : { setupOnly: true });
      ctx.workerLifecycle?.observeEvent(params.actor.id, ev);
      const sid = extractEventSessionId(ev);
      if (sid) { eventCapturedSessionId = sid; ctx.onSessionId?.(sid); }
      if (ev && typeof ev === 'object') {
        const rec = ev as Record<string, unknown>;
        if (rec.type === 'usage_updated' || rec.type === 'usage') {
          lastUsageEvent = rec;
          foldDelegateEventUsage(rec);
          if (!params.controlledPi && !rec.stale && !(Array.isArray(rec.agentPath) && rec.agentPath.length)) {
            const u = rec.usage && typeof rec.usage === 'object' ? (rec.usage as Record<string, unknown>) : rec;
            const kind = typeof rec.usageKind === 'string' ? rec.usageKind : (typeof u.usageKind === 'string' ? u.usageKind : undefined);
            const pos = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
            const reportedWindow = validContextWindow(rec.contextWindow) ?? validContextWindow(u.contextWindow) ?? validContextWindow(u.context_window);
            if (reportedWindow !== undefined) eventContextWindowTokens = reportedWindow;
            const explicitCtx = pos(rec.contextTokens) ?? pos(u.contextTokens) ?? pos(u.context_tokens);
            if (rec.scope === 'result') {
              if (delegateExec && explicitCtx !== undefined && explicitCtx > 0) {
                ctx.onLiveContextTokens?.(explicitCtx, eventContextWindowTokens);
              }
            } else if (explicitCtx !== undefined) {
              eventExplicitContextTokens = explicitCtx;
              const isContextOnlyUpdate =
                kind === 'turn_total' &&
                (pos(u.inputTokens) ?? 0) === 0 &&
                (pos(u.outputTokens) ?? 0) === 0 &&
                (pos(u.cacheReadTokens) ?? 0) === 0 &&
                (pos(u.cacheWriteTokens) ?? 0) === 0;
              if (kind === 'step' || isContextOnlyUpdate) {
                eventSawStepUsage = true;
                eventLastStepContextTokens = explicitCtx;
              }
              if (delegateExec) ctx.onStepContextTokens?.(explicitCtx, nonEmpty(rec.messageId) ?? undefined, eventContextWindowTokens, steer);
            }
          }
        }
      }
      streamEventsCount += streamDelta;
      forwardDelegateEventToLive(ev, params.live, stepCollector, toolNameByCallId, {
        onStart: (name, callId, detail) => {
          ensureRpcSpawnFallback();
          toolCallsCount += 1;
          const k = toolKeys.start(name, callId);
          watchdog.onToolStart(k, name, detail); stepInterrupt.onToolStart(k); ctx.timingTracker?.onToolStart(k);
        },
        onEnd: (name, callId) => {
          const k = toolKeys.end(name, callId);
          if (k) { watchdog.onToolEnd(k); ctx.timingTracker?.onToolEnd(k); stepInterrupt.onToolEnd(k); }
          else { toolCallsCount += 1; ctx.timingTracker?.onToolEnd(undefined); stepInterrupt.onToolEnd(`unmatched:${name ?? 'tool'}:${callId ?? ''}`); }
        },
      }, params.trace);
    };

    const runAttempt = async (resumeSid: string | null, attemptPrompt: string, allowWarmReuse: boolean): Promise<DelegateExecutionResult> => {
      const attemptStartedAt = Date.now();
      toolCallsCount = 0; lastPromptRejectCode = undefined; directStructuredFailure = null; directSawStepUsage = undefined;
      directLastStepContextTokens = 0; directContextWindowTokens = undefined;
      directPromptDispatched = undefined; directSawSubstantiveTurnOutput = undefined;
      rpcPromptDispatched = false; rpcSpawnReadySeen = false; rpcSentAtMs = 0;
      eventSawStepUsage = false; eventLastStepContextTokens = 0; eventExplicitContextTokens = 0;
      sawStaleUsageEvent = false;
      eventContextWindowTokens = undefined;
      nativeCompaction = undefined;
      eventCapturedSessionId = null; lastUsageEvent = null; accumulatedEventUsage = null;
      eventStructuredFailure = null;

      if (delegateExec) {
        const kernelSockPath = runtimeEnv.LEAF_KERNEL_SOCK?.trim() || params.client.socketPath?.trim() || env.LEAF_KERNEL_SOCK?.trim() || '';
        const execdClient = asExecdClientForBg(delegateExec);
        const runnerProxy = await startRunnerCtxProxy({
          kernelSockPath, actorId: params.actor.id, actorKind: params.actor.kind ?? null,
          parentId: params.actor.parentId ?? null, projectId: params.actor.projectId ?? null,
          baseRuntimeEnv: runtimeEnv, ...(execdClient ? { execdClient } : {}),
          executionLease: params.turnId ? { turnId: params.turnId, ...(params.leaseEpoch !== undefined ? { leaseEpoch: params.leaseEpoch } : {}) } : null,
          env,
        });
        try {
          const preRpcCheck = ctx.verifyPreDispatch?.();
          if (preRpcCheck && !preRpcCheck.ok) {
            preDispatchAborted = preRpcCheck.reason;
            return { exitCode: null, aborted: true, text: '', error: preRpcCheck.reason, stderr: '', durationMs: Date.now() - attemptStartedAt };
          }
          rpcSpawnReadySeen = false;
          rpcSentAtMs = Date.now();
          rpcPromptDispatched = true;
          try {
            const readOnlyRoots = resolveActorReadOnlyRoots({
              dbPath: params.dbPath ?? params.store.dbPath,
              actorKind: params.actor.kind,
              actorWorkDir: effectiveWtInfo.worktreeRoot,
              coordinatorWorkDir: findOwningCoordinatorWorkDir(params.actor, params.store, env),
              skillsDirs: params.skillsDirs,
              env,
            });
            const projects = discoveryProjectRoots(params);
            readOnlyRoots.push(...projects);
            if (params.controlledPi) readOnlyRoots.push(...params.controlledPi.packageDirs);
            const delegateSandboxPolicy =
              issueDeliverablesDirs.length > 0 || readOnlyRoots.length > 0
                ? {
                    ...(projects.length ? { readOnlyProjects: projects } : {}),
                    ...(issueDeliverablesDirs.length > 0 ? { rwBinds: issueDeliverablesDirs } : {}),
                    ...(readOnlyRoots.length > 0 ? { roBinds: readOnlyRoots } : {}),
                  }
                : undefined;
            await prewarmInboxVideoKeyframes(params.peekedInbox, params.actor, runtimeEnv.LEAF_UPLOADS_DIR);
            const imageUrls = inboxImageUrls(params.peekedInbox, params.actor, runtimeEnv.LEAF_UPLOADS_DIR, runtimeEnv.LEAF_ATTACHMENTS_DIR);
            streamedCompactions = 0;
            const runId = randomUUID();
            steer = delegateExec.steerDelegate
              ? input => delegateExec.steerDelegate!({ runId, actorId: params.actor.id, ...input })
              : undefined;
            // Pi reports the whole session (including output) at agent_settled.
            // The proxy sees each prompt's actual occupancy, including cache reads.
            if (params.controlledPi) {
              eventContextWindowTokens = params.controlledPi.config.model.contextWindow;
              params.controlledPi.onStep = (tokens, toolStep) => {
                eventSawStepUsage = true;
                eventLastStepContextTokens = tokens;
                ctx.onStepContextTokens?.(tokens, undefined, eventContextWindowTokens, toolStep ? steer : undefined);
              };
            }
            if (!params.controlledPi) params.trace?.cli(attemptPrompt, delegateModel ?? params.actor.model ?? rawCli, resumeSid ? 'resume' : 'main',
              { imageUrls, effort });
            const rpcRes = await delegateExec.runDelegate({
              ...(params.controlledPi ? { controlledPi: params.controlledPi.config } : {}),
              ...(imageUrls.length ? { imageUrls } : {}),
              engine, provider: rawCli, ...(delegateModel ? { model: delegateModel } : {}), ...(effort ? { effort } : {}),
              ...(ctx.subagents !== undefined ? { subagents: ctx.subagents } : {}),
              prompt: attemptPrompt, cwd: effectiveWtInfo.delegateCwd, worktreeRoot: effectiveWtInfo.worktreeRoot, workDir: effectiveWtInfo.delegateCwd,
              sandboxMode: isReadOnlyDelegateTurn ? 'read_only' : effectiveSandboxMode,
              ...(effectiveWtInfo.writeScope !== undefined ? { writeScope: effectiveWtInfo.writeScope } : {}),
              ...(delegateSandboxPolicy ? { sandboxPolicy: delegateSandboxPolicy } : {}),
              actorId: params.actor.id, actorKind: params.actor.kind ?? null, parentId: params.actor.parentId, projectId: params.actor.projectId,
              sessionId: params.sessionId, turnId: params.turnId, runId, externalSessionId: resumeSid, ...(resumeSid ? { conversationId: resumeSid } : {}),
              persistedSessionWatermark: allowWarmReuse ? preTurnPersistedWatermark : null,
              dispatchGuard: {
                ...(kernelSockPath ? { kernelSockPath } : {}),
                turnId: params.turnId,
                ...(params.leaseEpoch !== undefined ? { leaseEpoch: params.leaseEpoch } : {}),
                ...(ctx.expectedContextGeneration !== undefined ? { expectedContextGeneration: ctx.expectedContextGeneration } : {}),
                ...(ctx.compactBoundary ? { expectedCompactBoundary: ctx.compactBoundary } : {}),
              },
              runtimeEnv: runnerProxy.runtimeEnv, ...(!params.controlledPi && delegateAuthEnv ? { delegateAuthEnv } : {}),
              ...(seedHomeDir ? {
                seedHomeDir, credentialSyncPaths: resolveCredentialSyncPaths(localRuntime?.credentialSyncPaths, env, rawCli),
              } : {}),
              ...(slotReauthEpoch != null ? { reauthEpoch: slotReauthEpoch } : {}),
              ...(ephemeralHome !== undefined ? { ephemeralHome } : {}),
              ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
              // Execd also uses runtimeId to select HOME. Keep it absent for host accounts.
              ...(localRuntime ? { runtimeId: localRuntime.id } : {}),
              ...(ctx.expectedEffectiveModel !== undefined ? { expectedEffectiveModel: ctx.expectedEffectiveModel } : {}),
              timeoutMs, stalledToolTimeoutMs: watchdog.stalledToolTimeoutMs, signal: params.turnAbort.signal,
            }, onDelegateEvent, params.turnAbort.signal).finally(() => params.controlledPi?.waitForAccounting());
            if (rpcRes.credentialsWritten && localRuntime && ctx.workerLifecycle) {
              await ctx.workerLifecycle.hibernateIdleSlotSessions(localRuntime.id, {
                excludeActorId: params.actor.id, cliFamily: rawCli,
              }).catch(() => {});
            }
            // Delivery can be partial. Fold all completions but don't republish streamed diagnostics.
            const compactions = rpcRes.events?.filter((ev) => ev.type === 'compaction_updated');
            compactions?.forEach((ev, index) => {
              if (index < streamedCompactions) return;
              const completion = completedNativeCompaction(ev);
              if (completion) { nativeCompaction = completion; ctx.onNativeCompaction?.(completion); }
              forwardDelegateEventToLive(ev, params.live);
            });
            if (rpcRes.preDispatchAbortReason) {
              preDispatchAborted = rpcRes.preDispatchAbortReason;
            }
            return rpcRes;
          } catch (rpcErr) {
            const msg = rpcErr instanceof Error ? rpcErr.message : String(rpcErr);
            const errRec = rpcErr && typeof rpcErr === 'object' ? (rpcErr as { code?: unknown; reason?: unknown }) : null;
            const code = typeof errRec?.code === 'string' ? errRec.code : undefined;
            const reason = typeof errRec?.reason === 'string' ? errRec.reason : undefined;
            if (resumeSid && (isSessionInUseFailure({ code, reason, error: msg, stderr: msg }) || isResumeSessionNotFoundFailure({ code, reason, error: msg, stderr: msg }))) {
              return { exitCode: 1, aborted: false, text: '', error: msg, stderr: msg, events: [{ type: 'error', message: msg, ...(code ? { code } : {}) }], durationMs: Date.now() - attemptStartedAt };
            }
            throw rpcErr;
          }
        } finally {
          if (params.controlledPi) params.controlledPi.onStep = undefined;
          steer = undefined;
          ensureRpcSpawnFallback();
          await runnerProxy.close();
        }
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
        onDelegateEvent, onStepContextTokens: ctx.onStepContextTokens,
        onLiveContextTokens: ctx.onLiveContextTokens, onSessionId: ctx.onSessionId,
        onNativeCompaction: ctx.onNativeCompaction,
        onUnreturnedUsage: (u, sid) => { if (u) pendingAttempt.current = { res: { exitCode: 1, text: '', usage: u }, ownerSid: sid }; },
        verifyPreDispatch: ctx.verifyPreDispatch,
      });
      if (direct.preDispatchAbortReason) {
        preDispatchAborted = direct.preDispatchAbortReason;
      }
      retainedSessionHandle = direct.retainedSessionHandle; retainedProcessExited = direct.retainedProcessExited;
      lastPromptRejectCode = direct.lastPromptRejectCode; directStructuredFailure = direct.structuredFailure ?? null; directSawStepUsage = direct.sawStepUsage; directLastStepContextTokens = direct.lastStepContextTokens;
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
        clearRetainedHandle: (ex) => { retainedSessionHandle = null; retainedProcessExited = ex; },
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
            toolCallsCount,
            countDelegateBatchToolEvents(dRes.events),
            getStepCollectorStepsSince(stepCollector, stepCheckpoint).filter((s) => s.kind === 'tool').length,
          ) > 0 ||
          detectEndedByCtxPost(dRes, params.store, params.actor.id, startedAt, {
            ...(preAttemptSentMaxSeq !== undefined ? { preTurnSentMaxSeq: preAttemptSentMaxSeq } : {}),
            turnId: params.turnId,
          }),
        onDiscardAttempt: (dRes, ownerSid) => { recordDiscardedUsageIfBillable(discardedAttemptUsages, extractDelegateUsage(dRes), ownerSid); pendingAttempt.current = null; },
        onResetAttempt: () => { if (typeof params.live?.resetStream === 'function') params.live.resetStream(); streamEventsCount = 0; toolCallsCount = 0; lastPromptRejectCode = undefined; directStructuredFailure = null; eventStructuredFailure = null; toolNameByCallId.clear(); resetStepCollector(stepCollector, stepCheckpoint); watchdog.resetSetup?.(); ctx.timingTracker?.resetAttempt(); },
        buildFreshPrompt: buildFreshDelegatePrompt, onSessionId: ctx.onSessionId,
        onAttemptResult: (dRes, ownerSid) => { pendingAttempt.current = { res: dRes, ownerSid }; },
      });
      delegateRes = recovery.result; clearMismatchedSessionId = recovery.resumeSessionMismatched;
      recoveredToFreshSession = recovery.recoveredToFreshSession; recoveredUsageOwnerSessionId = recovery.usageOwnerSessionId;
      const finalAbortReason = preDispatchAborted ?? recovery.preDispatchAbortReason ?? delegateRes.preDispatchAbortReason;
      if (finalAbortReason) {
        return makePreDispatchAbortOutcome(finalAbortReason);
      }
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code === 'ABORTED' && (params.turnAbort.signal.aborted || params.getInterrupted().interrupted || stepInterrupt.wasTriggered())) {
        const abortedSid = eventCapturedSessionId ?? effectiveResumeSessionId;
        delegateRes = {
          exitCode: null, signal: 'SIGTERM', timedOut: Boolean(ctx.watchdogTimedOutReason()), aborted: !ctx.watchdogTimedOutReason(),
          durationMs: Date.now() - turnStartedAt, text: '', stderr: '',
          ...(abortedSid ? { externalSessionId: abortedSid } : {}),
          ...(accumulatedEventUsage ? { usage: accumulatedEventUsage } : lastUsageEvent ? { events: [lastUsageEvent] } : {}),
        };
        pendingAttempt.current = null;
      } else throw err;
    }

    const primaryText = (delegateRes.text ?? '').trim();
    const stderr = (delegateRes.stderr ?? '').trim();
    const resolvedToolCallsCount = Math.max(
      toolCallsCount,
      countDelegateBatchToolEvents(delegateRes.events),
      getStepCollectorStepsSince(stepCollector, stepCheckpoint).filter((s) => s.kind === 'tool').length,
    );
    const rawResolvedUsage =
      extractDelegateUsage(delegateRes) ??
      accumulatedEventUsage ??
      (lastUsageEvent ? extractDelegateUsage({ exitCode: delegateRes.exitCode, text: '', events: [lastUsageEvent] }) : undefined);
    const cumulativeUsage = rawResolvedUsage ? isCumulativeSessionUsage({ usage: rawResolvedUsage, rawCli }) : false;
    let usage = rawResolvedUsage;
    if (
      usage &&
      !(typeof usage.contextTokens === 'number' && Number.isFinite(usage.contextTokens) && usage.contextTokens > 0) &&
      !cumulativeUsage
    ) {
      const observedCtx =
        directSawStepUsage !== undefined
          ? (directLastStepContextTokens > 0 ? directLastStepContextTokens : 0)
          : (eventLastStepContextTokens > 0 ? eventLastStepContextTokens : eventExplicitContextTokens);
      if (observedCtx > 0) {
        usage = { ...usage, contextTokens: observedCtx };
      } else if (
        directSawStepUsage === undefined &&
        usage.usageKind === 'turn_total' &&
        resolvedToolCallsCount === 0 &&
        !sawStaleUsageEvent &&
        usage.inputTokens > 0
      ) {
        const singleStepCtx = Math.floor(
          usage.inputTokensIncludesCache === true
            ? Math.max(usage.inputTokens, (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
            : usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
        );
        if (singleStepCtx > 0) {
          usage = { ...usage, contextTokens: singleStepCtx };
        }
      }
    }
    const rawCapturedSid = extractExternalSessionId(delegateRes) ?? eventCapturedSessionId;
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
    lifecycleSettled = settled.lifecycleSettled; retainedSessionHandle = settled.retainedSessionHandle; retainedProcessExited = settled.retainedProcessExited;

    const resolvedSawStepUsage = directSawStepUsage !== undefined
      ? directSawStepUsage
      : eventSawStepUsage || (!cumulativeUsage && usage?.usageKind !== 'turn_total' && Boolean(usage?.contextTokens && usage.contextTokens > 0));
    const resolvedLastStepContextTokens = directSawStepUsage !== undefined
      ? directLastStepContextTokens
      : eventSawStepUsage ? eventLastStepContextTokens : resolvedSawStepUsage ? (usage?.contextTokens ?? 0) : 0;
    pendingAttempt.current = null;

    const resolvedContextWindowTokens = directContextWindowTokens ?? validContextWindow(delegateRes.usage?.contextWindow) ?? eventContextWindowTokens;
    const resolvedPromptDispatched = directPromptDispatched !== undefined ? directPromptDispatched : rpcPromptDispatched;
    const rpcResultStructuredFailure = delegateRes.structuredFailure ? toStructuredTurnFailure(delegateRes.structuredFailure) : null;
    const resolvedStructuredFailure =
      directStructuredFailure ??
      (rpcResultStructuredFailure && eventStructuredFailure
        ? structuredFailurePriority(rpcResultStructuredFailure) >= structuredFailurePriority(eventStructuredFailure)
          ? rpcResultStructuredFailure
          : eventStructuredFailure
        : rpcResultStructuredFailure ?? eventStructuredFailure);
    return {
      exitCode: delegateRes.exitCode, timedOut: Boolean(delegateRes.timedOut), aborted: Boolean(delegateRes.aborted),
      durationMs: delegateRes.durationMs || Date.now() - turnStartedAt, primaryText,
      diagText: collectDelegateDiagText(delegateRes, primaryText), stderr, capturedSessionId, usageOwnerSessionId,
      ...(clearMismatchedSessionId ? { resumeSessionMismatched: true } : {}),
      ...(recoveredToFreshSession ? { recoveredToFreshSession: true } : {}),
      usage, ...(discardedAttemptUsages.length > 0 ? { discardedAttemptUsages } : {}),
      lastStepContextTokens: resolvedLastStepContextTokens, sawStepUsage: resolvedSawStepUsage, accountFatal,
      ...(resolvedContextWindowTokens !== undefined ? { contextWindowTokens: resolvedContextWindowTokens } : {}),
      ...(nativeCompaction ? { nativeCompaction } : {}),
      promptDispatched: resolvedPromptDispatched,
      ...(directSawSubstantiveTurnOutput !== undefined ? { sawSubstantiveTurnOutput: directSawSubstantiveTurnOutput } : {}),
      ...(delegateRes.exitCode !== 0 && resolvedStructuredFailure ? { structuredFailure: resolvedStructuredFailure } : {}),
      endedByCtxPost: detectEndedByCtxPost(delegateRes, params.store, params.actor.id, turnStartedAt, {
        ...(ctx.preTurnSentMaxSeq !== undefined ? { preTurnSentMaxSeq: ctx.preTurnSentMaxSeq } : {}),
        turnId: params.turnId,
        senderKind: params.actor.kind,
        parentId: params.actor.parentId,
      }),
      streamEventsCount, toolCallsCount: resolvedToolCallsCount,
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
