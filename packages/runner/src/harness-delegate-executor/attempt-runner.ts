// Pre-dispatch delegate environment preparation and sandboxed `delegate:*` RPC attempt runner.

import { randomUUID } from 'node:crypto';
import { DELEGATE_AUTH_KEYS, type ExecdClient } from '../../../execd/src/index.ts';
import { resolveCredentialSyncPaths, type HarnessSandboxMode } from '../../../harness/src/index.ts';
import { ensureRootDeliverablesDirSync } from '../../../platform/src/index.ts';
import { discoveryProjectRoots } from '../discovery.ts';
import { inspectDirectoryPath, parseRootTokenExpiresAtMs } from '../harness-child-env.ts';
import type { HarnessAttemptContextGuard } from '../harness-context-guard.ts';
import {
  captureStepCollectorCheckpoint,
  resolveSlotReauthEpoch,
  type DiscardedAttemptUsage,
  type PreDispatchAbortReason,
  type PreDispatchVerifier,
  type TurnExecutionOutcome,
} from '../harness-turn-executors.ts';
import {
  buildDelegateRuntimeEnv,
  isResumeSessionNotFoundFailure,
  isSessionInUseFailure,
  nonEmpty,
  type AgyEffortLevel,
  type DelegateExecutionResult,
  type DelegateExecutor,
  type TurnStepCollector,
} from '../harness-turn-helpers.ts';
import type { DelegateTurnParams } from '../harness-turn-runner.ts';
import { applyWorkerEnvHygiene, resolveActorReadOnlyRoots, resolveLocalExecutionSandboxPolicy } from '../host-turn-env.ts';
import { inboxImageUrls, prewarmInboxVideoKeyframes } from '../inbox-attachments.ts';
import { findOwningCoordinatorWorkDir, provisionActorIssueDeliverablesDirs, selectedRootWorkspace } from '../issue-deliverables.ts';
import type { LocalRuntimeConfig } from '../local-runtime-env.ts';
import { startRunnerCtxProxy } from '../runner-ctx-proxy.ts';
import { readPersistedSessionWatermark } from '../session-watermark.ts';
import type { PromptTruncationInfo, TurnTimingTracker } from '../turn-telemetry.ts';
import type { ActiveToolKeyTracker, StepBoundaryInterruptController, TurnWatchdogHandle } from '../turn-watchdog.ts';
import {
  DEFAULT_DETACHED_CLOSE_TIMEOUT_MS,
  waitForCloseBounded,
  type PersistentWorkerLifecycleManager,
} from '../worker-lifecycle.ts';
import type { DelegateEventObserver } from './event-observer.ts';

export interface ExecuteDelegateModeContext {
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
}

export interface PreparedDelegateTurn {
  turnStartedAt: number;
  stepCheckpoint: ReturnType<typeof captureStepCollectorCheckpoint>;
  preAttemptSentMaxSeq: number | undefined;
  effectiveSandboxMode: HarnessSandboxMode;
  isReadOnlyDelegateTurn: boolean;
  seedHomeDir: string | undefined;
  upstreamProxyUrl: string | undefined;
  ephemeralHome: boolean | undefined;
  slotReauthEpoch: number | null;
  preTurnPersistedWatermark: string | null;
  beginInfo: ReturnType<PersistentWorkerLifecycleManager['beginTurn']> | undefined;
  effectiveWtInfo: ExecuteDelegateModeContext['wtInfo'];
  issueDeliverablesDirs: string[];
  runtimeEnv: Record<string, string>;
  delegateAuthEnv: Record<string, string> | undefined;
  hasRootToken: boolean;
  rootTokenExpiresAtMs: number | null;
}

function asExecdClientForBg(exec: DelegateExecutor | null): ExecdClient | undefined {
  const c = exec as unknown as Partial<ExecdClient> | null;
  return c && typeof c.bgList === 'function' && typeof c.bgStatus === 'function' && typeof c.bgExtend === 'function' && typeof c.bgKill === 'function'
    ? (exec as unknown as ExecdClient) : undefined;
}

export function makePreDispatchAbortOutcome(
  reason: PreDispatchAbortReason,
  turnStartedAt: number,
): TurnExecutionOutcome {
  return {
    exitCode: null, timedOut: false, aborted: true, durationMs: Date.now() - turnStartedAt,
    primaryText: '', diagText: reason, stderr: '', capturedSessionId: null,
    lastStepContextTokens: 0, sawStepUsage: false, accountFatal: null, endedByCtxPost: false,
    streamEventsCount: 0, toolCallsCount: 0, promptDispatched: false, sawSubstantiveTurnOutput: false,
    preDispatchAbortReason: reason,
  };
}

