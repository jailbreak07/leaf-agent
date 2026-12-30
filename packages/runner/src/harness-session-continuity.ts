import { discoveryHistory } from './discovery.ts';
// Session continuity lookup, cross-engine continuation checks, continuity history
// reconstruction, and post-compact / threshold / shift-handover prompt augmentation.

import { validContextWindow } from '../../harness/src/index.ts';
import {
  isSyntheticInboxKind,
  parseCanonicalCliDriverName,
  redactSecrets,
  resolveRuntimeCompactAtTokens,
} from '../../platform/src/index.ts';
import { queryActorPostCompactMetricsLight } from '../../store/src/index.ts';
import { assembleCompactHandoff } from './compact-handoff.ts';
import { findLatestCompactId } from './runtime-settings.ts';
import { resolveDelegateWorktreePaths } from './harness-child-env.ts';
import {
  formatRecoveryNotice,
  formatShiftRotationNotice,
  neutralizeChannelEnvelopeTags,
} from './harness-inbox-format.ts';
import {
  nonEmpty,
  type PriorAgySessionInfo,
  type PriorDelegateSessionInfo,
} from './harness-turn-helpers.ts';
import {
  consumeOneShotCompactHint,
} from './pi-core/compact.ts';
import {
  formatInlineMessageHeader,
  formatZeroDeliveryGuardStub,
} from './pi-core/f3-view-hydration.ts';
import { buildSystemPrompt, formatWorkerScope } from './prompt-builder.ts';
import { asObj } from './runner-primitives.ts';
import type { ActorRecord, InboxRecord, MessageMetaRecord, ReadOnlyLocalStore } from './store-ro.ts';
import { isMeaningfulInboxDeliveryKind } from './turn-retry-policy.ts';
import type { PromptTruncationInfo } from './turn-telemetry.ts';

const RESUME_SESSION_NOT_FOUND_RE =
  /(?:conversation|session|cascade|trajectory|thread)(?:\s+id)?(?:\s+["'`]?[^"'`\s]+["'`]?)?\s+(?:not\s+found|does\s+not\s+exist|is\s+archived)|no\s+(?:matching\s+)?(?:conversation|session|cascade|trajectory|thread)\s+found|no\s+rollout\s+found(?:\s+for\s+thread(?:\s+id)?)?|(?:unknown|invalid|missing)\s+(?:conversation|session|cascade|trajectory|thread)(?:\s+id)?|(?:could\s+not|cannot|unable\s+to|failed\s+to)\s+(?:find|load|open|resume)\s+(?:the\s+)?(?:conversation|session|cascade|trajectory|thread)|cannot\s+confirm\s+the\s+saved\s+directory\s+of\s+session\b|\bsession\s+\S+\s+(?:lives\s+in\s+[^\n]+\s+resumes?\s+it\s+only\s+there|belongs\s+to\s+[^\n]+)|failed\s+to\s+rebuild\s+agent|(?<!\d)-32002(?!\d)/i;

const RESUME_SESSION_NOT_FOUND_CODES = new Set([
  'session_not_found',
  'session_resume_unavailable',
]);

const RESUME_SESSION_NOT_FOUND_REASONS = new Set([
  'archived',
  'not_listed',
  'other_cwd',
  'cwd_unreported',
  'listing_unavailable',
]);

const SESSION_IN_USE_RE =
  /\bthread\s+\S+\s+already\s+has\s+an?\s+active\s+writer\b|\balready\s+has\s+an?\s+active\s+writer\b|\bSessionUnavailableError\b[^\n]*\bin_use\b|\bsession_in_use\b/i;

export function canonicalCliFromName(raw: string | null | undefined): string | null {
  return parseCanonicalCliDriverName(raw);
}

export function inferLegacyContinuationKey(meta: Record<string, unknown> | null | undefined): string | null {
  if (!meta) return null;
  const explicit = nonEmpty(meta.continuationKey);
  if (explicit) return explicit.toLowerCase();
  if (nonEmpty(meta.agySessionId)) return 'agy';
  const del = nonEmpty(meta.delegateProvider);
  if (del) return del.toLowerCase();
  const eng = nonEmpty(meta.engine)?.toLowerCase();
  if (eng?.startsWith('pool:')) return eng.slice(5) || null;
  if (eng?.startsWith('delegate:')) return eng.slice(9).split('/')[0] || null;
  return canonicalCliFromName(nonEmpty(meta.runtimeMode));
}

/** Fail-closed cross-engine continuation check: prevents passing an agy UUID to codex/claude resume. */
export function isContinuationCompatible(
  priorKey: string | null | undefined,
  targetKey: string | null | undefined,
): boolean {
  const target = nonEmpty(targetKey)?.toLowerCase() ?? null;
  if (!target) return true;
  const prior = nonEmpty(priorKey)?.toLowerCase() ?? null;
  if (prior !== null) return prior === target;
  // Un-attributed legacy rows without engine/continuation metadata are only compatible with legacy agy.
  return target === 'agy';
}

// Legacy CLI rows lack workDir. Keep their resume contract until a turn records
// the directory. An explicit null means the actor had no assigned directory.
function sessionWorkDirMatches(recorded: unknown, expected: string | null | undefined): boolean {
  return expected === undefined || recorded === undefined || recorded === expected;
}

const RECENT_SESSION_SCAN_LIMIT = 50;
export const RECENT_CONTINUITY_SCAN_LIMIT = 256;
const SESSION_LOOKUP_KINDS = ['assistant', 'delegate', 'compact', 'error'] as const;
const CONTINUITY_HISTORY_KINDS = [
  'user', 'assistant', 'delegate', 'note', 'input', 'message', 'say', 'issue_say', 'compact',
] as const;
const validTs = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function parsePreemptedUnaddressedSeqs(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (raw.length === 0) return []; // A failed retry explicitly cleared all earlier obligations.
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (typeof item === 'number' && Number.isFinite(item) && item >= 0) {
      const n = Math.floor(item);
      if (!seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function readRecentActorMessagesAsc(
  store: ReadOnlyLocalStore,
  actorId: string,
  limit: number,
  kinds?: readonly string[],
): MessageMetaRecord[] {
  if (typeof store.messages.listRecentByActor === 'function') {
    return store.messages.listRecentByActor(actorId, { limit, ...(kinds ? { kinds } : {}) }).reverse();
  }
  const all = store.messages.listByActor(actorId);
  const filtered = kinds ? all.filter((m) => kinds.includes(m.kind)) : all;
  return filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
}

export { findLatestCompactId };

/**
 * Monotonically increasing compact generation (`compactSeq`) for an actor.
 * Uses an indexed SQL COUNT when `store.db` is available; falls back to scanning `listByActor`.
 */
export function countActorCompacts(store: ReadOnlyLocalStore, actorId: string): number {
  const db = (store as { db?: { prepare?: (sql: string) => { get: (...args: unknown[]) => unknown } } }).db;
  if (db && typeof db.prepare === 'function') {
    try {
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = ? AND kind = 'compact'`)
        .get(actorId) as { cnt?: unknown } | undefined;
      if (typeof row?.cnt === 'number' && Number.isFinite(row.cnt) && row.cnt >= 0) {
        return Math.floor(row.cnt);
      }
    } catch {
      // Fallback below
    }
  }
  const msgs = store.messages.listByActor(actorId);
  let count = 0;
  for (const m of msgs) {
    if (m?.kind === 'compact') count += 1;
  }
  return count;
}

interface PreCompactSessionCacheEntry {
  compactId: string;
  compactCreatedAt: number;
  compactRowid: number;
  preCompactCount: number;
  preCompactMaxRowid: number;
  dbVersionToken: string | null;
  sessionIds: Set<string>;
}

const PRE_COMPACT_SESSION_CACHE_MAX_ACTORS = 512;
const preCompactSessionCacheByDb = new WeakMap<object, Map<string, PreCompactSessionCacheEntry>>();

type PreparedDbLike = {
  prepare: (sql: string) => {
    get: (...args: unknown[]) => unknown;
    all?: (...args: unknown[]) => unknown[];
  };
};

function readDbVersionToken(db: PreparedDbLike): string | null {
  try {
    const dv = db.prepare(`PRAGMA data_version`).get() as { data_version?: number } | undefined;
    const tc = db.prepare(`SELECT total_changes() AS tc`).get() as { tc?: number } | undefined;
    if (typeof dv?.data_version === 'number' && typeof tc?.tc === 'number') {
      return `${dv.data_version}:${tc.tc}`;
    }
  } catch {
    // Minimal mock DBs may not implement PRAGMA data_version / total_changes()
  }
  return null;
}

