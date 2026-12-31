// Kernel handlers for unified `note + pin` lifecycle (note.create, note.pin, note.unpin)
// with scope authorization for the pinner and root.

import type { DatabaseSync } from 'node:sqlite';
import {
  estimateTokens,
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
import { allocateNextNoteId, assertCanPinScope, assertCallerCanActForNoteActor, assertNoteWriteTargetAllowed, assertSystemPinFieldsConsistent } from './identity.ts';
function prepareNoteCreateContext(
  ctx: KernelHandlerContext,
  note: NoteCreateInput,
  caller?: KernelCallerIdentity,
): {
  noteActorId: string;
  governanceActorId: string;
  isSystemPin: boolean;
  scope: string | undefined;
  explicitId: string | undefined;
} {
  assertSystemPinFieldsConsistent(note);
  const noteActorId = typeof note.actorId === 'string' ? note.actorId.trim() : '';
  const { authActorId, resolvedCaller } = assertCallerCanActForNoteActor(
    ctx.db.raw,
    caller,
    noteActorId,
    'note.create',
  );
  if (resolvedCaller && !resolvedCaller.isRoot && note.pinnedBy?.trim()) {
    assertCallerCanActForNoteActor(ctx.db.raw, caller, note.pinnedBy.trim(), 'note.create');
  }
  const governanceActorId = resolvedCaller?.isRoot ? resolvedCaller.callerActorId : authActorId;
  const isSystemPin = note.systemPin === true;
  const scope = isSystemPin
    ? assertCanPinScope(
        ctx.db.raw,
        governanceActorId,
        (note.scope !== undefined ? note.scope : `actor:${noteActorId}`) ?? '',
      )
    : undefined;
  const explicitId = typeof note.id === 'string' && note.id.trim() ? note.id.trim() : undefined;
  return { noteActorId, governanceActorId, isSystemPin, scope, explicitId };
}

export function preWriteNoteTraceBlob(
  ctx: KernelHandlerContext,
  note: NoteCreateInput,
  now: number = Date.now(),
  caller?: KernelCallerIdentity,
): WrittenTraceBlob | null {
  if (!ctx.tracesDir || typeof note?.content !== 'string') return null;
  const { noteActorId, governanceActorId, explicitId } = prepareNoteCreateContext(ctx, note, caller);
  if (explicitId) {
    assertNoteWriteTargetAllowed(ctx, explicitId, noteActorId, governanceActorId, 'note.create');
  }
  return writeTraceBlobAtomic(ctx.tracesDir, note.content, now);
}

export function execNoteCreate(
  ctx: KernelHandlerContext,
  note: NoteCreateInput,
  now: number,
  caller?: KernelCallerIdentity,
  preWrittenTraceBlob?: WrittenTraceBlob | null,
): { id: string; traceId: string | null; position: number; seq: number; systemPin?: boolean; scope?: string; topic?: string } {
  const { noteActorId, governanceActorId, isSystemPin, scope, explicitId } = prepareNoteCreateContext(
    ctx,
    note,
    caller,
  );
  const sources = note.sources ?? [];
  const pinnedBy = isSystemPin ? (note.pinnedBy?.trim() || governanceActorId) : undefined;
  const id = explicitId ?? allocateNextNoteId(ctx.db.raw);
  const redactedContent = redactSecrets(note.content);
  const explicitTopic = note.topic?.trim() ? redactSecrets(note.topic.trim()) : undefined;
  const topic = isSystemPin ? (explicitTopic || deriveNoteTopic(redactedContent, id)) : undefined;

  assertNoteWriteTargetAllowed(ctx, id, noteActorId, governanceActorId, 'note.create');

  let traceId: string | null = null;
  if (ctx.tracesDir) {
    const expiresAt = isSystemPin ? null : now + ctx.traceRetentionMs;
    if (preWrittenTraceBlob) {
      ctx.stmts.stmtUpsertTrace.run(
        id,
        preWrittenTraceBlob.sha256,
        preWrittenTraceBlob.bytes,
        preWrittenTraceBlob.compressedBytes,
        preWrittenTraceBlob.codec,
        now,
        expiresAt,
        isSystemPin ? 1 : 0,
      );
      traceId = id;
    } else {
      const trace = putTrace(ctx.db, ctx.tracesDir, id, redactedContent, {
        pinned: isSystemPin,
        expiresAt,
        now,
      });
      traceId = trace.id;
    }
  }

  const tokenCount = Math.max(1, estimateTokens(redactedContent));
  const summary = redactedContent.slice(0, 512);
  const metaObj: Record<string, unknown> = { sources, content: redactedContent };
  if (isSystemPin) {
    metaObj.systemPin = true;
    metaObj.scope = scope;
    metaObj.topic = topic;
    metaObj.topicSource = explicitTopic ? 'explicit' : 'derived';
    metaObj.pinnedBy = pinnedBy;
    metaObj.pinnedAt = now;
  }
  const meta = JSON.stringify(redactSecretValue(metaObj));

  ctx.stmts.stmtInsertMessage.run(
    id, noteActorId, null, 'system', 'note', summary, traceId, tokenCount, 0, now, meta,
  );
  indexMessageMetaInTx(ctx.db.raw, {
    id,
    role: 'system',
    kind: 'note',
    actorId: noteActorId,
    summary,
    meta,
  });

  let position = -1;
  const shouldAttachToView = note.attachToView !== undefined ? note.attachToView : !isSystemPin;
  if (shouldAttachToView) {
    const maxPos = Number(
      (ctx.stmts.stmtMaxViewPosition.get(noteActorId) as { max_pos: number }).max_pos,
    );
    position = maxPos + 1;
    ctx.stmts.stmtInsertViewEntry.run(
      noteActorId, id, 'note', position, 1, tokenCount, traceId, now, now,
    );
  }

  const seq = ctx.db.appendSyncAction(
    'message',
    id,
    'upsert',
    {
      id,
      actorId: noteActorId,
      kind: 'note',
      sources,
      ...(isSystemPin ? { systemPin: true, scope, topic, pinnedBy } : {}),
    },
    now,
  );
  return {
    id,
    traceId,
    position,
    seq,
    ...(isSystemPin ? { systemPin: true, scope, topic } : {}),
  };
}
