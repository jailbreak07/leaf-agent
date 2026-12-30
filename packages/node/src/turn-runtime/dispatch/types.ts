import type { resolveActorManagedWorktree, turnBillingMode } from '../../../../platform/src/index.ts';
import type { PrepResult } from '../../remote-cas/prepare.ts';
import type {
  RemoteTurnHistoryEntry,
  RemoteWorkerSessionState,
  RunnableActorCandidate,
  resolveActorRoutingPlan,
  selectNodePlacement,
} from '../../node-turn-routing.ts';

export const NODE_STARTUP_GRACE_MS = 5_000;

export interface PendingPreparation {
  readonly controller: AbortController;
  readonly nodeId: string;
  readonly inboxSeqs?: readonly number[];
  turnId?: string;
}

export interface PackagedManifestBase {
  readonly gitSync?: NonNullable<PrepResult['gitSnapshot']>['gitSync'];
  readonly files?: NonNullable<PrepResult['snapshot']>['files'];
  readonly workspaceWarning?: string;
  readonly omittedUntracked?: NonNullable<PrepResult['gitSnapshot']>['omittedUntracked'];
  readonly skippedSymlinks?: NonNullable<PrepResult['gitSnapshot']>['skippedSymlinks'];
  readonly resolvedDeliverables: { readonly issueId: string; readonly hostDir: string } | null;
  readonly reportsFiles?: NonNullable<PrepResult['snapshot']>['files'];
  readonly reportsTruncated?: boolean;
  readonly sessionPayload: Record<string, unknown>;
  readonly metadata: Record<string, unknown>;
}

export interface LocalCandidate {
  readonly candidate: RunnableActorCandidate;
  readonly actorId: string;
  readonly candidateSeq: number | null;
  readonly routing: ReturnType<typeof resolveActorRoutingPlan>;
}

export interface ReconcilableDispatchedItem {
  readonly candidate: RunnableActorCandidate;
  readonly actorId: string;
  readonly candidateSeq: number | null;
}

export interface PlannedCandidateDispatch {
  readonly preparation?: PendingPreparation;
  readonly candidate: RunnableActorCandidate;
  readonly actorId: string;
  readonly candidateSeq: number | null;
  readonly routing: ReturnType<typeof resolveActorRoutingPlan>;
  readonly placement: NonNullable<ReturnType<typeof selectNodePlacement>>;
  readonly effectiveIssueId: string | undefined;
  readonly remoteSession: RemoteWorkerSessionState | null;
  readonly billing: ReturnType<typeof turnBillingMode>;
  readonly cli: string | null;
  readonly reusableSessionId: string | undefined;
  readonly priorTurns: readonly RemoteTurnHistoryEntry[] | undefined;
  readonly initialInputCandidate: RunnableActorCandidate;
  readonly agentType: string;
  readonly resolvedCliId: string | null;
  readonly remKey: string;
  readonly managedWorktree: ReturnType<typeof resolveActorManagedWorktree>;
  readonly wtKey: string | null;
}
