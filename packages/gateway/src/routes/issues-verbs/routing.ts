import {
  batchLoadOpenOwnerRequests,
  hasUnresolvedPendingOwnerRequest,
  normalizeOwnerSignal,
} from '../../../../store/src/index.ts';
import type { WireIssue } from '../../ro-store.ts';
import type { RouteContext } from '../context.ts';

const TERMINAL_ACTOR_STATUSES = new Set(['exited', 'killed', 'closed', 'stopped', 'done']);
const PAUSED_ACTOR_STATUSES = new Set(['held']);
const UNSCHEDULABLE_ACTOR_STATUSES = new Set([...TERMINAL_ACTOR_STATUSES, ...PAUSED_ACTOR_STATUSES]);

export function isUserOrOwnerAssignee(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const t = val.trim().toLowerCase();
  return t === 'user' || t === 'owner';
}

export function hasOpenOwnerRequests(store: RouteContext['store'], issueId: string): boolean {
  const nowMs = Date.now();
  if (store.db) {
    try {
      const openDelivered = batchLoadOpenOwnerRequests(store.db, [issueId], nowMs).get(issueId)?.length ?? 0;
      if (openDelivered > 0) return true;
      // Also guard unresolved, undrained scheduled/conditional owner requests so an editor cannot
      // close or reassign an issue to silently obsolete pending asks before deliver_at fires.
      if (hasUnresolvedPendingOwnerRequest(store.db, issueId, nowMs)) return true;
    } catch {
      // Fallback for lightweight mock stores or legacy DBs without owner_requests/inbox tables
    }
  }
  if (typeof store.listIssueOwnerRequests === 'function') {
    try {
      return store.listIssueOwnerRequests(issueId, { openOnly: true, nowMs }).length > 0;
    } catch {
      return false;
    }
  }
  return false;
}

export function isOwnerProtectedIssue(store: RouteContext['store'], issue: WireIssue): boolean {
  if (issue.owner_exposed_at != null) return true;
  if (normalizeOwnerSignal(issue.owner_signal) === 'needs_decision') return true;
  if (hasOpenOwnerRequests(store, issue.id)) return true;
  return false;
}

export function isNonUserActor(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const t = val.trim();
  return Boolean(t && !isUserOrOwnerAssignee(t));
}

export function extractIssueFiler(meta: Record<string, unknown> | undefined): string | null {
  if (!meta) return null;
  for (const key of ['created_by', 'createdBy', 'filer', 'filedBy', 'filed_by'] as const) {
    if (isNonUserActor(meta[key])) return (meta[key] as string).trim();
  }
  return null;
}

export function isSchedulableActorStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  const normalized = status.trim().toLowerCase();
  return normalized.length > 0 && !UNSCHEDULABLE_ACTOR_STATUSES.has(normalized);
}

function isSchedulableActor(store: RouteContext['store'], actorId: string | null | undefined): boolean {
  if (!actorId) return false;
  const actor = store.getAgent(actorId);
  return Boolean(actor && isSchedulableActorStatus(actor.status));
}

function isSchedulableCoordinator(store: RouteContext['store'], actorId: string, rootId: string): boolean {
  const actor = store.getAgent(actorId);
  if (!actor || !isSchedulableActorStatus(actor.status)) return false;
  return actor.kind === 'root' || actor.id === rootId;
}

export function resolveReturnTarget(
  store: RouteContext['store'],
  issue: WireIssue,
  rootId: string,
  purpose: 'reply' | 'ack',
): string {
  const normalizedRootId = isNonUserActor(rootId) ? rootId.trim() : 'root';
  const activeAssignee = isNonUserActor(issue.assignee_id) ? issue.assignee_id.trim() : null;
  const direct = activeAssignee ? store.getAgent(activeAssignee) : null;
  if (activeAssignee && direct && isSchedulableActorStatus(direct.status)) return activeAssignee;
  // Budget checks and pending-mutation tracking need an initial target. The
  // Kernel rechecks the assignment when committing a fresh reply.
  if (purpose === 'reply' && !PAUSED_ACTOR_STATUSES.has(direct?.status?.trim().toLowerCase() ?? '')) {
    return normalizedRootId;
  }
  const requireCoordinatorFallback = !!direct;

  const tryList = (candidates: unknown[], requireCoordinator: boolean, seen: Set<string>): string | null => {
    for (const c of candidates) {
      if (!isNonUserActor(c)) continue;
      const id = c.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      if (requireCoordinator ? isSchedulableCoordinator(store, id, normalizedRootId) : isSchedulableActor(store, id)) {
        return id;
      }
    }
    return null;
  };

  const directSeen = new Set<string>(activeAssignee ? [activeAssignee] : []);
  // 2. For fallback from a paused/terminal direct target, never wake
  //    ephemeral non-root workers (e.g. finished/read-only Discovery Workers) solely from
  //    `created_by`, `filer` or `participants`. Prefer a schedulable root.
  const filerHit = tryList(
    [issue.created_by, extractIssueFiler(issue.meta)],
    requireCoordinatorFallback,
    new Set(directSeen),
  );
  if (filerHit) return filerHit;

  // 3. Participants (coordinators only when falling back from paused/terminal target).
  const participantHit = tryList(
    Array.isArray(issue.participants) ? issue.participants : [],
    requireCoordinatorFallback,
    new Set(directSeen),
  );
  if (participantHit) return participantHit;

  // 4. Schedulable root fallback (or normalizedRootId as ultimate fallback).
  const rootHit = tryList([normalizedRootId], false, new Set(directSeen));
  if (rootHit) return rootHit;
  return normalizedRootId;
}