export async function prepareDelegateTurnEnvironment(
  ctx: ExecuteDelegateModeContext,
): Promise<{ kind: 'early_return'; outcome: TurnExecutionOutcome } | { kind: 'ready'; prepared: PreparedDelegateTurn }> {
  const { params, rawCli, delegateModel, effort, wtInfo, env, localRuntime, delegateExec, resumeSessionId, stepCollector } = ctx;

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
  const preBeginCheck = ctx.verifyPreDispatch?.();
  if (preBeginCheck && !preBeginCheck.ok) {
    return { kind: 'early_return', outcome: makePreDispatchAbortOutcome(preBeginCheck.reason, turnStartedAt) };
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
        kind: 'early_return',
        outcome: {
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
        },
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

  return {
    kind: 'ready',
    prepared: {
      turnStartedAt,
      stepCheckpoint,
      preAttemptSentMaxSeq,
      effectiveSandboxMode,
      isReadOnlyDelegateTurn,
      seedHomeDir,
      upstreamProxyUrl,
      ephemeralHome,
      slotReauthEpoch,
      preTurnPersistedWatermark,
      beginInfo,
      effectiveWtInfo,
      issueDeliverablesDirs,
      runtimeEnv,
      delegateAuthEnv,
      hasRootToken,
      rootTokenExpiresAtMs,
    },
  };
}

export async function runRpcDelegateAttempt(opts: {
  ctx: ExecuteDelegateModeContext;
  prepared: PreparedDelegateTurn;
  delegateExec: DelegateExecutor;
  observer: DelegateEventObserver;
  resumeSid: string | null;
  attemptPrompt: string;
  allowWarmReuse: boolean;
  attemptStartedAt: number;
  onPreDispatchAbort: (reason: PreDispatchAbortReason) => void;
}): Promise<DelegateExecutionResult> {
  const { ctx, prepared, delegateExec, observer, resumeSid, attemptPrompt, allowWarmReuse, attemptStartedAt, onPreDispatchAbort } = opts;
  const { params, rawCli, engine, delegateModel, effort, env, localRuntime, timeoutMs, watchdog } = ctx;
  const {
    runtimeEnv, effectiveWtInfo, issueDeliverablesDirs, isReadOnlyDelegateTurn, effectiveSandboxMode,
    preTurnPersistedWatermark, delegateAuthEnv, seedHomeDir, slotReauthEpoch, ephemeralHome, upstreamProxyUrl,
  } = prepared;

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
      onPreDispatchAbort(preRpcCheck.reason);
      return { exitCode: null, aborted: true, text: '', error: preRpcCheck.reason, stderr: '', durationMs: Date.now() - attemptStartedAt };
    }
    observer.beginRpcDispatch();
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
      observer.resetStreamedCompactions();
      const runId = randomUUID();
      observer.setSteer(
        delegateExec.steerDelegate
          ? input => delegateExec.steerDelegate!({ runId, actorId: params.actor.id, ...input })
          : undefined,
      );
      // Pi reports the whole session (including output) at agent_settled.
      // The proxy sees each prompt's actual occupancy, including cache reads.
      if (params.controlledPi) {
        params.controlledPi.cwd = effectiveWtInfo.delegateCwd;
        observer.setControlledPiContextWindow(params.controlledPi.config.model.contextWindow);
        params.controlledPi.onStep = (tokens, toolStep) => {
          observer.onControlledPiStep(tokens, toolStep);
        };
      }
      const request = params.controlledPi ? undefined : params.trace?.cli(attemptPrompt, delegateModel ?? params.actor.model ?? rawCli, resumeSid ? 'resume' : 'main',
        { imageUrls, effort });
      const chunks: string[] = [];
      const rpcRes = await delegateExec.runDelegate({
        ...(request ? { captureTranscript: { cursor: params.trace?.transcriptCursor(params.store.db, resumeSid) } } : {}),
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
      }, (event) => {
        if (event && typeof event === 'object' && 'type' in event && event.type === 'native_transcript') {
          if (request && 'chunk' in event && typeof event.chunk === 'string') chunks.push(event.chunk);
          return;
        }
        observer.onDelegateEvent(event);
      }, params.turnAbort.signal).finally(() => params.controlledPi?.waitForAccounting());
      if (request && chunks.length) {
        try {
          const snapshot = JSON.parse(chunks.join('')) as import('../../../store/src/index.ts').TraceHarnessSnapshot;
          if (snapshot.sessionId === (rpcRes.conversationId ?? rpcRes.externalSessionId) && Array.isArray(snapshot.records)) {
            request.harness = snapshot;
          }
        } catch {
          // A partial diagnostic stream still has the ordinary Leaf trace.
        }
      }
      if (rpcRes.credentialsWritten && localRuntime && ctx.workerLifecycle) {
        await ctx.workerLifecycle.hibernateIdleSlotSessions(localRuntime.id, {
          excludeActorId: params.actor.id, cliFamily: rawCli,
        }).catch(() => {});
      }
      observer.foldPostRpcCompactions(rpcRes.events);
      if (rpcRes.preDispatchAbortReason) {
        onPreDispatchAbort(rpcRes.preDispatchAbortReason);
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
    observer.setSteer(undefined);
    observer.ensureRpcSpawnFallback();
    await runnerProxy.close();
  }
}