function readPreCompactWatermark(
  db: PreparedDbLike,
  actorId: string,
  compactCreatedAt: number,
  compactRowid: number,
): { count: number; maxRowid: number } {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS max_rowid
       FROM messages_meta
       WHERE actor_id = ?
         AND created_at <= ?
         AND (created_at < ? OR rowid < ?)`,
    )
    .get(actorId, compactCreatedAt, compactCreatedAt, compactRowid) as
    | { cnt?: number; max_rowid?: number }
    | undefined;
  return {
    count: typeof row?.cnt === 'number' ? row.cnt : 0,
    maxRowid: typeof row?.max_rowid === 'number' ? row.max_rowid : 0,
  };
}

function collectPreCompactSessionIds(
  db: PreparedDbLike,
  actorId: string,
  upperCreatedAt: number,
  upperRowid: number,
  into: Set<string>,
  lower?: { createdAt: number; rowid: number },
): boolean {
  const sql = lower
    ? `SELECT
         json_extract(meta, '$.agySessionId') AS s1,
         json_extract(meta, '$.externalSessionId') AS s2,
         json_extract(meta, '$.conversationId') AS s3
       FROM messages_meta
       WHERE actor_id = ?
         AND created_at >= ?
         AND created_at <= ?
         AND (created_at > ? OR rowid >= ?)
         AND (created_at < ? OR rowid < ?)
         AND kind != 'compact'
         AND (instr(meta, 'SessionId') > 0 OR instr(meta, 'conversationId') > 0)
         AND json_valid(meta)`
    : `SELECT
         json_extract(meta, '$.agySessionId') AS s1,
         json_extract(meta, '$.externalSessionId') AS s2,
         json_extract(meta, '$.conversationId') AS s3
       FROM messages_meta
       WHERE actor_id = ?
         AND created_at <= ?
         AND (created_at < ? OR rowid < ?)
         AND kind != 'compact'
         AND (instr(meta, 'SessionId') > 0 OR instr(meta, 'conversationId') > 0)
         AND json_valid(meta)`;
  const stmt = db.prepare(sql);
  if (typeof stmt.all !== 'function') return false;
  const rows = (
    lower
      ? stmt.all(
          actorId,
          lower.createdAt,
          upperCreatedAt,
          lower.createdAt,
          lower.rowid,
          upperCreatedAt,
          upperRowid,
        )
      : stmt.all(actorId, upperCreatedAt, upperCreatedAt, upperRowid)
  ) as Array<{ s1?: unknown; s2?: unknown; s3?: unknown }>;
  for (const r of rows) {
    for (const value of [r.s1, r.s2, r.s3]) {
      const sid = nonEmpty(value);
      if (sid) into.add(sid);
    }
  }
  return true;
}

function setPreCompactSessionCacheEntry(
  actorMap: Map<string, PreCompactSessionCacheEntry>,
  actorId: string,
  entry: PreCompactSessionCacheEntry,
): void {
  actorMap.delete(actorId);
  actorMap.set(actorId, entry);
  if (actorMap.size > PRE_COMPACT_SESSION_CACHE_MAX_ACTORS) {
    const oldestKey = actorMap.keys().next().value;
    if (oldestKey !== undefined) actorMap.delete(oldestKey);
  }
}

/**
 * Returns true if `sessionId` was ever recorded on a pre-compact message (before `latestCompactId`)
 * for `actorId`, preventing cross-runner resurrection of a pre-compact CLI session ID after compact.
 *
 * Uses a per-DB deterministic incremental cache validated by `(data_version, total_changes)` and a
 * covering-index watermark on `idx_messages_actor_created` so normal post-compact resume misses
 * avoid repeated full-history `json_extract` scans while preserving 100% RYOW exactness.
 */
export function isPreCompactSessionId(
  store: ReadOnlyLocalStore,
  actorId: string,
  sessionId: string | null | undefined,
  latestCompactId: string,
): boolean {
  const sid = nonEmpty(sessionId);
  if (!sid || !latestCompactId || latestCompactId === 'genesis') return false;
  const db = (store as { db?: PreparedDbLike }).db;
  if (db && typeof db.prepare === 'function') {
    try {
      const cmpRow = db
        .prepare(`SELECT rowid, created_at FROM messages_meta WHERE id = ? AND actor_id = ? LIMIT 1`)
        .get(latestCompactId, actorId) as { rowid?: number; created_at?: number } | undefined;
      if (cmpRow && typeof cmpRow.rowid === 'number' && typeof cmpRow.created_at === 'number') {
        let actorMap = preCompactSessionCacheByDb.get(db);
        if (!actorMap) {
          actorMap = new Map();
          preCompactSessionCacheByDb.set(db, actorMap);
        }
        const dbVersionToken = readDbVersionToken(db);
        const cached = actorMap.get(actorId);

        if (
          cached &&
          cached.compactId === latestCompactId &&
          cached.compactCreatedAt === cmpRow.created_at &&
          cached.compactRowid === cmpRow.rowid
        ) {
          if (dbVersionToken !== null && cached.dbVersionToken === dbVersionToken) {
            setPreCompactSessionCacheEntry(actorMap, actorId, cached);
            return cached.sessionIds.has(sid);
          }
          const wm = readPreCompactWatermark(db, actorId, cmpRow.created_at, cmpRow.rowid);
          if (wm.count === cached.preCompactCount && wm.maxRowid === cached.preCompactMaxRowid) {
            cached.dbVersionToken = dbVersionToken;
            setPreCompactSessionCacheEntry(actorMap, actorId, cached);
            return cached.sessionIds.has(sid);
          }
        } else if (
          cached &&
          (cmpRow.created_at > cached.compactCreatedAt ||
            (cmpRow.created_at === cached.compactCreatedAt && cmpRow.rowid > cached.compactRowid))
        ) {
          const prevWm = readPreCompactWatermark(
            db,
            actorId,
            cached.compactCreatedAt,
            cached.compactRowid,
          );
          if (
            prevWm.count === cached.preCompactCount &&
            prevWm.maxRowid === cached.preCompactMaxRowid &&
            collectPreCompactSessionIds(
              db,
              actorId,
              cmpRow.created_at,
              cmpRow.rowid,
              cached.sessionIds,
              { createdAt: cached.compactCreatedAt, rowid: cached.compactRowid },
            )
          ) {
            const newWm = readPreCompactWatermark(db, actorId, cmpRow.created_at, cmpRow.rowid);
            cached.compactId = latestCompactId;
            cached.compactCreatedAt = cmpRow.created_at;
            cached.compactRowid = cmpRow.rowid;
            cached.preCompactCount = newWm.count;
            cached.preCompactMaxRowid = newWm.maxRowid;
            cached.dbVersionToken = dbVersionToken;
            setPreCompactSessionCacheEntry(actorMap, actorId, cached);
            return cached.sessionIds.has(sid);
          }
        }

        const sessionIds = new Set<string>();
        if (collectPreCompactSessionIds(db, actorId, cmpRow.created_at, cmpRow.rowid, sessionIds)) {
          const wm = readPreCompactWatermark(db, actorId, cmpRow.created_at, cmpRow.rowid);
          setPreCompactSessionCacheEntry(actorMap, actorId, {
            compactId: latestCompactId,
            compactCreatedAt: cmpRow.created_at,
            compactRowid: cmpRow.rowid,
            preCompactCount: wm.count,
            preCompactMaxRowid: wm.maxRowid,
            dbVersionToken,
            sessionIds,
          });
          return sessionIds.has(sid);
        }

        const hit = db
          .prepare(
            `SELECT 1 AS hit FROM messages_meta
             WHERE actor_id = ?
               AND created_at <= ?
               AND (created_at < ? OR rowid < ?)
               AND kind != 'compact'
               AND (instr(meta, 'SessionId') > 0 OR instr(meta, 'conversationId') > 0)
               AND json_valid(meta)
               AND (
                 json_extract(meta, '$.agySessionId') = ?
                 OR json_extract(meta, '$.externalSessionId') = ?
                 OR json_extract(meta, '$.conversationId') = ?
               )
             LIMIT 1`,
          )
          .get(actorId, cmpRow.created_at, cmpRow.created_at, cmpRow.rowid, sid, sid, sid) as
          | { hit?: number }
          | undefined;
        return hit?.hit === 1;
      }
    } catch {
      // Fallback to listByActor scan below
    }
  }
  const msgs = store.messages.listByActor(actorId);
  let compactIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i]?.id === latestCompactId) {
      compactIdx = i;
      break;
    }
  }
  if (compactIdx <= 0) return false;
  for (let i = 0; i < compactIdx; i += 1) {
    const meta = msgs[i]?.meta;
    if (!meta) continue;
    const msgSid = nonEmpty(meta.agySessionId) ?? nonEmpty(meta.externalSessionId) ?? nonEmpty(meta.conversationId);
    if (msgSid === sid) return true;
  }
  return false;
}

function isSessionGenerationStale(
  meta: Record<string, unknown>,
  latestCompactId: string,
  compactSeq: number,
): boolean {
  const stampedBoundary = nonEmpty(meta.sessionCompactBoundary);
  if (stampedBoundary !== null && stampedBoundary !== latestCompactId) return true;
  const rawSeq = meta.sessionCompactSeq;
  if (typeof rawSeq === 'number' && Number.isFinite(rawSeq) && Math.floor(rawSeq) !== compactSeq) return true;
  return false;
}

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
      // Never scan past a compacting or compact-conflicted turn: everything older belongs to a pre-compact CLI session.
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
      ...(outcome.lastContextWindowTokens !== undefined ? { lastContextWindowTokens: outcome.lastContextWindowTokens } : {}),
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
      ...(outcome.lastContextWindowTokens !== undefined ? { lastContextWindowTokens: outcome.lastContextWindowTokens } : {}),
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

export const MAX_AGY_CONTINUITY_HISTORY_BYTES = 120 * 1024;
export const DEFAULT_AGY_CONTINUITY_HISTORY_BYTES = 96 * 1024;
const CONTINUITY_MIN_DYNAMIC_BYTES = 4 * 1024;
const CONTINUITY_HOT_TAIL_COUNT = 6;
const CONTINUITY_HOT_TAIL_ITEM_MAX_BYTES = 8 * 1024;
const CONTINUITY_WARM_MIDDLE_ITEM_MAX_BYTES = 2 * 1024;
const CONTINUITY_HEAD_TAIL_MIN_BODY_BYTES = 256;

/**
 * Dynamic continuity history byte budget scaled to the active model's context window
 * (`min(120 KB, floor(contextWindowTokens * 0.20 * 2.5))`), with a conservative 96 KB
 * fallback when the window is unknown.
 */
export function resolveContinuityHistoryMaxBytes(contextWindowTokens?: number | null): number {
  if (
    typeof contextWindowTokens === 'number' &&
    Number.isFinite(contextWindowTokens) &&
    contextWindowTokens > 0
  ) {
    return Math.min(
      MAX_AGY_CONTINUITY_HISTORY_BYTES,
      Math.max(CONTINUITY_MIN_DYNAMIC_BYTES, Math.floor(contextWindowTokens * 0.2 * 2.5)),
    );
  }
  return DEFAULT_AGY_CONTINUITY_HISTORY_BYTES;
}

function sliceUtf8HeadBuf(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  if ((buf[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end -= 1;
    if (end > 0) end -= 1;
  }
  return buf.subarray(0, end);
}

function sliceUtf8TailBuf(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  if (buf.length <= maxBytes) return buf;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start);
}

function trimHeadToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const ellipsis = maxBytes >= 4 ? '…' : '';
  const targetBytes = maxBytes - Buffer.byteLength(ellipsis, 'utf8');
  if (targetBytes <= 0) return '';
  return `${ellipsis}${sliceUtf8TailBuf(buf, targetBytes).toString('utf8')}`;
}

/**
 * Dual-end Head 60% / Tail 40% UTF-8 & UTF-16-surrogate-safe clipper so long reports preserve
 * both opening context and trailing verdicts/paths, inserting an explicit `ctx show <id>` marker
 *. Falls back to pure tail trimming for ultra-tight (<256 B) body budgets.
 */
function clipBodyHeadTailUtf8Safe(text: string, maxBytes: number, entryId: string): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  if (maxBytes < CONTINUITY_HEAD_TAIL_MIN_BODY_BYTES) {
    return trimHeadToUtf8Bytes(text, maxBytes);
  }
  const estMarker = `\n…[omitted ${buf.length} bytes; use ctx show ${entryId}]…\n`;
  const estMarkerBytes = Buffer.byteLength(estMarker, 'utf8');
  if (maxBytes <= estMarkerBytes + 32) {
    return trimHeadToUtf8Bytes(text, maxBytes);
  }
  const contentBudget = maxBytes - estMarkerBytes;
  const headBudget = Math.floor(contentBudget * 0.6);
  const tailBudget = contentBudget - headBudget;
  const headBuf = sliceUtf8HeadBuf(buf, headBudget);
  const tailBuf = sliceUtf8TailBuf(buf, tailBudget);
  const omittedBytes = Math.max(1, buf.length - headBuf.length - tailBuf.length);
  const marker = `\n…[omitted ${omittedBytes} bytes; use ctx show ${entryId}]…\n`;
  return `${headBuf.toString('utf8')}${marker}${tailBuf.toString('utf8')}`;
}

function formatContinuityGapAnchor(droppedEntries: number, oldestKeptId: string): string {
  return `Omitted ${droppedEntries} earlier post-compact ${droppedEntries === 1 ? 'entry' : 'entries'} (oldest kept: ${oldestKeptId}); inspect via ctx search/show if needed.`;
}

export const MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES = 4096;
const MAX_OUTBOUND_SUMMARY_DETAILED_ITEMS = 16;
const OUTBOUND_INLINE_HEAD_TAIL_MIN_BYTES = 48;
const OUTBOUND_DEDUP_SUBSTRING_MIN_CHARS = 16;
const OUTBOUND_ISSUE_ID_RE = /^I\d+$/i;
const SYNTHETIC_COMPLETED_REPLY_RE =
  /^(?:(?:agy|codex|claude|devin|delegate:[a-z0-9_-]+)(?:-cli)?)\s+completed$/i;
const INTERNAL_CONTROL_PATH_RE =
  /(?:file:\/\/\/[^\s"'`<>)}\]]+|\/dev\/shm\/leaf-delegate-homes[^\s"'`<>)}\]]*|\/(?:var\/lib\/leaf|run\/leaf)[^\s"'`<>)}\]]*|(?:\/[^\s"'`<>)}\]]*)?\/\.gemini\/antigravity-cli[^\s"'`<>)}\]]*|(?:\/[^\s"'`<>)}\]]*)?\/\.leaf\/(?:state\.db|kernel\.sock|execd\.sock|secrets|vault)[^\s"'`<>)}\]]*|\/(?:home|Users|root|srv)\/[^\s"'`<>)}\]]*\/\.config\/[^\s"'`<>)}\]]*)/g;

