import { errorMessage } from '../cli-output.ts';
import {
  DEFAULT_REMOTE_WORKSPACE_TTL_MS,
  RemoteCasWorkspaceManager,
  type AcquiredRemoteTurnStagingDir,
  type AcquiredRemoteWorkspace,
} from '../remote-cas-workspace-manager.ts';
import type { TurnTransportPrepareResult } from '../node-transport-adapters.ts';
import {
  LocalCasBlobStore,
  buildDiscoveryContext,
  createDefaultRuntimeDriverRegistry,
  isStaleRemoteSessionError,
  sanitizeOutboundText,
  type TurnAssignFrame,
  type TurnExecutionOutcome,
  type TurnTelemetry,
} from '../../../node/src/index.ts';
import { runDriverAttempt } from './driver-attempt.ts';
import { parseWorkspaceTruncation } from './manifest.ts';
import {
  buildPromptAndAttachments,
  hydrateInputBlobsAndManifest,
  materializeDeliverables,
  materializeWorkspace,
} from './materialize.ts';
import {
  buildFailureDiagnosticOutcome,
  captureAndUploadTurnOutputs,
  isStaleSessionDefinitelyUnexecuted,
  reconcileRemoteTurnAccounting,
} from './output-capture.ts';
import {
  invalidateRuntimeProbeCaches,
  resolveDriverAndModel,
  resolveSessionContinuity,
  validateDriverCapabilities,
  verifyTurnCapabilities,
} from './runtime-resolution.ts';
import {
  DEFAULT_REMOTE_TURN_TIMEOUT_MS,
  MAX_REMOTE_TURN_TIMEOUT_MS,
  clampTimeoutMs,
  parsePositiveIntEnv,
  type RemoteCasTurnExecutorOptions,
  type RemoteCasTurnHooks,
} from './types.ts';

/**
 * Builds the default `executeRemoteTurn` handler wired into `RemoteCasTurnTransportAdapter`
 * for `leaf node connect --mode remote-cas`.
 */
