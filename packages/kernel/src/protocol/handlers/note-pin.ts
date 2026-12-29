// Kernel handlers for unified `note + pin` lifecycle (note.create, note.pin, note.unpin)
// with strict scope authorization and "who pins, unpins" governance (pinner, ancestors/root,
// or verified Dream worker strictly scoped to its parent subtree).

import type { DatabaseSync } from 'node:sqlite';
import {
  extractNoteTemporalInterval,
  redactSecrets,
  redactSecretValue,
} from '../../../../platform/src/index.ts';
import { parseJsonObject as parseMetaObj } from '../../../../store/src/index.ts';
import { putTrace, writeTraceBlobAtomic, type WrittenTraceBlob } from '../../store/cas.ts';
import {
  deriveNoteTopic,
  isActorAuthorizedForAllPinnedAudit,
  listAllPinnedNotes,
  parseAndNormalizePinScope,
  type AllPinnedNoteRecord,
  type ParsedPinScope,
} from '../../../../store/src/index.ts';
import { indexMessageMetaInTx } from '../../store/search-index-writer.ts';
import type { NoteCreateInput, NotePinInput, NoteUnpinInput } from '../types.ts';
import {
  assertMessageOwnership,
  assertTraceOwnership,
  makeInvalidArgument,
  unpinTraceIfUnreferenced,
  type KernelHandlerContext,
} from './handler-context.ts';
import {
  makePermissionDeniedError,
  resolveCallerIdentity,
  type KernelCallerIdentity,
} from './subtree-authz.ts';

const NEXT_NOTE_NUM_META_KEY = 'next_note_num';

/**
 * Allocates the next sequential short numeric note ID (`note1`, `note2`, ...),
 * persisted monotonically in `kernel_meta.next_note_num` and collision-checked
 * against both `messages_meta` and `trace_index`.
 */