function redactSecretsAndInternalPaths(text: string): string {
  if (!text) return '';
  return redactSecrets(text).replace(INTERNAL_CONTROL_PATH_RE, '[REDACTED_INTERNAL_PATH]');
}

/**
 * Sanitizes outbound continuity summary text: redacts credentials/tokens, scrubs internal
 * Leaf runtime/control paths (while preserving repo-relative and `deliverables/` paths),
 * and neutralizes channel/recovery envelope tags so outbound text cannot spoof tags.
 */
export function sanitizeContinuitySummaryText(text: string): string {
  if (!text) return '';
  return neutralizeChannelEnvelopeTags(redactSecretsAndInternalPaths(text));
}

export function sanitizePersistedAssistantSummary(
  text: string,
  maxBytes = MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
): string {
  if (!text || maxBytes <= 0) return '';
  const sanitized = redactSecretsAndInternalPaths(text);
  const buf = Buffer.from(sanitized, 'utf8');
  if (buf.length <= maxBytes) return sanitized;
  return sliceUtf8HeadBuf(buf, maxBytes).toString('utf8');
}

function normalizeForOutboundDedup(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function extractNormalizedIssueRef(record: InboxRecord): string | null {
  const candidates = [record.refId, record.payload?.issueId, record.payload?.issue];
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (OUTBOUND_ISSUE_ID_RE.test(trimmed)) return trimmed.toUpperCase();
    }
  }
  return null;
}

function extractOutboundDeliveryText(record: InboxRecord): string {
  const payload = asObj(record.payload);
  if (!payload) return '';
  const kind = (record.kind ?? '').trim().toLowerCase();
  const fields =
    kind === 'delegate' || kind === 'goal'
      ? (['goal', 'text', 'body', 'message'] as const)
      : (['text', 'body', 'message', 'goal'] as const);
  for (const field of fields) {
    const val = payload[field];
    if (typeof val === 'string' && val.trim().length > 0) return val;
  }
  return '';
}

