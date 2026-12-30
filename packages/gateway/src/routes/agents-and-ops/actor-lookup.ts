import {
  hasActiveActorNameCollisionInDb,
  queryActiveActorHierarchyRows,
  queryActiveIssueWorkerRows,
  queryActorByNamePriority,
} from '../../../../store/src/index.ts';
import { getTurnControl, type RouteRequest } from '../context.ts';
import { invalidateResourcesSnapshotCache } from '../resources.ts';
import { invalidateResponseCacheDomain } from '../response-cache.ts';
import { invalidateSyncReadDomains } from '../sync-and-sse.ts';
import { isReleaseCanaryActorId } from '../sync-vnext-mappers.ts';

export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TERMINAL_ACTOR_STATUSES = new Set(['closed', 'killed', 'exited']);

export function isTerminalActorStatus(status: string | null | undefined): boolean {
  return typeof status === 'string' && TERMINAL_ACTOR_STATUSES.has(status.trim().toLowerCase());
}

export function isOwnerSession(session: { role: string }): boolean {
  return session.role === 'owner' || session.role === 'local';
}

export interface ResolvedActorTarget {
  trimmedActorId: string;
  canonicalActorId: string;
  actor: { id: string; kind?: string; name?: string; status?: string } | null;
  isRoot: boolean;
}

export function invalidateAgentMutationCaches(store: RouteRequest['ctx']['store']): void {
  invalidateResponseCacheDomain(store, 'agents');
  invalidateResponseCacheDomain(store, 'monitor');
  invalidateResourcesSnapshotCache(store);
  invalidateSyncReadDomains(store);
}

export function listRunningDescendantActorIds(ctx: RouteRequest['ctx'], target: ResolvedActorTarget): string[] {
  let rows: Array<{ id: string; parent_id?: string | null; status?: string | null }> = [];
  try {
    const dbRows = queryActiveActorHierarchyRows(ctx.store.db);
    if (dbRows !== null) {
      rows = dbRows;
    } else if (typeof ctx.store.listAgents === 'function') {
      const page = ctx.store.listAgents({ excludeStatuses: ['closed', 'killed', 'exited'], limit: 1000 });
      rows = page.agents.map((a) => ({ id: a.id, parent_id: a.parent_id, status: a.status }));
    }
  } catch {
    rows = [];
  }

  const childrenByParent = new Map<string, Array<{ id: string; status: string }>>();
  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    const parentId = typeof row.parent_id === 'string' ? row.parent_id.trim() : '';
    if (!id || !parentId || isReleaseCanaryActorId(id)) continue;
    let bucket = childrenByParent.get(parentId);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(parentId, bucket);
    }
    bucket.push({ id, status: typeof row.status === 'string' ? row.status.trim().toLowerCase() : '' });
  }

  const seeds = [target.canonicalActorId];
  if (target.isRoot && target.canonicalActorId !== 'root') seeds.push('root');
  const visited = new Set<string>(seeds);
  const queue = [...seeds];
  const runningDescendants: string[] = [];

  while (queue.length > 0) {
    const parentId = queue.shift()!;
    const children = childrenByParent.get(parentId);
    if (!children) continue;
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      queue.push(child.id);
      const hasRemoteTurn = Boolean(getTurnControl(ctx)?.getActiveActorTurn(child.id, true));
      if (child.status === 'running' || hasRemoteTurn) {
        runningDescendants.push(child.id);
      }
    }
  }

  return runningDescendants;
}

// Issue conversations can have several delegates under different coordinators.
// Match the binding, never the whole tree of a shared root or project.
export function listRunningIssueWorkers(ctx: RouteRequest['ctx'], targetId: string, issueId: string): string[] {
  const rows = queryActiveIssueWorkerRows(ctx.store.db, issueId, targetId);
  return rows.filter(row => !isReleaseCanaryActorId(row.id) &&
    (row.status === 'running' || getTurnControl(ctx)?.getActiveActorTurn(row.id))).map(row => row.id);
}

