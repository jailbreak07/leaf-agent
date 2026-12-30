// Kernel handlers for unified `note + pin` lifecycle (note.create, note.pin, note.unpin)
// with scope authorization for the pinner and root.

import type { DatabaseSync } from 'node:sqlite';
import {
  extractNoteTemporalInterval,
  redactSecrets,
  redactSecretValue,
} from '../../../../../platform/src/index.ts';
import { parseJsonObject as parseMetaObj } from '../../../../../store/src/index.ts';
import { putTrace, writeTraceBlobAtomic, type WrittenTraceBlob } from '../../../store/cas.ts';
import {
  deriveNoteTopic,
  isActorAuthorizedForAllPinnedAudit,
  listAllPinnedNotes,
  parseAndNormalizePinScope,
  type AllPinnedNoteRecord,
} from '../../../../../store/src/index.ts';
import { indexMessageMetaInTx } from '../../../store/search-index-writer.ts';
import type { NoteCreateInput, NotePinInput, NoteUnpinInput } from '../../types.ts';
import {
  assertMessageOwnership,
  assertTraceOwnership,
  makeInvalidArgument,
  unpinTraceIfUnreferenced,
  type KernelHandlerContext,
} from '../handler-context.ts';
import {
  makePermissionDeniedError,
  resolveCallerIdentity,
  type KernelCallerIdentity,
} from '../subtree-authz.ts';
import { assertCanPinScope, assertCallerCanActForNoteActor, canManageActorOwnedNote, canonicalizeAndValidateSupersededBy, findNoteMessageRow, forbidden, MAX_SUPERSEDED_BY_LEN } from './identity.ts';
export function execNotePin(
  ctx: KernelHandlerContext,
  input: NotePinInput,
  now: number,
  caller?: KernelCallerIdentity,
): {
  id: string;
  scope: string;
  topic: string;
  pinnedBy: string;
  pinnedAt: number;
  seq: number;
} {
  const rawNoteId = input.noteId.trim();
  const actorId = input.actorId.trim();
  if (!rawNoteId || !actorId) {
    throw makeInvalidArgument('note.pin requires non-empty noteId and actorId');
  }
  const { authActorId } = assertCallerCanActForNoteActor(ctx.db.raw, caller, actorId, 'note.pin');

  const row = findNoteMessageRow(ctx.db.raw, rawNoteId);

  if (!row || row.kind !== 'note') {
    const err = new Error(`Note not found: ${rawNoteId}`) as Error & { code?: string };
    err.code = 'NOT_FOUND';
    throw err;
  }
  const noteId = row.id;

  const meta = parseMetaObj(row.meta);
  if (!canManageActorOwnedNote(ctx.db.raw, authActorId, row.actor_id)) {
    throw forbidden(
      `Forbidden: ${authActorId} cannot pin note ${noteId} owned by ${row.actor_id}`,
    );
  }
  if (meta.systemPin === true) {
    const existingPinnedBy =
      typeof meta.pinnedBy === 'string' && meta.pinnedBy.trim() ? meta.pinnedBy.trim() : row.actor_id;
    if (!canManageActorOwnedNote(ctx.db.raw, authActorId, existingPinnedBy)) {
      throw forbidden(
        `Forbidden: ${authActorId} cannot re-pin or re-scope ${noteId} pinned by ${existingPinnedBy}`,
      );
    }
  }

  const content = redactSecrets(typeof meta.content === 'string' && meta.content.length > 0 ? meta.content : row.summary);
  const rawScope =
    input.scope !== undefined
      ? input.scope
      : (typeof meta.scope === 'string' && meta.scope.trim()) || `actor:${authActorId}`;
  const explicitTopic = input.topic?.trim() ? redactSecrets(input.topic.trim()) : undefined;
  const existingTopic = typeof meta.topic === 'string' && meta.topic.trim() ? redactSecrets(meta.topic.trim()) : '';
  const topic = explicitTopic || existingTopic || deriveNoteTopic(content, noteId);

  const scope = assertCanPinScope(ctx.db.raw, authActorId, rawScope);

  const nextMeta = {
    ...meta,
    content,
    systemPin: true,
    scope,
    topic,
    topicSource: explicitTopic ? 'explicit' : existingTopic ? meta.topicSource : 'derived',
    pinnedBy: authActorId,
    pinnedAt: now,
  };
  delete (nextMeta as Record<string, unknown>).unpinnedBy;
  delete (nextMeta as Record<string, unknown>).unpinnedAt;
  delete (nextMeta as Record<string, unknown>).unpinReason;
  delete (nextMeta as Record<string, unknown>).invalidAt;
  delete (nextMeta as Record<string, unknown>).supersededBy;
  delete (nextMeta as Record<string, unknown>).supersededAt;

  persistNoteMetaAndIndexInTx(ctx, row, nextMeta);

  if (row.trace_id) {
    ctx.db.raw
      .prepare(`UPDATE trace_index SET pinned = 1, expires_at = NULL WHERE id = ?`)
      .run(row.trace_id);
  }

  const seq = ctx.db.appendSyncAction(
    'message',
    noteId,
    'upsert',
    { id: noteId, actorId: row.actor_id, kind: 'note', systemPin: true, scope, topic, pinnedBy: authActorId },
    now,
  );
  return { id: noteId, scope, topic, pinnedBy: authActorId, pinnedAt: now, seq };
}