function filterSubstantiveOutboundDeliveries(
  records: readonly InboxRecord[],
  actorId: string,
): InboxRecord[] {
  const out: InboxRecord[] = [];
  const seenSeqs = new Set<number>();
  for (const m of records) {
    if (!m || seenSeqs.has(m.seq)) continue;
    seenSeqs.add(m.seq);
    const kind = (m.kind ?? '').trim().toLowerCase();
    if (!kind || kind === 'compact_continue') continue;
    if (!isMeaningfulInboxDeliveryKind(kind) || isSyntheticInboxKind(kind)) continue;
    const payload = asObj(m.payload);
    if (payload?.cancelled === true || payload?.cc === true) continue;
    const target = (m.targetActorId ?? '').trim();
    if (!target) continue;
    const isScheduled =
      Boolean(payload?.when) ||
      Boolean(payload?._schedule) ||
      (typeof m.deliverAt === 'number' && typeof m.createdAt === 'number' && m.deliverAt > m.createdAt + 1_000);
    if (target === actorId && (isScheduled || kind !== 'issue_say')) continue;
    if (!extractOutboundDeliveryText(m).trim()) continue;
    out.push(m);
  }
  return out;
}

function clipOutboundBodyUtf8Safe(text: string, maxBytes: number, refId?: string): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  if (refId && maxBytes >= CONTINUITY_HEAD_TAIL_MIN_BODY_BYTES) {
    return clipBodyHeadTailUtf8Safe(text, maxBytes, refId);
  }
  const compact = text.replace(/\s+/g, ' ').trim();
  const compactBuf = Buffer.from(compact, 'utf8');
  if (compactBuf.length <= maxBytes) return compact;
  if (maxBytes >= OUTBOUND_INLINE_HEAD_TAIL_MIN_BYTES) {
    const sep = ' … ';
    const sepBytes = Buffer.byteLength(sep, 'utf8');
    const contentBudget = maxBytes - sepBytes;
    const headBudget = Math.floor(contentBudget * 0.6);
    const tailBudget = contentBudget - headBudget;
    const head = sliceUtf8HeadBuf(compactBuf, headBudget).toString('utf8').trimEnd();
    const tail = sliceUtf8TailBuf(compactBuf, tailBudget).toString('utf8').trimStart();
    const joined = `${head}${sep}${tail}`;
    if (Buffer.byteLength(joined, 'utf8') <= maxBytes) return joined;
  }
  if (maxBytes >= 4) {
    const ellipsis = '…';
    const target = maxBytes - Buffer.byteLength(ellipsis, 'utf8');
    return `${sliceUtf8HeadBuf(compactBuf, target).toString('utf8').trimEnd()}${ellipsis}`;
  }
  return sliceUtf8HeadBuf(compactBuf, maxBytes).toString('utf8');
}

export interface ComposeAssistantOutboundSummaryOptions {
  readonly actorId: string;
  readonly primaryText?: string | null;
  readonly fallbackReplyText?: string | null;
  readonly syntheticFallbackText?: string | null;
  readonly outboundDeliveries: readonly InboxRecord[];
  readonly maxBytes?: number;
}

export interface ComposeAssistantOutboundSummaryResult {
  readonly summary: string;
  readonly includedOutbound: boolean;
  readonly includedCount: number;
  readonly omittedCount: number;
}

interface PreparedOutboundItem {
  readonly index: number;
  readonly seq: number;
  readonly action: 'post' | 'issue_say' | 'delegate';
  readonly target: string;
  readonly issueId: string | null;
  readonly inboxId: string;
  readonly weight: number;
  readonly cleanText: string;
  readonly normText: string;
  readonly headerBase: string;
  dedupNote?: string;
}

function formatOutboundOverflowDigest(omitted: readonly PreparedOutboundItem[], maxBytes: number): string {
  if (omitted.length === 0 || maxBytes <= 0) return '';
  const labels: string[] = [];
  for (const item of omitted.slice(0, 6)) {
    labels.push(item.issueId ? `to=${item.target}(${item.issueId})` : `to=${item.target}`);
  }
  const suffix = omitted.length > labels.length ? ', …' : '';
  const full = `…[omitted ${omitted.length} earlier outbound ${omitted.length === 1 ? 'delivery' : 'deliveries'}: ${labels.join(', ')}${suffix}; inspect via ctx search/show]…`;
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full;
  const compact = `…[omitted ${omitted.length} outbound; ctx search/show]…`;
  return Buffer.byteLength(compact, 'utf8') <= maxBytes
    ? compact
    : clipOutboundBodyUtf8Safe(compact, maxBytes);
}

/**
 * Composes a bounded, deduplicated, secret/path-sanitized assistant turn summary that preserves
 * substantive outbound `ctx post` / `ctx issue say` / `ctx delegate` deliveries across
 * post-compact native CLI session switches (`<session-continuity-recovery>`).
 */
