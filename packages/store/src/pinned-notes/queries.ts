// Read-only SQLite queries and workspace-wide audit loaders for system-pinned notes
// in `messages_meta` (kind='note', meta.systemPin=true).

import type { DatabaseSync } from 'node:sqlite';
import { parseJsonObject, safeParseJson } from '../db.ts';
import {
  DEFAULT_PINNED_NOTE_LIMIT,
  deriveNoteTopic,
  estimateNoteTokens,
  evaluatePinnedMemoryBudget,
  type PinnedMemoryBudgetEvaluation,
  type PinnedMemoryOmissionReason,
} from './rendering.ts';
export { DEFAULT_PINNED_NOTE_LIMIT };
import {
  buildActorScopes,
  isPinnedScopeOrphaned,
  isPinnedScopeVisibleToWorkers,
  matchesPinnedScopes,
  type AllPinnedNoteRecord,
  type PinnedNoteRecord,
  type PinnedNoteVisibility,
  type PinnedScopeFilterOptions,
  type ScopeActorDescriptor,
} from './scope-matching.ts';

export function collectActorAncestors(db: DatabaseSync, actorId: string): string[] {
  const ancestors: string[] = [];
  const visited = new Set<string>([actorId]);
  let stmt: ReturnType<DatabaseSync['prepare']> | null = null;
  try {
    stmt = db.prepare(`SELECT parent_id, project_id FROM actors WHERE id = ? LIMIT 1`);
  } catch {
    return ancestors;
  }
  let currentId: string | null = actorId;
  for (let depth = 0; depth < 16 && currentId; depth += 1) {
    const row = stmt.get(currentId) as { parent_id: string | null; project_id: string | null } | undefined;
    if (!row) break;
    if (row.project_id && !visited.has(row.project_id)) {
      visited.add(row.project_id);
      ancestors.push(row.project_id);
    }
    if (row.parent_id && !visited.has(row.parent_id)) {
      visited.add(row.parent_id);
      ancestors.push(row.parent_id);
      currentId = row.parent_id;
    } else {
      break;
    }
  }
  return ancestors;
}

