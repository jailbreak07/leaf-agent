import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from '../../../../platform/src/index.ts';
import { putTrace, writeTraceBlobAtomic, type WrittenTraceBlob } from '../../store/cas.ts';
import { indexMessageMetaInTx } from '../../store/search-index-writer.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { assertRunningTurnAttemptInTx, isValidExecutionIdentity } from '../../scheduler/turn-attempts.ts';
import type { CompactCommitInput } from '../types.ts';
import { maybeTriggerCompactDream, type PrecomputedCompactDream } from './dream.ts';
import { allocateNextNoteId, assertNoteWriteTargetAllowed, execNoteCreate } from './note-pin.ts';
import {
  execInboxDrain,
  execInboxPost,
  execInboxSeen,
} from './context-inbox.ts';
import {
  makeCodedError,
  materializePendingKeepInboxEntries,
  normalizeCompactKeepIds,
  resolvePendingKeepInboxEntries,
  unpinTraceIfUnreferenced,
  type KernelHandlerContext,
} from './handler-context.ts';

export {
  execInboxDrain,
  execInboxPost,
  execInboxSeen,
  execNoteCreate,
};

import {
  makePermissionDeniedError,
  resolveCallerIdentity,
  selectActorHierarchyRow,
  type KernelCallerIdentity,
} from './subtree-authz.ts';