export function createDefaultRemoteCasTurnExecutor(
  opts: RemoteCasTurnExecutorOptions,
): (
  turn: TurnAssignFrame,
  prepared: TurnTransportPrepareResult,
  signal: AbortSignal,
  blobStore: LocalCasBlobStore,
  hooks?: RemoteCasTurnHooks,
) => Promise<TurnExecutionOutcome> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? (() => Date.now());
  const maxTimeoutMs =
    opts.maxTimeoutMs !== undefined
      ? clampTimeoutMs(opts.maxTimeoutMs, MAX_REMOTE_TURN_TIMEOUT_MS)
      : env.LEAF_REMOTE_TURN_MAX_TIMEOUT_MS?.trim()
        ? parsePositiveIntEnv(env.LEAF_REMOTE_TURN_MAX_TIMEOUT_MS, MAX_REMOTE_TURN_TIMEOUT_MS)
        : opts.timeoutMs !== undefined
          ? clampTimeoutMs(opts.timeoutMs, DEFAULT_REMOTE_TURN_TIMEOUT_MS)
          : MAX_REMOTE_TURN_TIMEOUT_MS;
  const defaultTimeoutMs = clampTimeoutMs(
    opts.timeoutMs,
    parsePositiveIntEnv(env.LEAF_REMOTE_TURN_TIMEOUT_MS, DEFAULT_REMOTE_TURN_TIMEOUT_MS),
    maxTimeoutMs,
  );
  const workspaceTtlMs = parsePositiveIntEnv(
    env.LEAF_REMOTE_WORKSPACE_TTL_MS,
    opts.workspaceTtlMs ?? DEFAULT_REMOTE_WORKSPACE_TTL_MS,
  );
  const workspaceManager = opts.workspaceManager ?? new RemoteCasWorkspaceManager(opts.dataDir, { ttlMs: workspaceTtlMs });
  try {
    workspaceManager.sweepOrphanTurnDirs(now());
  } catch { /* best-effort startup orphan turn staging GC */ }
  const registry = opts.runtimeDrivers ?? createDefaultRuntimeDriverRegistry();

  return async (
    turn: TurnAssignFrame,
    prepared: TurnTransportPrepareResult,
    signal: AbortSignal,
    blobStore: LocalCasBlobStore,
    hooks?: RemoteCasTurnHooks,
  ): Promise<TurnExecutionOutcome> => {
    const startedAt = now();
    const queueMs = Math.max(0, startedAt - turn.ts);
    const errorOutcome = (error: string, exitAttribution: string): TurnExecutionOutcome => ({
      outcome: 'error',
      error,
      telemetry: { queueMs, exitAttribution },
    });

    if (signal.aborted) {
      const reason = typeof signal.reason === 'string' && signal.reason.trim() ? signal.reason.trim() : 'turn_cancelled';
      return {
        outcome: 'cancelled',
        error: sanitizeOutboundText(reason),
        telemetry: { queueMs, exitAttribution: 'cancelled_before_start' },
      };
    }

    const arch = opts.arch ?? process.arch;
    const sandboxMode = turn.sandboxMode ?? 'full_access';
    const capCheck = verifyTurnCapabilities({ opts, env, platform, arch, turn, errorOutcome });
    if (!capCheck.ok) return capCheck.outcome;
    const { capabilityMount } = capCheck;

    let acquiredTurnDir: AcquiredRemoteTurnStagingDir | null = null;
    let turnDir: string | null = null;
    let acquiredWorkspace: AcquiredRemoteWorkspace | null = null;
    let shouldRemoveFreshWorkspaceOnFail = false;
    const execAbort = new AbortController();
    let timedOut = false;
    let watchdogTimeoutReason: string | null = null;
    let effectiveTimeoutMs = defaultTimeoutMs;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let driverMetrics: TurnTelemetry = {};
    let driverRuntimeId: string | undefined;
    let subscriptionEstimatedCents: number | undefined;
    let driverStderr: string | undefined;
    let partialText: () => string = () => '';

    const failureOutcome = (
      outcome: 'error' | 'cancelled',
      code: string,
      message: string,
      phase?: string,
    ): TurnExecutionOutcome =>
      buildFailureDiagnosticOutcome({
        outcome,
        code,
        message,
        phase,
        turn,
        prepared,
        nodeId: opts.nodeId,
        startedAt,
        queueMs,
        now,
        blobStore,
        driverMetrics,
        driverRuntimeId,
        subscriptionEstimatedCents,
        driverStderr,
        partialText,
      });

    const abortOutcome = (): TurnExecutionOutcome => {
      if (signal.aborted) {
        const reason = typeof signal.reason === 'string' && signal.reason.trim() ? signal.reason.trim() : 'turn_cancelled';
        return failureOutcome('cancelled', 'cancelled', reason, 'cancelled');
      }
      const timeoutDetail = watchdogTimeoutReason
        ? `${watchdogTimeoutReason}:${effectiveTimeoutMs}ms`
        : `remote_turn_timeout:${effectiveTimeoutMs}ms`;
      return failureOutcome('error', watchdogTimeoutReason ?? 'remote_turn_timeout', timeoutDetail, 'timed_out');
    };

    const onExternalAbort = () => {
      if (!execAbort.signal.aborted) {
        execAbort.abort(signal.reason ?? 'turn_cancelled');
      }
    };
    signal.addEventListener('abort', onExternalAbort, { once: true });

    try {
      acquiredTurnDir = workspaceManager.acquireTurnStagingDir(turn.turnId, startedAt);
      turnDir = acquiredTurnDir.turnDir;
      const { inputsDir } = acquiredTurnDir;
      const workspaceActorId = turn.actorId?.trim() || prepared.actorId;
      const workspaceIssueId = turn.issueId?.trim() || undefined;
      acquiredWorkspace = workspaceManager.acquireWorkspace(workspaceActorId, workspaceIssueId, startedAt);
      shouldRemoveFreshWorkspaceOnFail = acquiredWorkspace.created && acquiredWorkspace.meta.turnCount === 0;
      const workspaceDir = acquiredWorkspace.workspaceDir;

      const inputTooLarge = (bytes: number): TurnExecutionOutcome =>
        errorOutcome(`remote_cas_input_too_large:${bytes}`, 'input_too_large');

      // 1. Materialize hydrated CAS blobs into isolated `<turnDir>/inputs/` and parse input manifest.
      const hydrated = await hydrateInputBlobsAndManifest({
        turn,
        prepared,
        inputsDir,
        blobStore,
        signal: execAbort.signal,
        errorOutcome,
        inputTooLarge,
      });
      if (!hydrated.ok) return hydrated.outcome;
      const { orderedShas, blobBuffers, manifest } = hydrated;

      // Arm per-turn timeout honoring caller timeout up to the configured ceiling (`maxTimeoutMs`, default 1h).
      effectiveTimeoutMs = clampTimeoutMs(manifest?.timeoutMs ?? turn.timeoutMs, defaultTimeoutMs, maxTimeoutMs);
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (!execAbort.signal.aborted) {
          execAbort.abort('remote_turn_timeout');
        }
      }, effectiveTimeoutMs);
      timeoutTimer.unref?.();

      // 2. Materialize deliverables & workspace (Git incremental sync or archive + manifest files).
      const delivResult = await materializeDeliverables({
        turnDir,
        manifest,
        blobStore,
        signal: execAbort.signal,
        inputTooLarge,
      });
      if (!delivResult.ok) return delivResult.outcome;
      const { deliverablesDir, reportBases } = delivResult;

      const activeGitSync = manifest?.gitSync;
      const effectiveWorkspaceTruncation =
        manifest?.workspaceTruncation ?? parseWorkspaceTruncation(turn.workspaceTruncation);
      const wsResult = await materializeWorkspace({
        dataDir: opts.dataDir,
        turnDir,
        acquiredWorkspace,
        manifest,
        activeGitSync,
        effectiveWorkspaceTruncation,
        blobBuffers,
        blobStore,
        totalMaterializedBytes: hydrated.totalMaterializedBytes,
        signal: execAbort.signal,
        errorOutcome,
        inputTooLarge,
        abortOutcome,
      });
      if (!wsResult.ok) return wsResult.outcome;
      const { executionCwd } = wsResult;

      if (signal.aborted || execAbort.signal.aborted) return abortOutcome();

      // 3. Build prompt and persist turn attachments outside `workspaceDir`.
      const promptResult = await buildPromptAndAttachments({
        turn,
        manifest,
        orderedShas,
        blobBuffers,
        blobStore,
        acquiredWorkspace,
        activeGitSync,
        effectiveWorkspaceTruncation,
        deliverablesDir,
        totalMaterializedBytes: wsResult.totalMaterializedBytes,
        signal: execAbort.signal,
        errorOutcome,
        inputTooLarge,
        abortOutcome,
      });
      if (!promptResult.ok) return promptResult.outcome;
      const { body, prompt } = promptResult;

      // 4. Resolve RuntimeDriver, verify sandbox/capabilities, and plan session continuity.
      const discoveryCtx = buildDiscoveryContext({
        env: deliverablesDir ? { ...env, LEAF_DELIVERABLES_DIR: deliverablesDir } : env,
        platform,
        timeoutMs: effectiveTimeoutMs,
        signal: execAbort.signal,
        ...(opts.runCommand ? { runCommand: opts.runCommand } : {}),
        ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
        now,
      });

      const resolved = await resolveDriverAndModel({
        registry,
        discoveryCtx,
        capabilityMount,
        sandboxMode,
        turn,
        manifest,
        dataDir: opts.dataDir,
        env,
        platform,
      });
      if (!resolved) {
        return errorOutcome(
          sanitizeOutboundText(
            `remote_cas_no_supported_runtime: no local runtime driver available for agentType="${turn.agentType}"`,
          ),
          'no_supported_runtime',
        );
      }

      const capError = validateDriverCapabilities({
        driver: resolved.driver,
        sandboxMode,
        capabilityMount,
        errorOutcome,
      });
      if (capError) return capError;

      if (hooks?.isConnected?.() ?? true) {
        hooks?.onProgress?.('running');
      }

      const sessionPlan = resolveSessionContinuity({
        turn,
        manifest,
        driver: resolved.driver,
        acquiredWorkspace,
        prompt,
      });
      let activeResumeSessionId = sessionPlan.activeResumeSessionId;
      const { driverSupportsResume, priorTurns, buildAttemptPrompt } = sessionPlan;

      // Driver execution is starting — preserve the persistent workspace even if interrupted.
      shouldRemoveFreshWorkspaceOnFail = false;

      const effectiveEffort = manifest?.effort ?? turn.effort;
      const effectiveSubagents = manifest?.subagents ?? turn.subagents;
      const executeAttempt = (resumeId: string | undefined) =>
        runDriverAttempt({
          driver: resolved.driver,
          model: resolved.model,
          sandboxMode,
          capabilityMount,
          prompt: buildAttemptPrompt(resumeId),
          effectiveEffort,
          effectiveSubagents,
          resumeSessionId: resumeId,
          workspaceDir,
          executionCwd,
          deliverablesDir,
          activeGitSync,
          effectiveTimeoutMs,
          discoveryCtx,
          env,
          now,
          hooks,
          signal,
          execAbort,
          isTimedOut: () => timedOut,
          onWatchdogTimeout: (reason) => {
            timedOut = true;
            watchdogTimeoutReason = reason;
          },
          onDriverStart: (rid, getPartial) => {
            driverRuntimeId = rid;
            driverStderr = undefined;
            partialText = getPartial;
          },
          onDriverStderr: (stderr) => {
            driverStderr = stderr;
          },
        });

      let sessionWasReset = false;
      let attempt = await executeAttempt(activeResumeSessionId);
      if (
        attempt.errorCode &&
        activeResumeSessionId &&
        !signal.aborted &&
        !timedOut &&
        isStaleRemoteSessionError(attempt.errorCode, attempt.errorMessage)
      ) {
        // Clear dead cached sessionId on the node immediately so it can never be resurrected.
        const { sessionId: _droppedSessionId, ...metaWithoutSession } = acquiredWorkspace.meta;
        workspaceManager.saveMeta(acquiredWorkspace.workspaceKey, {
          ...metaWithoutSession,
          lastUsedAt: now(),
        });
        sessionWasReset = true;
        const definitelyUnexecuted = await isStaleSessionDefinitelyUnexecuted({
          attempt,
          activeGitSync,
          workspaceDir,
          deliverablesDir,
          reportBases,
          signal: execAbort.signal,
        });
        if (definitelyUnexecuted) {
          activeResumeSessionId = undefined;
          attempt = await executeAttempt(undefined);
        }
      }

      // 5. Reconcile usage/cost, handle errors/cancellations, or capture & upload CAS outputs.
      const interrupted = signal.aborted || timedOut;
      const effectiveSessionId = attempt.observedSessionId ?? activeResumeSessionId;
      const runtimeId = resolved.driver.id;
      const prior = acquiredWorkspace.meta;
      const { accounting, turnMetrics } = reconcileRemoteTurnAccounting({
        attempt,
        driver: resolved.driver,
        discoveryCtx,
        env,
        activeResumeSessionId,
        effectiveSessionId,
        priorMeta: prior,
        interrupted,
      });

      driverMetrics = { ...turnMetrics, durationMs: attempt.latencyMs };
      subscriptionEstimatedCents = accounting?.subscriptionEstimatedCents;
      if (attempt.errorCode || interrupted) {
        // A failed resumed AGY turn can still advance its session counters.
        if (accounting?.computedWatermark && !sessionWasReset && effectiveSessionId &&
            effectiveSessionId === prior.sessionId && prior.runtimeId === runtimeId) {
          workspaceManager.saveMeta(acquiredWorkspace.workspaceKey, {
            ...prior,
            sessionCumulativeUsage: accounting.computedWatermark,
          });
        }
        if (interrupted || !attempt.errorCode) return abortOutcome();
        const effectiveCode =
          sessionWasReset && isStaleRemoteSessionError(attempt.errorCode, attempt.errorMessage)
            ? 'SESSION_RESUME_INVALID'
            : attempt.errorCode;
        if (
          resolved.driver.kind === 'cli' &&
          (effectiveCode === 'AUTH_REQUIRED' || effectiveCode === 'NO_SUPPORTED_RUNTIME')
        ) {
          invalidateRuntimeProbeCaches(resolved.driver.id, discoveryCtx, platform, now);
        }
        return failureOutcome(
          'error',
          effectiveCode,
          `${effectiveCode}: ${attempt.errorMessage || 'remote execution failed'}`,
          effectiveCode === 'VERIFY_TIMEOUT' ? 'timed_out' : undefined,
        );
      }

      return await captureAndUploadTurnOutputs({
        turn,
        prepared,
        nodeId: opts.nodeId,
        runtimeId,
        startedAt,
        queueMs,
        now,
        workspaceDir,
        deliverablesDir,
        reportBases,
        activeGitSync,
        effectiveWorkspaceTruncation,
        manifest,
        orderedShas,
        body,
        priorTurns,
        acquiredWorkspace,
        workspaceManager,
        attempt,
        effectiveSessionId,
        sessionWasReset,
        driverSupportsResume,
        turnMetrics,
        computedWatermark: accounting?.computedWatermark,
        subscriptionEstimatedCents: accounting?.subscriptionEstimatedCents,
        blobStore,
        signal: execAbort.signal,
        hooks,
      });
    } catch (err: unknown) {
      if (signal.aborted || timedOut) return abortOutcome();
      return errorOutcome(sanitizeOutboundText(errorMessage(err)), 'remote_cas_executor_error');
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      signal.removeEventListener('abort', onExternalAbort);
      if (acquiredWorkspace) {
        acquiredWorkspace.release({ remove: shouldRemoveFreshWorkspaceOnFail });
      }
      if (acquiredTurnDir) {
        acquiredTurnDir.release();
      }
    }
  };
}