export function composeAssistantOutboundSummary(
  opts: ComposeAssistantOutboundSummaryOptions,
): ComposeAssistantOutboundSummaryResult {
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES;
  const filtered = filterSubstantiveOutboundDeliveries(opts.outboundDeliveries, opts.actorId);
  const items: PreparedOutboundItem[] = [];
  for (let i = 0; i < filtered.length; i += 1) {
    const m = filtered[i]!;
    const cleanText = sanitizeContinuitySummaryText(extractOutboundDeliveryText(m)).trim();
    if (!cleanText) continue;
    const normKind = (m.kind ?? '').trim().toLowerCase();
    const action: PreparedOutboundItem['action'] =
      normKind === 'issue_say' ? 'issue_say' : normKind === 'delegate' || normKind === 'goal' ? 'delegate' : 'post';
    const target = m.targetActorId.trim();
    const issueId = extractNormalizedIssueRef(m);
    const inboxId = `inbox:${target}:${m.seq}`;
    const isOwnerTarget = target === 'user' || target === 'owner' || target.startsWith('im:');
    const weight = isOwnerTarget ? 3 : action === 'post' || action === 'issue_say' ? 2 : 1;
    const headerParts = [`outbound ${action}`, `to=${target}`];
    if (issueId) headerParts.push(`issue=${issueId}`);
    headerParts.push(`id=${inboxId}`);
    items.push({
      index: items.length,
      seq: m.seq,
      action,
      target,
      issueId,
      inboxId,
      weight,
      cleanText,
      normText: normalizeForOutboundDedup(cleanText),
      headerBase: headerParts.join(' '),
    });
  }

  if (items.length === 0) {
    const fallback = opts.fallbackReplyText ?? opts.primaryText ?? '';
    return {
      summary: sanitizePersistedAssistantSummary(fallback, maxBytes),
      includedOutbound: false,
      includedCount: 0,
      omittedCount: 0,
    };
  }

  const rawPrimary = (opts.primaryText ?? '').trim();
  const syntheticTrimmed = (opts.syntheticFallbackText ?? '').trim();
  const isSyntheticPrimary =
    !rawPrimary ||
    (syntheticTrimmed.length > 0 && rawPrimary === syntheticTrimmed) ||
    SYNTHETIC_COMPLETED_REPLY_RE.test(rawPrimary);
  const cleanPrimary = isSyntheticPrimary ? '' : sanitizeContinuitySummaryText(rawPrimary).trim();
  const normPrimary = normalizeForOutboundDedup(cleanPrimary);

  // Deduplicate between primaryText and outbound deliveries, and across identical outbound bodies.
  const primarySubsumedByOutbound =
    normPrimary.length > 0 &&
    items.some(
      (it) =>
        it.normText === normPrimary ||
        (normPrimary.length >= OUTBOUND_DEDUP_SUBSTRING_MIN_CHARS && it.normText.includes(normPrimary)),
    );
  const effectivePrimary = primarySubsumedByOutbound ? '' : cleanPrimary;

  const seenBodies = new Map<string, string>();
  for (const it of items) {
    if (
      effectivePrimary &&
      (normPrimary === it.normText ||
        (it.normText.length >= OUTBOUND_DEDUP_SUBSTRING_MIN_CHARS && normPrimary.includes(it.normText)))
    ) {
      it.dedupNote = 'same content as above';
      continue;
    }
    if (it.normText.length >= OUTBOUND_DEDUP_SUBSTRING_MIN_CHARS) {
      const priorId = seenBodies.get(it.normText);
      if (priorId) {
        it.dedupNote = `same content as ${priorId}`;
        continue;
      }
      seenBodies.set(it.normText, it.inboxId);
    }
  }

  // Select up to MAX_OUTBOUND_SUMMARY_DETAILED_ITEMS, prioritizing owner/parent replies then newest.
  let selected: PreparedOutboundItem[] = [...items];
  const omitted: PreparedOutboundItem[] = [];
  if (selected.length > MAX_OUTBOUND_SUMMARY_DETAILED_ITEMS) {
    const ranked = [...selected].sort((a, b) => b.weight - a.weight || b.index - a.index);
    const keepSet = new Set(ranked.slice(0, MAX_OUTBOUND_SUMMARY_DETAILED_ITEMS).map((it) => it.index));
    const kept: PreparedOutboundItem[] = [];
    for (const it of selected) {
      if (keepSet.has(it.index)) kept.push(it);
      else omitted.push(it);
    }
    selected = kept;
  }

  const sepBytes = 2; // '\n\n'
  const headerBytesFor = (it: PreparedOutboundItem): number =>
    it.dedupNote
      ? Buffer.byteLength(`[${it.headerBase} (${it.dedupNote})]`, 'utf8')
      : Buffer.byteLength(`[${it.headerBase}]\n`, 'utf8');

  // Trim lowest-priority/oldest items if fixed headers alone cannot fit inside maxBytes.
  const minBodyReservePerItem = 24;
  while (selected.length > 1) {
    const digestReserve = omitted.length > 0 ? Math.min(200, Math.floor(maxBytes * 0.2)) + sepBytes : 0;
    const fixedHeaders =
      selected.reduce((sum, it) => sum + headerBytesFor(it) + (it.dedupNote ? 0 : minBodyReservePerItem), 0) +
      Math.max(0, selected.length - 1) * sepBytes;
    if (fixedHeaders + digestReserve <= maxBytes) break;
    // Evict lowest-weight oldest item into omitted.
    let evictPos = 0;
    for (let i = 1; i < selected.length; i += 1) {
      if (selected[i]!.weight < selected[evictPos]!.weight) evictPos = i;
    }
    const [evicted] = selected.splice(evictPos, 1);
    if (evicted) omitted.push(evicted);
  }
  omitted.sort((a, b) => a.index - b.index);

  let remainingBudget = maxBytes;
  const overflowDigest =
    omitted.length > 0 ? formatOutboundOverflowDigest(omitted, Math.min(240, Math.floor(maxBytes * 0.25))) : '';
  if (overflowDigest) {
    remainingBudget = Math.max(0, remainingBudget - Buffer.byteLength(overflowDigest, 'utf8') - sepBytes);
  }

  const hasSubstantiveBodies = selected.some((it) => !it.dedupNote);
  const receiptOnlyBytes =
    selected.reduce((sum, it) => sum + headerBytesFor(it), 0) + Math.max(0, selected.length - 1) * sepBytes;
  let renderedPrimary = '';
  if (effectivePrimary && remainingBudget > 32) {
    const primaryShare = hasSubstantiveBodies
      ? selected.length > 4
        ? Math.min(512, Math.floor(remainingBudget * 0.2))
        : Math.floor(remainingBudget * 0.25)
      : Math.max(256, remainingBudget - receiptOnlyBytes - sepBytes);
    const primaryCap = Math.min(Math.max(0, remainingBudget - sepBytes), Math.max(0, primaryShare));
    if (primaryCap >= 24) {
      renderedPrimary = clipOutboundBodyUtf8Safe(effectivePrimary, primaryCap);
      remainingBudget = Math.max(0, remainingBudget - Buffer.byteLength(renderedPrimary, 'utf8') - sepBytes);
    }
  }

  const sepTotal = Math.max(0, selected.length - 1) * sepBytes;
  const fixedHeaderTotal = selected.reduce((sum, it) => sum + headerBytesFor(it), 0);
  const bodyPoolBytes = Math.max(0, remainingBudget - sepTotal - fixedHeaderTotal);

  const bodyItems = selected
    .map((it, selIdx) => ({
      selIdx,
      weight: it.weight,
      rawBodyBytes: it.dedupNote ? 0 : Buffer.byteLength(it.cleanText, 'utf8'),
    }))
    .filter((b) => b.rawBodyBytes > 0);

  const allocated = new Map<number, number>();
  const unresolved = new Set(bodyItems.map((_, idx) => idx));
  let pool = bodyPoolBytes;
  while (unresolved.size > 0 && pool > 0) {
    let weightSum = 0;
    for (const idx of unresolved) weightSum += bodyItems[idx]!.weight;
    let anySatisfied = false;
    for (const idx of [...unresolved]) {
      const bi = bodyItems[idx]!;
      const share = Math.floor((pool * bi.weight) / weightSum);
      if (bi.rawBodyBytes <= share) {
        allocated.set(bi.selIdx, bi.rawBodyBytes);
        pool -= bi.rawBodyBytes;
        unresolved.delete(idx);
        anySatisfied = true;
      }
    }
    if (!anySatisfied) {
      const rem = [...unresolved];
      let distributed = 0;
      for (let k = 0; k < rem.length; k += 1) {
        const bi = bodyItems[rem[k]!]!;
        const share =
          k === rem.length - 1
            ? Math.max(0, pool - distributed)
            : Math.floor((pool * bi.weight) / weightSum);
        allocated.set(bi.selIdx, share);
        distributed += share;
      }
      break;
    }
  }

  const blocks: string[] = [];
  if (renderedPrimary) blocks.push(renderedPrimary);
  if (overflowDigest) blocks.push(overflowDigest);
  for (let i = 0; i < selected.length; i += 1) {
    const it = selected[i]!;
    if (it.dedupNote) {
      blocks.push(`[${it.headerBase} (${it.dedupNote})]`);
      continue;
    }
    const bodyBudget = allocated.get(i) ?? 0;
    if (bodyBudget <= 0) {
      blocks.push(`[${it.headerBase}]`);
      continue;
    }
    const clippedBody = clipOutboundBodyUtf8Safe(it.cleanText, bodyBudget, it.inboxId);
    blocks.push(`[${it.headerBase}]\n${clippedBody}`);
  }

  let assembled = blocks.join('\n\n');
  if (Buffer.byteLength(assembled, 'utf8') > maxBytes) {
    assembled = clipOutboundBodyUtf8Safe(assembled, maxBytes);
  }
  return {
    summary: assembled,
    includedOutbound: true,
    includedCount: selected.length,
    omittedCount: omitted.length,
  };
}

function resolveLegacyAssistantOutboundBackfill(
  store: ReadOnlyLocalStore,
  actorId: string,
  orderedMsgs: readonly MessageMetaRecord[],
  boundary: string | null,
  scannedMsgs: readonly MessageMetaRecord[],
  excludedTurnIds: ReadonlySet<string>,
  excludeMessageIds?: ReadonlySet<string>,
): Map<string, InboxRecord[]> {
  const backfillByMsgId = new Map<string, InboxRecord[]>();
  if (typeof store.inbox?.sentSince !== 'function') return backfillByMsgId;

  const eligibleAssistants: MessageMetaRecord[] = [];
  let needsLegacyLookup = false;
  for (const m of orderedMsgs) {
    if (
      !m ||
      excludeMessageIds?.has(m.id) ||
      m.role !== 'assistant' ||
      m.kind === 'compact' ||
      m.kind === 'turn_interrupted' ||
      m.meta?.compactedInTurn === true ||
      m.meta?.compactConflict === true ||
      m.meta?.staleContextConflict === true ||
      (m.turnId ? excludedTurnIds.has(m.turnId) : false) ||
      m.meta?.failed === true ||
      m.meta?.aborted === true ||
      Boolean(m.meta?.turnRetry) ||
      m.meta?.zeroDeliveryGuard === true
    ) {
      continue;
    }
    eligibleAssistants.push(m);
    if (m.meta?.outboundSummaryIncluded !== true) needsLegacyLookup = true;
  }
  if (!needsLegacyLookup || eligibleAssistants.length === 0) return backfillByMsgId;

  const compactMsg = boundary
    ? scannedMsgs.findLast((m) => m.id === boundary) ??
      (typeof store.messages.get === 'function' ? store.messages.get(boundary) : undefined)
    : undefined;
  let sinceMs =
    compactMsg && typeof compactMsg.createdAt === 'number' && Number.isFinite(compactMsg.createdAt)
      ? compactMsg.createdAt
      : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(sinceMs)) {
    for (const m of orderedMsgs) {
      if (typeof m.createdAt === 'number' && Number.isFinite(m.createdAt)) {
        const dur =
          typeof m.meta?.durationMs === 'number' && Number.isFinite(m.meta.durationMs) && m.meta.durationMs > 0
            ? m.meta.durationMs
            : 0;
        const candidateStart = Math.max(0, m.createdAt - dur - 2_000);
        if (candidateStart < sinceMs) sinceMs = candidateStart;
      }
    }
  }
  if (!Number.isFinite(sinceMs)) sinceMs = 0;

  const sentRows = filterSubstantiveOutboundDeliveries(store.inbox.sentSince(actorId, sinceMs), actorId);
  if (sentRows.length === 0) return backfillByMsgId;

  const claimedSeqs = new Set<number>();

  // Pass 1: exact payload.turnId match (also reserves rows already covered by outboundSummaryIncluded turns).
  for (const m of eligibleAssistants) {
    const turnId = typeof m.turnId === 'string' && m.turnId.trim() ? m.turnId.trim() : null;
    if (!turnId) continue;
    const matched: InboxRecord[] = [];
    for (const r of sentRows) {
      if (claimedSeqs.has(r.seq)) continue;
      const msgTurnId = typeof r.payload?.turnId === 'string' && r.payload.turnId.trim() ? r.payload.turnId.trim() : null;
      if (msgTurnId === turnId) {
        claimedSeqs.add(r.seq);
        matched.push(r);
      }
    }
    if (matched.length > 0 && m.meta?.outboundSummaryIncluded !== true) {
      backfillByMsgId.set(m.id, matched);
    }
  }

  // Pass 2: timestamp-window match for legacy rows lacking payload.turnId.
  let prevBoundaryTs =
    compactMsg && typeof compactMsg.createdAt === 'number' && Number.isFinite(compactMsg.createdAt)
      ? compactMsg.createdAt
      : 0;
  for (let i = 0; i < eligibleAssistants.length; i += 1) {
    const m = eligibleAssistants[i]!;
    const dur =
      typeof m.meta?.durationMs === 'number' && Number.isFinite(m.meta.durationMs) && m.meta.durationMs >= 0
        ? m.meta.durationMs
        : null;
    const windowStart = dur !== null ? Math.max(prevBoundaryTs, m.createdAt - dur - 2_000) : prevBoundaryTs;
    const nextAssistant = eligibleAssistants[i + 1];
    const windowEnd = nextAssistant
      ? Math.min(m.createdAt + 1_000, Math.max(m.createdAt, nextAssistant.createdAt - 1))
      : m.createdAt + 1_000;
    const matched: InboxRecord[] = [];
    for (const r of sentRows) {
      if (claimedSeqs.has(r.seq)) continue;
      const msgTurnId = typeof r.payload?.turnId === 'string' && r.payload.turnId.trim() ? r.payload.turnId.trim() : null;
      if (msgTurnId) continue; // Never steal a row stamped with a different turnId.
      if (r.createdAt >= windowStart && r.createdAt <= windowEnd) {
        claimedSeqs.add(r.seq);
        matched.push(r);
      }
    }
    if (matched.length > 0 && m.meta?.outboundSummaryIncluded !== true) {
      const existing = backfillByMsgId.get(m.id);
      backfillByMsgId.set(m.id, existing ? [...existing, ...matched] : matched);
    }
    if (typeof m.createdAt === 'number' && Number.isFinite(m.createdAt)) {
      prevBoundaryTs = Math.max(prevBoundaryTs, m.createdAt);
    }
  }

  return backfillByMsgId;
}

