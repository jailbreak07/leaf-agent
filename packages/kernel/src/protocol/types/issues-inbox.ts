import type { OwnerSignal } from '../../../../store/src/index.ts';

export type OwnerRequestResolveReason = 'answered' | 'obsolete' | 'issue_closed';

export interface OwnerRequestResolveBinding {
  requestSeq?: number;
  issueId?: string;
  requestRef?: string;
  reason?: 'answered' | 'obsolete';
}

export interface OwnerRequestRecord {
  inboxSeq: number;
  issueId: string;
  requestNum: number;
  requestRef: string;
  senderId: string;
  summary: string;
  createdAt: number;
  resolvedAt: number | null;
  resolvedReason: OwnerRequestResolveReason | null;
  resolvedBy: string | null;
  resolvedSourceSeq: number | null;
}

export interface IssueRequestResolveInput {
  issueId?: string;
  requestSeq?: number;
  requestRef?: string;
  requestSeqs?: number[];
  requestRefs?: string[];
  reason: 'answered' | 'obsolete';
  resolvedBy?: string;
  sourceSeq?: number | null;
  /** Caller role hint ('owner' | 'actor'). Trusted owner RPCs (gateway/console) set 'owner'. */
  callerRole?: 'owner' | 'actor';
}

export interface IssueCloseInput {
  issueId: string;
  status: 'done' | 'cancelled';
  summary?: string | null;
  idempotencyKey?: string | null;
  closedBy?: string | null;
  exposeToOwner?: boolean;
}

export interface IssueCreateInput {
  id?: string;
  num?: number;
  title: string;
  body?: string;
  status?: string;
  priority?: number;
  assigneeId?: string | null;
  leadActorId?: string | null;
  parentId?: string | null;
  createdBy?: string | null;
  participants?: string[];
  deferUntil?: number | null;
  ownerSignal?: OwnerSignal;
  /** Explicitly mark the created issue as requiring Owner response (atomically registers an owner_requests Q1 row). */
  needsReply?: boolean;
  exposeToOwner?: boolean;
  meta?: Record<string, unknown>;
}

export interface IssueUpdateInput {
  /** Deltas applied to the current row in the write transaction. */
  addParticipants?: string[];
  removeParticipants?: string[];
  metaPatch?: Record<string, unknown>;
  unsetMeta?: string[];
  id: string;
  title?: string;
  body?: string;
  status?: string;
  priority?: number;
  assigneeId?: string | null;
  /** Persistent issue-session lead. `null` explicitly hands the issue back to root. */
  leadActorId?: string | null;
  parentId?: string | null;
  participants?: string[];
  deferUntil?: number | null;
  ownerSignal?: OwnerSignal;
  /** Explicitly mark the updated issue as requiring Owner response (atomically registers an owner_requests row if none is already open). */
  needsReply?: boolean;
  closeSummary?: string | null;
  idempotencyKey?: string | null;
  closedBy?: string | null;
  updatedBy?: string | null;
  exposeToOwner?: boolean;
  meta?: Record<string, unknown>;
}

export interface IssueMergeInput {
  sourceIds: string[];
  targetId: string;
}

export interface IssueOwnerStateInput {
  issueId: string;
  lastReadSeq?: number;
  lastReadAt?: number;
  manualUnread?: boolean;
  fullDismiss?: boolean;
  starred?: boolean;
  tabSeen?: Record<string, number>;
}

export interface IssueOwnerStateResult {
  issueId: string;
  lastReadSeq: number;
  lastReadAt: number;
  manualUnread: boolean;
  starred: boolean;
  tabSeen: Record<string, number>;
  updatedAt: number;
  inboxSeenCount: number;
  syncSeq: number;
}

export type IssueMutationInput =
  | ({ action: 'create' } & IssueCreateInput)
  | ({ action: 'update' } & IssueUpdateInput)
  | { action: 'dep.add'; issueId: string; blockedById: string }
  | { action: 'dep.remove'; issueId: string; blockedById: string };