export function allocateNextNoteId(db: DatabaseSync): string {
  const row = db
    .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
    .get(NEXT_NOTE_NUM_META_KEY) as { val?: string } | undefined;
  let num = Number.parseInt(String(row?.val ?? ''), 10);
  if (!Number.isInteger(num) || num < 1) {
    num = 1;
  }
  const stmtExistsInMessagesMeta = db.prepare(
    `SELECT 1 AS ok FROM messages_meta WHERE id = ? LIMIT 1`,
  );
  const stmtExistsInTraceIndex = db.prepare(
    `SELECT 1 AS ok FROM trace_index WHERE id = ? LIMIT 1`,
  );
  while (
    stmtExistsInMessagesMeta.get(`note${num}`) ||
    stmtExistsInTraceIndex.get(`note${num}`)
  ) {
    num += 1;
  }
  db.prepare(
    `INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
  ).run(NEXT_NOTE_NUM_META_KEY, String(num + 1), Date.now());
  return `note${num}`;
}

/**
 * Normalizes bare numeric and case-variant note references (`"4"` / `"NOTE4"` -> `"note4"`)
 * for pin/unpin commands.
 */
export function normalizeNoteLookupId(raw: string): string {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return `note${trimmed}`;
  if (/^note\d+$/i.test(trimmed)) return `note${trimmed.slice(4)}`;
  return trimmed;
}

const MAX_SUPERSEDED_BY_LEN = 128;

function canonicalizeTargetIdOnly(raw: string): string {
  const trimmed = raw.trim();
  if (/^I\d+$/i.test(trimmed)) return `I${trimmed.slice(1)}`;
  return normalizeNoteLookupId(trimmed);
}

function canonicalizeAndValidateSupersededBy(
  db: DatabaseSync,
  rawSupersededBy: string,
  selfNoteId: string,
): string {
  const trimmed = rawSupersededBy.trim();
  if (!trimmed || trimmed.length > MAX_SUPERSEDED_BY_LEN) {
    throw makeInvalidArgument(
      `note.unpin supersededBy must be a non-empty string up to ${MAX_SUPERSEDED_BY_LEN} characters`,
    );
  }

  let canonicalId: string;
  let targetIsNote = false;
  if (/^I\d+$/i.test(trimmed)) {
    canonicalId = `I${trimmed.slice(1)}`;
    const issueRow = db
      .prepare(`SELECT id FROM issues WHERE id = ? LIMIT 1`)
      .get(canonicalId) as { id: string } | undefined;
    if (!issueRow) {
      throw makeInvalidArgument(`note.unpin supersededBy target issue not found: ${canonicalId}`);
    }
  } else {
    const candidateNoteId = normalizeNoteLookupId(trimmed);
    const targetNote = findNoteMessageRow(db, candidateNoteId);
    if (!targetNote || targetNote.kind !== 'note') {
      throw makeInvalidArgument(`note.unpin supersededBy target note not found: ${candidateNoteId}`);
    }
    canonicalId = targetNote.id;
    targetIsNote = true;
  }

  if (canonicalId === selfNoteId) {
    throw makeInvalidArgument(`note.unpin supersededBy cannot reference the same note (${selfNoteId})`);
  }

  if (targetIsNote) {
    // Direct & transitive supersession cycle detection (prevents A->B->...->A)
    const visited = new Set<string>([selfNoteId]);
    let cursor: string | null = canonicalId;
    const stmtNextMeta = db.prepare(
      `SELECT meta FROM messages_meta WHERE id = ? AND kind = 'note' LIMIT 1`,
    );
    for (let depth = 0; depth < 64 && cursor; depth += 1) {
      if (visited.has(cursor)) {
        throw makeInvalidArgument(
          `note.unpin supersededBy creates a supersession cycle involving ${selfNoteId} and ${canonicalId}`,
        );
      }
      visited.add(cursor);
      const nextRow = stmtNextMeta.get(cursor) as { meta?: string } | undefined;
      if (!nextRow?.meta) break;
      const nextMeta = parseMetaObj(nextRow.meta);
      const rawNext =
        typeof nextMeta.supersededBy === 'string' && nextMeta.supersededBy.trim()
          ? nextMeta.supersededBy.trim()
          : null;
      if (!rawNext) break;
      const nextCanonical = canonicalizeTargetIdOnly(rawNext);
      if (/^I\d+$/i.test(nextCanonical)) break;
      cursor = nextCanonical;
    }
  }

  return canonicalId;
}

function findNoteMessageRow(
  db: DatabaseSync,
  rawNoteId: string,
): { id: string; actor_id: string; role: string; kind: string; summary: string; trace_id: string | null; created_at: number; meta: string } | undefined {
  const lookupId = normalizeNoteLookupId(rawNoteId);
  const direct = db
    .prepare(`SELECT id, actor_id, role, kind, summary, trace_id, created_at, meta FROM messages_meta WHERE id = ? LIMIT 1`)
    .get(lookupId) as
    | { id: string; actor_id: string; role: string; kind: string; summary: string; trace_id: string | null; created_at: number; meta: string }
    | undefined;
  if (direct) return direct;
  return db
    .prepare(
      `SELECT id, actor_id, role, kind, summary, trace_id, created_at, meta
       FROM messages_meta
       WHERE kind = 'note' AND json_valid(meta) AND json_extract(meta, '$.legacyId') = ?
       LIMIT 1`,
    )
    .get(rawNoteId) as
    | { id: string; actor_id: string; role: string; kind: string; summary: string; trace_id: string | null; created_at: number; meta: string }
    | undefined;
}

function forbidden(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'FORBIDDEN';
  return err;
}

interface VerifiedDreamParent {
  parentId: string;
  parentKind: string;
}

function getActorRow(
  db: DatabaseSync,
  actorId: string,
): { id: string; kind: string; parent_id: string | null; project_id: string | null } | undefined {
  return db
    .prepare(`SELECT id, kind, parent_id, project_id FROM actors WHERE id = ? LIMIT 1`)
    .get(actorId) as
    | { id: string; kind: string; parent_id: string | null; project_id: string | null }
    | undefined;
}

function resolveVerifiedDreamParent(db: DatabaseSync, actorId: string): VerifiedDreamParent | null {
  const row = getActorRow(db, actorId);
  if (!row || row.kind !== 'worker' || !row.parent_id) return null;
  const parent = getActorRow(db, row.parent_id);
  if (!parent || parent.kind !== 'root') return null;
  const dreamTrigger = db
    .prepare(
      `SELECT 1 AS ok FROM inbox
       WHERE target_actor_id = ? AND sender_id = ? AND kind = 'dream'
       LIMIT 1`,
    )
    .get(actorId, parent.id) as { ok: number } | undefined;
  if (!dreamTrigger) return null;
  return { parentId: parent.id, parentKind: parent.kind };
}

function isSameOrDescendant(_db: DatabaseSync, targetActorId: string, ancestorId: string): boolean {
  return targetActorId === ancestorId;
}

/**
 * Checks whether a parsed `scope` targets ONLY `allowedOwnerId` (or descendants of `allowedOwnerId`).
 * Rejects wildcard/global/role/cross-project scopes.
 */
export function isParsedScopeWithinSubtree(
  db: DatabaseSync,
  parsed: ParsedPinScope,
  allowedOwnerId: string,
  allowDescendants: boolean,
): boolean {
  if (parsed.hasWildcard) return false;

  const checkTarget = (target: string): boolean => {
    const t = target.trim();
    if (!t) return false;
    const stripped = t.startsWith('actor:')
      ? t.slice('actor:'.length)
      : t.startsWith('project:')
        ? t.slice('project:'.length)
        : t.startsWith('subtree:')
          ? t.slice('subtree:'.length)
          : t;
    if (!allowDescendants) return stripped === allowedOwnerId;
    return isSameOrDescendant(db, stripped, allowedOwnerId);
  };

  if (parsed.kind === 'string') {
    const token = parsed.token!;
    if (!allowDescendants && (token.startsWith('project:') || token.startsWith('subtree:'))) {
      return false;
    }
    return checkTarget(token);
  }

  if (!allowDescendants) return false;
  return parsed.rules!.every((item) => {
    if (typeof item === 'string') return checkTarget(item);
    if (Array.isArray(item.roles) && item.roles.length > 0) return false;
    const targets: string[] = [
      ...(Array.isArray(item.include) ? item.include : []),
      ...(Array.isArray(item.subtree) ? item.subtree : []),
    ];
    return targets.length > 0 && targets.every((t) => checkTarget(t));
  });
}

/**
 * Validates and normalizes `rawScope` via SSoT `parseAndNormalizePinScope` for ALL callers
 * (including `root` and `project` so malformed or black-hole scopes are always rejected with
 * `INVALID_ARGUMENT`), then enforces caller scope authorization. Returns the canonical normalized
 * scope string to persist in `messages_meta.meta.scope`.
 */
function assertCanPinScope(db: DatabaseSync, callerActorId: string, rawScope: string): string {
  const parsed = parseAndNormalizePinScope(rawScope);
  const scope = parsed.normalized;

  if (callerActorId === 'root' || callerActorId === 'user') return scope;
  const caller = getActorRow(db, callerActorId);
  if (caller?.kind === 'root') return scope;

  const dreamParent = resolveVerifiedDreamParent(db, callerActorId);
  if (dreamParent) {
    return scope;
  }

  // Non-root callers (workers, legacy projects, or unregistered callers) may only pin to their own actor scope.
  if (isParsedScopeWithinSubtree(db, parsed, callerActorId, false)) return scope;
  throw forbidden(
    `Forbidden: actor ${callerActorId} can only pin notes to its own scope (actor:${callerActorId}), not "${scope}"`,
  );
}

function canManageActorOwnedNote(
  db: DatabaseSync,
  callerActorId: string,
  ownerActorId: string | null,
): boolean {
  if (!ownerActorId || callerActorId === ownerActorId) return true;
  if (callerActorId === 'root' || callerActorId === 'user') return true;
  const caller = getActorRow(db, callerActorId);
  if (caller?.kind === 'root') return true;

  const dreamParent = resolveVerifiedDreamParent(db, callerActorId);
  if (dreamParent) {
    return true;
  }
  return false;
}

function assertCallerCanActForNoteActor(
  db: DatabaseSync,
  caller: KernelCallerIdentity | undefined,
  targetActorId: string,
  op: string,
): { authActorId: string; resolvedCaller: ReturnType<typeof resolveCallerIdentity> } {
  const resolvedCaller = resolveCallerIdentity(db, caller);
  if (!resolvedCaller || resolvedCaller.isRoot) {
    return { authActorId: targetActorId, resolvedCaller };
  }
  if (targetActorId !== resolvedCaller.callerActorId) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot invoke "${op}" as "${targetActorId}"`,
    );
  }
  return { authActorId: resolvedCaller.callerActorId, resolvedCaller };
}

