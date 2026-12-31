import type { EmbedExpansionState } from './pi-core/embed.ts';
import { TurnTrace } from './turn-trace.ts';
import crypto from 'node:crypto';
import { resolveCliBillingEnv, turnBillingMode } from '../../platform/src/index.ts';
// Unified turn runner for @leaf/runner:
// - Native CLI turns via @leaf/harness HarnessDriverRegistry (AgyStreamJsonDriver / oar-codex / oar-claude / MockHarnessDriver)
//   with backwards-compatible injected AgyCliProcessExecutor support.
// - Sandboxed `delegate:*` turns via ExecdClient RPC.
// Shares ONE local-runtime-env, budget, watchdog, step-boundary interrupt, fatal-halt, 429 skip-persistence,
// resume recovery, and atomic boundary.commit + BoundaryStale retry pipeline.

import fs from 'node:fs';
import { cliCapacity, RuntimeCapacity } from './runtime-capacity.ts';
import { turnWorkspaceBudget } from './turn-workspace-budget.ts';
import path from 'node:path';
import {
  cliCatalogIdToShortId, cliDispatchBlockCode, readCliDispatchBlockReason, invalidateCliProbeDiskCache, lookupBinaryOnPath, normalizeCliCatalogId, readCliProbeDiskCache, resolvePlatformScanEnv,
} from '../../node/src/index.ts';
import type { BoundarySpendAccountingItem, InboxPostInput } from '../../kernel/src/index.ts';
import {
  RELEASE_CANARY_ACTOR_ID, apiEffortLevels, clampEffort, cliEffortLevels, type EffortModel,
  clampSandboxModeWithRolePolicy,
  isPathWithinOrEqual,
  type CanonicalCliFamily,
  resolveActorRoleModelPolicy,
  resolveDelegateModelFromRolePolicy,
  resolveRuntimeCompactAtTokens,
} from '../../platform/src/index.ts';
import { resolveLiveTurnIssueId } from './boundary-client.ts';
import { errorMessage } from './runner-primitives.ts';
import {
  computeSlotCredentialCombinedHash,
  isSeedCredentialPreflightError,
  preflightSeedCredentials,
  type SeedCredentialPreflightResult,
} from './credential-lock.ts';
import { inspectDirectoryPath } from './harness-child-env.ts';
import {
  createCompositeStepInterruptController,
  createHarnessContextGuard,
  type CompactHintSteerer,
} from './harness-context-guard.ts';
import { getResolvedDriverCapabilities } from './harness-native-registry.ts';
import {
  backfillStepCollectorToolInput,
  classifyStructuredTurnFailureFromError,
  createRunnerHarnessRegistry,
  defaultAgyCliExecutor,
  executeDelegateMode,
  executeNativeMode,
  getDiscardedAttemptUsagesFromError,
  registerAttemptToolInputBackfill,
  resolveHeadlessOpenSecurity,
  resolveNativeDriverInvocation,
  resolveNativeHarnessTarget,
  type DiscardedAttemptUsage,
  type NativeHarnessTarget,
  type PreDispatchAbortReason, type PreDispatchVerifier,
  type ResolvedNativeDriverInvocation,
  type TurnExecutionOutcome,
} from './harness-turn-executors.ts';
import { finalizeHarnessTurnExecution } from './harness-turn-finalize.ts';
import {
  augmentDelegateTurnPrompt, countActorCompacts, createTurnStepCollector, findLatestCompactId, findPriorAgySession,
  findPriorDelegateSession, isContinuationCompatible, nonEmpty, normalizeAgyCliModel, normalizeAgyEffort,
  normalizeExecutor, readRuntimeSettings, resolveDelegateWorktreePaths, resolveSettingsFilePath,
  type ActorRuntimeMode,
} from './harness-turn-helpers.ts';
import {
  collectHarnessTurnInboxBatch,
  extractInboxPayloadText,
  resolveDelegateExecutionOptions,
  type DelegateExecutionOptions,
  type PendingInboxPersistEntry,
} from './harness-turn-goal.ts';
export * from './harness-turn-helpers.ts';
export { extractInboxPayloadText, resolveDelegateExecutionOptions, type DelegateExecutionOptions };
export { createRunnerHarnessRegistry, defaultAgyCliExecutor, resolveHeadlessOpenSecurity, resolveNativeHarnessTarget, type NativeHarnessTarget };
export {
  type AgyCliTurnParams,
  type AgyCliTurnSummary,
  type DelegateTurnParams,
  type DelegateTurnSummary,
  type HarnessTurnBaseParams,
  type HarnessTurnSummary,
} from './harness-turn-types.ts';
import type {
  AgyCliTurnParams,
  AgyCliTurnSummary,
  DelegateTurnParams,
  DelegateTurnSummary,
  HarnessTurnSummary,
} from './harness-turn-types.ts';
import {
  readPersistedSessionWatermark,
  verifyActiveTurnAttemptOwnership,
} from './session-watermark.ts';
import {
  buildHarnessTurnPrompts,
  settlePreAcquireAllAuthRequiredTurn,
  settleModelUnavailableLease,
  settleSlotAuthExpiredLease,
  stripNativeEngineModelPrefix,
  toLocalRuntimeConfig,
  type TurnInjectedWorldResult,
} from './harness-turn-settlement.ts';
import {
  isQuotaOrRateLimitFailure,
  resolveLocalRuntimeEnv,
  type LocalRuntimeConfig,
} from './local-runtime-env.ts';
import {
  clearLiveActorContextTelemetry,
  markLiveActorContextTelemetrySettled,
  recordLiveActorContextTelemetry,
} from './live-context-telemetry.ts';
import { clearEmittedCompactHints, resolveCompactThresholds, restoreCompactHints } from './pi-core/compact.ts';
import { readRuntimePolicy, resolveActorModel } from './prompt-builder.ts';
import { queryActorLiveBackgroundCommands } from './world-bg-tasks.ts';
import {
  detectSlotAuthExpiredFailure,
  reconcileKernelAccountFatal,
  type ClassifiedSlotFailure,
} from './provider-error-classifier.ts';
import { createPostEndObserver } from './post-end-observer.ts';
import { recordAllCooldownSpinAndMaybeBuildAlert } from './rate-limit-spin-guard.ts';
import {
  createTurnOutcomeRecorder,
  HANDSHAKE_SYSTEM_PROMPT,
} from './release-turn-outcome.ts';
import { normalizeModelFamily, resolveRuntimeModelFamily, type RuntimeLease } from './runtime-registry.ts';
import type { ActorContextSnapshot } from './store-ro.ts';
import {
  createActiveToolKeyTracker, createStepBoundaryInterruptController, createTurnWatchdog,
  resolveTurnTimeoutPolicy, resolveUserInterruptStepGraceMs,
  type StepBoundaryInterruptController, type TurnWatchdogHandle, type TurnTimeoutSnapshot,
} from './turn-watchdog.ts';
import {
  buildInterruptedTurnRecoveryBanner,
  detectDeterministicConfigRejection,
  findPriorTurnRetryFromStore,
  isHardStopFatalReason,
  isImmediateCtxPostEndInboxRecord,
  isIntentionalPreemptionInterruptReason,
  resolveTurnRetryPolicy,
} from './turn-retry-policy.ts';
import {
  computeEarliestInboxCreatedAtMs,
  createTurnTimingTracker,
  resolveEffectiveTurnIssueId,
  type PromptTruncationInfo,
} from './turn-telemetry.ts';
import {
  buildUsageWatermarkMessages,
  flushSpendReconciliationFallback,
  markUnconfirmedFailureSettlement,
  readWorkspaceDbEpoch,
  verifyAllCompactsSincePreBoundaryAreSelf,
} from './turn-settlement-core.ts';
import type { UnconfirmedSpendSessionWatermark } from './unconfirmed-spend-ledger.ts';
import {
  findPriorSessionCumulativeUsage,
  reconcileUsageAndCost,
  resolveAccountingTarget,
  type SessionCumulativeUsage,
} from './usage-accounting.ts';

// Only retired driver IDs need migration. Active drivers and custom providers can have their own credential pools.
const RETIRED_DELEGATE_PROVIDERS = new Map<string, CanonicalCliFamily>([
  ['codex-exec', 'codex'],
  ['codex-exec-oneshot', 'codex'],
  ['claude-stream-json', 'claude'],
  ['claude-oneshot', 'claude'],
  ['kimi-oneshot', 'kimi'],
]);

// Reuse the gateway's fingerprint- and TTL-checked probe without launching a CLI during a turn.
export function resolveHarnessEffort(rawCli: string, model: string, requested: string | undefined,
  cwd: string, env: NodeJS.ProcessEnv) {
  if (!requested) return undefined;
  if (rawCli === 'api') return normalizeAgyEffort(clampEffort(requested, apiEffortLevels(model)));
  const cliId = normalizeCliCatalogId(rawCli);
  if (!cliId) return undefined;
  const binaryPath = lookupBinaryOnPath(cliCatalogIdToShortId(cliId), resolvePlatformScanEnv(env, undefined, process.platform), process.platform);
  type Catalog = { defaultModel?: string; models?: EffortModel[] };
  const catalog = binaryPath ? readCliProbeDiskCache<Catalog>({ cliId, cwd, binaryPath, env, allowOtherCwds: true }).entry?.data : undefined;
  const target = model || (typeof catalog?.defaultModel === 'string' ? catalog.defaultModel : '');
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  return normalizeAgyEffort(clampEffort(requested, cliEffortLevels(cliId, target, models)));
}

