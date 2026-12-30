import type { TraceAnnotationInput } from '../../../../store/src/index.ts';
import type { WorkspaceRestore } from '../../store/workspace-backup.ts';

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

export type NotesTracesKernelRequest =
  | { id: string; op: 'cli_history.import'; input: CliHistoryImportInput }
  | { id: string; op: 'cli_history.delete'; input: CliHistoryDeleteInput }
  | { id: string; op: 'trace_annotation.create'; input: TraceAnnotationInput }
  | { id: string; op: 'trace_annotation.delete'; annotationId: string }
  | { id: string; op: 'history.restore'; target: WorkspaceRestore }
  | { id: string; op: 'history.delete'; target: HistoryDeletion }
  | { id: string; op: 'history.reset'; target: WorkspaceReset }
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
      op: 'release.record_turn_outcome';
      outcome: ReleaseTurnOutcomeInput;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'release.query_turn_outcomes'; query?: ReleaseTurnOutcomeQuery };
