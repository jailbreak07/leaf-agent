import type { TurnTrace } from './turn-trace.ts';
import { captureWorldRuntime } from './world-capabilities.ts';
// Cohesive prompt-assembly, model-prefix stripping, context-token calculation,
// and fatal/rate-limit health settlement helpers extracted from harness-turn-runner.ts.

import { parseWorldFrame, renderWorldFrame, type WorldFrame } from './world-delta.ts';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type {
  BoundaryMessageInput,
  BoundaryRequest,
  InboxPostInput,
} from '../../kernel/src/index.ts';
import type { BoundaryClient } from './boundary-client.ts';
import { assembleCompactHandoff } from './compact-handoff.ts';
import {
  buildAgyContinuityHistory,
  formatPreemptResumeNotice,
  formatRecoveryNotice,
  formatShiftRotationNotice,
  nonEmpty,
  normalizeAgyCliModel,
  type ActorRuntimeMode,
  type DelegateAccountFatalInfo,
  type DelegateExecutor,
  type DelegateUsage,
  type EngineHaltAlertEvent,
  type PriorAgySessionInfo,
} from './harness-turn-helpers.ts';
import { resolveWorkerPromptMetadata } from './harness-session-continuity.ts';
import type { StructuredTurnFailure } from './harness-native-registry.ts';
import type { TurnExecutionOutcome } from './harness-turn-executors.ts';
import { buildFatalHaltAlerts, type LocalRuntimeConfig } from './local-runtime-env.ts';
import {
  RELEASE_CANARY_ACTOR_ID,
  resolveRuntimeCompactAtTokens,
  stripCliModelPrefix,
} from '../../platform/src/index.ts';
import {
  consumeOneShotCompactHint,
} from './pi-core/compact.ts';
import { pinBaseline, renderMemoryDelta } from './api-memory.ts';
import { isPinBaseline, type PinFingerprint } from './pi-core/freeze.ts';
import { buildSystemPrompt, prepareApiSystemPrompt } from './prompt-builder.ts';
import { classifySlotFailure, type ClassifiedSlotFailure } from './provider-error-classifier.ts';
import { isBillingFailure } from '../../harness/src/contracts/failure.ts';
import { recordAllCooldownSpinAndMaybeBuildAlert } from './rate-limit-spin-guard.ts';
import { asObj } from './runner-primitives.ts';
import type {
  RuntimeLease,
  RuntimeLeaseSettlement,
  RuntimeProfile,
  RuntimeRegistry,
} from './runtime-registry.ts';
import type {
  ActorContextSnapshot,
  ActorRecord,
  InboxRecord,
  MessageMetaRecord,
  ReadOnlyLocalStore,
} from './store-ro.ts';
import {
  NON_RETRYABLE_ACTOR_STATUSES,
  type TurnRetryPolicy,
  type TurnRetryRecord,
} from './turn-retry-policy.ts';
import {
  commitBoundaryWithConflictRecovery,
  computeTurnRetryAndDrainDisposition,
  TERMINAL_ACTOR_STATUSES,
  type TurnRetryAndDrainDisposition,
} from './turn-settlement-core.ts';
import type { PromptTruncationInfo } from './turn-telemetry.ts';
import {
  buildWorldSnapshotWithDigest,
  formatCompactBackgroundControlNotice,
  type WorldBackgroundCommandsState,
} from './world-snapshot.ts';

export { resolveWorkerPromptMetadata };

/** Strips engine-routing prefixes (`codex/`, `claude/`, `agy/`, `oar-*`, or `<rawCli>/`) for CLI/delegate invocation. */
export function stripNativeEngineModelPrefix(
  rawModel: string | null | undefined,
  rawCli?: string | null,
): string | undefined {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'mock' || lower.startsWith('mock/')) return undefined;
  const stripped = stripCliModelPrefix(trimmed, rawCli);
  if (!stripped) return undefined;
  const lowerStripped = stripped.toLowerCase();
  if (lowerStripped === 'mock' || lowerStripped.startsWith('mock/')) return undefined;
  return normalizeAgyCliModel(stripped);
}

/**
 * Resolves authoritative per-turn contextTokens for persisted assistant messages:
 * - Prefers last step contextTokens when step usage was observed;
 * - Otherwise trusts explicit `usage.contextTokens` directly when non-zero;
 * - NEVER fabricates `contextTokens` from cumulative multi-step `inputTokens` or turn deltas.
 */
export function computeHarnessTurnContextTokens(opts: {
  sawStepUsage: boolean;
  lastStepContextTokens: number;
  usage?: DelegateUsage;
  usageTelemetry?: {
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    uncachedInputTokens?: number;
    inputTokensIncludesCache?: boolean;
  };
  isDelegate: boolean;
  resumeSessionId: string | null;
  priorCumulativeInputTokens?: number;
  deltaAlreadyApplied?: boolean;
}): number {
  const posInt = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(v))
      : 0;
  const stepCtx = posInt(opts.lastStepContextTokens);
  if (opts.sawStepUsage && stepCtx > 0) {
    return stepCtx;
  }
  const zeroDeltaNoStep =
    !opts.sawStepUsage &&
    opts.usage !== undefined &&
    posInt(opts.usage.inputTokens) === 0 &&
    posInt(opts.usage.cacheReadTokens) === 0 &&
    posInt(opts.usage.cacheWriteTokens) === 0;
  const usageCtx = posInt(opts.usage?.contextTokens);
  if (!zeroDeltaNoStep && usageCtx > 0) {
    return usageCtx;
  }
  return 0;
}

export interface InjectedWorldState {
  pins?: PinFingerprint[];
  frame?: WorldFrame;
  boundary: string;
  sessionId: string | null;
  digest: string;
}

/** A successful CLI compaction invalidates the system block as well as the world frame. */
interface NativeCompactionState {
  pending: boolean;
  fingerprint?: string;
}