export interface InboxPostInput {
  /** Atomically deliver an issue_say to the primary and preflight recipients and apply payload.handoffTo. */
  issueMutation?: { addParticipants?: string[]; ownerSignal?: OwnerSignal };
  /** Validate these later recipients before committing the first post of a fan-out. */
  preflightTargetActorIds?: string[];
  targetActorId: string;
  senderId: string;
  kind: string;
  refId?: string | null;
  payload?: unknown;
  readUrgency?: string;
  deliverAt?: number;
  /** Reliable source-side creation timestamp (epoch ms) from an external IM platform (e.g. Feishu create_time).
   * When present on an Owner issue reply, auto-resolution only clears open owner_requests created at or before this timestamp. */
  sourceCreatedAt?: number | null;
  dedupKey?: string | null;
  /** Optional permanent client idempotency key mapped by Kernel to `cmid:<id>` (survives inbox drain). */
  clientMutationId?: string | null;
  ownerSignal?: OwnerSignal;
  /** Optional message quote reference (purely conversational; NEVER auto-resolves owner_requests). */
  replyTo?: string | null;
  /** Explicitly mark an AI -> Owner message as requiring Owner response (creates an owner_requests row). */
  needsReply?: boolean;
  /** Explicit request resolution bindings processed atomically inside inbox.post. */
  resolveRequests?: OwnerRequestResolveBinding[];
  /** Highest visible inbox seq actually seen by Owner when posting an Owner issue_say (advances last_read_seq monotonically up to seenSeq only). */
  seenSeq?: number;
  /** Raw inbox seqs of open requests known when the Owner sent this reply. [] answers none;
   * omission preserves legacy auto-resolution of all earlier delivered requests. */
  seenRequestSeqs?: number[];
  /** Optional active turn execution identity for lease-fenced inbox writebacks. */
  turnId?: string | null;
  leaseEpoch?: number | null;
}

export type WorkerIssueBindSkipReason =
  | 'needs_decision'
  | 'issue_closed'
  | 'issue_not_found'
  | 'worker_not_eligible';

export interface SkippedWorkerIssueBinding {
  issueId: string;
  reason: WorkerIssueBindSkipReason;
  status?: string;
}

export interface WorkerIssueBindingReceipt {
  boundIssueIds: string[];
  promotedIssueIds: string[];
  skipped: SkippedWorkerIssueBinding[];
}

/** Explicitly authorized cancellation of due chat inputs. Null issueId selects main chat. */
export type PendingChatScope =
  | 'all'
  | ((
      | { through: number }
      | { activeOnly: true }
      | { issueId: string | null; clientMutationIds?: string[]; onlyInflight?: boolean }
    ) & {
      /** Raw inbox.seq known at Stop, inclusive. Zero means no confirmed delivery. */
      throughInboxSeq?: number;
      /** The visible, immutable claim can precede the delivery echo. */
      observedTurnId?: string;
      /** Remote CAS executes without a local Kernel lease. Supplied by the dispatcher only. */
      remoteTurn?: { turnId: string; inboxSeqs: number[] };
    });

export type WaitKind = 'issue' | 'agent' | 'until' | 'owner';

export interface WaitRegisterInput {
  id?: string;
  actorId: string;
  waitKind: WaitKind;
  targetId?: string | null;
  untilAt?: number | null;
  nextHint?: string;
}

export type IssueInboxWaitKernelRequest =
  | { id: string; op: 'issue.create'; issue: IssueCreateInput; addBlockers?: string[] }
  | { id: string; op: 'issue.update'; issue: IssueUpdateInput; addBlockers?: string[]; removeBlockers?: string[] }
  | { id: string; op: 'issue.merge'; merge: IssueMergeInput }
  | {
      id: string;
      op: 'issue.close';
      close: IssueCloseInput;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'issue.request.resolve';
      resolve: IssueRequestResolveInput;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'issue.request.list';
      issueId?: string;
      openOnly?: boolean;
    }
  | {
      id: string;
      op: 'issue.owner_state';
      issueId?: string;
      state?: IssueOwnerStateInput;
      lastReadSeq?: number;
      lastReadAt?: number;
      manualUnread?: boolean;
      fullDismiss?: boolean;
      starred?: boolean;
      tabSeen?: Record<string, number>;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'issue.dep.add'; issueId: string; blockedById: string }
  | { id: string; op: 'issue.dep.remove'; issueId: string; blockedById: string }
  | { id: string; op: 'issue.get'; issueId: string }
  | { id: string; op: 'inbox.post'; message: InboxPostInput }
  | { id: string; op: 'inbox.cancelTimer'; seq: number; callerActorId?: string }
  | {
      id: string;
      op: 'inbox.drain';
      cancelTimers?: boolean;
      turnId?: string;
      leaseEpoch?: number;
      seqs: number[];
      ownerActorId?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'inbox.seen';
      seqs: number[];
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'wait.get'; waitId: string }
  | {
      id: string;
      op: 'wait.register';
      wait: WaitRegisterInput;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorId?: string;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'wait.cancel';
      waitId: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorId?: string;
      actorKind?: string | null;
    };
