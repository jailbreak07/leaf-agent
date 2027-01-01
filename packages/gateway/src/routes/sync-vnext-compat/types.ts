import type {
  OwnerIssueStateRecord,
  ReportStepSummary,
  WireActor,
  WireActorRuntimeState,
  WireIssue,
  WireReceipt,
} from '../../../../store/src/index.ts';
import type { DeliverablePathNormOptions } from '../../deliverables.ts';
import type { ActorWorkBasisBatch, InboxRow, MessageMetaRow } from '../sync-vnext-mappers.ts';

export type SyncEntityType = 'issue' | 'issueDep' | 'actor' | 'message';
export type SyncLiveEventKind = 'thinking' | 'token' | 'tool_start' | 'tool_stdout' | 'tool_end' | 'status';

export interface SyncLiveEvent {
  actorId: string;
  turnId?: string;
  liveSeq?: number;
  kind: SyncLiveEventKind;
  ts: number;
  text?: string;
  toolName?: string;
  exitCode?: number;
  meta?: Record<string, unknown>;
}

export interface CompatOptions {
  workPathAliases?: Readonly<Record<string, string>>;
  workBasis?: ActorWorkBasisBatch;
  /** Internal fence for callers that already captured the stream epoch. */
  expectedDbEpoch?: string;
  /**
   * When true, returned non-actor projections (and static actor projections
   * without a workBasis enrichment target) may be shared deep-frozen objects
   * directly from the projection cache without per-caller deep cloning.
   */
  readOnly?: boolean;
}

export interface SharedSyncProjectionEntry {
  rawEntityType: string;
  rawEntityId: string;
  rawOp: string;
  value?: Record<string, unknown>;
  skipped?: boolean;
  actor?: WireActor;
  actorRuntimeState?: WireActorRuntimeState | null;
  actorActiveTurnStartedAt?: number | null;
  actorPayload?: Record<string, unknown>;
  actorStaticValue?: Record<string, unknown>;
}

export interface SharedSyncProjectionCache {
  dbEpoch: string;
  dataVersion: number;
  aliasesKey: string;
  /** Earliest wall-clock deadline at which a projected row can change without a SQLite write. */
  expiresAt: number;
  entries: Map<number, SharedSyncProjectionEntry>;
  actors: Map<string, WireActor>;
  actorRuntimeStates: Map<string, WireActorRuntimeState>;
}

export interface SyncHydrationCache {
  workBasis?: ActorWorkBasisBatch;
  issues: Map<string, WireIssue>;
  actors: Map<string, WireActor>;
  issueSummaryById: Map<string, Record<string, unknown>>;
  actorRuntimeStates: Map<string, WireActorRuntimeState>;
  activeTurnStartedAtByActor: Map<string, number>;
  blockedByByIssue: Map<string, string[]>;
  inboxRows: Map<number, InboxRow>;
  messageRows: Map<string, MessageMetaRow>;
  /** One trace per visible report, even when several reports share a turn. */
  turnTraces: Map<string, { steps?: unknown[]; stepSummary?: ReportStepSummary; durationMs?: number }>;
  latestReceipts: Map<string, WireReceipt>;
  hasLiveInbox: Set<string>;
  rootId: string;
  ownerStates: Map<string, OwnerIssueStateRecord>;
  latestUnreadSeqs: Map<string, number>;
  unseenDelayedIssues: Set<string>;
  openReqsByIssue: Map<string, unknown[]>;
  latestCloseByIssue: Map<string, { summary: string }>;
  deliverableAtByIssue: Map<string, Map<string, number>>;
  unreadCutoverAt: number;
  normOpts?: DeliverablePathNormOptions;
  expiresAt: number;
}
