import type { WorkspaceRestore } from '../store/workspace-backup.ts';
import type { ActorWorkspaceBinding } from '../../../platform/src/index.ts';
import type { ApiSpendUsage, ContextBlob, TraceAnnotationInput } from '../../../store/src/index.ts';
import type { FaultDomain } from '../scheduler/engine-health.ts';
import type { TurnAttemptSettlementInput } from '../scheduler/turn-attempts.ts';
import type { OwnerSignal } from '../../../store/src/index.ts';
import type { ContextReadRequest, SqlReadRequest } from './context-read.ts';
import type { NodeControlRequest } from './node-types.ts';
export * from './node-types.ts';
export type { WorkspaceRestore, ActorWorkspaceBinding, OwnerSignal, TurnAttemptSettlementInput };

export interface BoundaryMessageInput {
  id: string;
  role: string;
  kind: string;
  summary?: string;
  traceId?: string | null;
  tokenCount?: number;
  costCents?: number;
  meta?: Record<string, unknown>;
  contextBlobs?: ContextBlob[];
}

export interface BoundaryViewEntryInput {
  entryId: string;
  entryKind: string;
  position?: number;
  active?: boolean;
  tokenCount?: number;
  traceId?: string | null;
}

export interface BoundaryTraceInput {
  id: string;
  sha256: string;
  bytes: number;
  compressedBytes?: number;
  codec?: string;
  expiresAt?: number | null;
  pinned?: boolean;
}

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

