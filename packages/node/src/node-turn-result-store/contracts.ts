import path from 'node:path';
import type {
  NodeTurnResultRecord,
  PendingHostUndo,
  PersistedDispatchedTurnMeta,
  RemoteWorkerSessionState,
} from '../node-turn-routing.ts';

export const DEFAULT_MAX_PERSISTED_TURN_RESULTS = 2_048;
export const DEFAULT_MAX_PERSISTED_TURN_RESULT_ACTORS = 512;
export const DEFAULT_MAX_PERSISTED_TURN_RESULT_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_TERMINAL_ACTOR_GRACE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_TURN_RESULT_SWEEP_INTERVAL_WRITES = 64;
export const MAX_PERSISTED_TURNS_PER_ACTOR = 64;
export const DEFAULT_INLINE_UNDO_MAX_BYTES = 16 * 1024;
export const DEFAULT_UNDO_BLOB_ORPHAN_GRACE_MS = 60_000;

export const ACTOR_KV_PREFIX = 'actor:';
export const DISPATCHED_KV_PREFIX = 'dispatched:';
export const REMOTE_SESSION_KV_PREFIX = 'remote_session:';
export const RECENT_ACTORS_KEY = 'recent_actors';
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface NodeTurnResultStoreOptions {
  readonly maxEntries?: number;
  readonly maxActors?: number;
  readonly maxEntryAgeMs?: number;
  readonly terminalActorGraceMs?: number;
  readonly sweepIntervalWrites?: number;
  readonly isTerminalActor?: (actorId: string) => boolean;
  readonly now?: () => number;
  readonly undoBlobDir?: string | null;
  readonly inlineUndoMaxBytes?: number;
  readonly undoBlobOrphanGraceMs?: number;
  /** Periodic passive WAL checkpoint interval in ms for file-backed DBs (default 60_000; 0 disables). */
  readonly walCheckpointIntervalMs?: number;
  /** Escalate to non-blocking TRUNCATE when `.db-wal` >= threshold bytes and PASSIVE checkpointed all frames (default 4 MiB; 0 disables). */
  readonly walTruncateThresholdBytes?: number;
  /** Defer opening SQLite and starting the WAL checkpoint timer until first write when no non-empty DB file exists yet. */
  readonly lazy?: boolean;
}

export interface ExternalUndoBlobRef {
  readonly __leafUndoBlob: string;
  readonly bytes: number;
}

export type StoredUndoData = string | ExternalUndoBlobRef;

export interface NodeTurnKvAccess {
  getRawKey<T = unknown>(key: string): T | null;
  setRawKey(key: string, value: unknown, updatedAt?: number): void;
  deleteRawKey(key: string): void;
  listKeysByPrefix(prefix: string, limit?: number): Array<{ key: string; updatedAt: number }>;
  isClosed(): boolean;
}

export function isExternalUndoBlobRef(raw: unknown): raw is ExternalUndoBlobRef {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.__leafUndoBlob === 'string' &&
    SHA256_HEX_RE.test(r.__leafUndoBlob) &&
    typeof r.bytes === 'number' &&
    Number.isInteger(r.bytes) &&
    r.bytes >= 0
  );
}

export function resolveNodeTurnUndoBlobsDir(dbPath?: string | null): string | null {
  const trimmed = dbPath?.trim();
  return !trimmed || trimmed === ':memory:'
    ? null
    : path.join(path.dirname(path.resolve(trimmed)), 'node-turn-undo-blobs');
}

export function isValidPersistedTurnResult(raw: unknown): raw is NodeTurnResultRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.turnId !== 'string' || !r.turnId.trim()) return false;
  if (r.outcome !== 'ok' && r.outcome !== 'error' && r.outcome !== 'cancelled') return false;
  if (typeof r.completedAt !== 'number' || !Number.isFinite(r.completedAt)) return false;
  return true;
}

export function isValidPersistedDispatchedTurn(raw: unknown): raw is PersistedDispatchedTurnMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.turnId !== 'string' || !r.turnId.trim()) return false;
  if (typeof r.actorId !== 'string' || !r.actorId.trim()) return false;
  if (r.cliId !== undefined && (typeof r.cliId !== 'string' || !r.cliId.trim())) return false;
  if (r.oldestInboxSeq !== null && (typeof r.oldestInboxSeq !== 'number' || !Number.isFinite(r.oldestInboxSeq))) {
    return false;
  }
  if (typeof r.dispatchedAt !== 'number' || !Number.isFinite(r.dispatchedAt)) return false;
  return true;
}

export function isValidPersistedRemoteSession(raw: unknown): raw is RemoteWorkerSessionState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.actorId !== 'string' || !r.actorId.trim()) return false;
  if (typeof r.nodeId !== 'string' || !r.nodeId.trim()) return false;
  if (!Array.isArray(r.turns)) return false;
  if (typeof r.updatedAt !== 'number' || !Number.isFinite(r.updatedAt)) return false;
  return true;
}

export function encodeRemoteSessionKvKey(actorId: string, issueId?: string): string {
  const cleanActor = encodeURIComponent(actorId.trim());
  const cleanIssue = issueId?.trim() ? encodeURIComponent(issueId.trim()) : '_';
  return `${REMOTE_SESSION_KV_PREFIX}${cleanActor}:${cleanIssue}`;
}

export function mapUndoBytes<A, B>(undo: PendingHostUndo<A>, convert: (data: A) => B): PendingHostUndo<B> {
  const map = (part: PendingHostUndo<A>['workspace']): PendingHostUndo<B>['workspace'] =>
    part?.kind !== 'files'
      ? part
      : {
          kind: part.kind,
          ops: part.ops.map((op) => (op.kind === 'restore_file' ? { ...op, data: convert(op.data) } : op)),
        };
  return { ...undo, workspace: map(undo.workspace), deliverables: map(undo.deliverables) };
}

export function collectExternalUndoBlobHashes(
  undo: PendingHostUndo<StoredUndoData> | null | undefined,
  out: Set<string>,
): void {
  if (!undo || typeof undo !== 'object') return;
  for (const part of [undo.workspace, undo.deliverables]) {
    if (!part || part.kind !== 'files' || !Array.isArray(part.ops)) continue;
    for (const op of part.ops) {
      if (op && op.kind === 'restore_file' && isExternalUndoBlobRef(op.data)) {
        out.add(op.data.__leafUndoBlob);
      }
    }
  }
}

export function intentPrefix(id: string): string {
  return 'undo-part:' + encodeURIComponent(id) + ':';
}

export function readIdList(kv: NodeTurnKvAccess, key: string): string[] {
  const raw = kv.getRawKey<unknown>(key);
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

export function readPersistedTurnResult(kv: NodeTurnKvAccess, turnId: string): NodeTurnResultRecord | null {
  const clean = turnId.trim();
  if (!clean) return null;
  const raw = kv.getRawKey<unknown>(`turn:${clean}`);
  return isValidPersistedTurnResult(raw) ? raw : null;
}
