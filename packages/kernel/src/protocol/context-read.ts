import type { KernelRequest } from './types.ts';
import type { IssueListFilter, PsActorsSnapshotOptions } from '../../../store/src/index.ts';

/** A bounded, read-only SQL projection used by workers whose state.db is not mounted. */
export type SqlReadRequest = {
  id: string;
  op: 'sql.query';
  query: string;
  limit?: number;
  maxBytes?: number;
};

type ListOptions = { targetActorId?: string; showAll?: boolean; limit?: number };
type HistoryOptions = ListOptions & { kinds?: string[]; sinceMs?: number };

// targetActorId is always a filter. Only the transport's callerActorId identifies the reader.
export type ContextReadRequest = { id: string; callerActorId?: string; callerActorKind?: string } & (
  | { op: 'issue.list'; filter?: IssueListFilter }
  | { op: 'issue.show'; issueId: string; commentsLimit?: number }
  | { op: 'entry.show'; entryId: string }
  | { op: 'search.query'; query: string; scope?: string; limit?: number; cursor?: string;
      fixed?: boolean; asOfTs?: number; includeInvalidated?: boolean; includeSelf?: boolean; excludeSelfTurnId?: string }
  | { op: 'actor.status'; targetActorId?: string }
  | { op: 'actor.ps'; filter?: PsActorsSnapshotOptions }
  | ({ op: 'inbox.list'; mode?: 'pending' | 'timed' | 'history'; fromActor?: string; seq?: number } & HistoryOptions)
  | ({ op: 'wait.list'; statuses?: string[]; waitId?: string } & ListOptions)
  | ({ op: 'log.list'; grep?: string; failedOnly?: boolean; includeStats?: boolean } & HistoryOptions)
  | ({ op: 'note.friction.list'; subtree?: string; kind?: string; sinceMs?: number } & ListOptions)
);

// Keep proxy admission and dispatcher routing in sync. Existing read RPCs
// also serve trusted, caller-less internal lookups (including proxy authz).
export const EXISTING_CONTEXT_READ_OPS = new Set<string>([
  'actor.list', 'issue.get', 'issue.request.list', 'wait.get',
] satisfies KernelRequest['op'][]);

export const CONTEXT_READ_OPS = new Set<string>([
  'issue.list', 'issue.show', 'entry.show', 'search.query', 'actor.status',
  'actor.ps', 'inbox.list', 'wait.list', 'log.list', 'note.friction.list',
] satisfies ContextReadRequest['op'][]);

export function isContextRead(req: KernelRequest): req is ContextReadRequest {
  return CONTEXT_READ_OPS.has(req.op);
}
