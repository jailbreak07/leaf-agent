import type { ActorWorkspaceBinding } from '../../platform/src/index.ts';

export interface ActorRecord {
  id: string;
  kind: 'root' | 'worker';
  name: string;
  parentId: string | null;
  projectId: string | null;
  status: string;
  statusLine?: string | null;
  model: string | null;
  workDir: string | null;
  budgetCents: number;
  spentCents: number;
  issueId?: string | null;
  workspace?: ActorWorkspaceBinding | null;
  /** Internal compare-and-swap token for restoring an isolated worktree. */
  detachedWorkspaceJson?: string;
  contextGeneration?: number;
  updatedAt: number;
}

export interface InboxRecord {
  seq: number;
  targetActorId: string;
  senderId: string;
  kind: string;
  refId: string | null;
  payload: Record<string, unknown>;
  readUrgency: string;
  deliverAt: number;
  dedupKey: string | null;
  drainedAt: number | null;
  createdAt: number;
}

export interface MessageMetaRecord {
  id: string;
  actorId: string;
  turnId: string | null;
  role: string;
  kind: string;
  summary: string;
  traceId: string | null;
  tokenCount: number;
  costCents: number;
  createdAt: number;
  meta: Record<string, unknown>;
}

export interface ViewEntryRecord {
  id: number;
  actorId: string;
  entryId: string;
  entryKind: string;
  position: number;
  active: boolean;
  tokenCount: number;
  traceId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TraceIndexRecord {
  id: string;
  sha256: string;
  bytes: number;
  compressedBytes: number;
  codec: string;
  createdAt: number;
  expiresAt: number | null;
  pinned: boolean;
}

export interface ActorSummaryRecord {
  id: string;
  name: string;
  kind: string;
  status: string;
}

export interface MemoryRecord {
  id: string;
  scope: string;
  topic: string;
  content: string;
  sourceIds: string[];
  pinnedBy?: string | null;
  source?: 'note';
}

export interface IssueRecord {
  id: string;
  num: number;
  title: string;
  body: string;
  status: string;
  priority: number;
  assigneeId: string | null;
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
  meta: Record<string, unknown>;
}

export interface ListRecentMessagesOptions {
  limit?: number;
  kinds?: readonly string[];
  afterSeq?: number;
}

export interface ReadOnlyStoreStats {
  sqliteReads: number;
  casReads: number;
  casHits: number;
  expiredPlaceholders: number;
  /** Always 0: proves ReadOnlyLocalStore never issues cross-process read IPC. */
  ipcReads: 0;
}

export interface ActorContextSnapshot {
  actorVersion: number;
  contextGeneration: number;
  compactBoundaryId: string;
  viewWatermarkPos: number;
}

export interface ReadOnlyLocalStoreOptions {
  dbPath: string;
  tracesDir: string;
  busyTimeoutMs?: number;
  now?: () => number;
  casCacheMaxEntries?: number;
  casCacheMaxBytes?: number;
}
