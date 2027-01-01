import type { DecodedSyncAction } from '../record-helpers.ts';

export interface RoAgentListFilter {
  names?: string[];
  q?: string;
  status?: string;
  activeOnly?: boolean;
  excludeStatuses?: readonly string[];
  minUpdatedAt?: number;
  kind?: string;
  project?: string;
  issueId?: string;
  after?: number;
  cursor?: string;
  limit?: number;
}

export interface RoPendingUserInboxRow {
  seq: number;
  targetActorId: string;
  senderId: string;
  kind: string;
  refId: string | null;
  payload: Record<string, unknown>;
  readUrgency: string;
  deliverAt: number;
  dedupKey: string | null;
  createdAt: number;
  ownerRequestResolvedAt?: number | null;
  ownerRequestResolvedReason?: string | null;
}

export interface RoUserInboxMetrics {
  pendingUserInboxCount: number;
  oldestPendingUserMsgAgeMs: number;
}

export interface RoLatestInboundRoute {
  channel: string;
  conversationId: string | null;
  seq: number;
}

export interface RoSyncPayload {
  seq: number;
  hasMore: boolean;
  actions: DecodedSyncAction[];
}

export interface BatchedActorMsgStats {
  total: number;
  reqs: number;
  sent: number;
  started: number | null;
}

export interface BatchedActorFirstInput {
  summary: string;
  meta: string;
}

export interface BatchedActorLastMsg {
  id: string;
  kind: string;
  created_at: number;
}

export interface BatchedActorKidsStats {
  kids: number;
  ended: number;
}

export interface BatchedAgentsStats {
  msgStatsMap: Map<string, BatchedActorMsgStats>;
  firstInputMap: Map<string, BatchedActorFirstInput>;
  lastMsgMap: Map<string, BatchedActorLastMsg>;
  kidsStatsMap: Map<string, BatchedActorKidsStats>;
}

export interface ActorSubtreeAggregate {
  spent: number;
  subtreeSpent: number;
  unknown: number;
  subtreeUnknown: number;
  subtreeFailed: number;
}

export interface SubtreeTargetActor {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly spent_cents: number;
}
