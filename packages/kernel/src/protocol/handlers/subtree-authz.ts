import type { DatabaseSync, StatementSync } from 'node:sqlite';

export interface KernelCallerIdentity {
  actorId?: string | null;
  actorKind?: string | null;
}

export interface ResolvedKernelCaller {
  callerActorId: string;
  actorKind: string | null;
  isRoot: boolean;
  isRegistered: boolean;
}

export interface ActorHierarchyRow {
  id: string;
  kind: string | null;
  parent_id: string | null;
  project_id: string | null;
}

const actorHierarchyStmtCache = new WeakMap<DatabaseSync, StatementSync>();
const rootActorIdStmtCache = new WeakMap<DatabaseSync, StatementSync>();

export function makePermissionDeniedError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'PERMISSION_DENIED';
  return err;
}

export function selectActorHierarchyRow(
  db: DatabaseSync,
  actorId: string,
): ActorHierarchyRow | undefined {
  let stmt = actorHierarchyStmtCache.get(db);
  if (!stmt) {
    stmt = db.prepare(`SELECT id, kind, parent_id, project_id FROM actors WHERE id = ? LIMIT 1`);
    actorHierarchyStmtCache.set(db, stmt);
  }
  return stmt.get(actorId) as ActorHierarchyRow | undefined;
}

/**
 * Extracts optional caller attribution from an RPC request object.
 * Set `allowActorIdFallback: true` ONLY on ops where `req.actorId` is NOT the target actor
 * (e.g. `wait.cancel`).
 */
export function extractCallerIdentity(
  req: unknown,
  opts?: { allowActorIdFallback?: boolean },
): KernelCallerIdentity | undefined {
  if (!req || typeof req !== 'object' || Array.isArray(req)) return undefined;
  const ext = req as {
    callerActorId?: unknown;
    actorId?: unknown;
    callerActorKind?: unknown;
    actorKind?: unknown;
  };
  const callerActorId =
    typeof ext.callerActorId === 'string' && ext.callerActorId.trim()
      ? ext.callerActorId.trim()
      : opts?.allowActorIdFallback && typeof ext.actorId === 'string' && ext.actorId.trim()
        ? ext.actorId.trim()
        : undefined;
  if (!callerActorId) return undefined;

  const callerActorKind =
    typeof ext.callerActorKind === 'string' && ext.callerActorKind.trim()
      ? ext.callerActorKind.trim()
      : typeof ext.actorKind === 'string' && ext.actorKind.trim()
        ? ext.actorKind.trim()
        : undefined;
  return { actorId: callerActorId, actorKind: callerActorKind };
}

/**
 * Resolves and verifies a caller's authoritative role from the `actors` table.
 * Returns `null` when no `callerActorId` is provided (unauthenticated local Gateway/internal UDS).
 * Fails closed with `PERMISSION_DENIED` on any `actorKind` mismatch or privileged claim by an unregistered actor.
 * Under the flat root+worker architecture, only `root` receives platform privileges;
 * all non-root actors (including legacy `project` rows) receive worker least privilege.
 */
export function resolveCallerIdentity(
  db: DatabaseSync,
  caller?: KernelCallerIdentity,
): ResolvedKernelCaller | null {
  const callerActorId = typeof caller?.actorId === 'string' ? caller.actorId.trim() : '';
  if (!callerActorId) return null;

  const callerRow = selectActorHierarchyRow(db, callerActorId);
  const dbKind = callerRow?.kind?.trim().toLowerCase() || null;
  const inputKind =
    typeof caller?.actorKind === 'string' && caller.actorKind.trim()
      ? caller.actorKind.trim().toLowerCase()
      : undefined;

  if (callerRow) {
    if (inputKind !== undefined && inputKind !== dbKind) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: actor kind mismatch for "${callerActorId}" (claimed=${inputKind}, actual=${dbKind ?? 'unknown'})`,
      );
    }
    return {
      callerActorId,
      actorKind: dbKind,
      isRoot: dbKind === 'root',
      isRegistered: true,
    };
  }

  if (callerActorId === 'root') {
    if (inputKind !== undefined && inputKind !== 'root') {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: actor kind mismatch for "${callerActorId}" (claimed=${inputKind}, actual=root)`,
      );
    }
    return {
      callerActorId,
      actorKind: 'root',
      isRoot: true,
      isRegistered: false,
    };
  }

  if (inputKind !== undefined && inputKind !== 'worker') {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: unregistered actor "${callerActorId}" cannot claim actorKind "${inputKind}"`,
    );
  }
  return {
    callerActorId,
    actorKind: inputKind ?? null,
    isRoot: false,
    isRegistered: false,
  };
}

/**
 * Verifies that an attributed caller is `root` (rejects workers, commands, retired legacy projects,
 * and unregistered non-root callers with `PERMISSION_DENIED`). Returns `null` for unauthenticated local calls.
 */
export function requirePlatformCaller(
  db: DatabaseSync,
  caller: KernelCallerIdentity | undefined,
  op: string,
): ResolvedKernelCaller | null {
  const resolved = resolveCallerIdentity(db, caller);
  if (!resolved || resolved.isRoot) return resolved;
  throw makePermissionDeniedError(
    `PERMISSION_DENIED: actor "${resolved.callerActorId}" (kind=${resolved.actorKind ?? 'unknown'}) cannot invoke "${op}"`,
  );
}

/**
 * Single Source of Truth for actor visibility RBAC across `actor.get`, `actor.list`,
 * `actor.status`, and `actor.ps`.
 * - Unauthenticated local platform calls (`resolvedCaller === null`) and `root` callers
 *   receive global visibility (`allowedActorIds: null`).
 * - Non-root callers (workers, commands, retired legacy projects, unregistered actors)
 *   are restricted to self, root, and their own `parent_id` / `project_id`.
 */
export function resolveVisibleActorIds(
  db: DatabaseSync,
  caller?: KernelCallerIdentity,
): { resolvedCaller: ResolvedKernelCaller | null; allowedActorIds: Set<string> | null } {
  const resolvedCaller = resolveCallerIdentity(db, caller);
  if (!resolvedCaller || resolvedCaller.isRoot) {
    return { resolvedCaller, allowedActorIds: null };
  }
  const callerRow = selectActorHierarchyRow(db, resolvedCaller.callerActorId);
  let stmtRoot = rootActorIdStmtCache.get(db);
  if (!stmtRoot) {
    stmtRoot = db.prepare(`SELECT id FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1`);
    rootActorIdStmtCache.set(db, stmtRoot);
  }
  const rootRow = stmtRoot.get() as { id: string } | undefined;
  const allowedActorIds = new Set<string>(['root', resolvedCaller.callerActorId]);
  if (rootRow?.id) allowedActorIds.add(rootRow.id);
  if (callerRow?.parent_id?.trim()) allowedActorIds.add(callerRow.parent_id.trim());
  if (callerRow?.project_id?.trim()) allowedActorIds.add(callerRow.project_id.trim());
  return { resolvedCaller, allowedActorIds };
}