export function assertCompactCommitAuthorized(
  db: DatabaseSync,
  compact: CompactCommitInput,
  caller?: KernelCallerIdentity,
): string {
  const compactActorId =
    compact && typeof compact === 'object' && typeof compact.actorId === 'string'
      ? compact.actorId.trim()
      : '';
  const resolvedCaller = resolveCallerIdentity(db, caller);
  if (resolvedCaller && !resolvedCaller.isRoot) {
    const targetRow = compactActorId ? selectActorHierarchyRow(db, compactActorId) : undefined;
    const targetKind = targetRow?.kind?.trim().toLowerCase() ?? '';
    const isSelf = Boolean(compactActorId) && compactActorId === resolvedCaller.callerActorId;
    if (!compactActorId || compactActorId === 'root' || targetKind === 'root' || !isSelf) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot compact view for actor "${compactActorId || 'unknown'}"`,
      );
    }
  }
  return compactActorId;
}

/**
 * Pre-compresses and writes compact note CAS blobs strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export function preWriteCompactNoteBlobs(
  ctx: KernelHandlerContext,
  compact: CompactCommitInput,
  now: number = Date.now(),
  caller?: KernelCallerIdentity,
): Array<WrittenTraceBlob | null> {
  if (!ctx.tracesDir || !Array.isArray(compact.notes) || compact.notes.length === 0) {
    return [];
  }
  const compactActorId = typeof compact.actorId === 'string' ? compact.actorId.trim() : '';
  if (compactActorId && compact.idempotencyKey) {
    const idemKey = `compact:${compactActorId}:${compact.idempotencyKey}`;
    if (ctx.stmts.stmtSelectBatchIdem.get(idemKey)) {
      return [];
    }
  }
  const resolvedCaller = resolveCallerIdentity(ctx.db.raw, caller);
  const governanceActorId = resolvedCaller?.isRoot
    ? resolvedCaller.callerActorId
    : resolvedCaller?.callerActorId || compactActorId;
  for (const item of compact.notes) {
    const explicitId = typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : undefined;
    if (explicitId && compactActorId) {
      assertNoteWriteTargetAllowed(ctx, explicitId, compactActorId, governanceActorId, 'compact.commit');
    }
  }
  return compact.notes.map((item) =>
    typeof item?.content === 'string'
      ? writeTraceBlobAtomic(ctx.tracesDir!, item.content, now)
      : null,
  );
}

export type CompactKeepFilterReason = 'compact' | 'system_pin';

function classifyIneligibleKeepId(
  ctx: KernelHandlerContext,
  id: string,
  activeCompactEntryIds: ReadonlySet<string>,
): CompactKeepFilterReason | null {
  if (activeCompactEntryIds.has(id)) return 'compact';
  const row = ctx.stmts.stmtSelectMessageKeepHygiene.get(id) as
    | { kind?: string | null; meta?: string | null }
    | undefined;
  if (!row) return null;
  if (row.kind === 'compact') return 'compact';
  if (typeof row.meta === 'string' && row.meta.length > 0) {
    try {
      const parsed = JSON.parse(row.meta) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const systemPin = (parsed as Record<string, unknown>).systemPin;
        if (systemPin === true || systemPin === 1) {
          return 'system_pin';
        }
      }
    } catch {
      // ignore malformed meta JSON
    }
  }
  return null;
}

export function execCompactCommit(
  ctx: KernelHandlerContext,
  compact: CompactCommitInput,
  now: number,
  tx?: GroupCommitTx,
  precomputedDream?: PrecomputedCompactDream | null,
  caller?: KernelCallerIdentity,
  preWrittenNoteBlobs?: ReadonlyArray<WrittenTraceBlob | null>,
): {
  watermarkPos: number;
  activeWatermarkPos: number;
  keptIds: string[];
  keptCount: number;
  missingKeepIds: string[];
  filteredKeepIds: string[];
  filteredKeepCount: number;
  filteredKeepReasons?: Record<string, CompactKeepFilterReason>;
  deactivated: number;
  deactivatedCount: number;
  preservedCount: number;
  noteIds: string[];
  compactNoteId: string;
  contextGeneration: number;
  compactCount: number;
  dreamEvery: number;
  dreamTriggered: boolean;
  dreamActorId?: string;
  dreamSuppressedReason?: string;
  seq: number;
  idempotent?: boolean;
} {
  const normalizedActorId = assertCompactCommitAuthorized(ctx.db.raw, compact, caller);
  if (normalizedActorId && normalizedActorId !== compact.actorId) {
    compact = { ...compact, actorId: normalizedActorId };
  }
  const idemKey = compact.idempotencyKey
    ? `compact:${compact.actorId}:${compact.idempotencyKey}`
    : null;
  if (idemKey) {
    const existing = ctx.stmts.stmtSelectBatchIdem.get(idemKey) as
      | { actor_id: string; response_json: string }
      | undefined;
    if (existing) {
      const parsed = JSON.parse(existing.response_json) as {
        watermarkPos: number;
        activeWatermarkPos?: number;
        keptIds?: string[];
        keptCount?: number;
        missingKeepIds?: string[];
        filteredKeepIds?: string[];
        filteredKeepCount?: number;
        filteredKeepReasons?: Record<string, CompactKeepFilterReason>;
        deactivated: number;
        deactivatedCount: number;
        preservedCount: number;
        noteIds: string[];
        compactNoteId: string;
        contextGeneration?: number;
        compactCount?: number;
        dreamEvery?: number;
        dreamTriggered?: boolean;
        dreamActorId?: string;
        dreamSuppressedReason?: string;
        seq: number;
        _idemMeta?: { op?: string; turnId?: string | null; leaseEpoch?: number | null };
      };
      const meta = parsed._idemMeta;
      const actorMatches = existing.actor_id === compact.actorId;
      const opMatches = meta ? meta.op === 'compact.commit' : true;
      const cachedTurnId = typeof meta?.turnId === 'string' && meta.turnId.trim().length > 0 ? meta.turnId.trim() : null;
      const incomingHasTurnId = typeof compact.turnId === 'string' && compact.turnId.trim().length > 0;
      const incomingHasLeaseEpoch =
        typeof compact.leaseEpoch === 'number' &&
        Number.isInteger(compact.leaseEpoch) &&
        compact.leaseEpoch > 0;
      const incomingHasAnyExecField = compact.turnId !== undefined || compact.leaseEpoch !== undefined;
      const identityMatches =
        cachedTurnId !== null
          ? incomingHasTurnId && incomingHasLeaseEpoch && compact.turnId!.trim() === cachedTurnId
          : !incomingHasAnyExecField;
      if (!actorMatches || !opMatches || !identityMatches) {
        throw makeCodedError(
          'IDEMPOTENCY_CONFLICT',
          `Idempotency key conflict for compact key=${idemKey} on actor=${compact.actorId}`,
        );
      }
      const { _idemMeta: _ignoredMeta, ...cached } = parsed;
      const cachedKeptIds = Array.isArray(cached.keptIds) ? cached.keptIds : [];
      const cachedMissingKeepIds = Array.isArray(cached.missingKeepIds) ? cached.missingKeepIds : [];
      const cachedFilteredKeepIds = Array.isArray(cached.filteredKeepIds) ? cached.filteredKeepIds : [];
      const cachedFilteredKeepReasons =
        cached.filteredKeepReasons &&
        typeof cached.filteredKeepReasons === 'object' &&
        !Array.isArray(cached.filteredKeepReasons) &&
        cachedFilteredKeepIds.length > 0
          ? cached.filteredKeepReasons
          : undefined;
      return {
        ...cached,
        activeWatermarkPos: cached.activeWatermarkPos ?? cached.watermarkPos,
        keptIds: cachedKeptIds,
        keptCount: cached.keptCount ?? cachedKeptIds.length,
        missingKeepIds: cachedMissingKeepIds,
        filteredKeepIds: cachedFilteredKeepIds,
        filteredKeepCount: cached.filteredKeepCount ?? cachedFilteredKeepIds.length,
        ...(cachedFilteredKeepReasons ? { filteredKeepReasons: cachedFilteredKeepReasons } : {}),
        contextGeneration: cached.contextGeneration ?? 0,
        compactCount: cached.compactCount ?? 0,
        dreamEvery: cached.dreamEvery ?? 3,
        dreamTriggered: cached.dreamTriggered ?? false,
        idempotent: true,
      };
    }
  }

  // Execution-originated compact lease fencing:
  // When `turnId` or `leaseEpoch` is present (runner auto-compact or in-turn `ctx compact`),
  // verify BOTH match the active lease AND durable `running` attempt inside this write tx!
  let verifiedCompactTurnId: string | null = null;
  let verifiedCompactLeaseEpoch: number | null = null;
  if (compact.turnId !== undefined || compact.leaseEpoch !== undefined) {
    const activeTurn = ctx.scheduler.getActiveTurn(compact.actorId);
    const activeTurnExpired = activeTurn !== undefined && ctx.scheduler.isTurnLeaseExpired(activeTurn, now);
    if (
      !activeTurn ||
      activeTurnExpired ||
      !isValidExecutionIdentity(compact.turnId, compact.leaseEpoch) ||
      activeTurn.turnId !== compact.turnId ||
      activeTurn.leaseEpoch !== compact.leaseEpoch
    ) {
      throw makeCodedError(
        'TURN_NOT_OWNED',
        activeTurnExpired
          ? `Compact turn ${compact.turnId ?? '(missing)'} (epoch=${compact.leaseEpoch ?? 'missing'}) lease expired for actor ${compact.actorId} (expiredAt=${activeTurn!.expiresAt})`
          : `Compact turn ${compact.turnId ?? '(missing)'} (epoch=${compact.leaseEpoch ?? 'missing'}) is not the active lease for actor ${compact.actorId} (active: ${activeTurn?.turnId ?? 'none'} epoch=${activeTurn?.leaseEpoch ?? 'none'})`,
        {
          actorId: compact.actorId,
          turnId: compact.turnId ?? null,
          leaseEpoch: compact.leaseEpoch ?? null,
          activeTurnId: activeTurnExpired ? null : (activeTurn?.turnId ?? null),
          activeLeaseEpoch: activeTurnExpired ? null : (activeTurn?.leaseEpoch ?? null),
          ...(activeTurnExpired ? { expired: true, leaseExpiresAt: activeTurn!.expiresAt } : {}),
        },
      );
    }
    assertRunningTurnAttemptInTx(ctx.db.raw, compact.actorId, compact.turnId!, compact.leaseEpoch!);
    verifiedCompactTurnId = compact.turnId!;
    verifiedCompactLeaseEpoch = compact.leaseEpoch!;
  }

  // Optimistic contextGeneration CAS: rejects stale auto-compact if an external
  // compaction landed while the async summarizer or precomputation was in flight.
  if (compact.expectedContextGeneration !== undefined) {
    const preGenRow = ctx.stmts.stmtSelectActorContextGeneration.get(compact.actorId) as
      | { context_generation: number }
      | undefined;
    const latestContextGeneration = Number(preGenRow?.context_generation ?? 0);
    if (latestContextGeneration !== compact.expectedContextGeneration) {
      const syncRow = ctx.stmts.stmtLatestActorSyncSeq.get(compact.actorId) as { seq: number };
      const wmRow = ctx.stmts.stmtMaxActiveViewPosition.get(compact.actorId) as { max_pos: number };
      const latestCompactRow = ctx.stmts.stmtSelectLatestCompactId.get(compact.actorId) as
        | { id: string }
        | undefined;
      throw makeCodedError(
        'STALE',
        `Stale compact.commit for ${compact.actorId}: contextGeneration expected ${compact.expectedContextGeneration}, latest is ${latestContextGeneration}`,
        {
          actorId: compact.actorId,
          conflictClass: 'context_generation_changed',
          expectedContextGeneration: compact.expectedContextGeneration,
          latestContextGeneration,
          latestViewWatermark: Number(wmRow?.max_pos ?? 0),
          expectedSyncSeq: Number(syncRow?.seq ?? 0),
          latestSyncSeq: Number(syncRow?.seq ?? 0),
          latestCompactId: latestCompactRow?.id ?? 'genesis',
        },
      );
    }
  }

  if (!compact.notes || compact.notes.length === 0) {
    throw new Error('compact.commit requires at least one note');
  }
  if (
    compact.watermarkPos !== undefined &&
    (typeof compact.watermarkPos !== 'number' ||
      !Number.isInteger(compact.watermarkPos) ||
      compact.watermarkPos < 0)
  ) {
    throw new Error('compact.commit watermarkPos must be a non-negative integer');
  }
  const { requestedKeepIds } = normalizeCompactKeepIds(ctx, compact.actorId, compact.keepIds);

  const watermarkPos =
    compact.watermarkPos !== undefined
      ? compact.watermarkPos
      : Number(
          (ctx.stmts.stmtMaxActiveViewPosition.get(compact.actorId) as { max_pos: number }).max_pos,
        );

  const activeRowsUpTo = ctx.stmts.stmtSelectActiveViewEntriesUpTo.all(
    compact.actorId,
    watermarkPos,
  ) as Array<{ id: number; entry_id: string; entry_kind: string; trace_id: string | null }>;

  // `--keep` hygiene guard: filter out old `kind='compact'` handoffs and `systemPin`
  // notes so compact handoffs never nest inside `--keep` and `<memory>` system-pinned notes
  // are never duplicated into `<compact-handoff>`.
  const activeCompactEntryIds = new Set<string>();
  for (const row of activeRowsUpTo) {
    if (row.entry_kind === 'compact') {
      activeCompactEntryIds.add(row.entry_id);
    }
  }
  const eligibleKeepIdSet = new Set<string>();
  const eligibleRequestedKeepIds: string[] = [];
  const filteredKeepIds: string[] = [];
  const filteredKeepReasons: Record<string, CompactKeepFilterReason> = {};
  for (const id of requestedKeepIds) {
    const filterReason = classifyIneligibleKeepId(ctx, id, activeCompactEntryIds);
    if (filterReason) {
      filteredKeepIds.push(id);
      filteredKeepReasons[id] = filterReason;
    } else {
      eligibleKeepIdSet.add(id);
      eligibleRequestedKeepIds.push(id);
    }
  }

  const keptIds: string[] = [];
  const keptSeen = new Set<string>();
  const keptTraceIds = new Set<string>();
  const rowsToDeactivate: Array<{ id: number; trace_id: string | null }> = [];
  for (const row of activeRowsUpTo) {
    if (eligibleKeepIdSet.has(row.entry_id)) {
      if (!keptSeen.has(row.entry_id)) {
        keptSeen.add(row.entry_id);
        keptIds.push(row.entry_id);
      }
      if (row.trace_id) keptTraceIds.add(row.trace_id);
    } else {
      rowsToDeactivate.push(row);
    }
  }

  const { toMaterialize, missingKeepIds } = resolvePendingKeepInboxEntries(
    ctx,
    compact.actorId,
    eligibleRequestedKeepIds,
    keptSeen,
    watermarkPos,
  );
  for (const item of toMaterialize) {
    keptSeen.add(item.id);
    keptIds.push(item.id);
  }

  const nonKeptActiveToCompact = rowsToDeactivate.length;
  const requireSources = (compact as { requireSources?: boolean }).requireSources === true;
  for (let i = 0; i < compact.notes.length; i += 1) {
    const item = compact.notes[i];
    if (item.sources !== undefined) {
      if (!Array.isArray(item.sources)) {
        throw makeCodedError(
          'INVALID_COMPACT_SOURCES',
          `compact.commit note[${i}].sources must be a non-empty array of source IDs`,
        );
      }
      const hasInvalidItem = item.sources.some(
        (s) => typeof s !== 'string' || s.trim().length === 0,
      );
      if (hasInvalidItem || (item.sources.length === 0 && nonKeptActiveToCompact > 0)) {
        throw makeCodedError(
          'INVALID_COMPACT_SOURCES',
          `compact.commit note[${i}] requires non-empty sources when compacting active entries`,
        );
      }
    } else if (requireSources && nonKeptActiveToCompact > 0) {
      throw makeCodedError(
        'INVALID_COMPACT_SOURCES',
        `compact.commit note[${i}] is missing required sources`,
      );
    }
  }

  const deactivatedTraceIds = new Set<string>();
  for (const row of rowsToDeactivate) {
    if (row.trace_id && !keptTraceIds.has(row.trace_id)) {
      deactivatedTraceIds.add(row.trace_id);
    }
  }

  let deactivatedCount = 0;
  if (keptIds.length === 0) {
    const deactRes = ctx.stmts.stmtDeactivateViewEntriesUpTo.run(now, compact.actorId, watermarkPos);
    deactivatedCount = Number(deactRes.changes);
  } else {
    for (const row of rowsToDeactivate) {
      deactivatedCount += Number(ctx.stmts.stmtDeactivateViewEntryByRowId.run(now, row.id).changes);
    }
    for (const traceId of keptTraceIds) {
      ctx.stmts.stmtPinTrace.run(traceId);
    }
  }
  const preservedCount = Number(
    (ctx.stmts.stmtCountActiveViewEntriesAfter.get(compact.actorId, watermarkPos) as { cnt: number })
      .cnt,
  );

  // Shift all post-watermark entries upward by materialized inbox keeps + compact notes
  // inside the same transaction so compact summary notes precede preserved newer turns chronologically.
  const maxPosBeforeShift = Number(
    (ctx.stmts.stmtMaxViewPosition.get(compact.actorId) as { max_pos: number }).max_pos,
  );
  ctx.stmts.stmtShiftViewEntriesAfter.run(
    toMaterialize.length + compact.notes.length,
    now,
    compact.actorId,
    watermarkPos,
  );
  let pos = materializePendingKeepInboxEntries(
    ctx,
    compact.actorId,
    toMaterialize,
    Math.min(watermarkPos, maxPosBeforeShift),
    now,
  );
  const noteIds: string[] = [];
  const insertedCompactTraceIds = new Set<string>();

  const resolvedCompactCaller = resolveCallerIdentity(ctx.db.raw, caller);
  const compactGovernanceActorId = resolvedCompactCaller?.isRoot
    ? resolvedCompactCaller.callerActorId
    : resolvedCompactCaller?.callerActorId || compact.actorId;
  for (let i = 0; i < compact.notes.length; i += 1) {
    const item = compact.notes[i];
    const redactedContent = redactSecrets(item.content);
    const isLast = i === compact.notes.length - 1;
    const id =
      (typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined) ??
      allocateNextNoteId(ctx.db.raw);
    assertNoteWriteTargetAllowed(ctx, id, compact.actorId, compactGovernanceActorId, 'compact.commit');
    let traceId: string | null = null;
    if (ctx.tracesDir) {
      const preBlob = preWrittenNoteBlobs?.[i];
      if (preBlob) {
        ctx.stmts.stmtUpsertTrace.run(
          id,
          preBlob.sha256,
          preBlob.bytes,
          preBlob.compressedBytes,
          preBlob.codec,
          now,
          now + ctx.traceRetentionMs,
          isLast ? 1 : 0,
        );
        traceId = id;
      } else {
        const trace = putTrace(ctx.db, ctx.tracesDir, id, redactedContent, {
          pinned: isLast,
          expiresAt: now + ctx.traceRetentionMs,
          now,
        });
        traceId = trace.id;
      }
      if (isLast) {
        insertedCompactTraceIds.add(traceId);
      }
    }
    const tokenCount = Math.max(1, Math.ceil(redactedContent.length / 4));
    const meta = JSON.stringify({
      sources: item.sources ?? [],
      content: redactedContent,
      compact: isLast,
      // Earlier notes stay inactive. Record their exact order separately from provenance (sources).
      ...(isLast ? { keptIds, compactWatermarkPos: watermarkPos, compactSiblingIds: noteIds } : {}),
      ...(isLast && verifiedCompactTurnId !== null && verifiedCompactLeaseEpoch !== null
        ? {
            compactTurnId: verifiedCompactTurnId,
            compactLeaseEpoch: verifiedCompactLeaseEpoch,
          }
        : {}),
    });

    const msgKind = isLast ? 'compact' : 'note';
    const msgSummary = redactedContent.slice(0, 512);
    ctx.stmts.stmtInsertMessage.run(
      id,
      compact.actorId,
      isLast ? verifiedCompactTurnId : null,
      'system',
      msgKind,
      msgSummary,
      traceId,
      tokenCount,
      0,
      now,
      meta,
    );
    indexMessageMetaInTx(ctx.db.raw, { id, role: 'system', kind: msgKind, actorId: compact.actorId, summary: msgSummary, meta });

    pos += 1;
    ctx.stmts.stmtInsertViewEntry.run(
      compact.actorId,
      id,
      isLast ? 'compact' : 'note',
      pos,
      isLast ? 1 : 0,
      tokenCount,
      traceId,
      now,
      now,
    );
    noteIds.push(id);
  }

  // Unpin deactivated trace_ids only if they are no longer referenced by any active view_entry
  // and were not newly inserted by this compaction.
  for (const traceId of deactivatedTraceIds) {
    if (insertedCompactTraceIds.has(traceId)) continue;
    unpinTraceIfUnreferenced(ctx.stmts, traceId, ctx.traceRetentionMs);
  }

  const compactNoteId = noteIds[noteIds.length - 1];
  const lastHandoffContent = redactSecrets(compact.notes[compact.notes.length - 1]?.content ?? '');
  const effectiveTx: GroupCommitTx = tx ?? { onCommit: (fn) => fn() };
  const dream = maybeTriggerCompactDream(
    ctx,
    compact,
    compactNoteId,
    lastHandoffContent,
    now,
    effectiveTx,
    (msg, ts, innerTx) => execInboxPost(ctx, msg, ts, innerTx, 'inbox'),
    precomputedDream,
    keptIds,
  );
  // Atomically advance actor's monotonic context_generation inside this compaction tx.
  ctx.stmts.stmtIncrementActorContextGeneration.run(now, compact.actorId);
  const genRow = ctx.stmts.stmtSelectActorContextGeneration.get(compact.actorId) as
    | { context_generation: number }
    | undefined;
  const contextGeneration = Number(genRow?.context_generation ?? 0);

  const postWmRow = ctx.stmts.stmtMaxActiveViewPosition.get(compact.actorId) as { max_pos: number };
  const activeWatermarkPos = Number(postWmRow?.max_pos ?? 0);

  const keptCount = keptIds.length;
  const filteredKeepCount = filteredKeepIds.length;
  const seq = ctx.db.appendSyncAction(
    'view_entry',
    compact.actorId,
    'event',
    {
      actorId: compact.actorId,
      watermarkPos,
      activeWatermarkPos,
      keptIds,
      keptCount,
      ...(missingKeepIds.length > 0 ? { missingKeepIds } : {}),
      ...(filteredKeepCount > 0 ? { filteredKeepIds, filteredKeepCount, filteredKeepReasons } : {}),
      deactivated: deactivatedCount,
      deactivatedCount,
      preservedCount,
      noteIds,
      compactNoteId,
      contextGeneration,
      compactCount: dream.compactCount,
      dreamTriggered: dream.dreamTriggered,
      ...(dream.dreamActorId ? { dreamActorId: dream.dreamActorId } : {}),
      ...(dream.dreamSuppressedReason ? { dreamSuppressedReason: dream.dreamSuppressedReason } : {}),
    },
    now,
  );
  const result = {
    watermarkPos,
    activeWatermarkPos,
    keptIds,
    keptCount,
    missingKeepIds,
    filteredKeepIds,
    filteredKeepCount,
    ...(filteredKeepCount > 0 ? { filteredKeepReasons } : {}),
    deactivated: deactivatedCount,
    deactivatedCount,
    preservedCount,
    noteIds,
    compactNoteId,
    contextGeneration,
    compactCount: dream.compactCount,
    dreamEvery: dream.dreamEvery,
    dreamTriggered: dream.dreamTriggered,
    ...(dream.dreamActorId ? { dreamActorId: dream.dreamActorId } : {}),
    ...(dream.dreamSuppressedReason ? { dreamSuppressedReason: dream.dreamSuppressedReason } : {}),
    seq,
  };
  if (idemKey) {
    ctx.stmts.stmtInsertBatchIdem.run(
      idemKey,
      compact.actorId,
      JSON.stringify({
        ...result,
        _idemMeta: {
          op: 'compact.commit',
          turnId: verifiedCompactTurnId,
          leaseEpoch: verifiedCompactLeaseEpoch,
        },
      }),
      now,
    );
  }
  return result;
}
