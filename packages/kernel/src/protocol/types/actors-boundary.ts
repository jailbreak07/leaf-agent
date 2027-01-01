import type { ActorWorkspaceBinding } from '../../../../platform/src/index.ts';
import type { ApiSpendUsage, ContextBlob } from '../../../../store/src/index.ts';
import type { FaultDomain } from '../../scheduler/engine-health.ts';
import type { TurnAttemptSettlementInput } from '../../scheduler/turn-attempts.ts';
import type {
  InboxPostInput,
  IssueMutationInput,
  PendingChatScope,
  WaitRegisterInput,
} from './issues-inbox.ts';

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
  /** Recheck the original unanswered inputs in the settlement transaction
   * before offering or redeeming a read-only turn's one-shot reply. */
  readReplyGuard?: { inboxSeqs: number[] } & ({ hintText: string } | { hintSeq: number });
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
  /** Issue session continuity role. Ephemeral is the default for legacy delegates. */
  issueRole?: 'lead' | 'candidate' | 'ephemeral';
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
  issueRole?: 'lead' | 'candidate' | 'ephemeral';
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
  issueRole?: 'lead' | 'candidate' | 'ephemeral';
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

export type ActorBoundaryTurnKernelRequest =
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
    };