export function buildAgyContinuityHistory(
  store: ReadOnlyLocalStore,
  actorId: string,
  opts: {
    compactBoundary?: string;
    excludeMessageIds?: ReadonlySet<string>;
    priorityInboxSeqs?: readonly number[];
    maxBytes?: number;
    contextWindowTokens?: number;
    onTruncation?: (info: PromptTruncationInfo) => void;
  } = {},
): string | null {
  const msgs = readRecentActorMessagesAsc(store, actorId, RECENT_CONTINUITY_SCAN_LIMIT, CONTINUITY_HISTORY_KINDS);
  const boundary = opts.compactBoundary && opts.compactBoundary !== 'genesis' ? opts.compactBoundary : null;
  let startIdx = 0;
  if (boundary) {
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      if (msgs[i]?.id === boundary) { startIdx = i + 1; break; }
    }
  }
  const orderedMsgs: typeof msgs = [];
  const seenIds = new Set<string>();
  // The view can extend beyond the recent-message scan, including turns
  // preserved above a compact watermark. A legacy sweep deactivated that
  // window as one batch. Match its stamp instead of replaying discarded rows.
  const activeView = store.view.entries(actorId, true);
  const view = boundary && !activeView.some(e => e.entryId === boundary)
    ? store.view.entries(actorId, false)
    : activeView;
  const compactView = boundary ? view.find(ve => ve.entryId === boundary) : undefined;
  if (!boundary || compactView) {
    const msgById = new Map(msgs.map((m) => [m.id, m]));
    for (const ve of view) {
      if (compactView && (ve.position <= compactView.position ||
          (!ve.active && ve.updatedAt !== compactView.updatedAt))) continue;
      const m = msgById.get(ve.entryId) ?? store.messages.get?.(ve.entryId);
      if (m && m.actorId === actorId && !seenIds.has(m.id)) {
        seenIds.add(m.id);
        orderedMsgs.push(m);
      }
    }
  }
  for (let i = startIdx; i < msgs.length; i += 1) {
    const m = msgs[i];
    if (m && !seenIds.has(m.id)) {
      seenIds.add(m.id);
      orderedMsgs.push(m);
    }
  }

  const stopped = new Set<string>();
  const excludedTurnIds = new Set<string>();
  for (const m of orderedMsgs) {
    if (m.meta?.senderId === 'user' && typeof m.meta.stopDiscoveryId === 'string') stopped.add(m.meta.stopDiscoveryId);
    if (
      m &&
      m.turnId &&
      (m.meta?.compactedInTurn === true || m.meta?.compactConflict === true || m.meta?.staleContextConflict === true)
    ) {
      excludedTurnIds.add(m.turnId);
    }
  }
  const prioritySeqSet = new Set<number>();
  if (opts.priorityInboxSeqs) {
    for (const seq of opts.priorityInboxSeqs) {
      if (typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) {
        prioritySeqSet.add(Math.floor(seq));
      }
    }
  }
  const legacyOutboundBackfill = resolveLegacyAssistantOutboundBackfill(
    store,
    actorId,
    orderedMsgs,
    boundary,
    msgs,
    excludedTurnIds,
    opts.excludeMessageIds,
  );
  const candidates: Array<{ id: string; header: string; rawText: string; rawFormatted: string; priority: boolean }> = [];
  for (const m of orderedMsgs) {
    if (
      !m ||
      opts.excludeMessageIds?.has(m.id) ||
      m.kind === 'compact' ||
      m.kind === 'turn_interrupted' ||
      m.meta?.compactedInTurn === true ||
      m.meta?.compactConflict === true ||
      m.meta?.staleContextConflict === true ||
      (m.turnId ? excludedTurnIds.has(m.turnId) : false) ||
      m.meta?.failed === true ||
      m.meta?.aborted === true ||
      Boolean(m.meta?.turnRetry)
    ) {
      continue;
    }
    const isNote = m.kind === 'note' && m.meta?.systemPin !== true;
    if (m.role !== 'user' && m.role !== 'assistant' && !isNote) continue;
    const isZeroDeliveryGuardTurn = m.role === 'assistant' && m.meta?.zeroDeliveryGuard === true;
    let rawText = isZeroDeliveryGuardTurn
      ? formatZeroDeliveryGuardStub(m.id, nonEmpty(m.meta?.zeroDeliveryReason))
      : isNote
        ? (nonEmpty(m.meta?.content) ?? nonEmpty(m.summary))
        : nonEmpty(m.summary);
    if (m.role === 'assistant' && !isZeroDeliveryGuardTurn) {
      const matchedOutbound = legacyOutboundBackfill.get(m.id);
      if (matchedOutbound && matchedOutbound.length > 0) {
        const composed = composeAssistantOutboundSummary({
          actorId,
          primaryText: rawText,
          fallbackReplyText: rawText,
          outboundDeliveries: matchedOutbound,
          maxBytes: MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
        });
        rawText = nonEmpty(composed.summary);
      }
    }
    if (!rawText) continue;
    const sender = m.role === 'user' && typeof m.meta?.senderId === 'string' ? m.meta.senderId.trim() : '';
    const inboxKind = m.role === 'user' && typeof m.meta?.inboxKind === 'string' ? m.meta.inboxKind.trim() : '';
    if (sender === 'user' && inboxKind === 'user_message') rawText += discoveryHistory(m.meta?.discovery, stopped);
    const rawIssue =
      (typeof m.meta?.issueId === 'string' && /^I\d+$/i.test(m.meta.issueId.trim()) ? m.meta.issueId.trim() : '') ||
      (typeof m.meta?.issue === 'string' && /^I\d+$/i.test(m.meta.issue.trim()) ? m.meta.issue.trim() : '') ||
      (typeof m.meta?.refId === 'string' && /^I\d+$/i.test(m.meta.refId.trim()) ? m.meta.refId.trim() : '');
    const extra: string[] = [];
    if (inboxKind) extra.push(`type=${inboxKind}`);
    if (rawIssue) extra.push(`issue=${rawIssue}`);
    const header = formatInlineMessageHeader({
      kind: isNote ? 'note' : m.role,
      id: m.id,
      from: sender || undefined,
      ...(extra.length > 0 ? { extra } : {}),
    });
    const metaSeq =
      typeof m.meta?.inboxSeq === 'number' && Number.isFinite(m.meta.inboxSeq) ? Math.floor(m.meta.inboxSeq) : null;
    const idSeqMatch = /^inbox:(?:[^:]+:)?(\d+)$/.exec(m.id);
    const idSeq = idSeqMatch ? Number.parseInt(idSeqMatch[1]!, 10) : null;
    const priority =
      prioritySeqSet.size > 0 &&
      ((metaSeq !== null && prioritySeqSet.has(metaSeq)) || (idSeq !== null && prioritySeqSet.has(idSeq)));
    candidates.push({
      id: m.id,
      header,
      rawText,
      rawFormatted: `${header}\n${rawText}`,
      priority,
    });
  }

  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0
      ? Math.floor(opts.maxBytes)
      : resolveContinuityHistoryMaxBytes(opts.contextWindowTokens);
  if (maxBytes === 0) {
    if (candidates.length > 0 && opts.onTruncation) {
      const rawBytes = Buffer.byteLength(candidates.map((c) => c.rawFormatted).join('\n\n'), 'utf8');
      opts.onTruncation({
        truncated: true,
        rawBytes,
        keptBytes: 0,
        droppedEntries: candidates.length,
        sources: ['continuity_history'],
      });
    }
    return null;
  }

  const kept: Array<{ id: string; text: string; bytes: number; clipped: boolean }> = [];
  let keptClippedEntries = 0;
  let trimmedSingleEntry = false;
  let totalBytes = 0;
  const sepBytes = 2; // '\n\n'
  const perItemShareCap = Math.floor(maxBytes * 0.25);

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const entry = candidates[i]!;
    const distFromEnd = candidates.length - 1 - i;
    const isHotTail = distFromEnd < CONTINUITY_HOT_TAIL_COUNT || entry.priority;
    const tierCap = isHotTail ? CONTINUITY_HOT_TAIL_ITEM_MAX_BYTES : CONTINUITY_WARM_MIDDLE_ITEM_MAX_BYTES;
    const itemCap = candidates.length > 1 ? Math.min(tierCap, perItemShareCap) : maxBytes;
    const prefix = `${entry.header}\n`;
    const prefixBytes = Buffer.byteLength(prefix, 'utf8');

    let item: string;
    let itemClipped: boolean;
    if (prefixBytes < itemCap) {
      const clippedBody = clipBodyHeadTailUtf8Safe(entry.rawText, itemCap - prefixBytes, entry.id);
      item = `${prefix}${clippedBody}`;
      itemClipped = clippedBody !== entry.rawText;
    } else if (kept.length === 0) {
      item =
        prefixBytes < maxBytes
          ? `${prefix}${clipBodyHeadTailUtf8Safe(entry.rawText, maxBytes - prefixBytes, entry.id)}`
          : trimHeadToUtf8Bytes(entry.rawFormatted, maxBytes);
      itemClipped = item !== entry.rawFormatted;
      trimmedSingleEntry = true;
    } else {
      break;
    }

    if (!item) break;
    const itemBytes = Buffer.byteLength(item, 'utf8');
    const nextBytes = kept.length > 0 ? totalBytes + sepBytes + itemBytes : itemBytes;
    if (kept.length > 0 && nextBytes > maxBytes) {
      break;
    }
    kept.unshift({ id: entry.id, text: item, bytes: itemBytes, clipped: itemClipped });
    if (itemClipped) keptClippedEntries += 1;
    totalBytes = nextBytes;
  }

  let gapAnchor: string | null = null;
  let droppedEntries = Math.max(0, candidates.length - kept.length);
  if (droppedEntries > 0 && kept.length > 0) {
    let anchor = formatContinuityGapAnchor(droppedEntries, kept[0]!.id);
    let anchorBytes = Buffer.byteLength(anchor, 'utf8');
    while (kept.length > 1 && anchorBytes + sepBytes + totalBytes > maxBytes) {
      const evicted = kept.shift()!;
      totalBytes = Math.max(0, totalBytes - evicted.bytes - sepBytes);
      if (evicted.clipped) keptClippedEntries -= 1;
      droppedEntries += 1;
      anchor = formatContinuityGapAnchor(droppedEntries, kept[0]!.id);
      anchorBytes = Buffer.byteLength(anchor, 'utf8');
    }
    if (anchorBytes + sepBytes + totalBytes <= maxBytes) {
      gapAnchor = anchor;
      totalBytes += anchorBytes + sepBytes;
    }
  }

  const bodyParts = kept.map((k) => k.text);
  const result =
    bodyParts.length > 0
      ? gapAnchor
        ? `${gapAnchor}\n\n${bodyParts.join('\n\n')}`
        : bodyParts.join('\n\n')
      : null;
  if (candidates.length > 0 && opts.onTruncation) {
    const rawBytes = Buffer.byteLength(candidates.map((c) => c.rawFormatted).join('\n\n'), 'utf8');
    const keptBytes = result ? Buffer.byteLength(result, 'utf8') : 0;
    if (droppedEntries > 0 || keptClippedEntries > 0 || trimmedSingleEntry || keptBytes < rawBytes) {
      opts.onTruncation({
        truncated: true,
        rawBytes,
        keptBytes,
        droppedEntries,
        sources: ['continuity_history'],
      });
    }
  }
  return result;
}

