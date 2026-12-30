import { validContextWindow } from '../../../harness/src/index.ts';
import { queryActorPostCompactMetricsLight } from '../../../store/src/index.ts';
import { findLatestCompactId } from '../runtime-settings.ts';
import { nonEmpty, type PriorAgySessionInfo, type PriorDelegateSessionInfo } from '../harness-turn-helpers.ts';
import { asObj } from '../runner-primitives.ts';
import type { ReadOnlyLocalStore } from '../store-ro.ts';
import {
  countActorCompacts,
  isPreCompactSessionId,
  inferLegacyContinuationKey,
  sessionWorkDirMatches,
  RECENT_SESSION_SCAN_LIMIT,
  SESSION_LOOKUP_KINDS,
  validTs,
  parsePreemptedUnaddressedSeqs,
  readRecentActorMessagesAsc,
  isSessionGenerationStale,
  isContinuationCompatible,
} from './base.ts';

function extractMessageInputTokens(meta: Record<string, unknown> | null | undefined): number {
  if (!meta) return 0;
  const u = asObj(meta.usage);
  const pos = (v: unknown) => {
    const n = Number(v ?? 0);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const input = pos(meta.inputTokens ?? u?.inputTokens);
  const cacheRead = pos(meta.cacheReadTokens ?? u?.cacheReadTokens);
  const cacheWrite = pos(meta.cacheWriteTokens ?? u?.cacheWriteTokens);
  const ctx = pos(meta.contextTokens ?? u?.contextTokens);
  if (ctx > 0 && cacheRead > 0 && ctx <= input + cacheWrite) return Math.max(input + cacheWrite, ctx);
  return input + cacheRead + cacheWrite;
}

function findMostRecentRuntimeId(
  msgs: readonly { meta?: Record<string, unknown> | null }[],
  fromIdx: number,
): string | null {
  for (let j = fromIdx; j >= 0; j -= 1) {
    const meta = msgs[j]?.meta;
    const rtId = meta ? (nonEmpty(meta.runtimeId) ?? nonEmpty(meta.accountSlotId)) : null;
    if (rtId) return rtId;
  }
  return null;
}

function resolveSessionNumericMetaField(
  msgs: readonly { kind?: string; meta?: Record<string, unknown> | null }[],
  fromIdx: number,
  sid: string,
  field: 'contextTokens' | 'contextWindowTokens',
  expectedModel?: string,
): number | undefined {
  for (let j = fromIdx; j >= 0; j -= 1) {
    const m = msgs[j];
    if (!m) continue;
    if (m.kind === 'compact') break;
    const mm = m.meta;
    if (!mm) continue;
    if ((nonEmpty(mm.agySessionId) ?? nonEmpty(mm.externalSessionId) ?? nonEmpty(mm.conversationId)) !== sid) {
      continue;
    }
    const raw = mm[field];
    if (field === 'contextWindowTokens') {
      // A CLI can resume the same external session with a different model.
      if (typeof mm.model === 'string' && expectedModel !== undefined && mm.model !== expectedModel) break;
      const window = validContextWindow(raw);
      if (window !== undefined) return window;
      continue;
    }
    for (const n of [raw, asObj(mm.usage)?.contextTokens]) {
      if (typeof n === 'number' && Number.isFinite(n) && n >= 1) return Math.floor(n);
    }
  }
  return undefined;
}

function buildPreemptedFields(
  seqs: number[] | undefined,
  hasOwnerInput: boolean,
): Pick<PriorAgySessionInfo, 'preemptedUnaddressedSeqs' | 'preemptedHasOwnerInput'> {
  return seqs && seqs.length > 0
    ? { preemptedUnaddressedSeqs: seqs, ...(hasOwnerInput ? { preemptedHasOwnerInput: true } : {}) }
    : {};
}

function resolvePreemptedFields(
  failedSeqs: number[] | undefined,
  failedOwnerInput: boolean,
  meta: Record<string, unknown>,
): Pick<PriorAgySessionInfo, 'preemptedUnaddressedSeqs' | 'preemptedHasOwnerInput'> {
  return buildPreemptedFields(
    failedSeqs ?? parsePreemptedUnaddressedSeqs(meta.preemptedUnaddressedSeqs),
    failedSeqs !== undefined ? failedOwnerInput : meta.preemptedHasOwnerInput === true,
  );
}

type PreemptedFields = Pick<PriorAgySessionInfo, 'preemptedUnaddressedSeqs' | 'preemptedHasOwnerInput'>;
type PriorSessionOutcome =
  | {
      kind: 'compacted';
      runtimeId: string | null;
      lastTurnAt: number | null;
      compactBoundary: string;
      continuationKey: string | null | undefined;
    }
  | {
      kind: 'matched';
      sessionId: string | null;
      runtimeId: string | null;
      continuationKey: string | null;
      incompatibleContinuation?: true;
      lastTurnAt: number | null;
      lastInputTokens: number;
      lastCumulativeInputTokens: number;
      lastContextWindowTokens?: number;
      preempted: PreemptedFields;
    }
  | {
      kind: 'empty';
      runtimeId: string | null;
      lastTurnAt: number | null;
      continuationKey: string | null | undefined;
      incompatibleContinuation?: true;
      preempted: PreemptedFields;
    }
  | {
      kind: 'exhausted';
      failedTurnRuntimeId: string | null;
      failedTurnAt: number | null;
      failedTurnPreempted: PreemptedFields;
    };

function scanPriorSession(
  store: ReadOnlyLocalStore,
  actorId: string,
  includeAgySessionId: boolean,
  expectedContinuationKey?: string | null,
  expectedWorkDir?: string | null,
  expectedModel?: string,
): {
  msgs: ReturnType<typeof readRecentActorMessagesAsc>;
  latestCompactId: string;
  compactSeq: number;
  outcome: PriorSessionOutcome;
} {
  const msgs = readRecentActorMessagesAsc(store, actorId, RECENT_SESSION_SCAN_LIMIT, SESSION_LOOKUP_KINDS);
  const latestCompactId = findLatestCompactId(store, actorId);
  const compactSeq = countActorCompacts(store, actorId);

  let failedTurnRuntimeId: string | null = null;
  let failedTurnAt: number | null = null;
  let failedTurnPreemptedSeqs: number[] | undefined;
  let failedTurnPreemptedHasOwnerInput = false;

  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (!msg) continue;
    if (msg.kind === 'compact') {
      return {
        msgs, latestCompactId, compactSeq,
        outcome: {
          kind: 'compacted' as const,
          runtimeId: failedTurnRuntimeId ?? findMostRecentRuntimeId(msgs, i - 1),
          lastTurnAt: failedTurnAt ?? validTs(msg.createdAt),
          compactBoundary: msg.id,
          continuationKey: undefined as string | null | undefined,
        },
      };
    }
    const meta = msg.meta;
    if (!meta || msg.kind === 'turn_interrupted') continue;
    const rtId = nonEmpty(meta.runtimeId) ?? nonEmpty(meta.accountSlotId);
    if (meta.compactedInTurn === true || meta.compactConflict === true || meta.staleContextConflict === true) {
      // Never scan past a compacting or compact-conflicted turn.
      // Everything older belongs to a pre-compact CLI session.
      return {
        msgs, latestCompactId, compactSeq,
        outcome: {
          kind: 'compacted' as const,
          runtimeId: failedTurnRuntimeId ?? rtId ?? findMostRecentRuntimeId(msgs, i - 1),
          lastTurnAt: failedTurnAt ?? validTs(msg.createdAt),
          compactBoundary: nonEmpty(meta.compactBoundaryId) ?? latestCompactId,
          continuationKey: undefined as string | null | undefined,
        },
      };
    }
    const sid =
      (includeAgySessionId ? nonEmpty(meta.agySessionId) : null) ??
      nonEmpty(meta.externalSessionId) ??
      nonEmpty(meta.conversationId);
    const priorKey = inferLegacyContinuationKey(meta);
    if (sid) {
      if (
        isSessionGenerationStale(meta, latestCompactId, compactSeq) ||
        isPreCompactSessionId(store, actorId, sid, latestCompactId)
      ) {
        return {
          msgs, latestCompactId, compactSeq,
          outcome: {
            kind: 'compacted' as const,
            runtimeId: failedTurnRuntimeId ?? rtId ?? findMostRecentRuntimeId(msgs, i - 1),
            lastTurnAt: failedTurnAt ?? validTs(msg.createdAt),
            compactBoundary: latestCompactId,
            continuationKey: priorKey as string | null | undefined,
          },
        };
      }
      const preempted = resolvePreemptedFields(failedTurnPreemptedSeqs, failedTurnPreemptedHasOwnerInput, meta);
      if (failedTurnRuntimeId !== null && rtId !== failedTurnRuntimeId) {
        return {
          msgs, latestCompactId, compactSeq,
          outcome: {
            kind: 'empty' as const,
            runtimeId: failedTurnRuntimeId,
            lastTurnAt: failedTurnAt,
            continuationKey: priorKey as string | null | undefined,
            preempted,
          },
        };
      }
      const keyCompatible = isContinuationCompatible(priorKey, expectedContinuationKey);
      const compatible = keyCompatible && sessionWorkDirMatches(meta.workDir, expectedWorkDir);
      const priorCtxWindow = compatible
        ? resolveSessionNumericMetaField(msgs, i, sid, 'contextWindowTokens', expectedModel)
        : undefined;
      // Runtime/key/workDir select the resume target. Read its last measured
      // occupancy from the same committed rows as status and worker telemetry.
      // Message-only stores have no SQLite handle.
      const lastInputTokens = compatible
        ? store.db
          ? queryActorPostCompactMetricsLight(store.db, actorId, {
              compactCount: compactSeq,
              verifiedResumeSession: { id: sid, compactBoundary: latestCompactId },
            }).contextWindowTokens
          : resolveSessionNumericMetaField(msgs, i, sid, 'contextTokens')
        : 0;
      return {
        msgs, latestCompactId, compactSeq,
        outcome: {
          kind: 'matched' as const,
          sessionId: compatible ? sid : null,
          runtimeId: rtId,
          continuationKey: priorKey,
          ...(keyCompatible ? {} : { incompatibleContinuation: true as const }),
          lastTurnAt: validTs(msg.createdAt),
          lastInputTokens: lastInputTokens ?? 0,
          lastCumulativeInputTokens: compatible ? extractMessageInputTokens(meta) : 0,
          ...(priorCtxWindow !== undefined ? { lastContextWindowTokens: priorCtxWindow } : {}),
          preempted,
        },
      };
    }
    if (meta.sessionInvalidated === true) {
      return {
        msgs, latestCompactId, compactSeq,
        outcome: {
          kind: 'empty' as const,
          runtimeId: failedTurnRuntimeId ?? rtId ?? findMostRecentRuntimeId(msgs, i - 1),
          lastTurnAt: failedTurnAt ?? validTs(msg.createdAt),
          continuationKey: inferLegacyContinuationKey(meta) ?? undefined,
          preempted: resolvePreemptedFields(failedTurnPreemptedSeqs, failedTurnPreemptedHasOwnerInput, meta),
        },
      };
    }
    if (meta.failed === true || meta.aborted === true || Boolean(meta.turnRetry)) {
      if (failedTurnRuntimeId === null && rtId) {
        failedTurnRuntimeId = rtId;
        failedTurnAt = validTs(msg.createdAt);
      }
      if (failedTurnPreemptedSeqs === undefined) {
        const seqs = parsePreemptedUnaddressedSeqs(meta.preemptedUnaddressedSeqs);
        if (seqs) {
          failedTurnPreemptedSeqs = seqs;
          failedTurnPreemptedHasOwnerInput = meta.preemptedHasOwnerInput === true;
        }
      }
      continue;
    }
    // API steps have no CLI session or runtime slot. Older steps only recorded
    // the frozen prefix and internal session ID. Force a fresh CLI even when
    // both sides use the default (null) runtime slot.
    const isApiStep = meta.runtimeMode === 'api' ||
      (meta.runtimeMode == null && nonEmpty(meta.prefixHash) !== null && nonEmpty(meta.sessionId) !== null);
    if ((rtId || isApiStep) && (msg.role === 'assistant' || msg.kind === 'assistant' || msg.kind === 'delegate')) {
      return {
        msgs, latestCompactId, compactSeq,
        outcome: {
          kind: 'empty' as const,
          runtimeId: failedTurnRuntimeId ?? rtId,
          lastTurnAt: failedTurnAt ?? validTs(msg.createdAt),
          continuationKey: isApiStep ? 'api' : undefined,
          ...(isApiStep ? { incompatibleContinuation: true as const } : {}),
          preempted: resolvePreemptedFields(failedTurnPreemptedSeqs, failedTurnPreemptedHasOwnerInput, meta),
        },
      };
    }
  }

  return {
    msgs, latestCompactId, compactSeq,
    outcome: {
      kind: 'exhausted' as const,
      failedTurnRuntimeId,
      failedTurnAt,
      failedTurnPreempted: buildPreemptedFields(failedTurnPreemptedSeqs, failedTurnPreemptedHasOwnerInput),
    },
  };
}

