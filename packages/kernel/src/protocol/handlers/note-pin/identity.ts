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

  // Non-root callers (workers, legacy projects, or unregistered callers) may only pin to their own actor scope.
  if (parsed.kind === 'string' && !parsed.hasWildcard &&
      (parsed.token === callerActorId || parsed.token === `actor:${callerActorId}`)) return scope;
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
  return callerActorId === 'root' || callerActorId === 'user' || getActorRow(db, callerActorId)?.kind === 'root';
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

export {
  MAX_SUPERSEDED_BY_LEN,
  assertCanPinScope,
  assertCallerCanActForNoteActor,
  assertSystemPinFieldsConsistent,
  canManageActorOwnedNote,
  canonicalizeAndValidateSupersededBy,
  findNoteMessageRow,
  forbidden,
};