function persistNoteMetaAndIndexInTx(
  ctx: KernelHandlerContext,
  row: { id: string; role: string; kind: string; actor_id: string; summary: string },
  nextMeta: Record<string, unknown>,
): void {
  const redactedSummary = redactSecrets(row.summary);
  const nextMetaStr = JSON.stringify(redactSecretValue(nextMeta));
  ctx.db.raw.prepare(`UPDATE messages_meta SET summary = ?, meta = ? WHERE id = ?`).run(redactedSummary, nextMetaStr, row.id);
  indexMessageMetaInTx(ctx.db.raw, {
    id: row.id,
    role: row.role,
    kind: row.kind,
    actorId: row.actor_id,
    summary: redactedSummary,
    meta: nextMetaStr,
  });
}

export function execNoteUnpin(
  ctx: KernelHandlerContext,
  input: NoteUnpinInput,
  now: number,
  caller?: KernelCallerIdentity,
): {
  unpinned: boolean;
  id: string;
  source: 'note' | 'missing';
  seq: number;
  invalidAt?: number;
  supersededBy?: string;
} {
  const rawNoteId = input.noteId.trim();
  const actorId = input.actorId.trim();
  if (!rawNoteId || !actorId) {
    throw makeInvalidArgument('note.unpin requires non-empty noteId and actorId');
  }

  let rawSupersededBy: string | undefined;
  if (input.supersededBy !== undefined) {
    if (typeof input.supersededBy !== 'string' || !input.supersededBy.trim()) {
      throw makeInvalidArgument('note.unpin supersededBy must be a non-empty string');
    }
    if (input.supersededBy.trim().length > MAX_SUPERSEDED_BY_LEN) {
      throw makeInvalidArgument(
        `note.unpin supersededBy must be at most ${MAX_SUPERSEDED_BY_LEN} characters`,
      );
    }
    rawSupersededBy = input.supersededBy.trim();
  }

  let validatedInvalidAt: number | undefined;
  if (input.invalidAt !== undefined) {
    if (typeof input.invalidAt !== 'number' || !Number.isSafeInteger(input.invalidAt) || input.invalidAt <= 0) {
      throw makeInvalidArgument('note.unpin invalidAt must be a positive integer epoch ms timestamp');
    }
    validatedInvalidAt = input.invalidAt;
  }

  const { authActorId } = assertCallerCanActForNoteActor(ctx.db.raw, caller, actorId, 'note.unpin');

  const row = findNoteMessageRow(ctx.db.raw, rawNoteId);

  if (row && row.kind === 'note') {
    const noteId = row.id;
    const normalizedSupersededBy =
      rawSupersededBy !== undefined
        ? canonicalizeAndValidateSupersededBy(ctx.db.raw, rawSupersededBy, noteId)
        : undefined;
    const meta = parseMetaObj(row.meta);
    const noteValidAt = extractNoteTemporalInterval(Number(row.created_at ?? 0), meta).validAt;
    if (validatedInvalidAt !== undefined && validatedInvalidAt < noteValidAt) {
      throw makeInvalidArgument(
        `note.unpin invalidAt (${validatedInvalidAt}) cannot precede note validAt (${noteValidAt})`,
      );
    }
    if (meta.systemPin === true) {
      const pinnedBy =
        typeof meta.pinnedBy === 'string' && meta.pinnedBy.trim() ? meta.pinnedBy.trim() : row.actor_id;
      if (!canManageActorOwnedNote(ctx.db.raw, authActorId, pinnedBy)) {
        throw forbidden(
          `Forbidden: only the pinner (${pinnedBy}) or a root actor can unpin ${noteId}`,
        );
      }
      // Plain `ctx note unpin` (L0 hygiene / budget management) must NOT stamp `invalidAt` or
      // hide still-valid notes from default search. Bi-temporal invalidation is only stamped
      // when `--superseded-by` or explicit `--invalid-at` is supplied (or via `unpinReason`
      // matching `SUPERSEDED_REASON_RE` in `extractNoteTemporalInterval`).
      const hasExplicitInvalidation =
        normalizedSupersededBy !== undefined || validatedInvalidAt !== undefined;
      const effectiveInvalidAt = hasExplicitInvalidation ? (validatedInvalidAt ?? now) : undefined;
      const nextMeta: Record<string, unknown> = {
        ...meta,
        systemPin: false,
        unpinnedBy: authActorId,
        unpinnedAt: now,
        ...(input.reason ? { unpinReason: redactSecrets(input.reason) } : {}),
        ...(effectiveInvalidAt !== undefined ? { invalidAt: effectiveInvalidAt } : {}),
        ...(normalizedSupersededBy
          ? { supersededBy: normalizedSupersededBy, supersededAt: effectiveInvalidAt }
          : {}),
      };
      if (!hasExplicitInvalidation) {
        delete nextMeta.invalidAt;
        delete nextMeta.supersededBy;
        delete nextMeta.supersededAt;
      }
      persistNoteMetaAndIndexInTx(ctx, row, nextMeta);
      const traceIdToUnpin = row.trace_id ?? row.id;
      unpinTraceIfUnreferenced(ctx.stmts, traceIdToUnpin, ctx.traceRetentionMs);
      const seq = ctx.db.appendSyncAction(
        'message',
        noteId,
        'upsert',
        {
          id: noteId,
          actorId: row.actor_id,
          kind: 'note',
          systemPin: false,
          ...(typeof meta.scope === 'string' && meta.scope.trim() ? { scope: meta.scope.trim() } : {}),
          unpinnedBy: authActorId,
          ...(effectiveInvalidAt !== undefined ? { invalidAt: effectiveInvalidAt } : {}),
          ...(normalizedSupersededBy ? { supersededBy: normalizedSupersededBy } : {}),
        },
        now,
      );
      return {
        unpinned: true,
        id: noteId,
        source: 'note',
        seq,
        ...(effectiveInvalidAt !== undefined ? { invalidAt: effectiveInvalidAt } : {}),
        ...(normalizedSupersededBy ? { supersededBy: normalizedSupersededBy } : {}),
      };
    }
  }

  return { unpinned: false, id: row ? row.id : rawNoteId, source: row ? 'note' : 'missing', seq: ctx.db.getLatestSyncSeq() };
}

export function execNoteListPinnedAll(
  ctx: KernelHandlerContext,
  input: { limit?: number },
  caller?: KernelCallerIdentity,
): AllPinnedNoteRecord[] {
  const callerId = caller?.actorId?.trim() ?? '';
  if (!callerId || !isActorAuthorizedForAllPinnedAudit(ctx.db.raw, callerId)) {
    throw makePermissionDeniedError(
      `Forbidden: actor "${callerId || '(unknown)'}" cannot run note.list_pinned_all (root only).`,
    );
  }
  const rawLimit = input.limit;
  const limit =
    typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, 500)
      : 100;
  return listAllPinnedNotes(ctx.db.raw, limit);
}