export function findPriorAgySession(
  store: ReadOnlyLocalStore,
  actorId: string,
  expectedContinuationKey?: string | null,
  expectedWorkDir?: string | null,
  expectedModel?: string,
): PriorAgySessionInfo | null {
  const { msgs, latestCompactId, compactSeq, outcome } = scanPriorSession(
    store, actorId, true, expectedContinuationKey, expectedWorkDir, expectedModel,
  );
  const latestCompactMsg =
    latestCompactId !== 'genesis'
      ? msgs.findLast((m) => m.id === latestCompactId) ??
        (typeof store.messages.get === 'function' ? store.messages.get(latestCompactId) : undefined)
      : undefined;
  const latestCompactHandoff = latestCompactMsg
    ? (nonEmpty(latestCompactMsg.meta?.content) ?? nonEmpty(latestCompactMsg.summary))
    : null;
  const latestCompactAt = latestCompactMsg ? validTs(latestCompactMsg.createdAt) : null;
  const emptySession = (
    runtimeId: string | null,
    lastTurnAt: number | null,
    extra?: Partial<PriorAgySessionInfo>,
  ): PriorAgySessionInfo => ({
    sessionId: null,
    runtimeId,
    lastTurnAt,
    compactHandoff: latestCompactHandoff,
    compactBoundary: latestCompactId,
    compactSeq,
    lastInputTokens: 0,
    lastCumulativeInputTokens: 0,
    ...extra,
  });

  if (outcome.kind === 'compacted') {
    return emptySession(outcome.runtimeId, outcome.lastTurnAt, {
      compactBoundary: outcome.compactBoundary,
      ...(outcome.continuationKey !== undefined ? { continuationKey: outcome.continuationKey } : {}),
    });
  }
  if (outcome.kind === 'matched') {
    return {
      ...emptySession(outcome.runtimeId, outcome.lastTurnAt),
      sessionId: outcome.sessionId,
      continuationKey: outcome.continuationKey,
      ...(outcome.incompatibleContinuation ? { incompatibleContinuation: true } : {}),
      lastInputTokens: outcome.lastInputTokens,
      lastCumulativeInputTokens: outcome.lastCumulativeInputTokens,
      ...(outcome.lastContextWindowTokens !== undefined
        ? { lastContextWindowTokens: outcome.lastContextWindowTokens }
        : {}),
      ...outcome.preempted,
    };
  }
  if (outcome.kind === 'empty') {
    return emptySession(outcome.runtimeId, outcome.lastTurnAt, {
      ...(outcome.continuationKey !== undefined ? { continuationKey: outcome.continuationKey } : {}),
      ...(outcome.incompatibleContinuation ? { incompatibleContinuation: true } : {}),
      ...outcome.preempted,
    });
  }
  if (outcome.failedTurnRuntimeId !== null) {
    return emptySession(outcome.failedTurnRuntimeId, outcome.failedTurnAt, outcome.failedTurnPreempted);
  }
  return latestCompactId !== 'genesis' ? emptySession(null, latestCompactAt) : null;
}

