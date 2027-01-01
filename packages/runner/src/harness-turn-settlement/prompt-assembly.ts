// Fresh/resumed prompt assembly, native-compaction refresh, and world-delta/pin-delta injection.

import crypto from 'node:crypto';
import { resolveRuntimeCompactAtTokens } from '../../../platform/src/index.ts';
import { pinBaseline, renderMemoryDelta } from '../api-memory.ts';
import { assembleCompactHandoff } from '../compact-handoff.ts';
import { resolveWorkerPromptMetadata } from '../harness-session-continuity.ts';
import type { TurnExecutionOutcome } from '../harness-turn-executors.ts';
import {
  buildAgyContinuityHistory,
  formatPreemptResumeNotice,
  formatRecoveryNotice,
  formatShiftRotationNotice,
  type ActorRuntimeMode,
  type PriorAgySessionInfo,
} from '../harness-turn-helpers.ts';
import type { LocalRuntimeConfig } from '../local-runtime-env.ts';
import { createEmbedExpansionState, type EmbedExpansionState } from '../pi-core/embed.ts';
import { consumeOneShotCompactHint } from '../pi-core/compact.ts';
import type { PinFingerprint } from '../pi-core/freeze.ts';
import { buildSystemPrompt, prepareApiSystemPrompt } from '../prompt-builder.ts';
import type { RuntimeRegistry } from '../runtime-registry.ts';
import type { ActorRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import type { PromptTruncationInfo } from '../turn-telemetry.ts';
import type { TurnTrace } from '../turn-trace.ts';
import { captureWorldRuntime } from '../world-capabilities.ts';
import { renderWorldFrame } from '../world-delta.ts';
import {
  buildWorldSnapshotWithDigest,
  formatCompactBackgroundControlNotice,
  type WorldBackgroundCommandsState,
} from '../world-snapshot.ts';
import {
  EMPTY_WORLD_BLOCK,
  EMPTY_WORLD_DIGEST,
  lastInjectedWorldByScope,
  readPriorInjectedWorldFromStore,
  recordInjectedWorld,
  type InjectedWorldState,
  type NativeCompactionState,
  type TurnInjectedWorldResult,
} from './prompt-state.ts';

export function buildHarnessTurnPrompts(opts: {
  controlledPi?: boolean;
  trace?: TurnTrace;
  isDelegate: boolean;
  actor: ActorRecord;
  resolvedModelRaw: string;
  effectiveNativeRuntimeMode: ActorRuntimeMode;
  targetContinuationKey: string;
  store: ReadOnlyLocalStore;
  env: NodeJS.ProcessEnv;
  compactBoundary: string;
  priorNative: PriorAgySessionInfo | null;
  priorDelegateRuntimeId: string | null;
  priorDelegateContinuationKey: string | null;
  priorHadSession: boolean;
  nativeRuntimeChanged: boolean;
  delegateRuntimeChanged: boolean;
  resumeSessionId: string | null;
  localRuntime: LocalRuntimeConfig | null;
  pendingInboxIds: ReadonlySet<string>;
  retryRecoveryBanner: string | null;
  preemptedUnaddressedSeqs?: readonly number[];
  contextWindowTokens?: number;
  userMessageBlock: string;
  renderFreshInbox?: (state: EmbedExpansionState) => string;
  suggestCompactHint: boolean;
  workerScope?: string;
  sandboxMode?: string | null;
  backgroundCommands?: WorldBackgroundCommandsState;
  runtimeRegistry?: RuntimeRegistry;
  nativeOpts: {
    compactAtTokens?: number;
    settingsPath?: string;
    policyFilePath?: string;
    dbPath?: string;
    skillsDirs?: readonly string[];
    coreConfigPath?: string;
  };
  onTruncation?: (info: PromptTruncationInfo) => void;
  /** Optional isolated local cache (defaults to process-local Map; used for multi-runner tests). */
  worldCache?: Map<string, InjectedWorldState>;
}): {
  prompt: string;
  buildFreshNativePrompt: (switchedRuntime: boolean) => string;
  settleNativeCompaction: (segment: TurnExecutionOutcome) => void;
  getInjectedWorldState: () => TurnInjectedWorldResult;
} {
  const {
    isDelegate, actor, resolvedModelRaw, effectiveNativeRuntimeMode, targetContinuationKey,
    store, env, compactBoundary, priorNative, priorDelegateRuntimeId, priorDelegateContinuationKey,
    priorHadSession, nativeRuntimeChanged, delegateRuntimeChanged, resumeSessionId, localRuntime,
    pendingInboxIds, retryRecoveryBanner, userMessageBlock, suggestCompactHint, nativeOpts,
  } = opts;

  const isCoordinator = actor.kind !== 'worker';
  const shiftRotationBlock =
    isCoordinator && suggestCompactHint && !isDelegate ? formatShiftRotationNotice() : null;
  const retryBlock = retryRecoveryBanner
    ? `${formatRecoveryNotice({ reason: 'turn_retry' })}\n${retryRecoveryBanner}`
    : null;
  const preemptResumeBlock =
    opts.preemptedUnaddressedSeqs && opts.preemptedUnaddressedSeqs.length > 0
      ? formatPreemptResumeNotice(opts.preemptedUnaddressedSeqs)
      : null;
  const workerMeta = resolveWorkerPromptMetadata(actor, store, {
    workerScope: opts.workerScope,
    sandboxMode: opts.sandboxMode,
  });
  const readWorld = () => buildWorldSnapshotWithDigest(store, actor, {
    env,
    runtime: actor.kind === 'root' ? captureWorldRuntime({
      ...nativeOpts, dbPath: nativeOpts.dbPath ?? store.dbPath, env, runtimeRegistry: opts.runtimeRegistry,
    }) : undefined,
    ...(opts.backgroundCommands ? { backgroundCommands: opts.backgroundCommands } : {}),
  });
  const worldSnap = readWorld();
  const worldBlock = worldSnap.block;
  const worldScopeKey = `${nativeOpts.dbPath ?? store.dbPath ?? ''}::${actor.id}`;
  const worldDigest = worldSnap.digest;
  const worldCache = opts.worldCache ?? lastInjectedWorldByScope;
  let nativeCompaction: NativeCompactionState | undefined;
  let turnWorldState: TurnInjectedWorldResult = {
    boundary: compactBoundary,
    expectedSessionId: null,
    digest: worldDigest ?? EMPTY_WORLD_DIGEST,
    injected: Boolean(worldDigest),
    hadNonEmpty: Boolean(worldDigest),
  };

  let pins: PinFingerprint[] | undefined;
  const systemOptions = {
    actor, model: resolvedModelRaw || actor.model || '', store, env,
    runtimeMode: isDelegate ? 'delegate' : effectiveNativeRuntimeMode,
    workerScope: workerMeta.workerScope, sandboxMode: opts.sandboxMode,
    skillsDirs: nativeOpts.skillsDirs, coreConfigPath: nativeOpts.coreConfigPath,
  };
  const buildSystemBlock = (): string => {
    const sys = buildSystemPrompt({
      ...systemOptions,
      onTruncation: opts.onTruncation,
      onMemories: data => {
        if (opts.trace) opts.trace.memories = data;
        if (opts.controlledPi || actor.kind === 'worker') pins = pinBaseline(data);
      },
    });
    const block = ['<leaf-system-context>', sys, '</leaf-system-context>'].join('\n');
    if (opts.trace) opts.trace.systemPrompt = block;
    return block;
  };

  const settleNativeCompaction = (segment: TurnExecutionOutcome) => {
    if (segment.resumeSessionMismatched) return;
    const event = segment.nativeCompaction;
    if (event) {
      // Persist only a fingerprint. ID-less completions coalesce per attempt.
      const fingerprint = event.id ? crypto.hash('sha256', event.id) : undefined;
      if (!fingerprint || fingerprint !== nativeCompaction?.fingerprint) {
        worldCache.delete(worldScopeKey);
        nativeCompaction = { pending: true, fingerprint };
        return;
      }
    }
    // Only this segment can confirm the refresh. Earlier tools may have run before compaction.
    if (!nativeCompaction?.pending || segment.promptDispatched === false || segment.promptRejectCode) return;
    const succeeded = segment.exitCode === 0 && !segment.aborted && !segment.timedOut;
    const sawOutput = segment.sawSubstantiveTurnOutput ??
      (segment.sawStepUsage || segment.streamEventsCount > 0 || Boolean(segment.primaryText.trim()));
    if (succeeded || sawOutput) {
      nativeCompaction = nativeCompaction.fingerprint ? { ...nativeCompaction, pending: false } : undefined;
    }
  };

  // Resume the original CLI summary. Never replay the handoff or conversation history.
  const resumeAfterCompaction = (sessionId: string, input: string, snapshot?: typeof worldSnap): string => {
    if (!nativeCompaction?.pending) return input;
    const { block, digest } = snapshot ?? readWorld();
    worldCache.delete(worldScopeKey);
    turnWorldState = {
      boundary: compactBoundary, expectedSessionId: sessionId, injected: true, hadNonEmpty: Boolean(block),
      digest: digest ?? EMPTY_WORLD_DIGEST, frame: block ? renderWorldFrame(block).frame : undefined,
    };
    if (opts.trace) opts.trace.worldSnapshot = block ?? EMPTY_WORLD_BLOCK;
    return [buildSystemBlock(), block ?? EMPTY_WORLD_BLOCK, input].join('\n\n');
  };

  const buildFreshNativePrompt = (switchedRuntime: boolean): string => {
    nativeCompaction = undefined;
    const parts = [buildSystemBlock()];
    // A fresh or recovered session sees only the entries actually replayed.
    // Each attempt starts with a new budget, including after an in-turn compact.
    const embedState = createEmbedExpansionState();
    const compactHandoff = assembleCompactHandoff(store, actor.id, compactBoundary, {
      trace: opts.trace, embedState, fallbackHandoff: priorNative?.compactHandoff,
      env,
      actor,
    });
    if (opts.trace) {
      opts.trace.worldSnapshot = worldBlock;
      opts.trace.compactHandoff = compactHandoff ? `<compact-handoff>\n${compactHandoff}\n</compact-handoff>` : null;
    }
    if (compactHandoff) {
      const compactMsg =
        compactBoundary !== 'genesis' && typeof store.messages.get === 'function'
          ? store.messages.get(compactBoundary)
          : undefined;
      parts.push(
        '',
        formatRecoveryNotice({
          reason: 'compact_handoff',
          boundary: compactBoundary !== 'genesis' ? compactBoundary : undefined,
          tsMs: compactMsg?.createdAt,
        }),
        '<compact-handoff>',
        compactHandoff,
        '</compact-handoff>',
      );
    }
    const visible = new Map(embedState.visible);
    embedState.visible = visible;
    const continuityHistory = buildAgyContinuityHistory(store, actor.id, {
      visible,
      compactBoundary,
      excludeMessageIds: pendingInboxIds,
      ...(opts.preemptedUnaddressedSeqs && opts.preemptedUnaddressedSeqs.length > 0
        ? { priorityInboxSeqs: opts.preemptedUnaddressedSeqs }
        : {}),
      ...(opts.contextWindowTokens !== undefined
        ? { contextWindowTokens: opts.contextWindowTokens }
        : priorNative?.lastContextWindowTokens !== undefined
          ? { contextWindowTokens: priorNative.lastContextWindowTokens }
          : {}),
      onTruncation: opts.onTruncation,
    });
    if (continuityHistory || switchedRuntime || Boolean(resumeSessionId)) {
      const prevLabel = isDelegate
        ? (priorDelegateRuntimeId ?? priorDelegateContinuationKey ?? 'previous')
        : (priorNative?.runtimeId ?? priorNative?.continuationKey ?? 'previous');
      const nextLabel = localRuntime?.id ?? targetContinuationKey ?? 'new';
      const reasonLine = switchedRuntime
        ? isDelegate
          ? `Execution runtime switched (${prevLabel} -> ${nextLabel}); previous delegate CLI session could not be resumed in this fresh environment. Your latest compact handoff and recent post-compact conversation history have been restored below.`
          : `Execution runtime changed (${prevLabel} -> ${nextLabel}); native CLI session could not be resumed. Your latest compact handoff and recent post-compact conversation history have been restored below.`
        : 'Previous CLI session could not be resumed; your latest compact handoff and recent post-compact conversation history have been restored below.';
      parts.push(
        '',
        formatRecoveryNotice({ reason: 'runtime_switch' }),
        '<session-continuity-recovery>',
        reasonLine,
        ...(continuityHistory ? ['', continuityHistory] : []),
        '</session-continuity-recovery>',
      );
    }
    if (shiftRotationBlock) parts.push('', shiftRotationBlock);
    if (retryBlock) parts.push('', retryBlock);
    const frame = worldBlock ? renderWorldFrame(worldBlock).frame : undefined;
    if (worldBlock) parts.push('', worldBlock);
    const compactBgNotice =
      compactHandoff && !continuityHistory
        ? formatCompactBackgroundControlNotice(worldSnap)
        : null;
    if (compactBgNotice) parts.push('', compactBgNotice);
    if (preemptResumeBlock) parts.push('', preemptResumeBlock);
    parts.push('', opts.renderFreshInbox?.(embedState) ?? userMessageBlock);
    turnWorldState = {
      boundary: compactBoundary,
      frame,
      expectedSessionId: null,
      digest: worldDigest ?? EMPTY_WORLD_DIGEST,
      injected: Boolean(worldDigest),
      hadNonEmpty: Boolean(worldDigest),
    };
    recordInjectedWorld(
      worldCache,
      worldScopeKey,
      worldDigest ? { frame, boundary: compactBoundary, sessionId: null, digest: worldDigest } : null,
    );
    return parts.join('\n');
  };

  let prompt = userMessageBlock;
  if (!resumeSessionId) {
    const switchedRuntime = Boolean(
      priorHadSession && (isDelegate ? delegateRuntimeChanged : nativeRuntimeChanged),
    );
    prompt = buildFreshNativePrompt(switchedRuntime);
  } else {
    const resumeUserBlock = preemptResumeBlock
      ? `${preemptResumeBlock}\n\n${userMessageBlock}`
      : userMessageBlock;
    prompt = resumeUserBlock;
    if (opts.trace) {
      opts.trace.systemPrompt = opts.trace.compactHandoff = opts.trace.worldSnapshot = null;
    }
    // On resume turns, read authoritative prior `<world>` state from shared
    // `messages_meta` first so multi-runner switches never cause redundant re-injections, A->B->A
    // stale skips, or missed `<world />` clears. Fall back to process-local cache ONLY when the
    // store query succeeded with no persisted turns for this session yet.
    const storeLookup = readPriorInjectedWorldFromStore(
      store,
      actor.id,
      compactBoundary,
      resumeSessionId,
    );
    let prevWorld: InjectedWorldState | null = null;
    let prevUncertainHadNonEmpty = false;
    if (storeLookup.status === 'known') {
      prevWorld = storeLookup.entry;
    } else if (storeLookup.status === 'uncertain') {
      prevUncertainHadNonEmpty = storeLookup.hadNonEmpty;
    } else if (storeLookup.status === 'untracked' || storeLookup.status === 'unavailable') {
      // Fail-safe on resumed sessions when prior `<world>` state is unknown (rolling upgrade
      // untracked turn or unavailable/throwing store): emit `<world />` if current world is empty
      // rather than leaving stale prior `<world>` and stamping `EMPTY_WORLD_DIGEST` as confirmed.
      prevUncertainHadNonEmpty = true;
    } else if (storeLookup.status === 'none') {
      const cached = worldCache.get(worldScopeKey);
      if (
        cached &&
        cached.boundary === compactBoundary &&
        (cached.sessionId === resumeSessionId || cached.sessionId === null)
      ) {
        prevWorld = cached;
      }
    }
    const prevMatchesSession = Boolean(
      prevWorld &&
        prevWorld.boundary === compactBoundary &&
        (prevWorld.sessionId === resumeSessionId || prevWorld.sessionId === null),
    );
    const sameInjectedWorld = Boolean(
      worldDigest &&
        prevMatchesSession &&
        prevWorld!.digest === worldDigest &&
        !retryRecoveryBanner,
    );
    nativeCompaction = storeLookup.status === 'known' || storeLookup.status === 'uncertain'
      ? storeLookup.nativeCompaction : undefined;
    if (nativeCompaction?.pending) {
      prompt = resumeAfterCompaction(resumeSessionId, resumeUserBlock, worldSnap);
    } else if (worldBlock && worldDigest) {
      const prior = prevMatchesSession && !retryRecoveryBanner ? prevWorld?.frame : undefined;
      const { text, frame } = renderWorldFrame(
        worldBlock, prior, sameInjectedWorld, opts.controlledPi ? 'persisted' : 'cli', worldSnap.hiddenWorkerIds,
      );
      const injected = Boolean(text);
      if (opts.trace) opts.trace.worldSnapshot = text || null;
      if (injected) {
        prompt = `${text}\n\n${resumeUserBlock}`;
      }
      turnWorldState = {
        boundary: compactBoundary,
        expectedSessionId: resumeSessionId,
        digest: worldDigest,
        frame,
        injected,
        hadNonEmpty: true,
      };
      recordInjectedWorld(worldCache, worldScopeKey, {
        boundary: compactBoundary,
        sessionId: resumeSessionId,
        digest: worldDigest,
        frame,
      });
    } else if (
      (prevMatchesSession && prevWorld!.digest !== EMPTY_WORLD_DIGEST) ||
      prevUncertainHadNonEmpty
    ) {
      if (opts.trace) opts.trace.worldSnapshot = EMPTY_WORLD_BLOCK;
      prompt = `${EMPTY_WORLD_BLOCK}\n\n${resumeUserBlock}`;
      turnWorldState = {
        boundary: compactBoundary,
        expectedSessionId: resumeSessionId,
        digest: EMPTY_WORLD_DIGEST,
        injected: true,
        hadNonEmpty: true,
      };
      recordInjectedWorld(worldCache, worldScopeKey, {
        boundary: compactBoundary,
        sessionId: resumeSessionId,
        digest: EMPTY_WORLD_DIGEST,
      });
    } else {
      turnWorldState = {
        boundary: compactBoundary,
        expectedSessionId: resumeSessionId,
        digest: EMPTY_WORLD_DIGEST,
        injected: false,
        hadNonEmpty: false,
      };
      if (!prevMatchesSession) {
        recordInjectedWorld(worldCache, worldScopeKey, null);
      }
    }

    // Promotion never rewrites a native session head. Compare only the
    // worker-visible pins with its own last delivered baseline.
    if ((opts.controlledPi || worldSnap.isIssueLead) && !pins) {
      const memories = prepareApiSystemPrompt(systemOptions).memories();
      pins = pinBaseline(memories);
      const delta = renderMemoryDelta(prevMatchesSession ? prevWorld?.pins ?? [] : [], pins, memories);
      if (delta) prompt += '\n\n' + delta;
    } else if (!pins && actor.kind === 'worker' && prevMatchesSession) {
      pins = prevWorld?.pins;
    }

    // Note: for `isDelegate === true`, `priorNative` is null; inter-turn 65%/80%/90%
    // `compact_hint` and coordinator `shift_rotation` are applied by `augmentDelegateTurnPrompt()`
    // in `harness-turn-runner.ts` using `priorDelegateContextTokens`.
    if (!isDelegate) {
      const compactAtTokens = resolveRuntimeCompactAtTokens({
        explicit: nativeOpts.compactAtTokens,
        settingsPath: nativeOpts.settingsPath,
        policyFilePath: nativeOpts.policyFilePath,
        dbPath: nativeOpts.dbPath ?? store.dbPath,
        env,
      });
      const usedTokens = priorNative?.lastInputTokens ?? 0;
      const priorContextWindowTokens = priorNative?.lastContextWindowTokens;
      if (resumeSessionId) {
        const hint = consumeOneShotCompactHint({
          scopeKey: `${nativeOpts.dbPath ?? store.dbPath ?? ''}::${actor.id}`,
          compactBoundary,
          currentTokens: usedTokens,
          contextWindowTokens: priorContextWindowTokens,
          compactAtTokens,
          externalCli: true,
        });
        const hintText = hint.hintText;
        if (hintText) {
          prompt = `${hintText}\n\n${prompt}`;
        }
      }
      if (retryBlock) {
        prompt = `${retryBlock}\n\n${prompt}`;
      }
      if (shiftRotationBlock) {
        prompt = `${shiftRotationBlock}\n\n${prompt}`;
      }
    } else {
      if (retryBlock) {
        prompt = `${retryBlock}\n\n${prompt}`;
      }
    }
  }

  return {
    prompt,
    buildFreshNativePrompt,
    settleNativeCompaction,
    getInjectedWorldState: () => ({ ...turnWorldState, ...(pins ? { pins } : {}), ...(nativeCompaction ? { nativeCompaction } : {}) }),
  };
}