export interface PersistedWorldSnapshotMeta {
  pins?: PinFingerprint[];
  frame?: WorldFrame;
  boundary: string;
  sessionId: string | null;
  digest: string | null;
  uncertain?: boolean;
  hadNonEmpty?: boolean;
  nativeCompaction?: NativeCompactionState;
}

export interface TurnInjectedWorldResult {
  pins?: PinFingerprint[];
  frame?: WorldFrame;
  boundary: string;
  /** Session ID assumed when skipping injection (`null` for fresh-session prompts). */
  expectedSessionId: string | null;
  digest: string;
  injected: boolean;
  hadNonEmpty: boolean;
  nativeCompaction?: NativeCompactionState;
}

const MAX_TRACKED_WORLD_SCOPES = 512;
const WORLD_SESSION_SCAN_LIMIT = 50;
const WORLD_SESSION_LOOKUP_KINDS = ['assistant', 'delegate', 'compact', 'error'] as const;
const EMPTY_WORLD_BLOCK = '<world />';

function hashWorldSnapshot(worldBlock: string): string {
  return crypto.createHash('sha256').update(worldBlock).digest('hex');
}

export const EMPTY_WORLD_DIGEST = hashWorldSnapshot(EMPTY_WORLD_BLOCK);

const lastInjectedWorldByScope = new Map<string, InjectedWorldState>();

export function createInjectedWorldCache(): Map<string, InjectedWorldState> {
  return new Map<string, InjectedWorldState>();
}

function recordInjectedWorld(
  cache: Map<string, InjectedWorldState>,
  scopeKey: string,
  entry: InjectedWorldState | null,
): void {
  if (!entry) {
    cache.delete(scopeKey);
    return;
  }
  if (cache.size >= MAX_TRACKED_WORLD_SCOPES && !cache.has(scopeKey)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(scopeKey, entry);
}

function parsePersistedWorldSnapshot(raw: unknown): PersistedWorldSnapshotMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const boundary = nonEmpty(obj.boundary);
  if (!boundary) return null;
  const sessionId = obj.sessionId === null ? null : nonEmpty(obj.sessionId);
  const digest = obj.digest === null ? null : nonEmpty(obj.digest);
  const uncertain = obj.uncertain === true;
  const hadNonEmpty = obj.hadNonEmpty === true;
  const native = asObj(obj.nativeCompaction);
  const fingerprint = typeof native?.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(native.fingerprint)
    ? native.fingerprint : undefined;
  if (!uncertain && !digest) return null;
  return {
    boundary,
    sessionId,
    digest,
    frame: parseWorldFrame(obj.frame),
    ...(isPinBaseline(obj.pins) ? { pins: obj.pins } : {}),
    ...(uncertain ? { uncertain: true } : {}),
    ...(hadNonEmpty ? { hadNonEmpty: true } : {}),
    ...(typeof native?.pending === 'boolean' ? { nativeCompaction: { pending: native.pending, fingerprint } } : {}),
  };
}

export type PriorWorldStoreLookup =
  | { status: 'known'; entry: InjectedWorldState; nativeCompaction?: NativeCompactionState }
  | { status: 'uncertain'; hadNonEmpty: boolean; nativeCompaction?: NativeCompactionState }
  | { status: 'untracked' }
  | { status: 'none' }
  | { status: 'unavailable' };

/**
 * Authoritative cross-runner lookup of the last injected `<world>` snapshot for
 * `(actorId, compactBoundary, resumeSessionId)` from persisted `messages_meta`.
 * Fails safely (`status: 'unavailable'`) if the read-only store is unavailable or throws.
 */