function collectFailureTextCandidates(res: {
  text?: string;
  error?: string;
  stderr?: string;
  events?: readonly Record<string, unknown>[];
}): string[] {
  const candidates: string[] = [];
  if (typeof res.stderr === 'string' && res.stderr.trim()) candidates.push(res.stderr);
  if (typeof res.error === 'string' && res.error.trim()) candidates.push(res.error);
  if (typeof res.text === 'string' && res.text.trim()) candidates.push(res.text);
  for (const ev of res.events ?? []) {
    const e = asObj(ev);
    if (!e) continue;
    if (typeof e.message === 'string' && e.message.trim()) candidates.push(e.message);
    const failure = asObj(e.failure);
    if (failure && typeof failure.message === 'string' && failure.message.trim()) candidates.push(failure.message);
    const data = asObj(e.data);
    if (data) {
      if (typeof data.error === 'string' && data.error.trim()) candidates.push(data.error);
      if (typeof data.message === 'string' && data.message.trim()) candidates.push(data.message);
      const nr = asObj(data.result);
      if (nr && typeof nr.error === 'string' && nr.error.trim()) candidates.push(nr.error);
    }
  }
  return candidates;
}

/**
 * Detects Codex multi-process session lock contention (`-32600: thread <id> already has an active writer`
 * / OAR `SessionUnavailableError { reason: 'in_use' }` / `code: 'session_in_use'`).
 */
export function isSessionInUseFailure(res: {
  exitCode?: number | null;
  code?: string | null;
  reason?: string | null;
  text?: string;
  error?: string;
  stderr?: string;
  events?: readonly Record<string, unknown>[];
}): boolean {
  if (res.exitCode === 0) return false;
  if (res.code?.trim().toLowerCase() === 'session_in_use') return true;
  if (res.reason?.trim().toLowerCase() === 'in_use') return true;
  return collectFailureTextCandidates(res).some((s) => SESSION_IN_USE_RE.test(s));
}

export function resolveSessionInUseRetryDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LEAF_SESSION_IN_USE_RETRY_DELAY_MS?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(10_000, parsed);
  }
  return 350;
}

export function waitAbortableMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isResumeSessionNotFoundFailure(res: {
  exitCode?: number | null;
  code?: string | null;
  reason?: string | null;
  text?: string;
  error?: string;
  stderr?: string;
  events?: readonly Record<string, unknown>[];
}): boolean {
  if (res.exitCode === 0) return false;
  if (isSessionInUseFailure(res)) return false;
  const normCode = res.code?.trim().toLowerCase();
  if (normCode && RESUME_SESSION_NOT_FOUND_CODES.has(normCode)) return true;
  const normReason = res.reason?.trim().toLowerCase();
  if (normReason && RESUME_SESSION_NOT_FOUND_REASONS.has(normReason)) return true;
  for (const ev of res.events ?? []) {
    const e = asObj(ev);
    if (!e) continue;
    const evCode = typeof e.code === 'string' ? e.code.trim().toLowerCase() : '';
    if (evCode && RESUME_SESSION_NOT_FOUND_CODES.has(evCode)) return true;
    const evReason = typeof e.reason === 'string' ? e.reason.trim().toLowerCase() : '';
    if (evReason && RESUME_SESSION_NOT_FOUND_REASONS.has(evReason)) return true;
    const failure = asObj(e.failure);
    if (failure) {
      const fCode = typeof failure.code === 'string' ? failure.code.trim().toLowerCase() : '';
      if (fCode && RESUME_SESSION_NOT_FOUND_CODES.has(fCode)) return true;
    }
  }
  return collectFailureTextCandidates(res).some((s) => RESUME_SESSION_NOT_FOUND_RE.test(s));
}

