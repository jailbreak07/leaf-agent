// Model-prefix stripping, per-turn context-token accounting, and persisted/cached
// `<world>` snapshot state tracking for harness turns.

import crypto from 'node:crypto';
import { stripCliModelPrefix } from '../../../platform/src/index.ts';
import { nonEmpty, normalizeAgyCliModel, type DelegateUsage } from '../harness-turn-helpers.ts';
import { isPinBaseline, type PinFingerprint } from '../pi-core/freeze.ts';
import { asObj } from '../runner-primitives.ts';
import type { MessageMetaRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import { parseWorldFrame, type WorldFrame } from '../world-delta.ts';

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
export interface NativeCompactionState {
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
export const EMPTY_WORLD_BLOCK = '<world />';

function hashWorldSnapshot(worldBlock: string): string {
  return crypto.createHash('sha256').update(worldBlock).digest('hex');
}

export const EMPTY_WORLD_DIGEST = hashWorldSnapshot(EMPTY_WORLD_BLOCK);

export const lastInjectedWorldByScope = new Map<string, InjectedWorldState>();

export function createInjectedWorldCache(): Map<string, InjectedWorldState> {
  return new Map<string, InjectedWorldState>();
}

export function recordInjectedWorld(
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