export function readPriorInjectedWorldFromStore(
  store: ReadOnlyLocalStore | null | undefined,
  actorId: string,
  compactBoundary: string,
  resumeSessionId: string,
): PriorWorldStoreLookup {
  let msgsDesc: MessageMetaRecord[];
  try {
    const messagesApi = store?.messages;
    if (!messagesApi) return { status: 'unavailable' };
    if (typeof messagesApi.listRecentByActor === 'function') {
      msgsDesc = messagesApi.listRecentByActor(actorId, {
        limit: WORLD_SESSION_SCAN_LIMIT,
        kinds: WORLD_SESSION_LOOKUP_KINDS,
      });
    } else if (typeof messagesApi.listByActor === 'function') {
      const all = messagesApi.listByActor(actorId);
      const filtered = all.filter((m) =>
        WORLD_SESSION_LOOKUP_KINDS.includes(m.kind as (typeof WORLD_SESSION_LOOKUP_KINDS)[number]),
      );
      const tail =
        filtered.length > WORLD_SESSION_SCAN_LIMIT
          ? filtered.slice(filtered.length - WORLD_SESSION_SCAN_LIMIT)
          : filtered;
      msgsDesc = [...tail].reverse();
    } else {
      return { status: 'unavailable' };
    }
  } catch {
    return { status: 'unavailable' };
  }

  for (const msg of msgsDesc) {
    if (!msg) continue;
    if (msg.kind === 'compact') {
      return { status: 'none' };
    }
    const meta = msg.meta;
    if (!meta) continue;
    if (
      meta.compactedInTurn === true ||
      meta.compactConflict === true ||
      meta.staleContextConflict === true
    ) {
      return { status: 'none' };
    }
    const msgSid =
      nonEmpty(meta.agySessionId) ??
      nonEmpty(meta.externalSessionId) ??
      nonEmpty(meta.conversationId);
    if (msgSid !== resumeSessionId) continue;

    const stampedBoundary = nonEmpty(meta.sessionCompactBoundary);
    if (stampedBoundary !== null && stampedBoundary !== compactBoundary) {
      return { status: 'none' };
    }

    const ws = parsePersistedWorldSnapshot(meta.worldSnapshot);
    if (
      ws &&
      ws.boundary === compactBoundary &&
      (ws.sessionId === resumeSessionId || ws.sessionId === null)
    ) {
      const native = ws.nativeCompaction ? { nativeCompaction: ws.nativeCompaction } : {};
      if (ws.uncertain === true || !ws.digest || ws.nativeCompaction?.pending) {
        return { status: 'uncertain', hadNonEmpty: Boolean(ws.hadNonEmpty), ...native };
      }
      return {
        status: 'known',
        ...native,
        entry: {
          boundary: ws.boundary,
          sessionId: ws.sessionId ?? resumeSessionId,
          digest: ws.digest,
          frame: ws.frame,
          ...(ws.pins ? { pins: ws.pins } : {}),
        },
      };
    }
    // A newer persisted turn landed on this exact session without `worldSnapshot`
    // (e.g. from an older runner during rolling deploy). Never trust a local cache.
    return { status: 'untracked' };
  }

  return { status: 'none' };
}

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
        if (opts.controlledPi) pins = pinBaseline(data);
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
    const compactHandoff = assembleCompactHandoff(store, actor.id, compactBoundary, {
      trace: opts.trace, fallbackHandoff: priorNative?.compactHandoff,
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
    const continuityHistory = buildAgyContinuityHistory(store, actor.id, {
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
    parts.push('', userMessageBlock);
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
      const { text, frame } = renderWorldFrame(worldBlock, prior, sameInjectedWorld);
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

    // The RPC session owns its history. Use the same scoped, budgeted pins
    // as the fresh head, and persist only the fingerprints with this session.
    if (opts.controlledPi && !pins) {
      const memories = prepareApiSystemPrompt(systemOptions).memories();
      pins = pinBaseline(memories);
      const delta = renderMemoryDelta(prevMatchesSession ? prevWorld?.pins ?? [] : [], pins, memories);
      if (delta) prompt += '\n\n' + delta;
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

export const SINGLE_RUNTIME_AUTH_RETRY_AFTER_MS = 60_000;

/** Canonical single projection from RuntimeProfile -> LocalRuntimeConfig (no hand-copied duplicates). */
export function toLocalRuntimeConfig(rt: RuntimeProfile): LocalRuntimeConfig {
  return {
    id: rt.id,
    seedHomeDir: rt.seedHomeDir,
    ...(rt.upstreamProxyUrl ? { upstreamProxyUrl: rt.upstreamProxyUrl } : {}),
    ...(rt.credentialSyncPaths?.length ? { credentialSyncPaths: rt.credentialSyncPaths } : {}),
    ...(rt.errorRules?.length ? { errorRules: rt.errorRules } : {}),
  };
}

export type RuntimeAuthImpactTier = 'A' | 'B' | 'C';

export function buildReauthCommandHint(opts: {
  rawCli: string;
  seedHomeDir?: string | null;
}): string {
  const canonical = opts.rawCli
    .trim()
    .toLowerCase()
    .replace(/^(?:delegate|pool):/i, '')
    .replace(/-cli$/i, '');
  const seed = opts.seedHomeDir?.trim();
  switch (canonical) {
    case 'codex':
      return seed
        ? `env HOME=${seed} CODEX_HOME=${path.join(seed, '.codex')} codex login --device-auth`
        : 'codex login --device-auth';
    case 'claude':
      return seed
        ? `env HOME=${seed} CLAUDE_CONFIG_DIR=${path.join(seed, '.claude')} claude auth login`
        : 'claude auth login';
    case 'agy':
      return seed ? `env HOME=${seed} agy` : 'agy';
    case 'devin':
      return seed ? `env HOME=${seed} devin auth login` : 'devin auth login';
    case 'kimi':
      return seed ? `env HOME=${seed} KIMI_CODE_HOME=${path.join(seed, '.kimi-code')} kimi login` : 'kimi login';
    case 'pi':
      return seed ? `env HOME=${seed} PI_CODING_AGENT_DIR=${path.join(seed, '.pi', 'agent')} pi auth login` : 'pi auth login';
    case 'gemini':
      return seed ? `env HOME=${seed} gemini` : 'gemini';
    default:
      return `${opts.rawCli.trim() || 'cli'} login`;
  }
}

export function resolveRuntimeAuthImpactTier(opts: {
  actor: Pick<ActorRecord, 'id' | 'parentId'> & { kind?: ActorRecord['kind'] };
  engine: string;
  remainingHealthy: number;
  poolExhausted?: boolean;
  isRootControlOutage?: boolean;
}): RuntimeAuthImpactTier {
  const isZeroHealthy = opts.poolExhausted === true || opts.remainingHealthy === 0;
  if (!isZeroHealthy) return 'C';
  if (opts.isRootControlOutage === true) return 'A';
  if (opts.isRootControlOutage === false) return 'B';
  const isRootActor =
    opts.actor.kind !== undefined
      ? opts.actor.kind === 'root'
      : opts.actor.parentId === null && !opts.engine.trim().toLowerCase().startsWith('delegate:');
  return isRootActor ? 'A' : 'B';
}

export function buildRuntimeAuthRequiredAlert(opts: {
  actor: Pick<ActorRecord, 'id' | 'parentId'> & { kind?: ActorRecord['kind'] };
  engine: string;
  rawCli: string;
  runtimeId: string;
  reason: string;
  errorCode: string;
  remainingHealthy: number;
  quarantinedUntil: number;
  poolExhausted?: boolean;
  hostname?: string;
  seedHomeDir?: string;
  impactTier?: RuntimeAuthImpactTier;
  isRootControlOutage?: boolean;
  nowMs?: number;
}): InboxPostInput {
  const nowMs = opts.nowMs ?? Date.now();
  const cleanReason = opts.reason.replace(/\s+/g, ' ').trim().slice(0, 320);
  const isPoolExhausted = opts.poolExhausted === true;
  const isZeroHealthy = isPoolExhausted || opts.remainingHealthy === 0;
  const impactTier =
    opts.impactTier ??
    resolveRuntimeAuthImpactTier({
      actor: opts.actor,
      engine: opts.engine,
      remainingHealthy: opts.remainingHealthy,
      poolExhausted: isPoolExhausted,
      isRootControlOutage: opts.isRootControlOutage,
    });
  const hostLabel = opts.hostname?.trim() || os.hostname();
  const reauthCommand = buildReauthCommandHint({
    rawCli: opts.rawCli,
    seedHomeDir: opts.seedHomeDir,
  });

  const dedupKey = isPoolExhausted
    ? `runtime_auth_exhausted:${opts.rawCli}`
    : `runtime_auth_required:${opts.runtimeId}`;
  const basePayload = {
    event: 'runner.runtime.auth_required',
    impactTier,
    engine: opts.engine,
    runtimeId: opts.runtimeId,
    hostname: hostLabel,
    reauthCommand,
    remainingHealthy: opts.remainingHealthy,
    actorId: opts.actor.id,
    reason: cleanReason,
    errorCode: opts.errorCode,
    quarantinedAt: nowMs,
    quarantinedUntil: opts.quarantinedUntil,
  };

  if (impactTier === 'B') {
    const text = `仅 ${opts.rawCli} 子模型池暂不可用，主控与其他模型正常运行（主机：${hostLabel}，槽位：${opts.runtimeId}）。请执行以下命令恢复登录：${reauthCommand}；登录完成后将自动恢复。`;
    return {
      targetActorId: 'user',
      senderId: 'system',
      kind: 'system_alert',
      readUrgency: 'soon',
      dedupKey,
      payload: {
        priority: 'normal',
        severity: 'warning',
        source: 'runner',
        title: `仅 ${opts.rawCli} 子模型池暂不可用`,
        detail: text,
        ...basePayload,
        poolExhausted: true,
        text,
      },
    };
  }

  if (impactTier === 'A') {
    const text = `主控使用的 ${opts.rawCli} 当前所有可用账号的登录认证都已失效，主对话和相关任务会暂时停住（主机：${hostLabel}，槽位：${opts.runtimeId}）。请先执行以下命令重新登录：${reauthCommand}；也可在设置中切换引擎。`;
    return {
      targetActorId: 'user',
      senderId: 'system',
      kind: 'alert',
      readUrgency: 'now',
      dedupKey,
      payload: {
        priority: 'high',
        severity: 'critical',
        ...basePayload,
        poolExhausted: true,
        text,
      },
    };
  }

  const text = `${opts.rawCli} 槽位 ${opts.runtimeId}（主机：${hostLabel}）的登录认证已失效，系统已自动将其临时停用，目前还有 ${opts.remainingHealthy} 个可用账号继续接管，暂不影响使用；方便时可执行 ${reauthCommand} 重新登录。`;
  return {
    targetActorId: 'user',
    senderId: 'system',
    kind: 'alert',
    readUrgency: isZeroHealthy ? 'now' : 'soon',
    dedupKey,
    payload: {
      priority: 'normal',
      severity: 'warn',
      ...basePayload,
      text,
    },
  };
}

/**
 * Single atomic auth-expired settlement path for a RuntimeLease:
 * atomically quarantines + releases the slot via `lease.settle({ kind: 'auth_required', ... })`
 * and applies A/B/C impact-tiered alert routing:
 * - Tier C (`remainingHealthy > 0`): suppresses noisy `user` panic alerts, emitting a structured log instead.
 * - Tier B (non-root sub-pool exhausted): emits a non-panic `system_alert` with hostname, slot ID, and
 *   actionable one-step reauth guidance, plus an internal `parentAlert` so Master can route around it.
 * - Tier A (root/master pool exhausted): emits a high-priority `alert` to `user` with hostname, slot ID,
 *   and actionable reauth guidance.
 */
export function settleSlotAuthExpiredLease(opts: {
  runtimeLease: RuntimeLease;
  slotAuth: ClassifiedSlotFailure;
  actor: Pick<ActorRecord, 'id' | 'parentId'> & { kind?: ActorRecord['kind'] };
  engine: string;
  rawCli?: string;
  isHandshake?: boolean;
  hostname?: string;
  isRootControlOutage?: boolean;
  onStructuredLog?: (record: Record<string, unknown>) => void;
  nowMs?: number;
}): {
  settlement: Extract<RuntimeLeaseSettlement, { kind: 'auth_required' }>;
  impactTier: RuntimeAuthImpactTier;
  suppressedUserAlert?: boolean;
  alert?: InboxPostInput;
  parentAlert?: InboxPostInput;
} {
  const rawSettlement = opts.runtimeLease.settle({
    kind: 'auth_required',
    reason: opts.slotAuth.reason,
    errorCode: opts.slotAuth.errorCode,
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
  });
  const settlement = rawSettlement as Extract<RuntimeLeaseSettlement, { kind: 'auth_required' }>;
  const rawCli = opts.rawCli || opts.runtimeLease.runtime.agentType;
  const isPoolExhausted =
    settlement.remainingHealthy === 0 && Boolean(settlement.poolExhaustedAlertEmitted);
  const isPoolAuthAlreadyExhausted =
    settlement.remainingHealthy === 0 &&
    settlement.unavailableReason !== 'all_cooldown' &&
    settlement.unavailableReason !== 'all_at_capacity' &&
    settlement.unavailableReason !== 'all_model_unavailable';
  const impactTier = resolveRuntimeAuthImpactTier({
    actor: opts.actor,
    engine: opts.engine,
    remainingHealthy: settlement.remainingHealthy,
    poolExhausted: isPoolExhausted,
    isRootControlOutage: opts.isRootControlOutage,
  });
  const hostLabel = opts.hostname?.trim() || os.hostname();
  const effectiveNowMs = opts.nowMs ?? Date.now();
  const shouldEmitAlert =
    !settlement.alreadySettled &&
    !opts.isHandshake &&
    (isPoolExhausted || (settlement.alertEmitted && !isPoolAuthAlreadyExhausted));

  // Tier C: single slot down while healthy slots remain -> silence noisy user/Feishu alert,
  // preserving internal observability via structured logging and RuntimeRegistryAlert.
  if (impactTier === 'C') {
    if (shouldEmitAlert) {
      const logRecord: Record<string, unknown> = {
        event: 'runner.runtime.auth_required.tier_c_suppressed',
        impactTier: 'C',
        ts: effectiveNowMs,
        hostname: hostLabel,
        engine: opts.engine,
        rawCli,
        runtimeId: opts.runtimeLease.runtime.id,
        actorId: opts.actor.id,
        remainingHealthy: settlement.remainingHealthy,
        quarantinedUntil: settlement.quarantinedUntil,
        errorCode: opts.slotAuth.errorCode ?? 'AUTH_REQUIRED',
        reason: opts.slotAuth.reason.replace(/\s+/g, ' ').trim().slice(0, 320),
      };
      if (opts.onStructuredLog) {
        opts.onStructuredLog(logRecord);
      } else {
        try {
          console.warn(JSON.stringify(logRecord));
        } catch {
          // Best-effort structured logging
        }
      }
    }
    return {
      settlement,
      impactTier: 'C',
      suppressedUserAlert: true,
    };
  }

  const alert = shouldEmitAlert
    ? buildRuntimeAuthRequiredAlert({
        actor: opts.actor,
        engine: opts.engine,
        rawCli,
        runtimeId: opts.runtimeLease.runtime.id,
        reason: opts.slotAuth.reason,
        errorCode: opts.slotAuth.errorCode ?? 'AUTH_REQUIRED',
        remainingHealthy: settlement.remainingHealthy,
        quarantinedUntil: settlement.quarantinedUntil,
        poolExhausted: isPoolExhausted,
        hostname: hostLabel,
        seedHomeDir: opts.runtimeLease.runtime.seedHomeDir,
        impactTier,
        isRootControlOutage: opts.isRootControlOutage,
        nowMs: effectiveNowMs,
      })
    : undefined;

  const parentAlert: InboxPostInput | undefined =
    shouldEmitAlert && impactTier === 'B' && opts.actor.parentId
      ? {
          targetActorId: opts.actor.parentId,
          senderId: 'system',
          kind: 'alert',
          readUrgency: 'soon',
          dedupKey: `runtime_auth_subpool_parent:${rawCli}`,
          payload: {
            priority: 'normal',
            severity: 'warning',
            event: 'runner.runtime.subpool_auth_exhausted',
            impactTier: 'B',
            engine: opts.engine,
            rawCli,
            runtimeId: opts.runtimeLease.runtime.id,
            hostname: hostLabel,
            reauthCommand: buildReauthCommandHint({
              rawCli,
              seedHomeDir: opts.runtimeLease.runtime.seedHomeDir,
            }),
            remainingHealthy: 0,
            actorId: opts.actor.id,
            quarantinedUntil: settlement.quarantinedUntil,
            text: `Sub-pool '${rawCli}' (host=${hostLabel}, slot=${opts.runtimeLease.runtime.id}) has 0 healthy slots (auth_required). Main control and other pools remain operational; route follow-up work to other healthy engines until re-authenticated.`,
          },
        }
      : undefined;

  return {
    settlement,
    impactTier,
    ...(alert ? { alert } : {}),
    ...(parentAlert ? { parentAlert } : {}),
  };
}

/**
 * Single atomic settlement path for a pooled slot that rejected a known model
 * family. The registry records the family-scoped incompatibility before the
 * lease releases its capacity, leaving the slot available for other families.
 */
export function settleModelUnavailableLease(opts: {
  runtimeLease: RuntimeLease;
  reason?: string;
  model?: string;
  errorCode?: string;
  modelFamily?: string;
  nowMs?: number;
}): {
  settlement: Extract<RuntimeLeaseSettlement, { kind: 'model_unavailable' }>;
} {
  const rawSettlement = opts.runtimeLease.settle({
    kind: 'model_unavailable',
    ...(opts.reason ? { reason: opts.reason } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
    ...(opts.modelFamily ? { modelFamily: opts.modelFamily } : {}),
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
  });
  return {
    settlement: rawSettlement as Extract<RuntimeLeaseSettlement, { kind: 'model_unavailable' }>,
  };
}

export async function settleHarnessTurnHealth(opts: {
  accountFatal: (DelegateAccountFatalInfo & { reason: string }) | null;
  isQuotaOrRateLimit: boolean;
  isBillingFailure?: boolean;
  isFailoverAllCooldown?: boolean;
  isFailoverAllModelUnavailable?: boolean;
  modelUnavailable?: StructuredTurnFailure | null;
  slotAuthExpired?: ClassifiedSlotFailure | null;
  rawCli?: string;
  modelFamily?: string | null;
  resolvedModel?: string | null;
  turnIssueId?: string | null;
  isHandshake?: boolean;
  failoverAlerts?: readonly InboxPostInput[];
  failoverRetryAfterMs?: number;
  failoverAuthHasHealthySlot?: boolean;
  runtimeLease: RuntimeLease | null;
  localRuntime: LocalRuntimeConfig | null;
  store?: ReadOnlyLocalStore;
  client: BoundaryClient;
  actor: ActorRecord;
  engine: string;
  replyText: string;
  diagText?: string;
  stderr: string;
  structuredFailure?: StructuredTurnFailure | null;
  env: NodeJS.ProcessEnv;
  onEngineHaltAlert?: (alert: EngineHaltAlertEvent) => void;
  delegateExec: DelegateExecutor | null;
  fallbackRetryAfterMs?: number;
  nowMs?: number;
}): Promise<{
  outboundInbox: InboxPostInput[];
  turnRetryAfterMs?: number;
  hasHealthyAuthFailoverSlot?: boolean;
  rollbackRateLimitSpinAlert?: () => void;
}> {
  const {
    accountFatal, isQuotaOrRateLimit, isBillingFailure: billingFailure, isFailoverAllCooldown, isFailoverAllModelUnavailable, modelUnavailable,
    slotAuthExpired, rawCli, modelFamily, resolvedModel,
    turnIssueId, isHandshake, failoverAlerts, failoverRetryAfterMs, failoverAuthHasHealthySlot, runtimeLease, localRuntime,
    store, client, actor, engine, replyText, diagText, stderr, structuredFailure, env, onEngineHaltAlert, delegateExec, fallbackRetryAfterMs, nowMs,
  } = opts;
  const outboundInbox: InboxPostInput[] = [...(failoverAlerts ?? [])];
  let turnRetryAfterMs: number | undefined;
  let hasHealthyAuthFailoverSlot = false;
  let rollbackRateLimitSpinAlert: (() => void) | undefined;

  const effectiveBillingFailure = Boolean(
    billingFailure || isBillingFailure(structuredFailure) || isBillingFailure(`${replyText}\n${diagText ?? ''}\n${stderr}`),
  );

  if (accountFatal) {
    const maybeKillActor =
      delegateExec && 'killActor' in delegateExec && typeof (delegateExec as { killActor?: unknown }).killActor === 'function'
        ? ((delegateExec as unknown as { killActor: (actorId: string, reason?: string) => Promise<unknown> }).killActor.bind(
            delegateExec,
          ))
        : null;
    const cancelSiblings =
      maybeKillActor || delegateExec?.cancelDelegate
        ? async (sibs: string[]) => {
            const reason = `engine_halted_fatal:${engine}`;
            await Promise.allSettled(
              sibs.map((s) => (maybeKillActor ? maybeKillActor(s, reason) : delegateExec!.cancelDelegate!(s, reason))),
            );
          }
        : undefined;
    if (runtimeLease && !runtimeLease.settled) {
      const fatalRes = runtimeLease.settle({
        kind: 'account_fatal_403',
        reason: accountFatal.reason,
        errorCode: accountFatal.errorCode,
      }) as Extract<RuntimeLeaseSettlement, { kind: 'account_fatal_403' }>;
      if (fatalRes.shouldHaltEngine) {
        outboundInbox.push(
          ...(await buildFatalHaltAlerts({
            client, actor, engine, accountFatal, onEngineHaltAlert, cancelSiblings,
          })),
        );
      } else {
        const alertTargets = new Set<string>(['user', ...(actor.parentId ? [actor.parentId] : [])]);
        const errCode = accountFatal.errorCode ?? 'ACCOUNT_FATAL_403';
        for (const targetActorId of alertTargets) {
          const isUserTarget = targetActorId === 'user' || targetActorId === 'owner';
          outboundInbox.push({
            targetActorId,
            senderId: actor.id,
            kind: 'engine_halt_alert',
            readUrgency: 'now',
            payload: {
              priority: 'high',
              event: 'runner.runtime.halted_fatal',
              engine,
              runtimeId: runtimeLease.runtime.id,
              remainingNonHalted: fatalRes.remainingNonHalted,
              actorId: actor.id,
              parentId: actor.parentId,
              reason: accountFatal.reason,
              errorCode: errCode,
              trippedAt: nowMs ?? Date.now(),
              text: isUserTarget
                ? `有一个模型运行账号触发了权限异常，系统已自动将其停用并隔离，目前还有 ${fatalRes.remainingNonHalted} 个可用账号会自动接管，暂时无需你手动处理；方便时请检查失效账号的状态。`
                : `CRITICAL: Runtime ${runtimeLease.runtime.id} (${engine}) halted_fatal (${errCode}); ${fatalRes.remainingNonHalted} runtime(s) remain operational: ${accountFatal.reason}`,
            },
          });
        }
      }
    } else {
      outboundInbox.push(
        ...(await buildFatalHaltAlerts({
          client, actor, engine, accountFatal, onEngineHaltAlert, cancelSiblings,
        })),
      );
    }
  } else if (effectiveBillingFailure) {
    // Billing exhaustion is a terminal account condition for this turn. Release
    // the runtime capacity without marking it healthy or adding a rate-limit
    // cooldown. The boundary settlement will atomically hold the actor.
    if (runtimeLease && !runtimeLease.settled) {
      runtimeLease.settle({ kind: 'neutral', ...(nowMs !== undefined ? { nowMs } : {}) });
    }
  } else if (isQuotaOrRateLimit) {
    const rateLimitText = diagText && diagText !== replyText ? `${replyText}\n${diagText}` : replyText;
    const classified = classifySlotFailure({
      text: rateLimitText,
      stderr,
      ...(structuredFailure?.httpStatus !== undefined ? { httpStatus: structuredFailure.httpStatus } : {}),
      ...(structuredFailure?.code ? { errorCode: structuredFailure.code } : {}),
      rules: localRuntime?.errorRules,
      env,
    });
    const effectiveRetryAfterMs =
      classified.retryAfterMs !== null && classified.retryAfterMs !== undefined
        ? classified.retryAfterMs
        : structuredFailure?.retryAfterMs !== undefined
          ? structuredFailure.retryAfterMs
          : structuredFailure?.resetsAtMs !== undefined
            ? Math.max(0, structuredFailure.resetsAtMs - (nowMs ?? Date.now()))
            : undefined;
    let allSlotsRateLimited = Boolean(isFailoverAllCooldown);
    if (runtimeLease && !runtimeLease.settled) {
      const rl = runtimeLease.settle({
        kind: 'rate_limit_429',
        retryAfterMs: effectiveRetryAfterMs,
        reason: replyText.slice(0, 200),
      }) as Extract<RuntimeLeaseSettlement, { kind: 'rate_limit_429' }>;
      turnRetryAfterMs = rl.retryAfterMs;
      allSlotsRateLimited = !rl.hasHealthyCoDuty && !rl.emergencyStandbyEligible;
    } else if (
      typeof failoverRetryAfterMs === 'number' &&
      Number.isFinite(failoverRetryAfterMs) &&
      failoverRetryAfterMs > 0
    ) {
      turnRetryAfterMs = failoverRetryAfterMs;
      allSlotsRateLimited = true;
    } else {
      if (
        typeof effectiveRetryAfterMs === 'number' &&
        Number.isFinite(effectiveRetryAfterMs) &&
        effectiveRetryAfterMs > 0
      ) {
        turnRetryAfterMs = effectiveRetryAfterMs;
      }
      if (!runtimeLease) {
        allSlotsRateLimited = true;
        if (turnRetryAfterMs === undefined && typeof fallbackRetryAfterMs === 'number' && fallbackRetryAfterMs > 0) {
          turnRetryAfterMs = Math.max(1_000, Math.floor(fallbackRetryAfterMs));
        }
      }
    }
    if (allSlotsRateLimited && turnRetryAfterMs === undefined && typeof fallbackRetryAfterMs === 'number' && fallbackRetryAfterMs > 0) {
      turnRetryAfterMs = Math.max(1_000, Math.floor(fallbackRetryAfterMs));
    }
    if (allSlotsRateLimited && store) {
      const spinRes = recordAllCooldownSpinAndMaybeBuildAlert({
        store,
        actor,
        engine,
        rawCli: rawCli || runtimeLease?.runtime.agentType || engine,
        modelFamily: modelFamily ?? runtimeLease?.modelFamily,
        resolvedModel,
        retryAfterMs: turnRetryAfterMs,
        issueId: turnIssueId,
        isHandshake,
        nowMs,
        env,
      });
      if (spinRes.alert) {
        outboundInbox.push(spinRes.alert);
        rollbackRateLimitSpinAlert = spinRes.rollbackAlert;
      }
    }
  } else if (slotAuthExpired) {
    if (runtimeLease && !runtimeLease.settled) {
      const { settlement, alert, parentAlert } = settleSlotAuthExpiredLease({
        runtimeLease,
        slotAuth: slotAuthExpired,
        actor,
        engine,
        rawCli,
        isHandshake,
        ...(nowMs !== undefined ? { nowMs } : {}),
      });
      turnRetryAfterMs = settlement.retryAfterMs;
      hasHealthyAuthFailoverSlot = Boolean(settlement.hasHealthyCoDuty || settlement.emergencyStandbyEligible);
      if (alert) outboundInbox.push(alert);
      if (parentAlert) outboundInbox.push(parentAlert);
    } else if (
      typeof failoverRetryAfterMs === 'number' &&
      Number.isFinite(failoverRetryAfterMs) &&
      failoverRetryAfterMs > 0
    ) {
      turnRetryAfterMs = failoverRetryAfterMs;
      hasHealthyAuthFailoverSlot = Boolean(failoverAuthHasHealthySlot);
    } else {
      hasHealthyAuthFailoverSlot = false;
      if (
        !isHandshake &&
        actor.id !== RELEASE_CANARY_ACTOR_ID &&
        slotAuthExpired.authConfidence !== 'ambiguous'
      ) {
        const effectiveNowMs = nowMs ?? Date.now();
        const effectiveCli = rawCli?.trim() || engine;
        const standaloneRuntimeId = localRuntime?.id?.trim() || `${effectiveCli}:standalone`;
        outboundInbox.push(
          buildRuntimeAuthRequiredAlert({
            actor,
            engine,
            rawCli: effectiveCli,
            runtimeId: standaloneRuntimeId,
            reason: slotAuthExpired.reason,
            errorCode: slotAuthExpired.errorCode ?? 'AUTH_REQUIRED',
            remainingHealthy: 0,
            quarantinedUntil: effectiveNowMs + SINGLE_RUNTIME_AUTH_RETRY_AFTER_MS,
            ...(localRuntime?.seedHomeDir ? { seedHomeDir: localRuntime.seedHomeDir } : {}),
            nowMs: effectiveNowMs,
          }),
        );
      }
    }
  } else if (modelUnavailable) {
    if (runtimeLease && !runtimeLease.settled) {
      settleModelUnavailableLease({
        runtimeLease,
        reason: modelUnavailable.message || diagText || stderr,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(modelUnavailable.code ? { errorCode: modelUnavailable.code } : {}),
        ...(modelFamily ? { modelFamily } : {}),
        ...(nowMs !== undefined ? { nowMs } : {}),
      });
    } else if (
      !isFailoverAllModelUnavailable &&
      typeof failoverRetryAfterMs === 'number' &&
      Number.isFinite(failoverRetryAfterMs) &&
      failoverRetryAfterMs > 0
    ) {
      turnRetryAfterMs = failoverRetryAfterMs;
    }
  }

  return {
    outboundInbox,
    turnRetryAfterMs,
    ...(slotAuthExpired ? { hasHealthyAuthFailoverSlot } : {}),
    ...(rollbackRateLimitSpinAlert ? { rollbackRateLimitSpinAlert } : {}),
  };
}

export type PreAcquireAllAuthRequiredResult =
  | {
      readonly outcome: 'committed';
      readonly nextBatchSeq: number;
      readonly compactConflictAborted: boolean;
      readonly drainedSeqs: number[];
      readonly reason: string;
      readonly disposition: TurnRetryAndDrainDisposition;
    }
  | { readonly outcome: 'interrupted'; readonly reason: string }
  | { readonly outcome: 'failed'; readonly reason: string; readonly error: unknown };

/** Settle and escalate immediately when every configured account requires login. */
export async function settlePreAcquireAllAuthRequiredTurn(opts: {
  actor: ActorRecord;
  peekedInbox: readonly InboxRecord[];
  store: ReadOnlyLocalStore;
  client: BoundaryClient;
  sessionId: string;
  turnId: string;
  leaseEpoch?: number;
  committedSeq: number;
  actorSyncSeq: number;
  preTurnSnapshot?: ActorContextSnapshot;
  compactBoundary: string;
  isDelegate: boolean;
  isHandshake: boolean;
  rawCli: string;
  engine: string;
  turnIssueId: string | null;
  retryPolicy: TurnRetryPolicy;
  priorRetry?: TurnRetryRecord | null;
  currentAttempt: number;
  seqPriorAttempts?: Readonly<Record<string, number>>;
  nowMs?: number;
}): Promise<PreAcquireAllAuthRequiredResult> {
  const {
    actor, peekedInbox, store, client, sessionId, turnId, leaseEpoch,
    committedSeq, actorSyncSeq, preTurnSnapshot, compactBoundary,
    isDelegate, isHandshake, rawCli, engine, turnIssueId,
    retryPolicy, priorRetry, currentAttempt, seqPriorAttempts,
    nowMs,
  } = opts;
  const reason = isDelegate ? `delegate_auth_required:${rawCli}` : `${rawCli}_cli_auth_required`;
  const alertDetail = `All configured runtime slots for '${rawCli}' are quarantined as auth_required; please re-authenticate '${rawCli}' and retry.`;
  const pendingDrainSeqs = peekedInbox.map((i) => i.seq);

  const disposition = computeTurnRetryAndDrainDisposition({
    store,
    actor,
    peekedInbox,
    pendingDrainSeqs,
    retryPolicy,
    priorRetry: priorRetry ?? null,
    currentAttempt,
    seqPriorAttempts,
    recoverySource: 'harness_turn',
    isHandshake,
    isQuotaOrRateLimit: false,
    isSlotAuthExpired: true,
    loginRequiredCli: rawCli,
    hasAuthFailoverSlot: false,
    effectiveInterrupted: false,
    effectiveTimedOut: false,
    exitCode: 1,
    turnSucceeded: false,
    reason,
    detail: reason,
    alertDetail,
    hadProgress: false,
    observedProgressSteps: 0,
    ...(nowMs !== undefined ? { nowMs } : {}),
  });

  const nextBatchSeq = committedSeq + 1;
  const stepMessages: BoundaryMessageInput[] = [
    {
      id: `msg:${sessionId}:auth_required:t${turnId}:e${leaseEpoch ?? 0}`,
      role: 'assistant',
      kind: isDelegate ? 'delegate' : 'error',
      summary: alertDetail.slice(0, 4096),
      tokenCount: 0,
      costCents: 0,
      meta: {
        turnId,
        ...(turnIssueId ? { issueId: turnIssueId } : {}),
        failed: true,
        errorCode: 'auth_error',
        reason,
        engine,
        rawCli,
        ...(disposition.turnRetryMeta ? { turnRetry: disposition.turnRetryMeta } : {}),
      },
    },
  ];
  const atomicQuarantineBackoffMs =
    actor.id !== RELEASE_CANARY_ACTOR_ID &&
    !disposition.retryExhausted &&
    !disposition.isLiveHeld &&
    !disposition.isLiveTerminal &&
    typeof disposition.retryAfterMs === 'number' &&
    Number.isFinite(disposition.retryAfterMs) &&
    disposition.retryAfterMs > 0
      ? Math.floor(disposition.retryAfterMs)
      : undefined;
  const commitPayload: BoundaryRequest = {
    actorId: actor.id,
    turnId,
    ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
    idempotencyKey: `batch:${sessionId}:${nextBatchSeq}`,
    expectedSyncSeq: actorSyncSeq,
    ...(preTurnSnapshot?.contextGeneration !== undefined
      ? { expectedContextGeneration: preTurnSnapshot.contextGeneration }
      : {}),
    actorStatus: 'idle',
    turnAttemptSettlement: disposition.turnAttemptSettlement,
    messages: stepMessages,
    drainInboxSeqs: disposition.effectiveDrainInboxSeqs,
    outboundInbox: disposition.loginHold ? [disposition.loginHold.alert] : disposition.retryExhaustedAlert ? [disposition.retryExhaustedAlert] : undefined,
    ...(disposition.loginHold ? { quarantine: disposition.loginHold.quarantine } : {}),
    ...(atomicQuarantineBackoffMs !== undefined
      ? {
          quarantine: {
            reason,
            fatal: false,
            backoffMs: atomicQuarantineBackoffMs,
            countTowardsGlobalCb: false,
          },
        }
      : {}),
  };

  const commitRes = await commitBoundaryWithConflictRecovery({
    client,
    store,
    actorId: actor.id,
    payload: commitPayload,
    abortOnActorStatuses: disposition.retryExhausted ? NON_RETRYABLE_ACTOR_STATUSES : TERMINAL_ACTOR_STATUSES,
    compactContext: {
      preBoundaryCompactId: compactBoundary,
      observedCompactId: compactBoundary,
      preContextGeneration: preTurnSnapshot?.contextGeneration,
      alreadySelfCompacted: false,
      turnId,
      leaseEpoch,
      detectBoundaryDrift: true,
      allowSelfCompactReverify: true,
    },
  });

  if (commitRes.outcome === 'interrupted') {
    return { outcome: 'interrupted', reason: commitRes.reason };
  }
  if (commitRes.outcome === 'repeated_context_conflict') {
    return { outcome: 'interrupted', reason: 'context_compacted_conflict' };
  }
  if (commitRes.outcome === 'failed') {
    return { outcome: 'failed', reason, error: commitRes.error };
  }

  const drainedSeqs = commitRes.compactConflictAborted ? [] : (disposition.effectiveDrainInboxSeqs ?? []);
  return {
    outcome: 'committed',
    nextBatchSeq,
    compactConflictAborted: commitRes.compactConflictAborted,
    drainedSeqs,
    reason,
    disposition,
  };
}