export function normalizeDelegatePromptModel(rawModel: string | null | undefined): string {
  const trimmed = (rawModel ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase().startsWith('delegate:')) {
    const rawSpec = trimmed.slice('delegate:'.length).trim();
    const slashIdx = rawSpec.indexOf('/');
    if (slashIdx !== -1) {
      const afterSlash = rawSpec.slice(slashIdx + 1).trim();
      if (afterSlash) return afterSlash;
    }
  }
  return trimmed;
}

export function resolveWorkerPromptMetadata(
  actor: ActorRecord,
  store: ReadOnlyLocalStore,
  explicit?: { workerScope?: string; sandboxMode?: string | null },
): { workerScope?: string } {
  if (actor.kind !== 'worker') return {};
  let peeked: ReturnType<ReadOnlyLocalStore['inbox']['peek']> = [];
  try {
    peeked = store.inbox.peek(actor.id, 64);
  } catch {
    peeked = [];
  }
  if (explicit?.workerScope?.trim()) {
    return { workerScope: explicit.workerScope.trim() };
  }
  const wt = resolveDelegateWorktreePaths(actor, peeked, store);
  const workerScope = formatWorkerScope({
    worktreeBranch: wt.branch,
    workDir: actor.workDir ?? wt.worktreeRoot,
    writeScope: wt.writeScope,
    sandboxMode: explicit?.sandboxMode ?? undefined,
  });
  return { workerScope };
}

export function buildDelegateResumeRecoveryPrompt(
  store: ReadOnlyLocalStore,
  actorId: string,
  prompt: string,
  opts?: {
    switchedRuntime?: boolean;
    previousRuntimeId?: string | null;
    newRuntimeId?: string | null;
    compactBoundary?: string;
    contextWindowTokens?: number;
    sandboxMode?: string | null;
    env?: NodeJS.ProcessEnv;
    onTruncation?: (info: PromptTruncationInfo) => void;
  },
): string {
  const compactBoundary = opts?.compactBoundary ?? findLatestCompactId(store, actorId);
  const compactHandoff = compactBoundary !== 'genesis' ? assembleCompactHandoff(store, actorId, compactBoundary, { env: opts?.env }) : null;
  const compactMsg =
    compactBoundary !== 'genesis' && typeof store.messages.get === 'function'
      ? store.messages.get(compactBoundary)
      : undefined;
  const history = buildAgyContinuityHistory(store, actorId, {
    compactBoundary,
    ...(opts?.contextWindowTokens !== undefined ? { contextWindowTokens: opts.contextWindowTokens } : {}),
    onTruncation: opts?.onTruncation,
  });
  const reasonLine = opts?.switchedRuntime
    ? `Execution runtime switched (${opts.previousRuntimeId ?? 'previous'} -> ${opts.newRuntimeId ?? 'new'}); previous delegate CLI session could not be resumed in this fresh environment. Starting a clean session with recent conversation history below.`
    : 'Previous delegate CLI session could not be resumed in this fresh environment; starting a clean session with recent conversation history below.';
  const actor = store.actors.get(actorId);
  const needsSystemContext = Boolean(actor) && !prompt.includes('<leaf-system-context>');
  const systemBlock: string[] = [];
  if (needsSystemContext && actor) {
    const workerMeta = resolveWorkerPromptMetadata(actor, store, { sandboxMode: opts?.sandboxMode });
    const sys = buildSystemPrompt({
      actor,
      model: normalizeDelegatePromptModel(actor.model),
      store,
      env: opts?.env ?? process.env,
      runtimeMode: 'delegate',
      workerScope: workerMeta.workerScope,
      sandboxMode: opts?.sandboxMode,
      onTruncation: opts?.onTruncation,
    });
    systemBlock.push('<leaf-system-context>', sys, '</leaf-system-context>', '');
  }
  return [
    ...systemBlock,
    ...(compactHandoff
      ? [
          formatRecoveryNotice({
            reason: 'compact_handoff',
            boundary: compactBoundary,
            tsMs: compactMsg?.createdAt,
          }),
          '<compact-handoff>',
          compactHandoff,
          '</compact-handoff>',
          '',
        ]
      : []),
    formatRecoveryNotice({ reason: 'runtime_switch' }),
    '<session-continuity-recovery>',
    reasonLine,
    ...(history ? ['', history] : []),
    '</session-continuity-recovery>',
    '',
    prompt,
  ].join('\n');
}

export function augmentDelegateTurnPrompt(opts: {
  prompt: string;
  store: ReadOnlyLocalStore;
  actorId: string;
  actorKind?: string;
  compactBoundary: string;
  resumeSessionId: string | null;
  priorContextTokens: number;
  priorContextWindowTokens?: number;
  suggestCompactHint: boolean;
  alreadyHasRecovery?: boolean;
  compactAtTokens?: number;
  settingsPath?: string;
  policyFilePath?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  onTruncation?: (info: PromptTruncationInfo) => void;
}): string {
  const resolvedActorKind = (opts.actorKind ?? opts.store.actors.get(opts.actorId)?.kind ?? '').trim().toLowerCase();
  const isWorker = resolvedActorKind === 'worker';
  let tailPrompt = opts.prompt;
  if (opts.suggestCompactHint && !isWorker && !tailPrompt.includes('<sys kind="shift_rotation"')) {
    const shiftNotice = formatShiftRotationNotice();
    const sysEndIdx = tailPrompt.indexOf('</leaf-system-context>');
    if (sysEndIdx !== -1) {
      const splitAt = sysEndIdx + '</leaf-system-context>'.length;
      tailPrompt = `${tailPrompt.slice(0, splitAt)}\n\n${shiftNotice}${tailPrompt.slice(splitAt)}`;
    } else {
      tailPrompt = `${shiftNotice}\n\n${tailPrompt}`;
    }
  }
  let out = tailPrompt;
  if (
    !opts.resumeSessionId &&
    opts.compactBoundary !== 'genesis' &&
    !opts.alreadyHasRecovery &&
    !/^<compact-handoff>$/m.test(tailPrompt) &&
    !tailPrompt.includes('<session-continuity-recovery>')
  ) {
    const handoff = assembleCompactHandoff(opts.store, opts.actorId, opts.compactBoundary, { env: opts.env });
    const compactMsg =
      typeof opts.store.messages.get === 'function' ? opts.store.messages.get(opts.compactBoundary) : undefined;
    const continuity = buildAgyContinuityHistory(opts.store, opts.actorId, {
      compactBoundary: opts.compactBoundary,
      ...(opts.priorContextWindowTokens !== undefined ? { contextWindowTokens: opts.priorContextWindowTokens } : {}),
      onTruncation: opts.onTruncation,
    });
    const blocks: string[] = [
      ...(handoff
        ? [
            formatRecoveryNotice({
              reason: 'compact_handoff',
              boundary: opts.compactBoundary,
              tsMs: compactMsg?.createdAt,
            }),
            '<compact-handoff>',
            handoff,
            '</compact-handoff>',
          ]
        : []),
      ...(continuity
        ? [
            ...(handoff ? [''] : []),
            formatRecoveryNotice({ reason: 'runtime_switch' }),
            '<session-continuity-recovery>',
            'Recent post-compact conversation history restored below.',
            '',
            continuity,
            '</session-continuity-recovery>',
          ]
        : []),
    ];
    if (blocks.length > 0) out = `${blocks.join('\n')}\n\n${tailPrompt}`;
  } else if (opts.resumeSessionId) {
    const compactAtTokens = resolveRuntimeCompactAtTokens({
      explicit: opts.compactAtTokens,
      settingsPath: opts.settingsPath,
      policyFilePath: opts.policyFilePath,
      dbPath: opts.dbPath ?? opts.store.dbPath,
      env: opts.env,
    });
    const hint = consumeOneShotCompactHint({
      scopeKey: `${opts.dbPath ?? opts.store.dbPath ?? ''}::${opts.actorId}`,
      compactBoundary: opts.compactBoundary,
      currentTokens: opts.priorContextTokens,
      contextWindowTokens: opts.priorContextWindowTokens,
      compactAtTokens,
      externalCli: true,
    });
    const hintText = hint.hintText;
    if (hintText) {
      out = `${hintText}\n\n${tailPrompt}`;
    }
  }
  return out;
}