export async function runHarnessTurn(
  mode: 'native' | 'delegate',
  params: AgyCliTurnParams | DelegateTurnParams,
): Promise<HarnessTurnSummary> {
  const { actor, peekedInbox, store, client, tracesDir, sessionId, turnId, reserveCents, sealedCalls, readTraceBodies, turnAbort, getInterrupted } = params;
  const isDelegate = mode === 'delegate';
  const isHandshake = actor.id === RELEASE_CANARY_ACTOR_ID;
  const nativeParams = params as AgyCliTurnParams;
  const delegateParams = params as DelegateTurnParams;
  const env = params.env ?? process.env;
  // Freeze the workspace generation once, before launching a CLI or delegate.
  // The same epoch is threaded through spend fallback and live telemetry even
  // if history.reset replaces the database while the process is still running.
  const frozenDbEpoch = readWorkspaceDbEpoch(store.db);
  const turnRunnerStartedAt = Date.now();
  const recordOutcome = createTurnOutcomeRecorder({
    client, turnId, actorId: actor.id, actorKind: actor.kind, isHandshake, startedAt: turnRunnerStartedAt, env,
  });
  const drainedInboxSeqs: number[] = [];
  const spilledTraceIds: string[] = [];
  const promptTruncations: PromptTruncationInfo[] = [];
  const recordTruncation = (info: PromptTruncationInfo) => { promptTruncations.push(info); };
  let committedSeq = params.committedSeq;
  const makeResult = (status: HarnessTurnSummary['status'], extra: Partial<HarnessTurnSummary> = {}): HarnessTurnSummary => ({
    status, actorId: actor.id, sessionId, turnId, stepsCompleted: 0, drainedInboxSeqs, readTraceBodies, sealedCalls,
    storeStats: store.stats(), ipcSent: Object.fromEntries(client.sent), committedSeq, ...extra,
  });

  const markEarlySettlement = (reason: string, outcome: 'failed' | 'released' = 'failed'): void => {
    if (params.failureSettlement && !params.failureSettlement.unconfirmed) {
      params.failureSettlement.unconfirmed = true;
      params.failureSettlement.outcome = outcome;
      params.failureSettlement.reason = reason.slice(0, 240);
    }
  };

  const liveIssueId = params.live?.getIssueId() ?? resolveLiveTurnIssueId({ actor, peekedInbox });
  if (params.live && liveIssueId && params.live.getIssueId() === null) params.live.setIssueId(liveIssueId);
  const turnIssueId = resolveEffectiveTurnIssueId({ liveIssueId, actor, peekedInbox });
  const trace = params.trace ?? new TurnTrace(actor, tracesDir, peekedInbox, turnIssueId);

  // 1. Resolve pool/engine, role policy, workdir/worktree, prior session, and read inbox batch
  const delegateExecOpts = isDelegate
    ? resolveDelegateExecutionOptions(actor, peekedInbox, store)
    : {};
  const runtimePolicy = readRuntimePolicy(env, {
    policyFilePath: params.policyFilePath,
    dbPath: params.dbPath ?? store.dbPath,
  });
  const effectiveRole = params.role ?? delegateExecOpts.role;
  const rolePolicy = runtimePolicy
    ? resolveActorRoleModelPolicy(runtimePolicy, actor, effectiveRole)
    : undefined;
  const effectiveSandboxMode = clampSandboxModeWithRolePolicy(
    clampSandboxModeWithRolePolicy(params.sandboxMode, delegateExecOpts.sandboxMode),
    rolePolicy?.sandboxMode,
  );
  const rawSpec = params.controlledPi ? 'pi/leaf/' + params.controlledPi.config.model.id : isDelegate ? (actor.model ?? 'delegate:custom').slice('delegate:'.length).trim() : '';
  const slashIdx = rawSpec.indexOf('/');
  const delegateEngine = isDelegate
    ? ((slashIdx === -1 ? rawSpec : rawSpec.slice(0, slashIdx)).trim().toLowerCase() || 'custom')
    : '';
  const delegateCliFromSpec = RETIRED_DELEGATE_PROVIDERS.get(delegateEngine) ?? delegateEngine;
  const explicitDelegateModel = isDelegate && slashIdx !== -1 ? (rawSpec.slice(slashIdx + 1).trim() || undefined) : undefined;
  const delegateModel = isDelegate
    ? (explicitDelegateModel ?? resolveDelegateModelFromRolePolicy(rolePolicy?.model, delegateCliFromSpec))
    : undefined;
  const resolvedModelRaw = isDelegate
    ? (delegateModel ?? '')
    : resolveActorModel(actor.model, env, {
        dbPath: nativeParams.dbPath ?? store.dbPath,
        policyFilePath: nativeParams.policyFilePath,
        settingsPath: nativeParams.settingsPath,
        actor,
        role: effectiveRole,
        policy: runtimePolicy,
      });
  const nativeTarget = isDelegate ? null : resolveNativeHarnessTarget({ runtimeMode: params.runtimeMode, harnessDriverId: params.harnessDriverId, resolvedModelRaw, actorModel: actor.model, harnessRegistry: params.harnessRegistry, env });
  const rawCli = isDelegate ? delegateCliFromSpec : nativeTarget!.rawCli;
  const settingsPath = resolveSettingsFilePath({ settingsPath: params.settingsPath, dbPath: params.dbPath ?? store.dbPath, env });
  // No boundary commit for a denied launch or an already cooling pool. Preserve the
  // machine reason on release without consuming the input or charging a failed attempt.
  const dispatchAbort = (reason: PreDispatchAbortReason) => {
    if (!reason.startsWith('cli_not_authorized:')) return makeResult('interrupted', { reason });
    const code = cliDispatchBlockCode(rawCli);
    markEarlySettlement(code, 'released');
    return makeResult('blocked', { reason: code + ' ' + reason.slice('cli_not_authorized:'.length).trim() });
  };
  const checkDispatch = () => readCliDispatchBlockReason(settingsPath, rawCli, {
    bundledPi: Boolean(params.controlledPi),
  });
  const cliBlock = checkDispatch();
  if (cliBlock) return dispatchAbort(cliBlock);
  const cliModel = isDelegate ? delegateModel : stripNativeEngineModelPrefix(resolvedModelRaw, rawCli);
  let resolvedDriverInvocation: ResolvedNativeDriverInvocation | null = null;
  let driverSupportsPostEndEarlyCutoff = false;
  let effectiveModelForFamily: string | undefined;
  let hasEffectiveModelForFamily = false;
  if (isDelegate) {
    const delegateRegistry = params.harnessRegistry ?? createRunnerHarnessRegistry(env);
    const delegateLookup =
      (rawCli === 'agy' || rawCli === 'agy-cli') &&
      env.LEAF_HARNESS_DRIVER?.trim().toLowerCase() === 'agy-stream-json'
        ? 'agy-stream-json'
        : rawCli;
    const delegateDriver = delegateRegistry.resolve(delegateLookup);
    driverSupportsPostEndEarlyCutoff = delegateDriver != null &&
      getResolvedDriverCapabilities(delegateDriver).supportsPostEndEarlyCutoff === true;
    let eff = delegateModel;
    if (eff) {
      eff = delegateDriver?.normalizeModel
        ? (nonEmpty(delegateDriver.normalizeModel(eff)) ?? undefined)
        : rawCli === 'agy'
          ? (normalizeAgyCliModel(eff) ?? undefined)
          : eff;
    }
    effectiveModelForFamily = eff;
    hasEffectiveModelForFamily = true;
  } else if (nativeParams.executor) {
    driverSupportsPostEndEarlyCutoff = true;
    effectiveModelForFamily = cliModel;
    hasEffectiveModelForFamily = true;
  } else {
    try {
      resolvedDriverInvocation = resolveNativeDriverInvocation({
        harnessRegistry: nativeParams.harnessRegistry,
        harnessDriverId: params.harnessDriverId,
        driverId: nativeTarget?.driverId,
        effectiveRawCli: rawCli,
        resolvedModelRaw,
        actorModel: actor.model,
        cliModel,
        env,
      });
      driverSupportsPostEndEarlyCutoff =
        getResolvedDriverCapabilities(resolvedDriverInvocation.driver).supportsPostEndEarlyCutoff === true;
      effectiveModelForFamily = resolvedDriverInvocation.driverModel;
      hasEffectiveModelForFamily = true;
    } catch {
      resolvedDriverInvocation = null;
      driverSupportsPostEndEarlyCutoff = false;
    }
  }
  const cutoffOnCtxPostEnd =
    params.cutoffOnCtxPostEnd !== undefined ? Boolean(params.cutoffOnCtxPostEnd) : driverSupportsPostEndEarlyCutoff;
  let turnModelFamily = hasEffectiveModelForFamily
    ? resolveRuntimeModelFamily({
        rawCli,
        effectiveModel: effectiveModelForFamily,
        hasEffectiveModel: true,
      })
    : resolveRuntimeModelFamily({
        rawCli,
        cliModel,
        resolvedModelRaw,
        actorModel: actor.model,
      });
  // Execd dispatches the Pi driver, while health and billing belong to the upstream provider.
  const engine = params.controlledPi ? `api:${params.controlledPi.providerKind}` : isDelegate ? `delegate:${rawCli}` : nativeTarget!.engine;
  const targetContinuationKey = isDelegate ? rawCli : nativeTarget!.continuationKey;
  const effectiveNativeRuntimeMode: ActorRuntimeMode = nativeTarget?.runtimeMode ?? 'agy-cli';
  const settings = readRuntimeSettings({ settingsPath, dbPath: params.dbPath ?? store.dbPath, env });
  const delegateExec = normalizeExecutor(params.delegateExecutor);
  const cliBillingEnv = resolveCliBillingEnv(env, {
    cli: rawCli,
    sandboxed:
      Boolean(delegateExec) ||
      effectiveSandboxMode === 'read_only' ||
      (isDelegate && delegateParams.requireSandboxedDelegate === true),
    isolated: Boolean(
      (isDelegate && (delegateParams.seedHomeDir || delegateParams.ephemeralHome)) ||
      params.runtimeRegistry?.hasRuntimesFor(rawCli),
    ),
  });
  const billing = params.controlledPi?.billing ?? turnBillingMode(rawCli, cliBillingEnv);
  const { check: checkBudget, reserve: reserveWorkspaceBudget } = turnWorkspaceBudget(params, billing);
  const budgetReason = checkBudget();
  if (budgetReason) return makeResult('blocked', { reason: budgetReason, workspaceBudgetBlocked: true });
  const wtInfo = isDelegate ? resolveDelegateWorktreePaths(actor, peekedInbox, store) : null;
  let cwd: string;
  if (wtInfo) {
    cwd = wtInfo.delegateCwd;
    if (
      actor.workspace?.kind === 'worktree' ||
      Boolean(wtInfo.branch || wtInfo.baseRepo) ||
      (!delegateExec && Boolean(actor.workDir?.trim() || actor.workspace?.kind === 'dir'))
    ) {
      const rootCheck = inspectDirectoryPath(wtInfo.worktreeRoot);
      const cwdCheck =
        wtInfo.delegateCwd === wtInfo.worktreeRoot ? rootCheck : inspectDirectoryPath(wtInfo.delegateCwd);
      const failedCheck = !rootCheck.ok ? rootCheck : !cwdCheck.ok ? cwdCheck : null;
      if (failedCheck) {
        const detail = failedCheck.code ? `${failedCheck.kind}:${failedCheck.code}` : failedCheck.kind;
        const reason = `worktree_missing: assigned delegate worktree for actor "${actor.id}" is unavailable (${detail}): ${failedCheck.path} (refusing to fall back to baseRepo or process.cwd())`;
        markEarlySettlement(reason);
        await recordOutcome({ status: 'failed', reason });
        return makeResult('failed', { reason });
      }
    }
  } else {
    const assignedWorkDirRaw =
      actor.workspace?.kind === 'worktree'
        ? (actor.workDir &&
            actor.workDir.trim().length > 0 &&
            isPathWithinOrEqual(path.resolve(actor.workDir.trim()), path.resolve(actor.workspace.root))
            ? actor.workDir.trim()
            : actor.workspace.root)
        : actor.workspace?.kind === 'dir'
          ? actor.workspace.root
          : actor.workDir && actor.workDir.trim().length > 0
            ? actor.workDir.trim()
            : null;
    if (assignedWorkDirRaw) {
      const dirCheck = inspectDirectoryPath(assignedWorkDirRaw);
      if (!dirCheck.ok) {
        const detail = dirCheck.code ? `${dirCheck.kind}:${dirCheck.code}` : dirCheck.kind;
        const reason = `worktree_missing: assigned worktree/workDir for actor "${actor.id}" is unavailable (${detail}): ${dirCheck.path} (refusing to fall back to baseRepo or process.cwd())`;
        markEarlySettlement(reason);
        await recordOutcome({ status: 'failed', reason });
        return makeResult('failed', { reason });
      }
      cwd = dirCheck.path;
    } else {
      cwd = process.cwd();
    }
  }
  let compactBoundary = 'genesis';
  let compactSeq = 0;

  let pendingInboxPersist: PendingInboxPersistEntry[] = [];
  let activeViewIds: Set<string>;
  let inboxItems = peekedInbox;
  const hasEmbeds = peekedInbox.some(item => extractInboxPayloadText(item.payload).includes('![['));
  const renderInbox = (embedState?: EmbedExpansionState) => {
    const batch = collectHarnessTurnInboxBatch({
      actor, trace, peekedInbox: inboxItems, isDelegate, store, existingViewIds: new Set(activeViewIds),
      readTraceBodies, dbPath: nativeParams.dbPath, env, embedState,
    });
    pendingInboxPersist = batch.pendingInboxPersist;
    return batch.inboxPromptParts.join('\n\n');
  };
  let userMessageBlock = '';
  let priorDelegateSid: string | null = null;
  let priorDelegateRuntimeId: string | null = null;
  let priorDelegateContinuationKey: string | null = null;
  let priorDelegateIncompatible = false;
  let priorDelegateLastTurnAt: number | null = null;
  let priorDelegateCompacted = false;
  let priorDelegateContextTokens = 0;
  let priorDelegateContextWindowTokens: number | undefined;
  let priorDelegatePreemptedSeqs: number[] | undefined;
  let priorDelegatePreemptedHasOwnerInput = false;
  let nextViewPos = 1;
  let actorSyncSeq = 0;
  let preTurnSnapshot: ActorContextSnapshot | undefined;
  let preTurnPersistedWatermark: string | null = null;

  const runHydrateSnapshot = typeof store.withReadSnapshot === 'function'
    ? <T>(fn: () => T) => store.withReadSnapshot(fn)
    : <T>(fn: () => T) => store.withReadBatch(fn);
  const priorNative = runHydrateSnapshot(() => {
    let priorNative: ReturnType<typeof findPriorAgySession> = null;
    const activeView = store.view.entries(actor.id, true);
    activeViewIds = new Set(activeView.map((ve) => ve.entryId));
    nextViewPos = (activeView.at(-1)?.position ?? 0) + 1;
    if (typeof store.readActorContextSnapshot === 'function') {
      preTurnSnapshot = store.readActorContextSnapshot(actor.id);
      actorSyncSeq = preTurnSnapshot.actorVersion;
    } else {
      actorSyncSeq = store.actorLatestSyncSeq(actor.id);
    }
    if (isDelegate) {
      const preTurnWmRes = readPersistedSessionWatermark(store, actor.id, {
        beforeLeaseEpochExclusive: params.leaseEpoch ?? null,
        requirePersistedDb: Boolean(delegateExec),
      });
      preTurnPersistedWatermark = preTurnWmRes.status === 'unverifiable' ? null : preTurnWmRes.watermark;
    }
    // Workers keep their session across worktree provisioning and post-merge rebinding.
    // A coordinator's directory is part of the system prompt frozen in its CLI session.
    const expectedWorkDir = actor.kind === 'worker' ? undefined : actor.workDir || null;
    const expectedSessionModel = resolveAccountingTarget(rawCli, cliModel ?? resolvedModelRaw).model;
    if (isDelegate) {
      compactBoundary = findLatestCompactId(store, actor.id);
      const priorDelegate = findPriorDelegateSession(store, actor.id, targetContinuationKey, expectedWorkDir, expectedSessionModel);
      compactSeq = priorDelegate?.compactSeq ?? countActorCompacts(store, actor.id);
      priorDelegateSid = priorDelegate?.sessionId ?? null;
      priorDelegateRuntimeId = priorDelegate?.runtimeId ?? null;
      priorDelegateContinuationKey = priorDelegate?.continuationKey ?? null;
      priorDelegateIncompatible = Boolean(priorDelegate?.incompatibleContinuation);
      priorDelegateLastTurnAt = priorDelegate?.lastTurnAt ?? null;
      priorDelegateCompacted = Boolean(priorDelegate?.compacted);
      priorDelegateContextTokens = priorDelegate?.lastInputTokens ?? 0;
      priorDelegateContextWindowTokens = priorDelegate?.lastContextWindowTokens;
      priorDelegatePreemptedSeqs = priorDelegate?.preemptedUnaddressedSeqs;
      priorDelegatePreemptedHasOwnerInput = Boolean(priorDelegate?.preemptedHasOwnerInput);
    } else {
      priorNative = findPriorAgySession(store, actor.id, targetContinuationKey, expectedWorkDir, expectedSessionModel);
      compactBoundary = priorNative?.compactBoundary ?? findLatestCompactId(store, actor.id);
      compactSeq = priorNative?.compactSeq ?? countActorCompacts(store, actor.id);
    }
    if (!hasEmbeds || isHandshake || priorDelegateSid || priorNative?.sessionId) userMessageBlock = renderInbox();
    return priorNative;
  });

  // 2. Resolve execution-side local runtime env (or acquire lease from RuntimeRegistry) & reserve budget
  const priorRuntimeId = isDelegate ? priorDelegateRuntimeId : (priorNative?.runtimeId ?? null);
  const priorSessionId = isDelegate ? priorDelegateSid : (priorNative?.sessionId ?? null);
  const priorLastTurnAtMs = isDelegate ? priorDelegateLastTurnAt : (priorNative?.lastTurnAt ?? null);
  const priorPreemptedUnaddressedSeqs = isDelegate
    ? priorDelegatePreemptedSeqs
    : priorNative?.preemptedUnaddressedSeqs;
  const priorPreemptedHasOwnerInput = isDelegate
    ? priorDelegatePreemptedHasOwnerInput
    : Boolean(priorNative?.preemptedHasOwnerInput);
  // Wait for session continuity before publishing the first frame. A resumed
  // question has already been drained and must never re-enter the new claim.
  params.live?.publishRunning?.(priorPreemptedUnaddressedSeqs?.length
    ? [...store.inbox.getBySeqs(actor.id, priorPreemptedUnaddressedSeqs, { includeDrained: true }), ...peekedInbox]
    : peekedInbox);
  const priorContextWindowTokens = isDelegate
    ? priorDelegateContextWindowTokens
    : priorNative?.lastContextWindowTokens;
  const priorCompacted = isDelegate
    ? priorDelegateCompacted
    : Boolean(priorNative && priorNative.sessionId === null && priorNative.compactBoundary !== 'genesis');

  let localRuntime: LocalRuntimeConfig | null = null;
  let runtimeLease: RuntimeLease | null = null;
  let suggestCompactHint = false;
  const registry = params.runtimeRegistry;
  const reservationId = `${sessionId}:${isDelegate ? 'delegate' : effectiveNativeRuntimeMode}:1`;
  let budgetReserved = false;
  let settledByCommit = false;
  let retainReservationForUnconfirmedSpend = false;
  let watchdog: TurnWatchdogHandle | null = null;
  let stepInterrupt: StepBoundaryInterruptController | null = null;
  let delegateExpectedEffectiveModel: string | null | undefined;
  let releaseCli: (() => Promise<void>) | undefined;
  try {
    const capacity = cliCapacity(settings, rawCli, actor.kind);
    if (capacity && settingsPath) {
      const leases = RuntimeCapacity.forCli(settingsPath);
      releaseCli = await leases.reserveCliAsync(capacity.id, capacity.limit, actor.kind);
      if (!releaseCli) return makeResult('busy', { reason: 'runtime_at_capacity' });
    }
    if (
      isDelegate &&
      delegateExec &&
      typeof delegateExec.resolveDelegatePlan === 'function' &&
      registry &&
      registry.hasRuntimesFor(rawCli)
    ) {
      try {
        const plan = await delegateExec.resolveDelegatePlan({
          provider: rawCli,
          ...(delegateModel ? { model: delegateModel } : {}),
          ...(effectiveSandboxMode ? { sandboxMode: effectiveSandboxMode } : {}),
          ...(cwd ? { cwd } : {}),
        });
        if (plan.ambiguousModel) {
          const rawCandidates =
            Array.isArray(plan.candidateModels) && plan.candidateModels.length > 0
              ? plan.candidateModels.map((m) => m.trim()).filter(Boolean)
              : [];
          const candidateFamilies = rawCandidates.map((m) => normalizeModelFamily(m));
          const allKnownSameFamily =
            candidateFamilies.length > 0 &&
            candidateFamilies[0] !== undefined &&
            candidateFamilies.every((f) => f === candidateFamilies[0]);
          if (allKnownSameFamily) {
            effectiveModelForFamily = plan.effectiveModel ?? rawCandidates[rawCandidates.length - 1];
            hasEffectiveModelForFamily = true;
            turnModelFamily = candidateFamilies[0];
            delegateExpectedEffectiveModel = `__AMBIGUOUS__:${rawCandidates.join(',')}`;
          } else {
            // Fail closed before slot acquisition/spawn: conflicting cross-family or unresolved
            // model overrides must never bypass per-family cooldowns or mischarge 429s.
            const detail =
              rawCandidates.length > 0
                ? rawCandidates.join(', ')
                : (plan.effectiveModel ?? 'unknown');
            const reason = `ambiguous_delegate_model_override:${rawCli}:conflicting model flags (${detail})`;
            markEarlySettlement(reason);
            await recordOutcome({ status: 'failed', reason });
            return makeResult('failed', { reason });
          }
        } else {
          effectiveModelForFamily = plan.effectiveModel ?? undefined;
          hasEffectiveModelForFamily = true;
          turnModelFamily = resolveRuntimeModelFamily({
            rawCli,
            effectiveModel: effectiveModelForFamily,
            hasEffectiveModel: true,
          });
          delegateExpectedEffectiveModel = plan.effectiveModel ?? null;
        }
      } catch (planErr) {
        const code =
          planErr && typeof planErr === 'object' && 'code' in planErr && typeof (planErr as { code?: unknown }).code === 'string'
            ? (planErr as { code: string }).code
            : null;
        // Tolerate older execd daemons lacking `delegate.resolve_plan` (execd returns `UNKNOWN_METHOD`;
        // JSON-RPC stubs may return `METHOD_NOT_FOUND`); fail closed on all other errors.
        if (code !== 'UNKNOWN_METHOD' && code !== 'METHOD_NOT_FOUND') {
          throw planErr;
        }
      }
    }

    const pendingDrainSeqs = peekedInbox.map((i) => i.seq);
    const getRetryContext = () => {
      const retryPolicy = resolveTurnRetryPolicy({
        maxAttempts: params.retryMaxAttempts,
        backoffMs: params.retryBackoffMs,
        maxConsecutiveSameErrorAttempts: params.retryMaxSameErrorAttempts,
        env,
      });
      const priorRetry =
        params.kernelPriorRetry !== undefined
          ? params.kernelPriorRetry
          : findPriorTurnRetryFromStore(store, actor.id, pendingDrainSeqs);
      const currentAttempt =
        typeof params.kernelAttemptNum === 'number' && params.kernelAttemptNum >= 1
          ? Math.floor(params.kernelAttemptNum)
          : (priorRetry?.attempt ?? 0) + 1;
      return { retryPolicy, priorRetry, currentAttempt };
    };

    if (registry && registry.hasRuntimesFor(rawCli)) {
      const wlRecord = params.workerLifecycle?.get(actor.id) ?? null;
      const acquired = await registry.acquireAsync({
        agentType: rawCli,
        actorId: actor.id,
        actorKind: actor.kind,
        ...(turnModelFamily ? { modelFamily: turnModelFamily } : {}),
        ...(effectiveModelForFamily ? { model: effectiveModelForFamily } : {}),
        priorRuntimeId,
        priorSessionId,
        priorLastTurnAtMs,
        priorCompacted,
        hostInFlight: registry.getTotalInFlight(),
        ...(wlRecord ? { activeBackgroundTasks: wlRecord.activeBackgroundTasks, workerLifecycleState: wlRecord.state } : {}),
        nowMs: registry.nowMs(),
      });
      if (!acquired.ok) {
        if (acquired.reason === 'all_cooldown') {
          const reason = isDelegate ? `delegate_rate_limited_429:${rawCli}` : `${rawCli}_cli_rate_limited_429`;
          const spinRes = recordAllCooldownSpinAndMaybeBuildAlert({
            store,
            actor,
            engine,
            rawCli,
            modelFamily: turnModelFamily,
            resolvedModel: effectiveModelForFamily ?? cliModel ?? resolvedModelRaw,
            retryAfterMs: acquired.retryAfterMs,
            issueId: turnIssueId,
            isHandshake,
            nowMs: registry.nowMs(),
            env,
          });
          if (spinRes.alert) {
            if (typeof client.request === 'function') {
              try {
                await client.request({ op: 'inbox.post', message: spinRes.alert });
              } catch {
                spinRes.rollbackAlert();
              }
            } else {
              spinRes.rollbackAlert();
            }
          }
          await recordOutcome({ status: 'failed', isQuotaOrRateLimit: true, reason });
          markEarlySettlement(reason, 'released');
          return makeResult('failed', {
            reason,
            ...(acquired.retryAfterMs !== undefined ? { retryAfterMs: acquired.retryAfterMs } : {}),
          });
        }
        if (acquired.reason === 'all_auth_required') {
          const { retryPolicy, priorRetry, currentAttempt } = getRetryContext();
          const settledAuth = await settlePreAcquireAllAuthRequiredTurn({
            actor,
            peekedInbox,
            store,
            client,
            sessionId,
            turnId,
            leaseEpoch: params.leaseEpoch,
            committedSeq,
            actorSyncSeq,
            preTurnSnapshot,
            compactBoundary,
            isDelegate,
            isHandshake,
            rawCli,
            engine,
            turnIssueId,
            retryPolicy,
            priorRetry,
            currentAttempt,
            seqPriorAttempts: params.kernelSeqPriorAttempts,
            nowMs: registry.nowMs(),
          });
          if (settledAuth.outcome === 'interrupted') {
            return makeResult('interrupted', { reason: settledAuth.reason });
          }
          if (settledAuth.outcome === 'failed') {
            markEarlySettlement(settledAuth.reason);
            await recordOutcome({ status: 'failed', errorCode: 'AUTH_REQUIRED', reason: settledAuth.reason });
            return makeResult('failed', {
              reason: settledAuth.reason,
              ...(acquired.retryAfterMs !== undefined ? { retryAfterMs: acquired.retryAfterMs } : {}),
            });
          }
          settledByCommit = true;
          committedSeq = settledAuth.nextBatchSeq;
          if (settledAuth.drainedSeqs.length > 0) {
            drainedInboxSeqs.push(...settledAuth.drainedSeqs);
          }
          if (settledAuth.compactConflictAborted) {
            return makeResult('interrupted', { reason: 'context_compacted_conflict' });
          }
          await recordOutcome({ status: 'failed', errorCode: 'AUTH_REQUIRED', reason: settledAuth.reason });
          const { disposition } = settledAuth;
          return makeResult('failed', {
            reason: settledAuth.reason,
            ...(disposition.loginHold ? { cliAuthHeld: disposition.loginHold.quarantine.reason } : {}),
            ...(disposition.turnRetryMeta
              ? {
                  retryAttempt: currentAttempt,
                  retryMaxAttempts: disposition.turnRetryMeta.maxAttempts,
                  retryExhausted: disposition.retryExhausted,
                  ...(disposition.retryCircuitBreakerTripped ? { retryCircuitBreakerTripped: true } : {}),
                }
              : {}),
          });
        }
        if (acquired.reason === 'all_at_capacity') {
          // The Kernel turn is already claimed at this point. Preserve an explicit
          // settlement reason so the outer release cannot create an anonymous
          // zero-step `released` attempt when another runner won the last slot.
          markEarlySettlement('runtime_at_capacity', 'released');
          return makeResult('busy', { reason: 'runtime_at_capacity' });
        }
        if (acquired.reason === 'all_halted_fatal') {
          try {
            const engStatus =
              typeof client.getEngineStatus === 'function'
                ? await client.getEngineStatus(engine).catch(() => null)
                : null;
            if ((!engStatus || engStatus.state !== 'halted_fatal') && typeof client.haltEngine === 'function') {
              await client.haltEngine({
                engine,
                reason: 'all_runtimes_halted_fatal',
                errorCode: 'ACCOUNT_FATAL_403',
                trippedByActor: actor.id,
              });
            }
          } catch {
            // Best-effort idempotent engine halt; still fail closed as blocked
          }
          const haltReason = `ENGINE_HALTED_FATAL:${engine}:all_runtimes_halted_fatal`;
          await recordOutcome({ status: 'failed', accountFatal: true, reason: haltReason });
          return makeResult('blocked', {
            reason: haltReason,
          });
        }
        const unavailReason = `runtime_unavailable:${acquired.reason}`;
        markEarlySettlement(unavailReason);
        await recordOutcome({ status: 'failed', reason: unavailReason });
        return makeResult('failed', { reason: unavailReason });
      }
      runtimeLease = acquired.lease;
      suggestCompactHint = runtimeLease.suggestCompactHint;
      // Atomic profile binding: single canonical projection from RuntimeProfile -> LocalRuntimeConfig.
      localRuntime = toLocalRuntimeConfig(runtimeLease.runtime);
    } else {
      try {
        localRuntime = params.controlledPi ? null : resolveLocalRuntimeEnv(
          rawCli,
          env,
          isDelegate
            ? { seedHomeDir: delegateParams.seedHomeDir, upstreamProxyUrl: delegateParams.upstreamProxyUrl }
            : undefined,
        );
      } catch (err) {
        const msg = errorMessage(err);
        markEarlySettlement(msg);
        await recordOutcome({ status: 'failed', reason: msg, error: err });
        return makeResult('failed', { reason: msg });
      }
    }

    const reserve = await client.reserveBudget(actor.id, reservationId, reserveCents);
    if (!reserve.ok) {
      return makeResult('blocked', { reason: reserve.reason ?? 'budget_exceeded' });
    }
    budgetReserved = true;
    if (isDelegate && !delegateExec && (params.controlledPi || delegateParams.requireSandboxedDelegate)) {
      const reason = 'delegate_sandbox_required: no ExecdClient/delegateExecutor configured';
      markEarlySettlement(reason);
      await recordOutcome({ status: 'failed', reason });
      return makeResult('failed', { reason });
    }
    if (
      isDelegate &&
      wtInfo &&
      (actor.workspace?.kind === 'worktree' ||
        Boolean(wtInfo.branch || wtInfo.baseRepo) ||
        (!delegateExec && Boolean(actor.workDir?.trim() || actor.workspace?.kind === 'dir')))
    ) {
      const rootCheck = inspectDirectoryPath(wtInfo.worktreeRoot);
      const cwdCheck =
        wtInfo.delegateCwd === wtInfo.worktreeRoot ? rootCheck : inspectDirectoryPath(wtInfo.delegateCwd);
      const failedCheck = !rootCheck.ok ? rootCheck : !cwdCheck.ok ? cwdCheck : null;
      if (failedCheck) {
        const detail = failedCheck.code ? `${failedCheck.kind}:${failedCheck.code}` : failedCheck.kind;
        const reason = `worktree_missing: assigned delegate worktree for actor "${actor.id}" is unavailable (${detail}): ${failedCheck.path} (refusing to fall back to baseRepo or process.cwd())`;
        markEarlySettlement(reason);
        await recordOutcome({ status: 'failed', reason });
        return makeResult('failed', { reason });
      }
    }

  // 3. Build prompt & resume session ID
  const { retryPolicy, priorRetry, currentAttempt } = getRetryContext();
  const failedPriorSeqs = priorRetry
    ? priorRetry.inboxSeqs.filter((s) => pendingDrainSeqs.includes(s))
    : [];
  const retryRecoveryBanner = priorRetry
    ? buildInterruptedTurnRecoveryBanner({
        attempt: currentAttempt,
        maxAttempts: retryPolicy.maxAttempts,
        priorReason: priorRetry.reason,
        inboxSeqs: failedPriorSeqs.length > 0 ? failedPriorSeqs : pendingDrainSeqs,
        interrupted: priorRetry.interrupted,
        ...(priorRetry.perSeqPrior ? { perSeqPrior: priorRetry.perSeqPrior } : {}),
      })
    : null;
    const requestedEffort = params.effort ?? (isDelegate ? delegateExecOpts.effort : undefined) ??
      normalizeAgyEffort(rolePolicy?.effort) ?? normalizeAgyEffort(settings.reasoningEffort) ??
      (isDelegate ? undefined : normalizeAgyEffort(env.LEAF_AGY_EFFORT));
    const probeWorkspace = nonEmpty(settings.workspaceDir);
    const effort = resolveHarnessEffort(
      rawCli, hasEffectiveModelForFamily ? effectiveModelForFamily ?? '' : cliModel ?? '',
      requestedEffort, probeWorkspace ? path.resolve(probeWorkspace) : cwd, env,
    );
    const effectiveSubagents = params.subagents ?? delegateExecOpts.subagents;
    const effectiveHardTimeoutMs = delegateExecOpts.timeoutMs ?? params.timeoutMs;
    const priorIncompatibleContinuation = isDelegate
      ? priorDelegateIncompatible
      : Boolean(priorNative?.incompatibleContinuation);
    const priorHadSession = isDelegate
      ? Boolean(priorDelegateSid || priorDelegateIncompatible)
      : Boolean(priorNative?.sessionId || priorNative?.incompatibleContinuation);
    const continuationChanged =
      priorIncompatibleContinuation ||
      (!isDelegate && priorHadSession && !isContinuationCompatible(priorNative?.continuationKey, targetContinuationKey));

    const backgroundCommands = !isHandshake
      ? await queryActorLiveBackgroundCommands({
          actor,
          execdClient: params.execdClient,
          delegateExecutor: params.delegateExecutor,
          env,
        })
      : undefined;
    const minimalHandshakePrompt = `<leaf-system-context>\n${HANDSHAKE_SYSTEM_PROMPT}\n</leaf-system-context>\n\n${userMessageBlock}`;
    const prepareAttemptPrompt = (curRuntime: LocalRuntimeConfig | null, curSuggestCompact: boolean, forceSwitched: boolean) => {
      const selectedRuntimeId = curRuntime?.id ?? null;
      const rtChanged = forceSwitched || priorRuntimeId !== selectedRuntimeId;
      const nativeRtChanged = !isDelegate && (rtChanged || continuationChanged);
      const delegateRtChanged = isDelegate && (rtChanged || continuationChanged);
      const canResumeNative = Boolean(priorNative?.sessionId) && !nativeRtChanged;
      let nextResumeSid: string | null = isDelegate
        ? (delegateRtChanged ? null : priorDelegateSid)
        : (canResumeNative ? priorNative!.sessionId : null);
      // Hard anti-ban & cross-engine assertion: NEVER pass account A's or another engine's sessionId to --resume.
      if (isHandshake || forceSwitched || priorRuntimeId !== selectedRuntimeId || continuationChanged) {
        nextResumeSid = null;
      }
      const {
        prompt: builtPrompt,
        buildFreshNativePrompt,
        settleNativeCompaction,
        getInjectedWorldState,
      } = isHandshake
        ? {
            prompt: minimalHandshakePrompt,
            buildFreshNativePrompt: () => minimalHandshakePrompt,
            settleNativeCompaction: undefined,
            getInjectedWorldState: () => null,
          }
        : buildHarnessTurnPrompts({
            isDelegate, trace, controlledPi: Boolean(params.controlledPi),
            actor,
            resolvedModelRaw,
            effectiveNativeRuntimeMode,
            targetContinuationKey,
            store,
            env,
            compactBoundary,
            priorNative,
            priorDelegateRuntimeId,
            priorDelegateContinuationKey,
            priorHadSession,
            nativeRuntimeChanged: nativeRtChanged,
            delegateRuntimeChanged: delegateRtChanged,
            resumeSessionId: nextResumeSid,
            localRuntime: curRuntime,
            pendingInboxIds: new Set(inboxItems.map(item => `inbox:${actor.id}:${item.seq}`)),
            renderFreshInbox: hasEmbeds ? state => runHydrateSnapshot(() => renderInbox(state)) : undefined,
            retryRecoveryBanner,
            ...(priorPreemptedUnaddressedSeqs && priorPreemptedUnaddressedSeqs.length > 0
              ? { preemptedUnaddressedSeqs: priorPreemptedUnaddressedSeqs }
              : {}),
            ...(priorContextWindowTokens !== undefined ? { contextWindowTokens: priorContextWindowTokens } : {}),
            userMessageBlock,
            suggestCompactHint: curSuggestCompact,
            sandboxMode: effectiveSandboxMode,
            ...(backgroundCommands ? { backgroundCommands } : {}),
            runtimeRegistry: registry,
            nativeOpts: {
              compactAtTokens: nativeParams.compactAtTokens,
              settingsPath: nativeParams.settingsPath,
              policyFilePath: nativeParams.policyFilePath,
              dbPath: nativeParams.dbPath,
              skillsDirs: nativeParams.skillsDirs,
              coreConfigPath: nativeParams.coreConfigPath,
            },
            onTruncation: recordTruncation,
            ...(params.worldCache ? { worldCache: params.worldCache } : {}),
          });
      const attemptPrompt = isDelegate
        ? augmentDelegateTurnPrompt({
            prompt: builtPrompt, store, actorId: actor.id, actorKind: actor.kind, compactBoundary, resumeSessionId: nextResumeSid,
            priorContextTokens: priorDelegateContextTokens,
            ...(priorDelegateContextWindowTokens !== undefined ? { priorContextWindowTokens: priorDelegateContextWindowTokens } : {}),
            suggestCompactHint: curSuggestCompact,
            alreadyHasRecovery: Boolean(!nextResumeSid && priorHadSession && delegateRtChanged),
            compactAtTokens: params.compactAtTokens, settingsPath: params.settingsPath,
            policyFilePath: params.policyFilePath, dbPath: params.dbPath, env, onTruncation: recordTruncation,
          })
        : builtPrompt;
      return {
        runtimeChanged: rtChanged,
        resumeSessionId: nextResumeSid,
        builtPrompt,
        buildFreshNativePrompt,
        settleNativeCompaction,
        getInjectedWorldState,
        prompt: attemptPrompt,
      };
    };

    // 4. Execute with watchdog, step-boundary interrupt controller, 5-stage timing tracker & immediate auth failover
    const turnStartedAt = Date.now();
    const preTurnSentMaxSeq = store.inbox
      .sentSince(actor.id, turnStartedAt)
      .reduce((maxSeq, m) => (m.seq > maxSeq ? m.seq : maxSeq), 0);
    const timingTracker = createTurnTimingTracker({
      turnStartedAtMs: turnStartedAt,
      earliestInboxCreatedAtMs: computeEarliestInboxCreatedAtMs(peekedInbox),
    });
    // OAR usage can be cumulative or arrive only at settlement. Count live tool
    // starts across segments and failovers, independent of the capped step log.
    const longRunning = effort === 'persistent';
    let subscriptionToolCalls = 0;
    const onToolStarted = billing === 'subscription_estimated' && !longRunning && requestedEffort !== 'persistent'
      ? () => {
          if (++subscriptionToolCalls !== 50) return;
          console.warn(JSON.stringify({
            event: 'runner.subscription_long_turn', actorId: actor.id, turnId, toolCalls: subscriptionToolCalls,
          }));
          params.live?.emit({
            kind: 'status',
            text: `本轮已调用工具 ${subscriptionToolCalls} 次，可能大量消耗订阅额度。任务仍在运行，可检查进度并按需停止。`,
          });
        }
      : undefined;
    const timeoutPolicy =
      params.timeoutPolicy ??
      resolveTurnTimeoutPolicy(env, {
        ...(effectiveHardTimeoutMs !== undefined ? { hardTurnTimeoutMs: effectiveHardTimeoutMs } : {}),
        ...(longRunning ? { persistent: true } : {}),
      });
    const observePostEnd = actor.kind === 'worker' && !isHandshake
      ? createPostEndObserver({
          actor, turnId, leaseEpoch: params.leaseEpoch, turnStartedAt, preTurnSentMaxSeq,
          store, driver: rawCli, policy: timeoutPolicy, env,
        })
      : undefined;
    const maxAuthFailoverHops = registry
      ? Math.max(1, Math.min(16, registry.listProfiles(rawCli).filter((p) => p.enabled).length))
      : 1;
    const enabledModelFailoverSlots = registry
      ? registry.listProfiles(rawCli).filter((p) => p.enabled).length
      : 1;
    const maxModelFailoverHops = Math.max(1, Math.min(16, enabledModelFailoverSlots));
    const authFailedRuntimeIds = new Set<string>();
    const modelFailedRuntimeIds = new Set<string>();
    const failoverAlerts: InboxPostInput[] = [];
    let failoverAuthClassified: ClassifiedSlotFailure | undefined;
    let failoverAuthProbation = false;
    let hostEnvErrorCode: string | undefined;
    let failoverUnavailableReason: 'all_cooldown' | 'all_at_capacity' | 'all_model_unavailable' | undefined;
    let failoverRetryAfterMs: number | undefined;
    let failoverAuthHasHealthySlot = false;
    let forceSwitchedForFailover = false;

    const isMockExecutor = Boolean(
      isDelegate ? delegateParams.delegateExecutor : nativeParams.executor,
    );
    const evaluateSeedPreflight = (
      rt: LocalRuntimeConfig | null,
      forceRequireForExistingCodex = false,
    ): SeedCredentialPreflightResult | null => {
      const seedDir = rt?.seedHomeDir?.trim();
      if (!seedDir) return null;
      const normCli = rawCli.trim().toLowerCase();
      const hasCodexApiKey = Boolean(env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim());
      const resolvedSeed = path.resolve(seedDir);
      let seedExists = false;
      try {
        seedExists = fs.statSync(resolvedSeed).isDirectory();
      } catch {
        seedExists = false;
      }
      const codexSubdirExists =
        normCli === 'codex' &&
        !hasCodexApiKey &&
        (() => {
          try {
            return fs.statSync(path.join(resolvedSeed, '.codex')).isDirectory();
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | null)?.code;
            return code !== 'ENOENT' && code !== 'ENOTDIR';
          }
        })();
      const requirePresent = Boolean(
        env.LEAF_PREFLIGHT_REQUIRE_SEED_CREDENTIALS === '1' ||
          codexSubdirExists ||
          (normCli === 'codex' && !hasCodexApiKey && seedExists && (forceRequireForExistingCodex || !isMockExecutor)),
      );
      return preflightSeedCredentials({
        seedHomeDir: resolvedSeed,
        agentType: normCli,
        credentialSyncPaths: rt?.credentialSyncPaths,
        env,
        requireAtLeastOnePresent: requirePresent,
      });
    };
    const logSeedPreflightFailure = (
      preflight: SeedCredentialPreflightResult,
      phase: 'pre_launch' | 'runtime_throw' | 'post_failure',
    ): void => {
      try {
        console.warn(
          JSON.stringify({
            event: 'runner.seed_credential_preflight_failed',
            phase,
            code: preflight.code ?? 'seed_credential_unreadable',
            actorId: actor.id,
            rawCli,
            engine,
            runtimeId: runtimeLease?.runtime.id ?? localRuntime?.id ?? null,
            seedHomeDir: preflight.seedHomeDir,
            errorCodes: preflight.errorCodes,
            unreadablePaths: preflight.unreadablePaths,
            missingPaths: preflight.missingPaths,
            summary: preflight.summary,
          }),
        );
      } catch {
        // Best-effort structured diagnostic logging
      }
    };

    let runtimeChanged = false;
    let resumeSessionId: string | null = null;
    let preTurnResumeSessionId: string | null = null;
    let preTurnSessionCumulative: SessionCumulativeUsage | null = null;
    let getAttemptInjectedWorldState: (() => TurnInjectedWorldResult | null) | null = null;
    let stepCollector = createTurnStepCollector();
    let timeoutSnapshot: TurnTimeoutSnapshot | undefined;
    let watchdogTimedOutReason: string | null = null;
    let execOutcome!: TurnExecutionOutcome;
    let cleanPostEndCutoffSettled = false;
    let lastSegmentToolCallsCount: number | undefined;
    let lastRetainedDelegateMeta: { retentionKey: string; runId: string } | null = null;
    const evictOnCompactConflict = async (opts?: { allowSettledCurrentAttempt?: boolean }): Promise<void> => {
      const ownership = verifyActiveTurnAttemptOwnership(store, actor.id, turnId, params.leaseEpoch);
      const settledCurrentAttempt = Boolean(
        opts?.allowSettledCurrentAttempt &&
        ownership.reason === 'attempt_not_running' &&
        params.leaseEpoch !== undefined &&
        typeof ownership.maxLeaseEpoch === 'number' &&
        ownership.maxLeaseEpoch <= params.leaseEpoch,
      );
      if (!ownership.owned && !settledCurrentAttempt) return;
      if (params.workerLifecycle) {
        await params.workerLifecycle
          .evictSession(actor.id, { preserveSessionId: false, turnId, leaseEpoch: params.leaseEpoch })
          .catch(() => {});
      }
      if (isDelegate && delegateExec && typeof delegateExec.evictStaleDelegateSession === 'function') {
        if (lastRetainedDelegateMeta?.retentionKey && lastRetainedDelegateMeta?.runId) {
          await delegateExec
            .evictStaleDelegateSession({
              actorId: actor.id,
              retentionKey: lastRetainedDelegateMeta.retentionKey,
              runId: lastRetainedDelegateMeta.runId,
            })
            .catch(() => {});
        } else if (preTurnPersistedWatermark) {
          await delegateExec
            .evictStaleDelegateSession({
              actorId: actor.id,
              expectedPreviousWatermark: preTurnPersistedWatermark,
            })
            .catch(() => {});
        }
      }
    };
    const discardedAttemptUsages: DiscardedAttemptUsage[] = [];
    const retriedAfterCredRefreshRuntimeIds = new Set<string>();
    const compactAtTokens = resolveRuntimeCompactAtTokens({
      explicit: params.compactAtTokens,
      settingsPath: params.settingsPath,
      policyFilePath: params.policyFilePath,
      dbPath: params.dbPath ?? store.dbPath,
      env,
    });
    const compactHintScopeKey = `${params.dbPath ?? store.dbPath ?? ''}::${actor.id}`;
    restoreCompactHints(store, actor.id, compactHintScopeKey, compactBoundary);
    const compactThresholds = resolveCompactThresholds({
      contextWindowTokens: priorContextWindowTokens,
      compactAtTokens,
    });

    // Other turns can settle while we await runtime acquisition and prompt preparation.
    const launchBlock = await reserveWorkspaceBudget();
    if (launchBlock) return makeResult('blocked', { reason: launchBlock, workspaceBudgetBlocked: true });

    const abortForMidTurnWorkspaceBudget = async (
      blockedReason: string,
      priorOutcome?: TurnExecutionOutcome | null,
    ): Promise<HarnessTurnSummary> => {
      if (failoverAlerts.length > 0 && typeof client.request === 'function') {
        for (const alertMsg of failoverAlerts) {
          await client.request({ op: 'inbox.post', message: alertMsg }).catch(() => {});
        }
        failoverAlerts.length = 0;
      }

      const runningWatermarks = new Map<string, SessionCumulativeUsage>();
      const lookupPriorWatermark = (sid: string | null | undefined): SessionCumulativeUsage | null => {
        if (!sid) return null;
        const inTurn = runningWatermarks.get(sid);
        if (inTurn) return inTurn;
        if (preTurnSessionCumulative && preTurnResumeSessionId && sid === preTurnResumeSessionId) {
          return preTurnSessionCumulative;
        }
        return findPriorSessionCumulativeUsage(store, actor.id, sid, {
          stopAtCompactId: compactBoundary,
        });
      };
      const billingCli = priorOutcome?.driverId === 'mock' ? 'mock' : rawCli;
      const { model: billingModel } = resolveAccountingTarget(
        billingCli,
        cliModel ?? resolvedModelRaw ?? actor.model ?? rawCli,
      );
      const baseAccountingId = `acct:${sessionId}:${turnId}:e${params.leaseEpoch ?? 0}:${isDelegate ? 'delegate' : 'harness'}`;
      const spendItems: BoundarySpendAccountingItem[] = [...(params.controlledPi?.items ?? [])];
      for (const da of params.controlledPi ? [] : discardedAttemptUsages) {
        const rec = reconcileUsageAndCost({
          rawUsage: da.usage,
          ownerSessionId: da.usageOwnerSessionId ?? null,
          rawCli: billingCli,
          model: billingModel,
          targetContinuationKey,
          env: cliBillingEnv,
          turnSucceeded: true,
          sawStepUsage: false,
          lookupPriorWatermark,
          runningWatermarks,
        });
        if (rec.costCents > 0) {
          spendItems.push({
            accountingId: `${baseAccountingId}:a${da.attemptIndex}`,
            kind: 'discarded_stale',
            costCents: rec.costCents,
            inputTokens: rec.usage.inputTokens ?? 0,
            outputTokens: rec.usage.outputTokens ?? 0,
          });
        }
      }
      let primaryWatermark: UnconfirmedSpendSessionWatermark | null = null;
      let reconciledUsage = priorOutcome?.usage;
      if (priorOutcome?.usage && !params.controlledPi) {
        const ownerSid =
          priorOutcome.usageOwnerSessionId !== undefined && priorOutcome.usageOwnerSessionId !== null
            ? priorOutcome.usageOwnerSessionId
            : priorOutcome.resumeSessionMismatched
              ? null
              : (priorOutcome.capturedSessionId ?? resumeSessionId);
        const mainRec = reconcileUsageAndCost({
          rawUsage: priorOutcome.usage,
          ownerSessionId: ownerSid,
          rawCli: billingCli,
          driverId: priorOutcome.driverId,
          model: billingModel,
          targetContinuationKey,
          env: cliBillingEnv,
          turnSucceeded: false,
          sawStepUsage: priorOutcome.sawStepUsage,
          lookupPriorWatermark,
          runningWatermarks,
        });
        reconciledUsage = mainRec.usage;
        if (ownerSid && mainRec.computedWatermark) {
          primaryWatermark = { sessionId: ownerSid, usage: mainRec.computedWatermark };
        }
        if (mainRec.costCents > 0) {
          spendItems.push({
            accountingId: baseAccountingId,
            kind: 'main',
            costCents: mainRec.costCents,
            inputTokens: mainRec.usage.inputTokens ?? 0,
            outputTokens: mainRec.usage.outputTokens ?? 0,
          });
        }
      }
      const totalTurnCostCents = spendItems.reduce((sum, item) => sum + item.costCents, 0);
      if (spendItems.length > 0 && totalTurnCostCents > 0) {
        const orderedWatermarks: UnconfirmedSpendSessionWatermark[] = [
          ...(primaryWatermark ? [primaryWatermark] : []),
          ...[...runningWatermarks.entries()]
            .filter(([sid]) => !primaryWatermark || sid !== primaryWatermark.sessionId)
            .map(([sid, usage]) => ({ sessionId: sid, usage })),
        ];
        const watermarkMessages = buildUsageWatermarkMessages({
          sessionId,
          turnId,
          leaseEpoch: params.leaseEpoch,
          watermarks: orderedWatermarks,
        });
        const fallbackIdempotencyKey =
          spendItems.length === 1
            ? `acct-fallback:${spendItems[0]!.accountingId}`
            : `acct-fallback:${baseAccountingId}:n${spendItems.length}`;
        const dbPath =
          ('dbPath' in params && typeof params.dbPath === 'string' && params.dbPath.trim() ? params.dbPath : undefined) ??
          (typeof store?.dbPath === 'string' && store.dbPath.trim() ? store.dbPath : undefined);
        const fb = await flushSpendReconciliationFallback({
          client,
          source: 'harness',
          actorId: actor.id,
          sessionId,
          turnId,
          ...(params.leaseEpoch !== undefined ? { leaseEpoch: params.leaseEpoch } : {}),
          ...(frozenDbEpoch ? { dbEpoch: frozenDbEpoch } : {}),
          reservationId,
          idempotencyKey: fallbackIdempotencyKey,
          totalCostCents: totalTurnCostCents,
          spendItems,
          watermarkMessages,
          sessionWatermarks: orderedWatermarks,
          primaryWatermark,
          ledgerTarget: { dbPath, socketPath: client.socketPath, env, ...(frozenDbEpoch ? { dbEpoch: frozenDbEpoch } : {}) },
          onCommitted: () => {
            settledByCommit = true;
            committedSeq += 1;
          },
          onRetainReservation: () => {
            retainReservationForUnconfirmedSpend = true;
          },
        });
        if (!fb.confirmed && !fb.ledgerPersisted) {
          markUnconfirmedFailureSettlement(params.failureSettlement, {
            error: fb.error,
            reason: fb.failureReasonTag ?? undefined,
            outcome: 'failed',
          });
        }
      }
      return makeResult('blocked', {
        reason: blockedReason,
        workspaceBudgetBlocked: true,
        ...(reconciledUsage ? { usage: reconciledUsage } : {}),
      });
    };

    let outerAttemptIndex = 0;
    while (true) {
      if (outerAttemptIndex > 0) {
        const retryBudgetBlock = checkBudget();
        if (retryBudgetBlock) {
          return await abortForMidTurnWorkspaceBudget(retryBudgetBlock, null);
        }
      }
      outerAttemptIndex += 1;
      const preLaunchPreflight = evaluateSeedPreflight(localRuntime, false);
      if (preLaunchPreflight && !preLaunchPreflight.ok) {
        logSeedPreflightFailure(preLaunchPreflight, 'pre_launch');
        runtimeLease?.release();
        runtimeLease = null;
        const preflightCode = preLaunchPreflight.code ?? 'seed_credential_unreadable';
        const reason = `host_env_error:${preflightCode}`;
        markEarlySettlement(reason);
        await recordOutcome({
          status: 'failed',
          errorCode: preflightCode.toUpperCase(),
          reason,
        });
        return makeResult('failed', { reason });
      }

      if (outerAttemptIndex > 1) params.live?.resetStream();
      let prepared = prepareAttemptPrompt(localRuntime, suggestCompactHint, forceSwitchedForFailover);
      runtimeChanged = prepared.runtimeChanged;
      resumeSessionId = prepared.resumeSessionId;
      getAttemptInjectedWorldState = prepared.getInjectedWorldState;
      // Freeze pre-turn cumulative usage baseline BEFORE turn execution so an external
      // compact during this turn can NEVER hide Turn 1's cumulative baseline and double-bill Turn 2.
      preTurnResumeSessionId = resumeSessionId;
      preTurnSessionCumulative = resumeSessionId
        ? findPriorSessionCumulativeUsage(store, actor.id, resumeSessionId, {
            stopAtCompactId: compactBoundary,
          })
        : null;
      stepCollector = createTurnStepCollector();
      watchdogTimedOutReason = null;
      timeoutSnapshot = undefined;
      watchdog = createTurnWatchdog(timeoutPolicy, (reason, snapshot) => {
        watchdogTimedOutReason = reason;
        timeoutSnapshot = snapshot;
        if (!turnAbort.signal.aborted) turnAbort.abort(reason);
      }, {
        onToolStarted,
        onSilentTool: sample => console.warn(JSON.stringify({
          event: 'runner.silent_tool', actorId: actor.id, turnId: params.turnId,
          hardTurnTimeoutMs: timeoutPolicy.hardTurnTimeoutMs, ...sample,
        })),
      });
      stepInterrupt = createStepBoundaryInterruptController(resolveUserInterruptStepGraceMs(env), (r) => { if (!turnAbort.signal.aborted) turnAbort.abort(r); });
      params.registerStepBoundaryInterrupt?.((r) => stepInterrupt!.requestInterrupt(r));

      if (turnAbort.signal.aborted && !watchdogTimedOutReason) {
        if (failoverAlerts.length > 0 && typeof client.request === 'function') {
          for (const alertMsg of failoverAlerts) {
            await client.request({ op: 'inbox.post', message: alertMsg }).catch(() => {});
          }
          failoverAlerts.length = 0;
        }
        const abortSignalReason = typeof turnAbort.signal.reason === 'string' && turnAbort.signal.reason.trim()
          ? turnAbort.signal.reason.trim()
          : undefined;
        return makeResult('interrupted', {
          reason: stepInterrupt.getReason() ?? getInterrupted().reason ?? abortSignalReason ?? 'user_input_interrupt',
        });
      }

      if (!isHandshake && !resumeSessionId) clearEmittedCompactHints(compactHintScopeKey);
      const isCompactedInTurnNow = (): boolean => {
        const latest = findLatestCompactId(store, actor.id);
        return latest !== 'genesis' && latest !== compactBoundary;
      };
      const isRootActorId = (id: string): boolean => store.actors?.get?.(id)?.kind === 'root';
      const isEndedByCtxPostNow = (): boolean =>
        store.inbox
          .sentSince(actor.id, turnStartedAt)
          .some((m) => {
            if (m.seq <= preTurnSentMaxSeq) return false;
            const msgTurnId =
              typeof m.payload.turnId === 'string' && m.payload.turnId.trim()
                ? m.payload.turnId.trim()
                : null;
            if (msgTurnId && msgTurnId !== turnId) return false;
            return isImmediateCtxPostEndInboxRecord(m, {
              senderActorId: actor.id,
              senderKind: actor.kind,
              parentId: actor.parentId,
              isRootActorId,
            });
          });
      const createContextGuard = () => isHandshake
        ? null
        : createHarnessContextGuard({
            scopeKey: compactHintScopeKey,
            compactBoundary,
            compactAtTokens,
            ...(priorContextWindowTokens !== undefined ? { contextWindowTokens: priorContextWindowTokens } : {}),
            thresholds: compactThresholds,
            priorContextTokens: isDelegate ? priorDelegateContextTokens : (priorNative?.lastInputTokens ?? 0),
            isCompactedInTurn: isCompactedInTurnNow,
            isEndedByCtxPost: isEndedByCtxPostNow,
            cutoffOnCompact: actor.kind === 'worker' || Boolean(params.controlledPi),
            cutoffOnCtxPostEnd,
            env,
          });

      cleanPostEndCutoffSettled = false;

      let forceFreshSession = Boolean(!resumeSessionId && (priorCompacted || runtimeChanged || continuationChanged));
      lastSegmentToolCallsCount = undefined;
      lastRetainedDelegateMeta = null;
      const preAttemptSeedCredHash = localRuntime?.seedHomeDir
        ? computeSlotCredentialCombinedHash(localRuntime.seedHomeDir, {
            agentType: rawCli,
            credentialSyncPaths: localRuntime.credentialSyncPaths,
            env,
          })
        : null;

      for (;;) {
        const contextGuard = createContextGuard();
        const segmentStartedAt = Date.now();
        const baseStepBytes = stepCollector.getTotalBytes?.() ?? 0;
        const segmentStepCollector = createTurnStepCollector({ initialBytes: baseStepBytes });
        const attemptAbort = contextGuard ? new AbortController() : turnAbort;
        const forwardExternalAbort = () => {
          if (!attemptAbort.signal.aborted) attemptAbort.abort(turnAbort.signal.reason);
        };
        if (attemptAbort !== turnAbort) {
          if (turnAbort.signal.aborted) forwardExternalAbort();
          else turnAbort.signal.addEventListener('abort', forwardExternalAbort, { once: true });
        }

        const attemptContextGuard = contextGuard?.beginAttempt({
          attemptAbort,
          initialResumeSessionId: resumeSessionId,
        }) ?? null;
        const attemptStepInterrupt = attemptContextGuard
          ? createCompositeStepInterruptController(stepInterrupt, attemptContextGuard)
          : stepInterrupt;
        const segmentToolKeys = createActiveToolKeyTracker();
        const segmentToolNameByCallId = new Map<string, string>();
        const telemetryDbPath = params.dbPath ?? store.dbPath;
        const onLiveContextTokens = !isHandshake
          ? (tokens: number, reportedContextWindow?: number) => {
              recordLiveActorContextTelemetry({
                actorId: actor.id,
                dbPath: telemetryDbPath,
                contextTokens: tokens,
                ...(reportedContextWindow !== undefined ? { contextWindowTokens: reportedContextWindow } : {}),
                compactBoundary,
                turnId,
                ...(frozenDbEpoch ? { dbEpoch: frozenDbEpoch } : {}),
                env,
              });
            }
          : undefined;
        const seenCompactions = new Set<string>();
        const previousCompaction = prepared.getInjectedWorldState()?.nativeCompaction?.fingerprint;
        const onNativeCompaction = (event: { id?: string }) => {
          if (event.id) {
            if (seenCompactions.has(event.id) || crypto.hash('sha256', event.id) === previousCompaction) return;
            seenCompactions.add(event.id);
          }
          attemptContextGuard?.resetHintCycle();
        };
        const onStepContextTokens = attemptContextGuard
          ? (tokens: number, messageId?: string, reportedContextWindow?: number, steer?: CompactHintSteerer) => {
              onLiveContextTokens?.(tokens, reportedContextWindow);
              attemptContextGuard.onStepContextTokens(tokens, messageId, reportedContextWindow, steer && (input => {
                if (!params.controlledPi) trace.cli(input.text, resolvedModelRaw, 'steer');
                return steer(input);
              }));
            }
          : onLiveContextTokens
            ? (tokens: number, _messageId?: string, reportedContextWindow?: number) => {
                onLiveContextTokens(tokens, reportedContextWindow);
              }
            : undefined;
        const onSessionId = attemptContextGuard
          ? (sid: string | null) => attemptContextGuard.onSessionId(sid)
          : undefined;
        const verifyPreDispatch: PreDispatchVerifier = () => {
          const ownership = verifyActiveTurnAttemptOwnership(store, actor.id, turnId, params.leaseEpoch);
          if (!ownership.owned) {
            return { ok: false, reason: 'turn_not_owned' };
          }
          const liveSnap =
            typeof store.readActorContextSnapshot === 'function'
              ? store.readActorContextSnapshot(actor.id)
              : undefined;
          const liveCompactBoundary = findLatestCompactId(store, actor.id);
          if (
            (preTurnSnapshot !== undefined &&
              liveSnap !== undefined &&
              liveSnap.contextGeneration !== preTurnSnapshot.contextGeneration) ||
            liveCompactBoundary !== compactBoundary
          ) {
            return { ok: false, reason: 'context_compacted_conflict' };
          }
          const denied = checkDispatch();
          return denied ? { ok: false, reason: denied } : { ok: true };
        };
        const preDispatchCheck = verifyPreDispatch();
        if (!preDispatchCheck.ok) {
          if (attemptAbort !== turnAbort) {
            turnAbort.signal.removeEventListener('abort', forwardExternalAbort);
          }
          await attemptContextGuard?.drainSteers();
          attemptContextGuard?.dispose();
          if (preDispatchCheck.reason === 'context_compacted_conflict') {
            await evictOnCompactConflict();
          }
          return dispatchAbort(preDispatchCheck.reason);
        }
        if (params.controlledPi) {
          // The next Pi HTTP request can arrive before the tool_end RPC.
          // Fence each provider dispatch, including retries, against the lease
          // and the compact generation used to construct this prompt.
          params.controlledPi.canDispatch = () => {
            if (attemptAbort.signal.aborted) return false;
            const live = verifyPreDispatch();
            if (live.ok) return true;
            if (live.reason === 'context_compacted_conflict') attemptAbort.abort(live.reason);
            else turnAbort.abort(live.reason);
            return false;
          };
        }
        const finishPostEnd = observePostEnd?.(watchdog, attemptAbort.signal, attemptContextGuard?.reapAfterPostEnd);
        registerAttemptToolInputBackfill(attemptAbort.signal, (callId, input) => {
          backfillStepCollectorToolInput(segmentStepCollector, segmentToolNameByCallId, callId, input);
        });
        const segmentDelegateExec =
          isDelegate && delegateExec
            ? new Proxy(delegateExec, {
                get(target, prop, receiver) {
                  if (prop === 'runDelegate') {
                    return (
                      req: Parameters<typeof target.runDelegate>[0],
                      onEvent?: Parameters<typeof target.runDelegate>[1],
                      sig?: Parameters<typeof target.runDelegate>[2],
                    ) =>
                      target.runDelegate(
                        req,
                        (ev) => {
                          onEvent?.(ev);
                          if (ev && typeof ev === 'object') {
                            const rec = ev as Record<string, unknown>;
                            if (rec.type === 'tool_updated' && rec.input !== undefined) {
                              backfillStepCollectorToolInput(
                                segmentStepCollector,
                                segmentToolNameByCallId,
                                typeof rec.callId === 'string' ? rec.callId : undefined,
                                rec.input,
                              );
                            }
                          }
                        },
                        sig,
                      );
                  }
                  const val = Reflect.get(target, prop, receiver);
                  return typeof val === 'function' ? val.bind(target) : val;
                },
              })
            : delegateExec;
        let segmentOutcome: TurnExecutionOutcome;
        try {
          segmentOutcome = isDelegate
            ? await executeDelegateMode({
                params: { ...delegateParams, trace, turnAbort: attemptAbort },
                rawCli, engine, delegateModel,
                ...(effort ? { effort } : {}),
                ...(effectiveSubagents !== undefined ? { subagents: effectiveSubagents } : {}),
                ...(delegateExpectedEffectiveModel !== undefined ? { expectedEffectiveModel: delegateExpectedEffectiveModel } : {}),
                sandboxMode: effectiveSandboxMode,
                workerLifecycle: params.workerLifecycle, forceFreshSession,
                wtInfo: wtInfo!, env, localRuntime, delegateExec: segmentDelegateExec,
                resumeSessionId, prompt: prepared.prompt, recoveryBasePrompt: prepared.builtPrompt,
                buildFreshPrompt: () =>
                  augmentDelegateTurnPrompt({
                    prompt: prepared.buildFreshNativePrompt(false),
                    store,
                    actorId: actor.id,
                    actorKind: actor.kind,
                    compactBoundary,
                    resumeSessionId: null,
                    priorContextTokens: priorDelegateContextTokens,
                    ...(priorDelegateContextWindowTokens !== undefined ? { priorContextWindowTokens: priorDelegateContextWindowTokens } : {}),
                    suggestCompactHint,
                    alreadyHasRecovery: true,
                    compactAtTokens: params.compactAtTokens,
                    settingsPath: params.settingsPath,
                    policyFilePath: params.policyFilePath,
                    dbPath: params.dbPath,
                    env,
                    onTruncation: recordTruncation,
                  }),
                compactBoundary, compactSeq,
                ...(priorContextWindowTokens !== undefined ? { contextWindowTokens: priorContextWindowTokens } : {}),
                timeoutMs: timeoutPolicy.hardTurnTimeoutMs,
                watchdog, stepInterrupt: attemptStepInterrupt, toolKeys: segmentToolKeys, stepCollector: segmentStepCollector,
                toolNameByCallId: segmentToolNameByCallId, watchdogTimedOutReason: () => watchdogTimedOutReason,
                timingTracker, onTruncation: recordTruncation, onStepContextTokens, onLiveContextTokens, onSessionId, discardedAttemptUsages,
                onNativeCompaction,
                preTurnSentMaxSeq,
                expectedContextGeneration: preTurnSnapshot?.contextGeneration ?? null,
                verifyPreDispatch,
              })
            : await executeNativeMode({
                params: { ...nativeParams, trace, turnAbort: attemptAbort },
                rawCli, engine, driverId: nativeTarget?.driverId,
                ...(resolvedDriverInvocation ? { resolvedDriverInvocation } : {}),
                isHandshake,
                sandboxMode: effectiveSandboxMode,
                ...(effectiveSubagents !== undefined ? { subagents: effectiveSubagents } : {}),
                workerLifecycle: params.workerLifecycle, forceFreshSession: isHandshake || forceFreshSession,
                compactBoundary, compactSeq,
                cwd, env, localRuntime, cliModel, effort, resolvedModelRaw,
                resumeSessionId, prompt: prepared.prompt,
                buildFreshNativePrompt: prepared.buildFreshNativePrompt,
                timeoutMs: timeoutPolicy.hardTurnTimeoutMs,
                watchdog, stepInterrupt: attemptStepInterrupt, toolKeys: segmentToolKeys, stepCollector: segmentStepCollector,
                toolNameByCallId: segmentToolNameByCallId, watchdogTimedOutReason: () => watchdogTimedOutReason,
                timingTracker, onTruncation: recordTruncation, onStepContextTokens, onLiveContextTokens, onSessionId, discardedAttemptUsages,
                onNativeCompaction,
                verifyPreDispatch,
              });
        } catch (execErr) {
          if (isSeedCredentialPreflightError(execErr)) {
            logSeedPreflightFailure(execErr.preflight, 'runtime_throw');
            hostEnvErrorCode = execErr.code;
            runtimeLease?.release();
            runtimeLease = null;
          }
          const errCode = execErr && typeof execErr === 'object' && 'code' in execErr ? String((execErr as { code?: unknown }).code) : '';
          const errMsg = errorMessage(execErr);
          const isTimeoutErr = Boolean(watchdogTimedOutReason);
          const isContextAbortErr = Boolean(
            attemptContextGuard?.wasContextInterrupted() &&
              (!turnAbort.signal.aborted || attemptContextGuard.wasPostEndCutoffTriggered()) &&
              !isTimeoutErr,
          );
          const isAbortErr = !isTimeoutErr && (
            isContextAbortErr ||
            errCode === 'ABORTED' ||
            (execErr instanceof Error && execErr.name === 'AbortError') ||
            turnAbort.signal.aborted ||
            attemptAbort.signal.aborted ||
            getInterrupted().interrupted ||
            stepInterrupt.wasTriggered()
          );
          const recoveredDiscarded: DiscardedAttemptUsage[] =
            discardedAttemptUsages.length > 0
              ? [...discardedAttemptUsages]
              : [...getDiscardedAttemptUsagesFromError(execErr)];
          const liveSid = isContextAbortErr
            ? (attemptContextGuard?.getLiveSessionId() ?? resumeSessionId ?? null)
            : null;
          const execStructuredFailure =
            !isAbortErr && !isTimeoutErr
              ? classifyStructuredTurnFailureFromError(execErr, errMsg, undefined, errCode || undefined)
              : null;
          segmentOutcome = {
            exitCode: isAbortErr ? null : 1, timedOut: isTimeoutErr, aborted: isAbortErr, durationMs: Date.now() - segmentStartedAt,
            primaryText: '', diagText: errMsg, stderr: errMsg, capturedSessionId: liveSid,
            ...(recoveredDiscarded.length > 0 ? { discardedAttemptUsages: recoveredDiscarded } : {}),
            ...(execStructuredFailure ? { structuredFailure: execStructuredFailure } : {}),
            lastStepContextTokens: 0, sawStepUsage: false, accountFatal: null, endedByCtxPost: false, streamEventsCount: 0,
            promptDispatched: false, sawSubstantiveTurnOutput: false,
          };
        } finally {
          const segmentSteps = segmentStepCollector.getSteps();
          if (segmentSteps.length > 0) {
            const segmentBytesDelta = Math.max(0, (segmentStepCollector.getTotalBytes?.() ?? baseStepBytes) - baseStepBytes);
            if (typeof stepCollector.appendSteps === 'function') {
              stepCollector.appendSteps(segmentSteps, segmentBytesDelta);
            } else {
              stepCollector.getSteps().push(...segmentSteps);
            }
          }
          if (params.controlledPi) params.controlledPi.canDispatch = undefined;
          finishPostEnd?.();
          if (attemptAbort !== turnAbort) {
            turnAbort.signal.removeEventListener('abort', forwardExternalAbort);
          }
          await attemptContextGuard?.drainSteers();
          attemptContextGuard?.dispose();
          for (const staleKey of segmentToolKeys.drainActive()) {
            watchdog.onToolEnd(staleKey);
            stepInterrupt.onToolEnd(staleKey);
          }
        }

        if (segmentOutcome.preDispatchAbortReason) {
          if (segmentOutcome.preDispatchAbortReason === 'context_compacted_conflict') {
            await evictOnCompactConflict();
          }
          return dispatchAbort(segmentOutcome.preDispatchAbortReason);
        }
        if (segmentOutcome.retainedDelegateSessionKey && segmentOutcome.retainedDelegateRunId) {
          lastRetainedDelegateMeta = {
            retentionKey: segmentOutcome.retainedDelegateSessionKey,
            runId: segmentOutcome.retainedDelegateRunId,
          };
        } else {
          lastRetainedDelegateMeta = null;
        }

        const externalAborted = Boolean(
          turnAbort.signal.aborted || getInterrupted().interrupted || stepInterrupt.wasTriggered(),
        );
        const segTimedOut = Boolean(segmentOutcome.timedOut || watchdogTimedOutReason);
        const segmentToolStepsDelta = segmentStepCollector.getSteps().filter((s) => s.kind === 'tool').length;
        lastSegmentToolCallsCount = Math.max(segmentOutcome.toolCallsCount ?? 0, segmentToolStepsDelta);
        // A real account failure must take precedence over a simultaneous worker cutoff.
        const hasCustomFatalOrErrorRules = Boolean(
          (localRuntime?.errorRules && localRuntime.errorRules.length > 0) ||
            env.LEAF_PROVIDER_ERROR_RULES_JSON?.trim() ||
            env.LEAF_DELEGATE_FATAL_PATTERNS?.trim(),
        );
        const segNonFatalManagedKind = Boolean(
          !segmentOutcome.accountFatal &&
            segmentOutcome.structuredFailure?.kind &&
            segmentOutcome.structuredFailure.kind !== 'account_fatal' &&
            segmentOutcome.structuredFailure.kind !== 'unknown' &&
            segmentOutcome.structuredFailure.kind !== 'runtime_exited',
        );
        const segAccountFatal =
          (isHandshake && segmentOutcome.toolCallDuringHandshake) ||
          (segNonFatalManagedKind && !hasCustomFatalOrErrorRules)
            ? null
            : reconcileKernelAccountFatal({
                existing: segmentOutcome.accountFatal,
                exitCode: segmentOutcome.exitCode,
                timedOut: segTimedOut,
                text: segmentOutcome.diagText,
                stderr: segmentOutcome.stderr,
                ...(!segNonFatalManagedKind && segmentOutcome.structuredFailure?.httpStatus !== undefined
                  ? { httpStatus: segmentOutcome.structuredFailure.httpStatus }
                  : {}),
                ...(segmentOutcome.structuredFailure?.code ? { errorCode: segmentOutcome.structuredFailure.code } : {}),
                ...(localRuntime?.errorRules && localRuntime.errorRules.length > 0 ? { rules: localRuntime.errorRules } : {}),
                env,
              });
        if (segAccountFatal && !segmentOutcome.accountFatal) {
          segmentOutcome = {
            ...segmentOutcome,
            accountFatal: segAccountFatal,
          };
        }
        const postEndCutoffTriggered = Boolean(attemptContextGuard?.wasPostEndCutoffTriggered());
        const segEndedByCtxPost = Boolean(segmentOutcome.endedByCtxPost || isEndedByCtxPostNow());
        const externalInterruptReason =
          (stepInterrupt.wasTriggered() ? stepInterrupt.getReason() : undefined) ??
          getInterrupted().reason ??
          (typeof turnAbort.signal.reason === 'string' && turnAbort.signal.reason.trim()
            ? turnAbort.signal.reason.trim()
            : undefined);
        const isLatePreemptDuringPostEndTeardown = Boolean(
          postEndCutoffTriggered &&
            segEndedByCtxPost &&
            !segTimedOut &&
            !segAccountFatal &&
            externalAborted &&
            !isHardStopFatalReason(externalInterruptReason) &&
            isIntentionalPreemptionInterruptReason(externalInterruptReason),
        );
        const effectiveExternalAborted = externalAborted && !isLatePreemptDuringPostEndTeardown;
        const dispatch = trace.requests.at(-1);
        if (dispatch && segmentOutcome.primaryText && !dispatch.response) dispatch.response = segmentOutcome.primaryText;
        prepared.settleNativeCompaction?.(segmentOutcome);
        const compactFenced = params.controlledPi && attemptAbort.signal.reason === 'context_compacted_conflict';
        const cleanCutoff = (attemptContextGuard?.wasContextInterrupted() || compactFenced) && !effectiveExternalAborted &&
          !segTimedOut && !segmentOutcome.accountFatal && (segEndedByCtxPost || isCompactedInTurnNow());
        if (cleanCutoff && (segmentOutcome.aborted || segmentOutcome.exitCode !== 0)) {
          segmentOutcome = {
            ...segmentOutcome,
            ...(postEndCutoffTriggered || !segmentOutcome.primaryText.trim() ? { diagText: '', stderr: '' } : {}),
            structuredFailure: undefined,
            aborted: false,
            exitCode: 0,
          };
        }
        // A root continues in this lease. Only a compact with its own kernel
        // receipt may rebase the attempt. A foreign compact goes to conflict
        // settlement, and workers retain their bounded auto-continue path.
        if (params.controlledPi && actor.kind === 'root' && !segEndedByCtxPost && !externalAborted &&
            !segTimedOut && !segAccountFatal && isCompactedInTurnNow()) {
          const next = runHydrateSnapshot(() => {
            const snapshot = store.readActorContextSnapshot(actor.id);
            if (!verifyAllCompactsSincePreBoundaryAreSelf({
              store, actorId: actor.id, preBoundaryCompactId: compactBoundary,
              preContextGeneration: preTurnSnapshot?.contextGeneration,
              targetCompactId: snapshot.compactBoundaryId, observedGeneration: snapshot.contextGeneration,
              turnId, leaseEpoch: params.leaseEpoch,
            })) return;
            return { snapshot, entries: store.view.entries(actor.id, true) };
          });
          if (next) {
            preTurnSnapshot = next.snapshot;
            actorSyncSeq = preTurnSnapshot.actorVersion;
            nextViewPos = preTurnSnapshot.viewWatermarkPos + 1;
            const kept = new Set(next.entries.map(entry => entry.entryId));
            // --keep may have materialized this very turn's inbox in the
            // handoff. Neither submit it again nor append a duplicate row.
            activeViewIds = kept;
            inboxItems = peekedInbox.filter(item => !kept.has(`inbox:${actor.id}:${item.seq}`));
            if (!hasEmbeds) userMessageBlock = runHydrateSnapshot(() => renderInbox());
            compactBoundary = preTurnSnapshot.compactBoundaryId;
            compactSeq = countActorCompacts(store, actor.id);
            priorDelegateSid = resumeSessionId = preTurnResumeSessionId = null;
            priorDelegateContextTokens = 0;
            preTurnSessionCumulative = null;
            forceFreshSession = true;
            clearEmittedCompactHints(compactHintScopeKey);
            clearLiveActorContextTelemetry({ actorId: actor.id, dbPath: telemetryDbPath, turnId, env });
            prepared = prepareAttemptPrompt(localRuntime, suggestCompactHint, false);
            getAttemptInjectedWorldState = prepared.getInjectedWorldState;
            continue;
          }
        }
        cleanPostEndCutoffSettled = Boolean(cleanCutoff && postEndCutoffTriggered && segEndedByCtxPost);
        execOutcome = segEndedByCtxPost && !segmentOutcome.endedByCtxPost
          ? { ...segmentOutcome, endedByCtxPost: true }
          : segmentOutcome;
        break;
      }
      watchdog.dispose();
      stepInterrupt.dispose();

      // Immediate slot auth-quarantine & same-turn failover (strictly distinct from account_fatal 403)
      const attemptTimedOut = Boolean(execOutcome.timedOut || watchdogTimedOutReason);
      const attemptAborted = Boolean(
        !cleanPostEndCutoffSettled &&
          (execOutcome.aborted ||
            getInterrupted().interrupted ||
            stepInterrupt.wasTriggered() ||
            (turnAbort.signal.aborted && !attemptTimedOut)),
      );
      const effectiveToolCallsCount = Math.max(
        execOutcome.toolCallsCount ?? 0,
        stepCollector.getSteps().filter((s) => s.kind === 'tool').length,
      );
      const attemptHasCustomFatalOrErrorRules = Boolean(
        (localRuntime?.errorRules && localRuntime.errorRules.length > 0) ||
          env.LEAF_PROVIDER_ERROR_RULES_JSON?.trim() ||
          env.LEAF_DELEGATE_FATAL_PATTERNS?.trim(),
      );
      const attemptNonFatalManagedKind = Boolean(
        !execOutcome.accountFatal &&
          execOutcome.structuredFailure?.kind &&
          execOutcome.structuredFailure.kind !== 'account_fatal' &&
          execOutcome.structuredFailure.kind !== 'unknown' &&
          execOutcome.structuredFailure.kind !== 'runtime_exited',
      );
      const attemptFatal =
        (isHandshake && execOutcome.toolCallDuringHandshake) ||
        (attemptNonFatalManagedKind && !attemptHasCustomFatalOrErrorRules)
          ? null
          : reconcileKernelAccountFatal({
              existing: execOutcome.accountFatal,
              exitCode: execOutcome.exitCode,
              timedOut: attemptTimedOut,
              text: execOutcome.diagText,
              stderr: execOutcome.stderr,
              ...(!attemptNonFatalManagedKind && execOutcome.structuredFailure?.httpStatus !== undefined
                ? { httpStatus: execOutcome.structuredFailure.httpStatus }
                : {}),
              ...(execOutcome.structuredFailure?.code ? { errorCode: execOutcome.structuredFailure.code } : {}),
              ...(localRuntime?.errorRules && localRuntime.errorRules.length > 0 ? { rules: localRuntime.errorRules } : {}),
              env,
            });
      const attemptRateLimitText =
        execOutcome.diagText && execOutcome.diagText !== execOutcome.primaryText
          ? [execOutcome.primaryText, execOutcome.diagText].filter(Boolean).join('\n')
          : (execOutcome.primaryText || execOutcome.diagText);
      const attemptRateLimited =
        !attemptFatal &&
        !attemptTimedOut &&
        !attemptAborted &&
        execOutcome.exitCode !== 0 &&
        isQuotaOrRateLimitFailure(attemptRateLimitText, execOutcome.stderr, {
          rules: localRuntime?.errorRules,
          env,
          httpStatus: execOutcome.structuredFailure?.httpStatus,
          errorCode: execOutcome.structuredFailure?.code,
          failureKind: execOutcome.structuredFailure?.kind,
        });
      const authDetectionToolCallsCount = lastSegmentToolCallsCount ?? effectiveToolCallsCount;
      const slotAuth =
        !attemptFatal &&
        !attemptTimedOut &&
        !attemptAborted &&
        !attemptRateLimited &&
        !(isHandshake && execOutcome.toolCallDuringHandshake) &&
        authDetectionToolCallsCount === 0 &&
        !execOutcome.endedByCtxPost
          ? detectSlotAuthExpiredFailure({
              exitCode: execOutcome.exitCode,
              timedOut: attemptTimedOut,
              aborted: attemptAborted,
              diagText: execOutcome.diagText,
              stderr: execOutcome.stderr,
              httpStatus: execOutcome.structuredFailure?.httpStatus,
              errorCode: execOutcome.structuredFailure?.code,
              failureKind: execOutcome.structuredFailure?.kind,
              toolCallsCount: authDetectionToolCallsCount,
              endedByCtxPost: execOutcome.endedByCtxPost,
              rules: localRuntime?.errorRules,
              env,
            })
          : null;
      const deterministicAttemptRejection =
        !attemptFatal &&
        !attemptTimedOut &&
        !attemptAborted &&
        !attemptRateLimited &&
        !execOutcome.endedByCtxPost &&
        execOutcome.exitCode !== 0
          ? detectDeterministicConfigRejection({
              structuredFailure: execOutcome.structuredFailure,
              diagText: execOutcome.diagText,
              stderr: execOutcome.stderr,
            })
          : null;
      // A known model family can be unsupported by one pooled account while
      // remaining valid on another. Only zero-progress deterministic model
      // failures are eligible for same-turn cross-slot failover.
      const modelUnavailableAttempt = Boolean(
        turnModelFamily &&
        !attemptFatal &&
        !attemptTimedOut &&
        !attemptAborted &&
        !attemptRateLimited &&
        !execOutcome.endedByCtxPost &&
        effectiveToolCallsCount === 0 &&
        execOutcome.sawSubstantiveTurnOutput !== true &&
        (execOutcome.structuredFailure?.kind === 'model_unavailable' ||
          deterministicAttemptRejection?.code === 'model_unavailable' ||
          deterministicAttemptRejection?.code === 'model_confirmation_failed'),
      );

      if (hostEnvErrorCode) {
        runtimeLease?.release();
        runtimeLease = null;
        break;
      }

      if (modelUnavailableAttempt && registry && runtimeLease) {
        const failedId = runtimeLease.runtime.id;
        const failoverNowMs = registry.nowMs();
        const modelFailureReason =
          execOutcome.structuredFailure?.message ||
          deterministicAttemptRejection?.detail ||
          execOutcome.diagText ||
          execOutcome.stderr ||
          'model_unavailable';
        const modelFailureCode =
          execOutcome.structuredFailure?.code ||
          deterministicAttemptRejection?.code ||
          'model_unavailable';
        modelFailedRuntimeIds.add(failedId);
        settleModelUnavailableLease({
          runtimeLease,
          reason: modelFailureReason,
          ...(effectiveModelForFamily ?? cliModel ?? resolvedModelRaw
            ? { model: effectiveModelForFamily ?? cliModel ?? resolvedModelRaw }
            : {}),
          errorCode: modelFailureCode,
          ...(turnModelFamily ? { modelFamily: turnModelFamily } : {}),
          nowMs: failoverNowMs,
        });
        runtimeLease = null;
        if (params.workerLifecycle) {
          await params.workerLifecycle.evictSession(actor.id, {
            turnId,
            leaseEpoch: params.leaseEpoch,
          }).catch(() => {});
        }

        const canFailoverInTurn =
          !turnAbort.signal.aborted &&
          !getInterrupted().interrupted &&
          !watchdogTimedOutReason &&
          effectiveToolCallsCount === 0 &&
          !execOutcome.endedByCtxPost &&
          modelFailedRuntimeIds.size < maxModelFailoverHops;
        if (canFailoverInTurn) {
          const failoverBudgetBlock = checkBudget();
          if (failoverBudgetBlock) {
            return await abortForMidTurnWorkspaceBudget(failoverBudgetBlock, execOutcome);
          }
          const wlRec = params.workerLifecycle?.get(actor.id) ?? null;
          const nextAcq = await registry.acquireAsync({
            agentType: rawCli,
            actorId: actor.id,
            actorKind: actor.kind,
            ...(turnModelFamily ? { modelFamily: turnModelFamily } : {}),
            ...(effectiveModelForFamily ? { model: effectiveModelForFamily } : {}),
            priorRuntimeId: failedId,
            priorSessionId: null,
            priorLastTurnAtMs,
            priorCompacted: true,
            hostInFlight: registry.getTotalInFlight(),
            ...(wlRec ? { activeBackgroundTasks: wlRec.activeBackgroundTasks, workerLifecycleState: wlRec.state } : {}),
            nowMs: failoverNowMs,
          });
          if (nextAcq.ok && !modelFailedRuntimeIds.has(nextAcq.lease.runtime.id)) {
            if (
              execOutcome.usage &&
              ((execOutcome.usage.costCents ?? 0) > 0 ||
                execOutcome.usage.inputTokens > 0 ||
                execOutcome.usage.outputTokens > 0 ||
                (execOutcome.usage.cacheReadTokens ?? 0) > 0 ||
                (execOutcome.usage.cacheWriteTokens ?? 0) > 0)
            ) {
              discardedAttemptUsages.push({
                attemptIndex: discardedAttemptUsages.length + 1,
                usage: { ...execOutcome.usage },
                usageOwnerSessionId: execOutcome.usageOwnerSessionId ?? execOutcome.capturedSessionId ?? null,
              });
            }
            runtimeLease = nextAcq.lease;
            suggestCompactHint = runtimeLease.suggestCompactHint;
            localRuntime = toLocalRuntimeConfig(runtimeLease.runtime);
            forceSwitchedForFailover = true;
            clearLiveActorContextTelemetry({ actorId: actor.id, dbPath: params.dbPath ?? store.dbPath, turnId, env });
            timingTracker.resetAttempt();
            continue;
          }
          if (nextAcq.ok) nextAcq.lease.release();
          if (
            !nextAcq.ok &&
            (nextAcq.reason === 'all_model_unavailable' ||
              nextAcq.reason === 'all_cooldown' ||
              nextAcq.reason === 'all_at_capacity')
          ) {
            failoverUnavailableReason = nextAcq.reason;
            failoverRetryAfterMs = nextAcq.reason === 'all_cooldown' ? nextAcq.retryAfterMs : undefined;
          }
        } else if (
          !turnAbort.signal.aborted &&
          !getInterrupted().interrupted &&
          !watchdogTimedOutReason &&
          modelFailedRuntimeIds.size >= enabledModelFailoverSlots
        ) {
          // Every enabled slot has rejected this known family. Avoid a second
          // acquire probe here because the failed turn is already settled and
          // no capacity or session state should be changed by classification.
          failoverUnavailableReason = 'all_model_unavailable';
        }
        break;
      }

      // A pooled slot is quarantined individually below. A standalone CLI has one login across worktrees.
      if (!runtimeLease && (attemptFatal || (slotAuth && slotAuth.authConfidence !== 'ambiguous'))) {
        const cliId = normalizeCliCatalogId(rawCli);
        if (cliId) invalidateCliProbeDiskCache({ cliId, env });
      }
      if (slotAuth && registry && runtimeLease) {
        const failedId = runtimeLease.runtime.id;
        const failoverNowMs = registry.nowMs();
        const postPreflight = evaluateSeedPreflight(localRuntime, !isMockExecutor);
        if (postPreflight && !postPreflight.ok) {
          logSeedPreflightFailure(postPreflight, 'post_failure');
          hostEnvErrorCode = postPreflight.code ?? 'seed_credential_unreadable';
          runtimeLease.release();
          runtimeLease = null;
          break;
        }

        // Before quarantining a slot on 401, check if another concurrent worker
        // refreshed & wrote back newer credentials into `seedHomeDir` during this turn. If so,
        // evict the stale warm session handle and retry ONCE on the same slot with fresh credentials.
        if (
          localRuntime?.seedHomeDir &&
          preAttemptSeedCredHash &&
          !retriedAfterCredRefreshRuntimeIds.has(failedId) &&
          !turnAbort.signal.aborted &&
          !getInterrupted().interrupted &&
          !watchdogTimedOutReason
        ) {
          const postAttemptSeedCredHash = computeSlotCredentialCombinedHash(localRuntime.seedHomeDir, {
            agentType: rawCli,
            credentialSyncPaths: localRuntime.credentialSyncPaths,
            env,
          });
          if (postAttemptSeedCredHash && postAttemptSeedCredHash !== preAttemptSeedCredHash) {
            const credRefreshBudgetBlock = checkBudget();
            if (credRefreshBudgetBlock) {
              return await abortForMidTurnWorkspaceBudget(credRefreshBudgetBlock, execOutcome);
            }
            retriedAfterCredRefreshRuntimeIds.add(failedId);
            if (params.workerLifecycle) {
              await params.workerLifecycle
                .evictSession(actor.id, {
                  preserveSessionId: true,
                  turnId,
                  leaseEpoch: params.leaseEpoch,
                })
                .catch(() => {});
            }
            timingTracker.resetAttempt();
            continue;
          }
        }

        // Anti-false-positive gate: ambiguous startup auth timeout (e.g. `"authentication failed or timed out"`
        // without HTTP 401 or explicit revocation) enters short probation cooldown + failover instead of
        // immediately quarantining the slot for 4 hours or spamming user alerts.
        if (slotAuth.authConfidence === 'ambiguous') {
          const probationRes = registry.recordAuthProbation(failedId, {
            reason: slotAuth.reason,
            errorCode: slotAuth.errorCode,
            nowMs: failoverNowMs,
            actorId: actor.id,
            ...(turnModelFamily ? { modelFamily: turnModelFamily } : {}),
            probeContext: {
              releasingLease: true,
              actorId: actor.id,
              actorKind: actor.kind,
              ...(params.workerLifecycle?.get(actor.id)
                ? {
                    activeBackgroundTasks: params.workerLifecycle.get(actor.id)!.activeBackgroundTasks,
                    workerLifecycleState: params.workerLifecycle.get(actor.id)!.state,
                  }
                : {}),
            },
          });
          if (!probationRes.promotedToAuthRequired) {
            try {
              console.warn(
                JSON.stringify({
                  event: 'runner.runtime.auth_probation',
                  runtimeId: failedId,
                  rawCli,
                  engine,
                  actorId: actor.id,
                  strikes: probationRes.strikes,
                  probationMs: probationRes.probationMs,
                  remainingHealthy: probationRes.remainingHealthy,
                  errorCode: slotAuth.errorCode ?? 'AUTH_TIMEOUT_AMBIGUOUS',
                  reason: slotAuth.reason.replace(/\s+/g, ' ').trim().slice(0, 320),
                }),
              );
            } catch {
              // Best-effort structured diagnostic logging
            }
            authFailedRuntimeIds.add(failedId);
            runtimeLease.release();
            runtimeLease = null;
            if (params.workerLifecycle) {
              await params.workerLifecycle.evictSession(actor.id, {
                turnId,
                leaseEpoch: params.leaseEpoch,
              }).catch(() => {});
            }
            const canFailoverProbation =
              !turnAbort.signal.aborted &&
              !getInterrupted().interrupted &&
              !watchdogTimedOutReason &&
              effectiveToolCallsCount === 0 &&
              !execOutcome.endedByCtxPost &&
              authFailedRuntimeIds.size < maxAuthFailoverHops;
            if (canFailoverProbation) {
              const failoverBudgetBlock = checkBudget();
              if (failoverBudgetBlock) {
                return await abortForMidTurnWorkspaceBudget(failoverBudgetBlock, execOutcome);
              }
              const wlRec = params.workerLifecycle?.get(actor.id) ?? null;
              const nextAcq = await registry.acquireAsync({
                agentType: rawCli,
                actorId: actor.id,
                actorKind: actor.kind,
                ...(turnModelFamily ? { modelFamily: turnModelFamily } : {}),
                priorRuntimeId: failedId,
                priorSessionId: null,
                priorLastTurnAtMs,
                priorCompacted: true,
                hostInFlight: registry.getTotalInFlight(),
                ...(wlRec ? { activeBackgroundTasks: wlRec.activeBackgroundTasks, workerLifecycleState: wlRec.state } : {}),
                nowMs: failoverNowMs,
              });
              if (nextAcq.ok && !authFailedRuntimeIds.has(nextAcq.lease.runtime.id)) {
                if (
                  execOutcome.usage &&
                  ((execOutcome.usage.costCents ?? 0) > 0 ||
                    execOutcome.usage.inputTokens > 0 ||
                    execOutcome.usage.outputTokens > 0 ||
                    (execOutcome.usage.cacheReadTokens ?? 0) > 0 ||
                    (execOutcome.usage.cacheWriteTokens ?? 0) > 0)
                ) {
                  discardedAttemptUsages.push({
                    attemptIndex: discardedAttemptUsages.length + 1,
                    usage: { ...execOutcome.usage },
                    usageOwnerSessionId: execOutcome.usageOwnerSessionId ?? execOutcome.capturedSessionId ?? null,
                  });
                }
                runtimeLease = nextAcq.lease;
                suggestCompactHint = runtimeLease.suggestCompactHint;
                localRuntime = toLocalRuntimeConfig(runtimeLease.runtime);
                forceSwitchedForFailover = true;
                clearLiveActorContextTelemetry({ actorId: actor.id, dbPath: params.dbPath ?? store.dbPath, turnId, env });
                timingTracker.resetAttempt();
                continue;
              }
              if (nextAcq.ok) nextAcq.lease.release();
            }
            failoverAuthProbation = true;
            failoverRetryAfterMs = probationRes.retryAfterMs;
            break;
          }
        }

        authFailedRuntimeIds.add(failedId);
        // Atomic quarantine + capacity release via lease.settle() BEFORE `await evictSession()`.
        const { settlement: authRes, alert: authAlert, parentAlert: authParentAlert } = settleSlotAuthExpiredLease({
          runtimeLease,
          slotAuth,
          actor,
          engine,
          rawCli,
          isHandshake,
          nowMs: failoverNowMs,
        });
        runtimeLease = null;
        if (params.workerLifecycle) {
          await params.workerLifecycle.evictSession(actor.id, {
            turnId,
            leaseEpoch: params.leaseEpoch,
          }).catch(() => {});
          await params.workerLifecycle
            .hibernateIdleSlotSessions(failedId, {
              cliFamily: rawCli,
              excludeActorId: actor.id,
              nowMs: failoverNowMs,
            })
            .catch(() => {});
        }
        if (authAlert) {
          failoverAlerts.push(authAlert);
        }
        if (authParentAlert) {
          failoverAlerts.push(authParentAlert);
        }
        const canFailoverInTurn =
          !turnAbort.signal.aborted &&
          !getInterrupted().interrupted &&
          !watchdogTimedOutReason &&
          effectiveToolCallsCount === 0 &&
          !execOutcome.endedByCtxPost &&
          authFailedRuntimeIds.size < maxAuthFailoverHops;
        if (canFailoverInTurn) {
          const failoverBudgetBlock = checkBudget();
          if (failoverBudgetBlock) {
            return await abortForMidTurnWorkspaceBudget(failoverBudgetBlock, execOutcome);
          }
          const wlRec = params.workerLifecycle?.get(actor.id) ?? null;
          const nextAcq = await registry.acquireAsync({
            agentType: rawCli,
            actorId: actor.id,
            actorKind: actor.kind,
            ...(turnModelFamily ? { modelFamily: turnModelFamily } : {}),
            priorRuntimeId: failedId,
            priorSessionId: null,
            priorLastTurnAtMs,
            priorCompacted: true,
            hostInFlight: registry.getTotalInFlight(),
            ...(wlRec ? { activeBackgroundTasks: wlRec.activeBackgroundTasks, workerLifecycleState: wlRec.state } : {}),
            nowMs: failoverNowMs,
          });
          if (nextAcq.ok && !authFailedRuntimeIds.has(nextAcq.lease.runtime.id)) {
            if (
              execOutcome.usage &&
              ((execOutcome.usage.costCents ?? 0) > 0 ||
                execOutcome.usage.inputTokens > 0 ||
                execOutcome.usage.outputTokens > 0 ||
                (execOutcome.usage.cacheReadTokens ?? 0) > 0 ||
                (execOutcome.usage.cacheWriteTokens ?? 0) > 0)
            ) {
              discardedAttemptUsages.push({
                attemptIndex: discardedAttemptUsages.length + 1,
                usage: { ...execOutcome.usage },
                usageOwnerSessionId: execOutcome.usageOwnerSessionId ?? execOutcome.capturedSessionId ?? null,
              });
            }
            runtimeLease = nextAcq.lease;
            suggestCompactHint = runtimeLease.suggestCompactHint;
            localRuntime = toLocalRuntimeConfig(runtimeLease.runtime);
            forceSwitchedForFailover = true;
            timingTracker.resetAttempt();
            continue;
          }
          if (nextAcq.ok) nextAcq.lease.release();
          if (!nextAcq.ok && (nextAcq.reason === 'all_model_unavailable' || nextAcq.reason === 'all_cooldown' || nextAcq.reason === 'all_at_capacity')) {
            failoverUnavailableReason = nextAcq.reason;
            failoverRetryAfterMs =
              nextAcq.reason === 'all_cooldown'
                ? (nextAcq.retryAfterMs ?? authRes.retryAfterMs)
                : nextAcq.retryAfterMs;
          } else {
            failoverAuthClassified = slotAuth;
            failoverAuthHasHealthySlot = false;
            failoverRetryAfterMs =
              !nextAcq.ok && nextAcq.retryAfterMs !== undefined ? nextAcq.retryAfterMs : authRes.retryAfterMs;
          }
          break;
        }
        const canPropagateProbeUnavailable =
          !turnAbort.signal.aborted &&
          !getInterrupted().interrupted &&
          !watchdogTimedOutReason &&
          effectiveToolCallsCount === 0 &&
          !execOutcome.endedByCtxPost;
        if (
          canPropagateProbeUnavailable &&
          (authRes.unavailableReason === 'all_model_unavailable' ||
            authRes.unavailableReason === 'all_cooldown' ||
            authRes.unavailableReason === 'all_at_capacity')
        ) {
          failoverUnavailableReason = authRes.unavailableReason;
          failoverRetryAfterMs =
            authRes.unavailableReason === 'all_cooldown' ? authRes.retryAfterMs : undefined;
        } else {
          failoverAuthClassified = slotAuth;
          failoverAuthHasHealthySlot = Boolean(authRes.hasHealthyCoDuty || authRes.emergencyStandbyEligible);
          failoverRetryAfterMs = authRes.retryAfterMs;
        }
      }
      break;
    }
    params.live?.flush();
    if (!isHandshake) {
      const telemetryDbPath = params.dbPath ?? store.dbPath;
      const latestCompactNow = findLatestCompactId(store, actor.id);
      const compactedNow = latestCompactNow !== 'genesis' && latestCompactNow !== compactBoundary;
      if (compactedNow) {
        clearLiveActorContextTelemetry({ actorId: actor.id, dbPath: telemetryDbPath, turnId, env });
      } else {
        const finalObservedCtx =
          execOutcome.lastStepContextTokens > 0
            ? execOutcome.lastStepContextTokens
            : (execOutcome.usage?.contextTokens ?? 0);
        if (typeof finalObservedCtx === 'number' && Number.isFinite(finalObservedCtx) && finalObservedCtx > 0) {
          recordLiveActorContextTelemetry({
            actorId: actor.id,
            dbPath: telemetryDbPath,
            contextTokens: finalObservedCtx,
            ...(execOutcome.contextWindowTokens !== undefined
              ? { contextWindowTokens: execOutcome.contextWindowTokens }
              : {}),
            compactBoundary,
            turnId,
            ...(frozenDbEpoch ? { dbEpoch: frozenDbEpoch } : {}),
            env,
          });
        }
      }
    }

    let committedWatermarkForDelegate: string | null | undefined;
    const harnessSummary = await finalizeHarnessTurnExecution({
      params: { ...params, trace },
      isDelegate,
      isHandshake,
      env: cliBillingEnv,
      rawCli,
      engine,
      effectiveNativeRuntimeMode,
      resolvedModel: cliModel ?? resolvedModelRaw,
      ...(turnModelFamily ? { modelFamily: turnModelFamily } : {}),
      targetContinuationKey,
      turnIssueId,
      compactBoundary,
      compactSeq,
      priorNative,
      pendingInboxPersist,
      pendingDrainSeqs,
      nextViewPos,
      actorSyncSeq: Math.max(actorSyncSeq, params.controlledPi?.checkpointSeq ?? 0),
      ...(preTurnSnapshot ? { preTurnSnapshot } : {}),
      ...(frozenDbEpoch ? { dbEpoch: frozenDbEpoch } : {}),
      localRuntime,
      runtimeLease,
      delegateExec,
      reservationId,
      retryPolicy,
      priorRetry,
      currentAttempt,
      ...(params.kernelSeqPriorAttempts ? { seqPriorAttempts: params.kernelSeqPriorAttempts } : {}),
      runtimeChanged,
      resumeSessionId,
      ...(priorPreemptedUnaddressedSeqs && priorPreemptedUnaddressedSeqs.length > 0
        ? { priorPreemptedUnaddressedSeqs }
        : {}),
      ...(priorPreemptedHasOwnerInput ? { priorPreemptedHasOwnerInput: true } : {}),
      preTurnResumeSessionId,
      preTurnSessionCumulative,
      injectedWorldState: getAttemptInjectedWorldState?.() ?? null,
      turnStartedAt,
      preTurnSentMaxSeq,
      ...(cleanPostEndCutoffSettled ? { cleanPostEndCutoff: true } : {}),
      timingTracker,
      stepCollector,
      stepInterrupt: stepInterrupt!,
      watchdogTimedOutReason, timeoutSnapshot,
      execOutcome,
      ...(lastSegmentToolCallsCount !== undefined ? { lastSegmentToolCallsCount } : {}),
      ...(failoverAuthClassified ? { failoverAuthClassified } : {}),
      ...(failoverAuthProbation ? { failoverAuthProbation } : {}),
      ...(hostEnvErrorCode ? { hostEnvErrorCode } : {}),
      ...(failoverUnavailableReason ? { failoverUnavailableReason } : {}),
      ...(failoverRetryAfterMs !== undefined ? { failoverRetryAfterMs } : {}),
      ...(failoverAuthHasHealthySlot ? { failoverAuthHasHealthySlot } : {}),
      ...(failoverAlerts.length > 0 ? { failoverAlerts } : {}),
      promptTruncations,
      drainedInboxSeqs,
      spilledTraceIds,
      committedSeq,
      recordOutcome,
      makeResult,
      onCommitted: (nextBatchSeq) => {
        settledByCommit = true;
        committedSeq = nextBatchSeq;
        const committedWmRes = readPersistedSessionWatermark(store, actor.id, {
          maxLeaseEpochInclusive: params.leaseEpoch ?? null,
          requirePersistedDb: Boolean(params.workerLifecycle || (isDelegate && delegateExec)),
        });
        const committedWatermark = committedWmRes.status === 'unverifiable' ? null : committedWmRes.watermark;
        committedWatermarkForDelegate = committedWatermark;
        if (params.workerLifecycle) {
          params.workerLifecycle.recordCommittedSessionWatermark(actor.id, {
            turnId,
            leaseEpoch: params.leaseEpoch ?? null,
            watermark: committedWatermark,
          });
        }
      },
      onRetainReservationForUnconfirmedSpend: () => {
        retainReservationForUnconfirmedSpend = true;
      },
    });
    if (harnessSummary.status === 'interrupted' && harnessSummary.reason === 'context_compacted_conflict') {
      await evictOnCompactConflict({ allowSettledCurrentAttempt: true });
    } else if (
      settledByCommit &&
      isDelegate &&
      delegateExec &&
      typeof delegateExec.commitDelegateSessionWatermark === 'function' &&
      committedWatermarkForDelegate !== undefined &&
      lastRetainedDelegateMeta?.retentionKey &&
      lastRetainedDelegateMeta?.runId
    ) {
      await delegateExec
        .commitDelegateSessionWatermark({
          actorId: actor.id,
          retentionKey: lastRetainedDelegateMeta.retentionKey,
          runId: lastRetainedDelegateMeta.runId,
          watermark: committedWatermarkForDelegate,
        })
        .catch(() => {});
    }
    return harnessSummary;
  } catch (err) {
    // Wire unconfirmed Harness exceptions into the shared settlement tracker so
    // `runTurnLoop` `finally` releaseTurn NEVER degrades a failed/interrupted Harness turn to 'released'.
    if (params.failureSettlement && !settledByCommit && !params.failureSettlement.unconfirmed) {
      const isAborted = turnAbort.signal.aborted || getInterrupted().interrupted;
      params.failureSettlement.unconfirmed = true;
      params.failureSettlement.outcome = isAborted ? 'interrupted' : 'failed';
      params.failureSettlement.reason = (
        errorMessage(err)
      ).slice(0, 240);
    }
    throw err;
  } finally {
    runtimeLease?.release();
    watchdog?.dispose();
    stepInterrupt?.dispose();
    params.live?.flush();
    await releaseCli?.();
    if (!settledByCommit && !isHandshake) {
      markLiveActorContextTelemetrySettled({
        actorId: actor.id,
        dbPath: params.dbPath ?? store.dbPath,
        turnId,
        env,
      });
    }
    if (budgetReserved && !settledByCommit && !retainReservationForUnconfirmedSpend) {
      await client.releaseBudget(reservationId).catch(() => {});
    }
  }
}

export const runAgyCliTurn = (params: AgyCliTurnParams): Promise<AgyCliTurnSummary> => runHarnessTurn('native', params);
export const runDelegateTurn = (params: DelegateTurnParams): Promise<DelegateTurnSummary> => runHarnessTurn('delegate', params);