function parseStringArray(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? safeParseJson(raw) : null;
  return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * Loads all system-pinned notes (`messages_meta` with `meta.systemPin === true`)
 * matching the given scopes/ancestors.
 */
export function listPinnedNotesByScopes(
  db: DatabaseSync,
  scopes: readonly string[],
  limit = DEFAULT_PINNED_NOTE_LIMIT,
  opts?: PinnedScopeFilterOptions,
): PinnedNoteRecord[] {
  if ((scopes.length === 0 && !opts?.actorId && !opts?.projectId) || limit <= 0) return [];
  return readPinnedNotes(db, limit, (scope) => matchesPinnedScopes(scope, scopes, opts), (note) => note, opts?.onScopeMismatch);
}

function readPinnedNotes<T>(
  db: DatabaseSync,
  limit: number,
  accepts: (scope: string) => boolean,
  project: (note: PinnedNoteRecord) => T,
  onScopeMismatch?: PinnedScopeFilterOptions['onScopeMismatch'],
): T[] {
  const matched: T[] = [];

  // Match Settings (GatewayRoStore.listPinnedNotes), including same-ms writes.
  // Scope filtering precedes the limit.
  try {
    const noteRows = db
      .prepare(
        `SELECT id, actor_id, summary, created_at, meta
         FROM messages_meta
         WHERE kind = 'note' AND json_valid(meta) = 1 AND json_extract(meta, '$.systemPin') = 1
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all() as Array<{
      id: string;
      actor_id: string;
      summary: string;
      created_at: number;
      meta: string;
    }>;
    for (const r of noteRows) {
      const meta = parseJsonObject(r.meta);
      if (meta.systemPin !== true) continue;
      const scope = typeof meta.scope === 'string' && meta.scope.trim() ? meta.scope.trim() : 'global';
      const accepted = accepts(scope);
      if (!accepted && !onScopeMismatch) continue;
      const content =
        typeof meta.content === 'string' && meta.content.length > 0 ? meta.content : r.summary;
      const topic =
        typeof meta.topic === 'string' && meta.topic.trim()
          ? meta.topic.trim()
          : deriveNoteTopic(content, r.id);
      if (!accepted) {
        onScopeMismatch?.({ id: r.id, scope, topic });
        continue;
      }
      const pinnedBy =
        typeof meta.pinnedBy === 'string' && meta.pinnedBy.trim() ? meta.pinnedBy.trim() : r.actor_id;
      const pinnedAt =
        typeof meta.pinnedAt === 'number' && Number.isFinite(meta.pinnedAt)
          ? meta.pinnedAt
          : Number(r.created_at);
      matched.push(
        project({
          id: r.id,
          scope,
          topic,
          content,
          sourceIds: parseStringArray(meta.sources),
          pinnedBy,
          pinnedAt,
          source: 'note',
          tokens: estimateNoteTokens(content),
        }),
      );
      if (matched.length >= limit) return matched;
    }
  } catch {
    // messages_meta may not exist in minimal unit-test DBs
  }

  return matched;
}

export function listPinnedNotesForActor(
  db: DatabaseSync,
  actor: ScopeActorDescriptor,
  limit = DEFAULT_PINNED_NOTE_LIMIT,
): PinnedNoteRecord[] {
  const scopes = buildActorScopes(actor);
  const ancestorIds = collectActorAncestors(db, actor.id);
  return listPinnedNotesByScopes(db, scopes, limit, {
    actorId: actor.id,
    projectId: actor.projectId,
    ancestorIds,
  });
}

/**
 * Checks whether `actorId` is authorized to run the workspace-wide pinned-note audit
 * (`ctx note list --pinned --all` / `note.list_pinned_all`).
 */
export function isActorAuthorizedForAllPinnedAudit(
  db: DatabaseSync,
  actorId: string | null | undefined,
): boolean {
  const trimmed = typeof actorId === 'string' ? actorId.trim() : '';
  if (!trimmed) return false;
  if (trimmed === 'root' || trimmed === 'user') return true;
  try {
    const row = db
      .prepare(`SELECT kind FROM actors WHERE id = ? LIMIT 1`)
      .get(trimmed) as { kind: string } | undefined;
    return row?.kind === 'root';
  } catch {
    return false;
  }
}

/**
 * Lists ALL active system-pinned notes across every scope in the workspace DB (root audit),
 * annotating each note with `workerVisible` and `orphanedTarget` so dead-actor zombie pins and
 * unintended worker-visibility gaps are immediately visible.
 */
export function listAllPinnedNotes(
  db: DatabaseSync,
  limit = 100,
): AllPinnedNoteRecord[] {
  if (limit <= 0) return [];
  const liveActorIds = new Set<string>();
  const activeCoordinatorIds: string[] = [];
  const activeProjectIds = new Set<string>();
  const liveCoordinators: ScopeActorDescriptor[] = [];
  const liveWorkers: ScopeActorDescriptor[] = [];
  try {
    const actorRows = db
      .prepare(`SELECT id, kind, status, parent_id, project_id FROM actors`)
      .all() as Array<{
      id: string;
      kind: string;
      status: string;
      parent_id: string | null;
      project_id: string | null;
    }>;
    for (const a of actorRows) {
      const status = String(a.status ?? '').toLowerCase();
      const isTerminal = status === 'killed' || status === 'closed' || status === 'exited';
      if (!isTerminal) {
        liveActorIds.add(a.id);
        const desc: ScopeActorDescriptor = {
          id: a.id,
          kind: a.kind,
          parentId: a.parent_id,
          projectId: a.project_id,
        };
        if (a.kind === 'root') {
          activeCoordinatorIds.push(a.id);
          liveCoordinators.push(desc);
        } else if (a.kind === 'worker') {
          liveWorkers.push(desc);
        }
        if (a.project_id && a.project_id.trim()) {
          activeProjectIds.add(a.project_id.trim());
        }
      }
    }
  } catch {
    // actors table may not exist in minimal unit-test DBs
  }

  const activeProjectIdList = [...activeProjectIds];
  const classifyVisibility = (scope: string, workerVisible: boolean): PinnedNoteVisibility => {
    if (workerVisible) return 'worker-visible';
    for (const w of liveWorkers) {
      if (
        matchesPinnedScopes(scope, buildActorScopes(w), {
          actorId: w.id,
          projectId: w.projectId,
          ancestorIds: activeCoordinatorIds,
        })
      ) {
        return 'targeted-worker';
      }
    }
    for (const c of liveCoordinators) {
      if (
        matchesPinnedScopes(scope, buildActorScopes(c), {
          actorId: c.id,
          projectId: c.projectId,
          ancestorIds: activeCoordinatorIds,
        })
      ) {
        return 'root-only';
      }
    }
    return 'scoped';
  };

  const annotate = (rec: PinnedNoteRecord): AllPinnedNoteRecord => {
    const workerVisible = isPinnedScopeVisibleToWorkers(
      rec.scope,
      activeCoordinatorIds,
      activeProjectIdList,
    );
    return {
      ...rec,
      workerVisible,
      visibility: classifyVisibility(rec.scope, workerVisible),
      orphanedTarget:
        liveActorIds.size > 0 ? isPinnedScopeOrphaned(rec.scope, liveActorIds, activeProjectIds) : false,
    };
  };

  return readPinnedNotes(db, limit, () => true, annotate);
}

export interface ActorPinnedMemoryBudgetResult {
  actorId: string;
  actorKind: string;
  notes: PinnedNoteRecord[];
  budget: PinnedMemoryBudgetEvaluation;
}

export interface PinnedMemoryBudgetDiagnosticsActor {
  actorId: string;
  usedChars: number;
  keptChars: number;
  maxChars: number;
  maxNotes: number;
  totalNotes: number;
  keptNotes: number;
  truncated: boolean;
  truncationReason: PinnedMemoryOmissionReason | null;
  droppedNoteIds: string[];
}

export interface PinnedMemoryBudgetDiagnostics extends PinnedMemoryBudgetDiagnosticsActor {
  overflowActors?: PinnedMemoryBudgetDiagnosticsActor[];
}

export function resolveScopeActorDescriptor(
  db: DatabaseSync,
  actorId: string,
): ScopeActorDescriptor {
  try {
    const row = db
      .prepare(`SELECT id, kind, parent_id, project_id FROM actors WHERE id = ? LIMIT 1`)
      .get(actorId) as
      | { id: string; kind: string; parent_id: string | null; project_id: string | null }
      | undefined;
    if (row) {
      return {
        id: row.id,
        kind: row.kind,
        parentId: row.parent_id,
        projectId: row.project_id,
      };
    }
  } catch {
    // actors table may not exist in minimal unit-test DBs
  }
  return { id: actorId, kind: actorId === 'root' ? 'root' : 'worker' };
}

export function listActiveRootActors(db: DatabaseSync): ScopeActorDescriptor[] {
  try {
    const rows = db
      .prepare(
        `SELECT id, kind, parent_id, project_id, status
         FROM actors
         WHERE kind = 'root'
         ORDER BY CASE WHEN LOWER(COALESCE(status, '')) NOT IN ('killed', 'closed', 'exited') THEN 0 ELSE 1 END, id ASC`,
      )
      .all() as Array<{
      id: string;
      kind: string;
      parent_id: string | null;
      project_id: string | null;
      status: string | null;
    }>;
    const active = rows.filter((r) => {
      const st = String(r.status ?? '').toLowerCase();
      return st !== 'killed' && st !== 'closed' && st !== 'exited';
    });
    const chosen = active.length > 0 ? active : rows;
    return chosen.map((r) => ({
      id: r.id,
      kind: r.kind,
      parentId: r.parent_id,
      projectId: r.project_id,
    }));
  } catch {
    return [];
  }
}

export function evaluatePinnedMemoryBudgetForActor(
  db: DatabaseSync,
  actor: ScopeActorDescriptor,
  opts?: { maxNotes?: number; maxChars?: number },
): ActorPinnedMemoryBudgetResult {
  const notes = listPinnedNotesForActor(db, actor, Infinity);
  const budget = evaluatePinnedMemoryBudget(notes, opts);
  return {
    actorId: actor.id,
    actorKind: actor.kind,
    notes,
    budget,
  };
}

function toBudgetDiagnosticsActor(
  evalRes: ActorPinnedMemoryBudgetResult,
): PinnedMemoryBudgetDiagnosticsActor {
  const { budget } = evalRes;
  return {
    actorId: evalRes.actorId,
    usedChars: budget.usedChars,
    keptChars: budget.keptChars,
    maxChars: budget.maxChars,
    maxNotes: budget.maxNotes,
    totalNotes: budget.totalNotes,
    keptNotes: budget.keptNotes,
    truncated: budget.truncated,
    truncationReason: budget.truncationReason,
    droppedNoteIds: budget.droppedNoteIds,
  };
}

export function queryRootPinnedMemoryBudgetDiagnostics(
  db: DatabaseSync,
  opts?: { preferredActorId?: string | null; maxNotes?: number; maxChars?: number },
): PinnedMemoryBudgetDiagnostics | null {
  const preferredId = opts?.preferredActorId?.trim() || null;
  const roots = listActiveRootActors(db);
  if (roots.length === 0) {
    if (preferredId === 'root') {
      return toBudgetDiagnosticsActor(
        evaluatePinnedMemoryBudgetForActor(db, { id: 'root', kind: 'root' }, opts),
      );
    }
    return null;
  }

  const ordered =
    preferredId && roots.some((r) => r.id === preferredId)
      ? [roots.find((r) => r.id === preferredId)!, ...roots.filter((r) => r.id !== preferredId)]
      : roots;
  const evaluated = ordered.map((actor) =>
    toBudgetDiagnosticsActor(evaluatePinnedMemoryBudgetForActor(db, actor, opts)),
  );
  const overflowing = evaluated.filter((item) => item.truncated);
  const primary = overflowing[0] ?? evaluated[0]!;
  return overflowing.length > 1
    ? { ...primary, overflowActors: overflowing }
    : primary;
}
