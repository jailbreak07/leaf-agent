import type { DatabaseSync } from 'node:sqlite';
import { hasTableColumn } from '../db.ts';
import {
  buildActorScopes,
  collectActorAncestors,
} from '../pinned-notes.ts';

function isBootstrapUnseededRootAgent1(
  db: DatabaseSync,
  viewer: string,
  actorRow: { kind: string } | undefined,
): boolean {
  // Only recognize canonical default root ID `agent1` when the `actors` table is completely empty
  // (fresh/unseeded DB). Once any actor row exists, `actors.kind === 'root'` is strictly authoritative.
  if (viewer !== 'agent1' || actorRow !== undefined) return false;
  return !db.prepare(`SELECT 1 FROM actors LIMIT 1`).get();
}

export function isRootInboxViewer(db: DatabaseSync, viewerActorId: string): boolean {
  const viewer = viewerActorId.trim();
  if (!viewer) return false;
  if (viewer === 'root') return true;
  const row = db
    .prepare(`SELECT kind FROM actors WHERE id = ? LIMIT 1`)
    .get(viewer) as { kind: string } | undefined;
  return row?.kind === 'root' || isBootstrapUnseededRootAgent1(db, viewer, row);
}

/**
 * Returns `null` for `root` and all registered workspace actors (full read-only workspace
 * context visibility per), or an empty set for blank/invalid/unregistered actor IDs
 * (fail-closed).
 */
export function collectVisibleInboxActorIds(
  db: DatabaseSync,
  viewerActorId: string,
): Set<string> | null {
  const viewer = viewerActorId.trim();
  if (!viewer) return new Set<string>();
  if (viewer === 'root') return null;

  const viewerRow = db
    .prepare(`SELECT kind FROM actors WHERE id = ? LIMIT 1`)
    .get(viewer) as { kind: string } | undefined;
  if (viewerRow || isBootstrapUnseededRootAgent1(db, viewer, viewerRow)) {
    return null;
  }

  return new Set<string>();
}

export function canActorReadInboxActors(
  db: DatabaseSync,
  viewerActorId: string,
  actorIds: readonly string[],
): boolean {
  const visible = collectVisibleInboxActorIds(db, viewerActorId);
  if (visible === null) return true;
  if (visible.size === 0) return false;
  return actorIds.some((id) => visible.has(id));
}

export function canActorReadInboxRow(
  db: DatabaseSync,
  viewerActorId: string,
  row: { target_actor_id: string; sender_id: string },
): boolean {
  return canActorReadInboxActors(db, viewerActorId, [row.target_actor_id, row.sender_id]);
}

export interface ActorVisibilityScope {
  /** True for `root` actors (unrestricted workspace visibility). */
  unrestricted: boolean;
  /** True when `viewerActorId` is blank/invalid (fail-closed: sees nothing). */
  denied: boolean;
  /** Trimmed viewer actor ID (empty string if denied). */
  actorId: string;
  /** Whether the actor row exists in `actors` (unknown IDs never receive global/role grants). */
  actorExists: boolean;
  /** Actor kind (`root`, `worker`, `command`, or null if unknown). */
  actorKind: string | null;
  /** Viewer's own project ID (`project.id` for projects, or `actor.project_id` / project ancestor for workers; `null` for root-scoped workers). */
  projectId: string | null;
  /** Exact actor IDs visible to this viewer (`null` for unrestricted root; empty set for denied). */
  visibleActorIds: Set<string> | null;
  /** Precomputed pinned-note scope tokens for `matchesPinnedScopes`. */
  pinnedScopes: string[];
  /** Ancestor IDs for `subtree:` evaluation in `matchesPinnedScopes`. */
  ancestorIds: string[];
}

/**
 * Resolves the unified RBAC visibility scope for a caller actor ID across search,
 * `ctx show`, issues, memories, deliverables, messages, and workspace roots.
 */
export function resolveActorVisibilityScope(
  db: DatabaseSync,
  viewerActorId: string,
): ActorVisibilityScope {
  const viewer = viewerActorId.trim();
  if (!viewer) {
    return {
      unrestricted: false,
      denied: true,
      actorId: '',
      actorExists: false,
      actorKind: null,
      projectId: null,
      visibleActorIds: new Set<string>(),
      pinnedScopes: [],
      ancestorIds: [],
    };
  }
  if (viewer === 'root') {
    return {
      unrestricted: true,
      denied: false,
      actorId: 'root',
      actorExists: true,
      actorKind: 'root',
      projectId: null,
      visibleActorIds: null,
      pinnedScopes: [],
      ancestorIds: [],
    };
  }

  const hasParentCol = hasTableColumn(db, 'actors', 'parent_id');
  const hasProjectCol = hasTableColumn(db, 'actors', 'project_id');
  const row = db
    .prepare(
      `SELECT id, kind${hasParentCol ? ', parent_id' : ', NULL AS parent_id'}${hasProjectCol ? ', project_id' : ', NULL AS project_id'}
       FROM actors WHERE id = ? LIMIT 1`,
    )
    .get(viewer) as
    | { id: string; kind: string; parent_id: string | null; project_id: string | null }
    | undefined;

  if (row?.kind === 'root' || isBootstrapUnseededRootAgent1(db, viewer, row)) {
    return {
      unrestricted: true,
      denied: false,
      actorId: viewer,
      actorExists: Boolean(row),
      actorKind: 'root',
      projectId: null,
      visibleActorIds: null,
      pinnedScopes: [],
      ancestorIds: [],
    };
  }

  const visibleActorIds = collectVisibleInboxActorIds(db, viewer);
  const actorExists = Boolean(row);
  const actorKind = row?.kind ?? null;
  const ancestorIds = actorExists && hasParentCol ? collectActorAncestors(db, viewer) : [];

  const projectId = row?.project_id?.trim() || null;

  const pinnedScopes = row
    ? buildActorScopes({
        id: viewer,
        kind: row.kind,
        parentId: row.parent_id ?? null,
        projectId,
      })
    : [];

  return {
    unrestricted: false,
    denied: false,
    actorId: viewer,
    actorExists,
    actorKind,
    projectId,
    visibleActorIds,
    pinnedScopes,
    ancestorIds,
  };
}

/**
 * Evaluates whether a viewer with `scope` is permitted to read a memory or system-pinned
 * note carrying `rawScope` in internal read-only context retrieval (open to all
 * registered workspace actors; blank/unknown actors remain fail-closed).
 */
export function canActorReadMemoryScope(
  _rawScope: string,
  scope: ActorVisibilityScope,
): boolean {
  if (scope.unrestricted) return true;
  if (scope.denied || !scope.actorExists) return false;
  return true;
}

/**
 * Evaluates read-only visibility for `systemPin` notes across `ctx show`, lexical/direct search,
 * 1-hop graph expansion, and dense vector recall (open to all registered workspace
 * actors; blank/unknown actors remain fail-closed).
 */
export function canActorReadSystemPinNoteMeta(
  _row: { actor_id?: string | null; kind?: string | null; meta?: string | null },
  scope: ActorVisibilityScope | null | undefined,
): boolean {
  if (!scope || scope.unrestricted) return true;
  if (scope.denied || !scope.actorExists) return false;
  return true;
}

export function canActorReadMessageMetaRow(
  _db: DatabaseSync,
  _row: { actor_id: string; kind: string; meta: string },
  scope: ActorVisibilityScope,
): boolean {
  if (scope.unrestricted) return true;
  if (scope.denied || !scope.actorExists) return false;
  return true;
}