export function resolveTargetActor(ctx: RouteRequest['ctx'], rawActorId: string): ResolvedActorTarget {
  const trimmedActorId = rawActorId.trim();
  if (!trimmedActorId) {
    return { trimmedActorId: '', canonicalActorId: '', actor: null, isRoot: false };
  }

  let rootId: string | null = null;
  try {
    if (typeof ctx.store.getRootActorId === 'function') {
      const rid = ctx.store.getRootActorId();
      if (typeof rid === 'string' && rid.trim()) rootId = rid.trim();
    }
  } catch {
    rootId = null;
  }

  let actor: { id: string; kind?: string; name?: string; status?: string } | null = null;
  try {
    actor = ctx.store.getAgent?.(trimmedActorId) ?? null;
  } catch {
    actor = null;
  }

  // Mirror Kernel execActorKill fallback (trim + actors.name priority lookup) so Gateway
  // authorization and downstream actor resolution can never diverge on aliases.
  if (!actor) {
    const byName = queryActorByNamePriority(ctx.store.db, trimmedActorId);
    if (byName?.id) {
      try {
        actor = ctx.store.getAgent?.(byName.id) ?? {
          id: byName.id,
          kind: byName.kind,
          name: byName.name,
          status: byName.status,
        };
      } catch {
        // Ignore lookup errors in minimal mock stores
      }
    }
  }

  if (!actor && rootId) {
    try {
      const rootAgent = ctx.store.getAgent?.(rootId) ?? null;
      if (rootAgent?.name && rootAgent.name.trim() === trimmedActorId) {
        actor = rootAgent;
      }
    } catch {
      // Ignore lookup errors in minimal mock stores
    }
  }

  const canonicalActorId = actor?.id?.trim() || (trimmedActorId === 'root' && rootId ? rootId : trimmedActorId);
  const isRoot =
    trimmedActorId === 'root' ||
    canonicalActorId === 'root' ||
    (rootId !== null && (trimmedActorId === rootId || canonicalActorId === rootId)) ||
    actor?.kind === 'root';

  return { trimmedActorId, canonicalActorId, actor, isRoot };
}

export function hasActiveActorNameCollision(
  ctx: RouteRequest['ctx'],
  selfActorId: string,
  candidateName: string,
): boolean {
  const lower = candidateName.trim().toLowerCase();
  if (!lower) return false;

  try {
    const rootId = typeof ctx.store.getRootActorId === 'function' ? ctx.store.getRootActorId()?.trim() : null;
    if (rootId && rootId !== selfActorId) {
      if (rootId.toLowerCase() === lower) return true;
      const rootActor = ctx.store.getAgent?.(rootId) ?? null;
      if (
        rootActor &&
        !isTerminalActorStatus(rootActor.status) &&
        typeof rootActor.name === 'string' &&
        rootActor.name.trim().toLowerCase() === lower
      ) {
        return true;
      }
    }
  } catch {
    // Ignore mock store lookup errors
  }

  const dbCollision = hasActiveActorNameCollisionInDb(ctx.store.db, selfActorId, lower);
  if (dbCollision !== null) return dbCollision;

  try {
    const direct = ctx.store.getAgent?.(candidateName) ?? null;
    if (direct && direct.id !== selfActorId && !isTerminalActorStatus(direct.status)) {
      return true;
    }
    if (typeof ctx.store.listAgents === 'function') {
      const page = ctx.store.listAgents({ excludeStatuses: ['closed', 'killed', 'exited'], limit: 1000 });
      return page.agents.some(
        (a) =>
          a.id !== selfActorId &&
          !isTerminalActorStatus(a.status) &&
          (a.id.trim().toLowerCase() === lower ||
            (a.kind === 'root' && typeof a.name === 'string' && a.name.trim().toLowerCase() === lower)),
      );
    }
  } catch {
    // Ignore mock store lookup errors
  }

  return false;
}

export function filterCanaryAgentsPage<T extends { agents: ReadonlyArray<{ id: string }>; total?: number }>(page: T): T {
  const filtered = page.agents.filter((a) => !isReleaseCanaryActorId(a.id));
  if (filtered.length === page.agents.length) return page;
  const removed = page.agents.length - filtered.length;
  return {
    ...page,
    agents: filtered,
    ...(typeof page.total === 'number' ? { total: Math.max(0, page.total - removed) } : {}),
  };
}