/**
 * Pre-compresses and writes the note CAS blob strictly OUTSIDE SQLite `BEGIN IMMEDIATE`
 * after validating caller authorization, avoiding zstd CPU/disk blocking on the write lock.
 */
function assertSystemPinFieldsConsistent(note: NoteCreateInput): void {
  if (note.systemPin === true) return;
  const rejected: string[] = [];
  if (note.scope !== undefined) rejected.push('scope');
  if (note.topic !== undefined) rejected.push('topic');
  if (note.pinnedBy !== undefined) rejected.push('pinnedBy');
  if (rejected.length > 0) {
    throw makeInvalidArgument(
      `note.create received system-pin field(s) (${rejected.join(', ')}) without systemPin: true`,
    );
  }
}

/**
 * Guards explicit `note.id` writes (`note.create` and `compact.commit`) against:
 * 1. Cross-actor message / trace ownership collision (`assertMessageOwnership` / `assertTraceOwnership`),
 * 2. Overwriting ANY existing non-`note` `messages_meta` row (e.g. `assistant`/`input`/`compact`/`delegate`)
 *    or any row carrying `turn_id` / non-zero `cost_cents`,
 * 3. Overwriting an existing `systemPin` (or unpinned/superseded) note whose `pinnedBy`/`unpinnedBy`
 *    is outside `governanceActorId`'s authority (`canManageActorOwnedNote`),
 * 4. Overwriting an existing `trace_index` row reserved for `steps:*` or referenced by non-note history,
 *    another message (`m.id != id`), or an unmanaged `systemPin` note.
 */