export function findPriorDelegateSession(
  store: ReadOnlyLocalStore,
  actorId: string,
  expectedContinuationKey?: string | null,
  expectedWorkDir?: string | null,
  expectedModel?: string,
): PriorDelegateSessionInfo | null {
  const { latestCompactId, compactSeq, outcome } = scanPriorSession(
    store, actorId, false, expectedContinuationKey, expectedWorkDir, expectedModel,
  );
  const makeDelegate = (
    runtimeId: string | null,
    lastTurnAt: number | null,
    compacted: boolean,
    extra?: Partial<PriorDelegateSessionInfo>,
  ): PriorDelegateSessionInfo => ({
    sessionId: null, runtimeId, lastTurnAt, compacted, compactSeq, lastInputTokens: 0, ...extra,
  });

  if (outcome.kind === 'compacted') {
    return makeDelegate(outcome.runtimeId, outcome.lastTurnAt, true, {
      ...(outcome.continuationKey !== undefined ? { continuationKey: outcome.continuationKey } : {}),
    });
  }
  if (outcome.kind === 'matched') {
    return makeDelegate(outcome.runtimeId, outcome.lastTurnAt, false, {
      sessionId: outcome.sessionId,
      continuationKey: outcome.continuationKey,
      ...(outcome.incompatibleContinuation ? { incompatibleContinuation: true } : {}),
      lastInputTokens: outcome.lastInputTokens,
      ...(outcome.lastContextWindowTokens !== undefined
        ? { lastContextWindowTokens: outcome.lastContextWindowTokens }
        : {}),
      ...outcome.preempted,
    });
  }
  if (outcome.kind === 'empty') {
    return makeDelegate(outcome.runtimeId, outcome.lastTurnAt, false, {
      ...(outcome.continuationKey !== undefined ? { continuationKey: outcome.continuationKey } : {}),
      ...(outcome.incompatibleContinuation ? { incompatibleContinuation: true } : {}),
      ...outcome.preempted,
    });
  }
  if (latestCompactId !== 'genesis') {
    const compactMsg = typeof store.messages.get === 'function' ? store.messages.get(latestCompactId) : undefined;
    return makeDelegate(
      outcome.failedTurnRuntimeId,
      outcome.failedTurnAt ?? (compactMsg ? validTs(compactMsg.createdAt) : null),
      true,
    );
  }
  return outcome.failedTurnRuntimeId !== null
    ? makeDelegate(outcome.failedTurnRuntimeId, outcome.failedTurnAt, false, outcome.failedTurnPreempted)
    : null;
}