export interface IssueCreateInput {
  id?: string;
  num?: number;
  title: string;
  body?: string;
  status?: string;
  priority?: number;
  assigneeId?: string | null;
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

export interface BoundarySpendAccountingItem {
  /** Stable provider invocation accounting ID for exactly-once spend deduplication across commits. */
  accountingId: string;
  kind: 'main' | 'discarded_stale' | 'auto_compact';
  costCents: number;
  /** API calls retain six decimal places until the kernel allocates integer cents. */
  apiUsage?: ApiSpendUsage;
  inputTokens?: number;
  outputTokens?: number;
}

export interface BoundaryQuarantineInput {
  reason: string;
  /** Cooldown duration in ms from commit timestamp. */
  backoffMs?: number;
  /** Absolute epoch ms until which the actor is quarantined. */
  quarantineUntil?: number;
  fatal?: boolean;
  countTowardsGlobalCb?: boolean;
  faultDomain?: FaultDomain;
  provider?: string;
}

export interface BoundaryRequest {
  actorId: string;
  /** Execution turn ID; mandatory together with `leaseEpoch` for all execution-scoped commits and whenever the actor holds an active lease. */
  turnId?: string;
  /** Monotonic execution lease epoch returned by `turn.acquire`; mandatory together with `turnId` for all execution-scoped commits. */
  leaseEpoch?: number;
  /** Idempotency key (e.g. `batch:<session>:<seq>`). Repeating returns the cached commit result without re-applying. */
  idempotencyKey?: string;
  /** Optimistic concurrency guard: latest actor sync_actions seq observed before preparing this commit. */
  expectedSyncSeq?: number;
  /** Pre-request context generation guard: rejects with STALE (`conflictClass='context_generation_changed'`) if compacted since request construction. */
  expectedContextGeneration?: number;
  /** Pre-request active view watermark guard: rejects with STALE (`conflictClass='view_watermark_changed'`) if active view advanced. */
  expectedViewWatermark?: number;
  reservationId?: string;
  actualCostCents?: number;
  /** Exactly-once provider spend items deduplicated by `accountingId` inside `provider_spend_accounting`. */
  spendItems?: BoundarySpendAccountingItem[];
  /**
   * Administrative spend-only reconciliation replay (R6-P1): allows idempotently settling
   * `spendItems` + `reservationId` from the durable unconfirmed-spend ledger even after the
   * original turn lease ended. Strictly forbids any message/view/drain/outbound/status/attempt side effects.
   */
  spendReconciliationOnly?: boolean;
  /** API-only replay of a durable record. Fallback date for pre-dispatch-time entries. */
  apiRecordedAt?: number;
  actorStatus?: string;
  /** Structured TurnAttempt settlement persisted atomically inside Kernel's `turn_attempts` table. */
  turnAttemptSettlement?: TurnAttemptSettlementInput;
  messages?: BoundaryMessageInput[];
  viewEntries?: BoundaryViewEntryInput[];
  /** Entry IDs to mark active = 0 for this actor (e.g. during compaction). */
  deactivateViewEntryIds?: string[];
  traces?: BoundaryTraceInput[];
  drainInboxSeqs?: number[];
  outboundInbox?: InboxPostInput[];
  issueMutations?: IssueMutationInput[];
  /** Persistent waits to register atomically inside the boundary.commit SQLite transaction. */
  waits?: WaitRegisterInput[];
  /**
   * Optional atomic quarantine / retry cooldown registered in the same boundary.commit transaction,
   * eliminating the TOCTOU window between setting `actorStatus: 'idle'` / releasing the turn lease
   * and a separate post-turn `actor.quarantine` RPC.
   */
  quarantine?: BoundaryQuarantineInput;
}

export interface ActorUpsertInput {
  id: string;
  kind: 'root' | 'worker';
  name: string;
  parentId?: string | null;
  projectId?: string | null;
  status?: string;
  model?: string | null;
  workDir?: string | null;
  budgetCents?: number;
  spentCents?: number;
  description?: string | null;
  statusLine?: string | null;
  issueId?: string | null;
  /** Optional list of all issue IDs bound to this actor (multi-issue worker tracking). */
  issueIds?: string[] | null;
  /** Authoritative workspace binding persisted in `actors.workspace_json`. */
  workspace?: ActorWorkspaceBinding | null;
  /** When true (e.g. `ctx delegate`), atomically requires `issueId` to reference an existing non-closed issue. */
  requireOpenIssue?: boolean;
}

export interface ActorPatchInput {
  name?: string;
  model?: string | null;
  description?: string | null;
  statusLine?: string | null;
  workDir?: string | null;
  status?: string;
  budgetCents?: number;
  issueId?: string | null;
  /** Optional list of all issue IDs bound to this actor (multi-issue worker tracking). */
  issueIds?: string[] | null;
  /** Authoritative workspace binding persisted in `actors.workspace_json`. */
  workspace?: ActorWorkspaceBinding | null;
}

export interface ActorRecord {
  id: string;
  kind: 'root' | 'worker';
  name: string;
  parentId: string | null;
  projectId: string | null;
  issueId: string | null;
  issueIds?: string[];
  status: string;
  model: string | null;
  workDir: string | null;
  budgetCents: number;
  spentCents: number;
  description: string | null;
  statusLine: string | null;
  workspace?: ActorWorkspaceBinding | null;
  contextGeneration?: number;
  updatedAt: number;
}

export interface ActorListFilter {
  /** Exclude terminal actors, retaining idle and held actors. */
  activeOnly?: boolean;
  kind?: 'root' | 'worker';
  parentId?: string | null;
  projectId?: string | null;
  issueId?: string | null;
  status?: string;
}

export interface NoteCreateInput {
  id?: string;
  actorId: string;
  content: string;
  sources?: string[];
  /** When true, pins this note into the System Prompt for matching scopes (`note + pin` unification). */
  systemPin?: boolean;
  scope?: string;
  topic?: string;
  pinnedBy?: string;
  /** When false, stores note in messages_meta + CAS without inserting an active view_entries row. Defaults to true (false when systemPin is true unless explicitly true). */
  attachToView?: boolean;
}

export interface NotePinInput {
  noteId: string;
  actorId: string;
  scope?: string;
  topic?: string;
}

export interface NoteUnpinInput {
  noteId: string;
  actorId: string;
  reason?: string;
  /** Optional ID of the note/issue that supersedes this unpinned note (bi-temporal supersession). */
  supersededBy?: string;
  /** Optional explicit invalidation epoch ms timestamp (defaults to commit timestamp). */
  invalidAt?: number;
}

export interface CompactNoteInput {
  id?: string;
  content: string;
  sources?: string[];
}

export interface CompactCommitInput {
  actorId: string;
  notes: CompactNoteInput[];
  /**
   * Optional manifest of active view entry IDs (at `position <= watermarkPos`)
   * to keep active and pinned across this compaction instead of deactivating.
   */
  keepIds?: string[];
  /**
   * Optional watermark position (Watermark-CAS).
   * When provided, only active view_entries with `position <= watermarkPos`
   * are deactivated so late-arriving entries (`position > watermarkPos`) survive.
   */
  watermarkPos?: number;
  /** Optional idempotency key; retrying with the same key returns the cached result without double-shifting. */
  idempotencyKey?: string;
  /** Optional execution lease turnId (mandatory with `leaseEpoch` when initiated by an active turn execution). */
  turnId?: string;
  /** Optional execution lease epoch (mandatory with `turnId` when initiated by an active turn execution). */
  leaseEpoch?: number;
  /** Optional optimistic CAS guard on `actors.context_generation` (rejects with STALE if external compact landed). */
  expectedContextGeneration?: number;
}

export type WaitKind = 'issue' | 'agent' | 'until' | 'owner';

export interface WaitRegisterInput {
  id?: string;
  actorId: string;
  waitKind: WaitKind;
  targetId?: string | null;
  untilAt?: number | null;
  nextHint?: string;
}

export type LiveEventKind =
  | 'thinking'
  | 'token'
  | 'tool_start'
  | 'tool_stdout'
  | 'tool_end'
  | 'status';

export interface LiveEvent {
  actorId: string;
  turnId?: string;
  kind: LiveEventKind;
  ts: number;
  text?: string;
  toolName?: string;
  exitCode?: number;
  meta?: Record<string, unknown>;
}

export type ReleaseTurnOutcomeClass = 'ok' | 'local_fault' | 'upstream_fault' | 'user_abort';

export interface ReleaseTurnOutcomeInput {
  releaseSha?: string;
  turnId?: string | null;
  actorId: string;
  actorKind?: string;
  outcomeClass: ReleaseTurnOutcomeClass;
  failureKind?: string | null;
  isHandshake?: boolean;
  stepsCompleted?: number;
  toolCallsCount?: number;
  streamEventsCount?: number;
  replyExcerpt?: string | null;
  startedAt?: number;
  settledAt?: number;
}

export interface ReleaseTurnOutcomeRecord {
  id: number;
  releaseSha: string;
  turnId: string | null;
  actorId: string;
  actorKind: string;
  outcomeClass: ReleaseTurnOutcomeClass;
  failureKind: string | null;
  isHandshake: boolean;
  stepsCompleted: number;
  toolCallsCount: number;
  streamEventsCount: number;
  replyExcerpt: string | null;
  startedAt: number;
  settledAt: number;
}

export interface ReleaseTurnOutcomeQuery {
  releaseSha?: string;
  sinceMs?: number;
  actorId?: string;
  isHandshake?: boolean;
  limit?: number;
}

export interface ReleaseTurnOutcomeSummary {
  provenCoordinatorTurns: number;
  coordinatorLocalFaults: number;
  distinctWorkerLocalFaults: number;
  provenWorkerTurns: number;
  verifiedHandshakes?: number;
  handshakeLocalFaults?: number;
  latestHandshake: ReleaseTurnOutcomeRecord | null;
}

export interface ReleaseTurnOutcomeQueryResult {
  rows: ReleaseTurnOutcomeRecord[];
  summary: ReleaseTurnOutcomeSummary;
}

export interface HistoryDeletion {
  kind: 'issue' | 'message' | 'inbox';
  key: string;
  workspace: string;
  dbEpoch?: string;
  confirm: true;
}

export interface CliHistorySegmentInput {
  source: 'claude' | 'codex';
  projectPath: string;
  projectName: string;
  sessionId?: string;
  timestamp: string;
  text: string;
}

export interface CliHistoryImportInput {
  segments: CliHistorySegmentInput[];
}

export interface CliHistoryDeleteInput {
  source?: 'claude' | 'codex';
  projectPath?: string;
}

export interface WorkspaceReset {
  workspace: string;
  confirm: true;
  uploadsDir?: string;
  attachmentsDir?: string;
  tracesDir?: string;
}

export type KernelRequest =
  | { id: string; op: 'cli_history.import'; input: CliHistoryImportInput }
  | { id: string; op: 'cli_history.delete'; input: CliHistoryDeleteInput }
  | { id: string; op: 'trace_annotation.create'; input: TraceAnnotationInput }
  | { id: string; op: 'trace_annotation.delete'; annotationId: string }
  | { id: string; op: 'history.restore'; target: WorkspaceRestore }
  | { id: string; op: 'history.delete'; target: HistoryDeletion }
  | { id: string; op: 'history.reset'; target: WorkspaceReset }
  | ContextReadRequest
  | SqlReadRequest
  | { id: string; op: 'ping' }
  | { id: string; op: 'metrics' }
  | {
      id: string;
      op: 'execution.gate.get';
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'execution.gate';
      draining: boolean;
      reason?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'system.diagnostics';
      actorId: string;
      gatewayUrl?: string;
      timeoutMs?: number;
      probeGateway?: boolean;
      probeExecd?: boolean;
      refresh?: boolean;
    }
  | { id: string; op: 'budget.reserve'; actorId: string; reservationId: string; amountCents: number }
  | { id: string; op: 'budget.release'; reservationId: string }
  | {
      id: string;
      op: 'workspace_budget.reserve';
      actorId: string;
      turnId: string;
      /** Omitted only for a Gateway dispatch awaiting its local-fs runner. */
      leaseEpoch?: number;
      dailyBudgetCents: number | null;
      monthlyBudgetCents: number | null;
      ttlMs?: number;
    }
  | { id: string; op: 'workspace_budget.release'; actorId: string; turnId: string }
  | {
      id: string;
      op: 'actor.upsert';
      actor: ActorUpsertInput;
      delegation?: InboxPostInput;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'actor.patch';
      actorId: string;
      patch: ActorPatchInput;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | ({
      id: string;
      op: 'actor.worktree';
      actorId: string;
      workspaceJson: string;
      callerActorId?: string;
      callerActorKind?: string | null;
    } & (
      | { action: 'detach'; updatedAt: number; head: string; repoKey: string; treeKey: string }
      | { action: 'attach'; turnId: string; leaseEpoch: number }
      | { action: 'hold'; turnId: string; leaseEpoch: number; reason: string }
    ))
  | { id: string; op: 'actor.get'; actorId: string }
  | { id: string; op: 'actor.list'; filter?: ActorListFilter }
  | {
      id: string;
      op: 'actor.move';
      actorId: string;
      targetParentId: string;
      projectId?: string | null;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'boundary.commit';
      boundary: BoundaryRequest;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'issue.create'; issue: IssueCreateInput; addBlockers?: string[] }
  | { id: string; op: 'issue.update'; issue: IssueUpdateInput; addBlockers?: string[]; removeBlockers?: string[] }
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
  | { id: string; op: 'autopilot.set'; autopilotUntil: number | null; allowDiscovery?: boolean; discoveryOnly?: boolean; once?: { clientMutationId?: string } }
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
  | {
      id: string;
      op: 'turn.acquire';
      remoteNodeId?: string;
      actorId: string;
      turnId: string;
      inboxSeqs?: number[];
      maxInboxBatch?: number;
      maxAttempts?: number;
      leaseTtlMs?: number;
    }
  | {
      id: string;
      op: 'turn.recover_remote_receipt';
      actorId: string;
      turnId: string;
      remoteNodeId: string;
      receiptEpoch: number;
      inboxSeqs: number[];
    }
  | {
      id: string;
      op: 'turn.heartbeat';
      remoteNodeId?: string;
      actorId: string;
      turnId: string;
      leaseEpoch: number;
      ttlMs?: number;
      /**
       * True (default) when the caller observed real turn execution progress (frames/tools/upload).
       * False for bare remote-node transport keepalives: verifies ownership without resetting
       * `lastHeartbeatAt`/`idleMs` or extending the lease past the no-progress ceiling.
       */
      progressObserved?: boolean;
    }
  | {
      id: string;
      op: 'turn.verify_authority';
      actorId: string;
      turnId: string;
      leaseEpoch: number;
      expectedContextGeneration?: number | null;
      expectedCompactBoundary?: string | null;
    }
  | {
      id: string;
      op: 'turn.release';
      actorId: string;
      turnId?: string;
      leaseEpoch?: number;
      /** History only. A scoped chat stop already settled the attempt before notifying its runner. */
      stoppedApiHistory?: Required<Pick<BoundaryRequest, 'expectedContextGeneration' | 'messages'>>;
      outcome?: 'released' | 'failed' | 'interrupted';
      failureReason?: string;
    }
  | {
      id: string;
      op: 'actor.interrupt';
      cancelPending?: PendingChatScope;
      actorId: string;
      reason?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'scheduler.metrics' }
  | {
      id: string;
      op: 'runner.drain';
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'runner.hello';
      runnerId: string;
      maxConcurrency: number;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'note.create';
      note: NoteCreateInput;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'note.pin';
      noteId: string;
      actorId: string;
      scope?: string;
      topic?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'note.unpin';
      noteId: string;
      actorId: string;
      reason?: string;
      supersededBy?: string;
      invalidAt?: number;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'note.list_pinned_all';
      limit?: number;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'compact.hint_ack'; actorId: string; messageId: string; inputId: string }
  | {
      id: string;
      op: 'compact.commit';
      compact: CompactCommitInput;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'actor.kill';
      actorId: string;
      reason?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'actor.hold';
      actorId: string;
      /** Guard a node-placement hold against a stale snapshot. Null means no due waking message. */
      placementInboxSeq?: number | null;
      reason?: string;
      holdReason?: 'user' | 'circuit_breaker' | 'recovery_gate';
      circuitBroken?: boolean;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'actor.resume';
      actorId: string;
      resetCircuit?: boolean;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'actor.quarantine';
      actorId: string;
      reason: string;
      fatal?: boolean;
      backoffMs?: number;
      countTowardsGlobalCb?: boolean;
      faultDomain?: FaultDomain;
      provider?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'policy.get'; actorId?: string; rootToken?: string }
  | {
      id: string;
      op: 'policy.set';
      actorId?: string;
      rootToken?: string;
      patch?: Record<string, unknown>;
      path?: string;
      value?: unknown;
      unset?: boolean;
      expectedRevision?: number;
      mode?: 'merge' | 'replace';
    }
  | {
      id: string;
      op: 'policy.diff';
      actorId?: string;
      rootToken?: string;
      patch?: Record<string, unknown>;
      path?: string;
      value?: unknown;
      unset?: boolean;
      mode?: 'merge' | 'replace';
    }
  | { id: string; op: 'issue.get'; issueId: string }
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
    }
  | {
      id: string;
      op: 'engine.halt';
      engine: string;
      reason: string;
      errorCode?: string;
      trippedByActor?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'engine.status'; engine?: string }
  | {
      id: string;
      op: 'engine.reset';
      /** Gateway already recovered one slot under the runtime lock. Leave all other slots untouched. */
      slotAuthRecovered?: boolean;
      engine: string;
      reason?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'release.record_turn_outcome';
      outcome: ReleaseTurnOutcomeInput;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'release.query_turn_outcomes'; query?: ReleaseTurnOutcomeQuery }
  | { id: string; op: 'live.publish'; event: LiveEvent }
  | { id: string; op: 'live.subscribe' }
  | NodeControlRequest;

export interface KernelResponse<T = unknown> {
  id: string;
  ok: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    data?: unknown;
  };
}

export interface KernelNotify {
  type?: 'notify';
  event: 'interrupt' | 'shutdown' | 'wakeup';
  actorId?: string;
  turnId?: string;
  leaseEpoch?: number;
  reason?: string;
  mode?: 'immediate' | 'step_boundary';
  inboxSeq?: number;
  payload?: unknown;
}

export interface KernelLivePush {
  push: 'live';
  event: LiveEvent;
}