export function assertNoteWriteTargetAllowed(
  ctx: KernelHandlerContext,
  id: string,
  noteActorId: string,
  governanceActorId: string,
  op: 'note.create' | 'compact.commit' = 'note.create',
): void {
  assertMessageOwnership(ctx.stmts, id, noteActorId);
  assertTraceOwnership(ctx.stmts, id, noteActorId, { rejectUnownedExisting: true });

  const existingMsg = ctx.db.raw
    .prepare(
      `SELECT id, actor_id, kind, turn_id, cost_cents, meta
       FROM messages_meta
       WHERE id = ?
       LIMIT 1`,
    )
    .get(id) as
    | {
        id: string;
        actor_id: string;
        kind: string;
        turn_id: string | null;
        cost_cents: number;
        meta: string;
      }
    | undefined;

  if (existingMsg) {
    if (
      existingMsg.kind !== 'note' ||
      existingMsg.turn_id !== null ||
      Number(existingMsg.cost_cents ?? 0) !== 0
    ) {
      const err = new Error(
        `Message id "${id}" (kind="${existingMsg.kind}") already exists and cannot be overwritten via ${op}`,
      ) as Error & { code?: string; data?: unknown };
      err.code = 'ID_CONFLICT';
      err.data = { id, existingKind: existingMsg.kind, actorId: noteActorId };
      throw err;
    }

    const existingMeta = parseMetaObj(existingMsg.meta);
    if (existingMeta.systemPin === true) {
      const existingPinnedBy =
        typeof existingMeta.pinnedBy === 'string' && existingMeta.pinnedBy.trim()
          ? existingMeta.pinnedBy.trim()
          : existingMsg.actor_id;
      if (!canManageActorOwnedNote(ctx.db.raw, governanceActorId, existingPinnedBy)) {
        throw forbidden(
          `Forbidden: ${governanceActorId} cannot overwrite system-pinned note ${id} pinned by ${existingPinnedBy}`,
        );
      }
    } else if (typeof existingMeta.unpinnedBy === 'string' && existingMeta.unpinnedBy.trim()) {
      const existingUnpinnedBy = existingMeta.unpinnedBy.trim();
      if (!canManageActorOwnedNote(ctx.db.raw, governanceActorId, existingUnpinnedBy)) {
        throw forbidden(
          `Forbidden: ${governanceActorId} cannot overwrite note ${id} governed by ${existingUnpinnedBy}`,
        );
      }
    }
  }

  const traceExists = ctx.stmts.stmtSelectTraceExists.get(id) as { id: string } | undefined;
  if (traceExists) {
    if (id.startsWith('steps:')) {
      const err = new Error(
        `Trace id "${id}" is a reserved step trace and cannot be overwritten via ${op}`,
      ) as Error & { code?: string; data?: unknown };
      err.code = 'ID_CONFLICT';
      err.data = { id, actorId: noteActorId };
      throw err;
    }
    const msgRefs = ctx.db.raw
      .prepare(
        `SELECT id, kind, turn_id, cost_cents, actor_id, meta
         FROM messages_meta
         WHERE trace_id = ?
         LIMIT 10`,
      )
      .all(id) as Array<{
      id: string;
      kind: string;
      turn_id: string | null;
      cost_cents: number;
      actor_id: string;
      meta: string;
    }>;
    for (const ref of msgRefs) {
      if (
        ref.id !== id ||
        ref.kind !== 'note' ||
        ref.turn_id !== null ||
        Number(ref.cost_cents ?? 0) !== 0
      ) {
        const err = new Error(
          `Trace id "${id}" is referenced by message "${ref.id}" (kind="${ref.kind}") and cannot be overwritten via ${op}`,
        ) as Error & { code?: string; data?: unknown };
        err.code = 'ID_CONFLICT';
        err.data = { id, refMessageId: ref.id, refKind: ref.kind, actorId: noteActorId };
        throw err;
      }
      const refMeta = parseMetaObj(ref.meta);
      if (refMeta.systemPin === true) {
        const pinnedBy =
          typeof refMeta.pinnedBy === 'string' && refMeta.pinnedBy.trim()
            ? refMeta.pinnedBy.trim()
            : ref.actor_id;
        if (!canManageActorOwnedNote(ctx.db.raw, governanceActorId, pinnedBy)) {
          throw forbidden(
            `Forbidden: ${governanceActorId} cannot overwrite trace for system-pinned note ${ref.id} pinned by ${pinnedBy}`,
          );
        }
      }
    }
    const nonNoteViewRef = ctx.db.raw
      .prepare(
        `SELECT entry_id, entry_kind
         FROM view_entries
         WHERE (entry_id = ? OR trace_id = ?)
           AND entry_kind != 'note'
         LIMIT 1`,
      )
      .get(id, id) as { entry_id: string; entry_kind: string } | undefined;
    if (nonNoteViewRef) {
      const err = new Error(
        `Trace id "${id}" is referenced by view entry "${nonNoteViewRef.entry_id}" (kind="${nonNoteViewRef.entry_kind}") and cannot be overwritten via ${op}`,
      ) as Error & { code?: string; data?: unknown };
      err.code = 'ID_CONFLICT';
      err.data = {
        id,
        entryId: nonNoteViewRef.entry_id,
        entryKind: nonNoteViewRef.entry_kind,
        actorId: noteActorId,
      };
      throw err;
    }
  }
}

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

  const tokenCount = Math.max(1, Math.ceil(redactedContent.length / 4));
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
          `Forbidden: only the pinner (${pinnedBy}), an ancestor/root actor, or a scoped Dream session can unpin ${noteId}`,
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
      `Forbidden: actor "${callerId || '(unknown)'}" cannot run note.list_pinned_all (root, project, or verified Dream only).`,
    );
  }
  const rawLimit = input.limit;
  const limit =
    typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, 500)
      : 100;
  return listAllPinnedNotes(ctx.db.raw, limit);
}
