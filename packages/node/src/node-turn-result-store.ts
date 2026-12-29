import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { assertRuntimeResource } from '../../platform/src/index.ts';
import type {
  NodeTurnResultRecord,
  NodeTurnResultStore,
  PendingHostUndo,
  PersistedDispatchedTurnMeta,
  RemoteWorkerSessionState,
} from './node-turn-routing.ts';
import { collectHostUndoBlobIds, type RestoreLink } from './remote-cas-workspace.ts';

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_PERSISTED_TURN_RESULTS = 2_048;
const DEFAULT_MAX_PERSISTED_TURN_RESULT_ACTORS = 512;
const DEFAULT_MAX_PERSISTED_TURN_RESULT_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_TERMINAL_ACTOR_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TURN_RESULT_SWEEP_INTERVAL_WRITES = 64;
const MAX_PERSISTED_TURNS_PER_ACTOR = 64;
export const DEFAULT_NODE_TURN_WAL_CHECKPOINT_INTERVAL_MS = 60_000;
export const DEFAULT_NODE_TURN_WAL_TRUNCATE_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const DEFAULT_INLINE_UNDO_MAX_BYTES = 16 * 1024;
const DEFAULT_UNDO_BLOB_ORPHAN_GRACE_MS = 60_000;

const ACTOR_KV_PREFIX = 'actor:';
const DISPATCHED_KV_PREFIX = 'dispatched:';
const REMOTE_SESSION_KV_PREFIX = 'remote_session:';
const RECENT_ACTORS_KEY = 'recent_actors';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface NodeTurnWalCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
  readonly truncated: boolean;
}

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
  /** Periodic `PRAGMA wal_checkpoint(PASSIVE)` interval in ms for file-backed DBs (default 60_000; 0 disables). */
  readonly walCheckpointIntervalMs?: number;
  /** Escalate to non-blocking TRUNCATE when `.db-wal` >= threshold bytes and PASSIVE checkpointed all frames (default 4 MiB; 0 disables). */
  readonly walTruncateThresholdBytes?: number;
}

interface ExternalUndoBlobRef {
  readonly __leafUndoBlob: string;
  readonly bytes: number;
}

type StoredUndoData = string | ExternalUndoBlobRef;

function isExternalUndoBlobRef(raw: unknown): raw is ExternalUndoBlobRef {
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

function nextPrefixBound(prefix: string): string {
  const last = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

export function resolveNodeTurnResultsDbPath(stateDbPath?: string | null): string {
  const trimmed = stateDbPath?.trim();
  return !trimmed || trimmed === ':memory:'
    ? ':memory:'
    : path.join(path.dirname(path.resolve(trimmed)), 'node-turn-results.db');
}

export function resolveNodeTurnUndoBlobsDir(dbPath?: string | null): string | null {
  const trimmed = dbPath?.trim();
  return !trimmed || trimmed === ':memory:'
    ? null
    : path.join(path.dirname(path.resolve(trimmed)), 'node-turn-undo-blobs');
}

function isValidPersistedTurnResult(raw: unknown): raw is NodeTurnResultRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.turnId !== 'string' || !r.turnId.trim()) return false;
  if (r.outcome !== 'ok' && r.outcome !== 'error' && r.outcome !== 'cancelled') return false;
  if (typeof r.completedAt !== 'number' || !Number.isFinite(r.completedAt)) return false;
  return true;
}

function isValidPersistedDispatchedTurn(raw: unknown): raw is PersistedDispatchedTurnMeta {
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

function isValidPersistedRemoteSession(raw: unknown): raw is RemoteWorkerSessionState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.actorId !== 'string' || !r.actorId.trim()) return false;
  if (typeof r.nodeId !== 'string' || !r.nodeId.trim()) return false;
  if (!Array.isArray(r.turns)) return false;
  if (typeof r.updatedAt !== 'number' || !Number.isFinite(r.updatedAt)) return false;
  return true;
}

function encodeRemoteSessionKvKey(actorId: string, issueId?: string): string {
  const cleanActor = encodeURIComponent(actorId.trim());
  const cleanIssue = issueId?.trim() ? encodeURIComponent(issueId.trim()) : '_';
  return `${REMOTE_SESSION_KV_PREFIX}${cleanActor}:${cleanIssue}`;
}

function mapUndoBytes<A, B>(undo: PendingHostUndo<A>, convert: (data: A) => B): PendingHostUndo<B> {
  const map = (part: PendingHostUndo<A>['workspace']): PendingHostUndo<B>['workspace'] =>
    part?.kind !== 'files'
      ? part
      : {
          kind: part.kind,
          ops: part.ops.map((op) => (op.kind === 'restore_file' ? { ...op, data: convert(op.data) } : op)),
        };
  return { ...undo, workspace: map(undo.workspace), deliverables: map(undo.deliverables) };
}

function collectExternalUndoBlobHashes(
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

function intentPrefix(id: string): string {
  return 'undo-part:' + encodeURIComponent(id) + ':';
}

export class NodeTurnResultStoreDb implements NodeTurnResultStore {
  readonly dbPath: string;
  readonly undoBlobDir: string | null;

  private readonly db: DatabaseSync;
  private readonly cap: number;
  private readonly actorCap: number;
  private readonly maxEntryAgeMs: number;
  private readonly terminalActorGraceMs: number;
  private readonly sweepIntervalWrites: number;
  private readonly inlineUndoMaxBytes: number;
  private readonly undoBlobOrphanGraceMs: number;
  private readonly isTerminalActor?: (actorId: string) => boolean;
  private readonly now: () => number;
  private readonly walTruncateThresholdBytes: number;
  private readonly passiveCheckpointStmt: StatementSync | null;
  private readonly truncateCheckpointStmt: StatementSync | null;
  private readonly written = new WeakMap<object, number>();
  private readonly s: {
    getKv: StatementSync;
    setKv: StatementSync;
    deleteKv: StatementSync;
    listByPrefix: StatementSync;
    deleteByPrefix: StatementSync;
  };
  private walCheckpointTimer: ReturnType<typeof setInterval> | null = null;
  private writesSinceSweep = 0;
  private closed = false;

  constructor(
    dbPath?: string | null,
    maxEntriesOrOpts: number | NodeTurnResultStoreOptions = DEFAULT_MAX_PERSISTED_TURN_RESULTS,
  ) {
    const opts: NodeTurnResultStoreOptions =
      typeof maxEntriesOrOpts === 'number' ? { maxEntries: maxEntriesOrOpts } : maxEntriesOrOpts;
    const trimmed = dbPath?.trim();
    this.dbPath = trimmed && trimmed !== ':memory:' ? path.resolve(trimmed) : ':memory:';
    assertRuntimeResource(this.dbPath, 'db', 'server');

    this.undoBlobDir =
      opts.undoBlobDir !== undefined
        ? opts.undoBlobDir?.trim()
          ? path.resolve(opts.undoBlobDir.trim())
          : null
        : resolveNodeTurnUndoBlobsDir(this.dbPath);

    this.cap = Math.max(16, Math.floor(opts.maxEntries ?? DEFAULT_MAX_PERSISTED_TURN_RESULTS));
    this.actorCap = Math.min(
      this.cap,
      Math.max(4, Math.floor(opts.maxActors ?? DEFAULT_MAX_PERSISTED_TURN_RESULT_ACTORS)),
    );
    this.maxEntryAgeMs =
      opts.maxEntryAgeMs !== undefined
        ? Math.max(0, Math.floor(opts.maxEntryAgeMs))
        : DEFAULT_MAX_PERSISTED_TURN_RESULT_AGE_MS;
    this.terminalActorGraceMs =
      opts.terminalActorGraceMs !== undefined
        ? Math.max(0, Math.floor(opts.terminalActorGraceMs))
        : DEFAULT_TERMINAL_ACTOR_GRACE_MS;
    this.sweepIntervalWrites = Math.max(
      1,
      Math.floor(opts.sweepIntervalWrites ?? DEFAULT_TURN_RESULT_SWEEP_INTERVAL_WRITES),
    );
    this.inlineUndoMaxBytes =
      opts.inlineUndoMaxBytes !== undefined
        ? Math.max(0, Math.floor(opts.inlineUndoMaxBytes))
        : DEFAULT_INLINE_UNDO_MAX_BYTES;
    this.undoBlobOrphanGraceMs =
      opts.undoBlobOrphanGraceMs !== undefined
        ? Math.max(0, Math.floor(opts.undoBlobOrphanGraceMs))
        : DEFAULT_UNDO_BLOB_ORPHAN_GRACE_MS;
    this.isTerminalActor = opts.isTerminalActor;
    this.now = opts.now ?? Date.now;

    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    }

    const rawTruncateThreshold = opts.walTruncateThresholdBytes;
    this.walTruncateThresholdBytes =
      typeof rawTruncateThreshold === 'number' && Number.isFinite(rawTruncateThreshold) && rawTruncateThreshold >= 0
        ? Math.floor(rawTruncateThreshold)
        : DEFAULT_NODE_TURN_WAL_TRUNCATE_THRESHOLD_BYTES;
    this.passiveCheckpointStmt =
      this.dbPath !== ':memory:' ? this.db.prepare('PRAGMA wal_checkpoint(PASSIVE)') : null;
    this.truncateCheckpointStmt =
      this.dbPath !== ':memory:' ? this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)') : null;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS node_turn_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_node_turn_kv_recent ON node_turn_kv (updated_at DESC, key ASC);
    `);

    const p = (sql: string) => this.db.prepare(sql);
    this.s = {
      getKv: p('SELECT value FROM node_turn_kv WHERE key = ?'),
      setKv: p(
        'INSERT INTO node_turn_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ),
      deleteKv: p('DELETE FROM node_turn_kv WHERE key = ?'),
      listByPrefix: p(
        'SELECT key, updated_at FROM node_turn_kv WHERE key >= ? AND key < ? ORDER BY updated_at DESC, key ASC LIMIT ?',
      ),
      deleteByPrefix: p('DELETE FROM node_turn_kv WHERE key >= ? AND key < ?'),
    };

    // Reclaim orphaned or expired buckets on startup.
    this.sweep();

    if (this.dbPath !== ':memory:') {
      const rawInterval = opts.walCheckpointIntervalMs;
      const intervalMs =
        typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval >= 0
          ? Math.floor(rawInterval)
          : DEFAULT_NODE_TURN_WAL_CHECKPOINT_INTERVAL_MS;
      if (intervalMs > 0) {
        this.walCheckpointTimer = setInterval(() => {
          try {
            this.checkpointWal('PASSIVE');
          } catch {
            // Best-effort periodic checkpoint; never crash the gateway on transient busy/IO errors.
          }
        }, intervalMs);
        this.walCheckpointTimer.unref();
      }
    }
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }

  getRawKey<T = unknown>(key: string): T | null {
    if (this.closed) return null;
    const row = this.s.getKv.get(key) as { value?: string } | undefined;
    if (!row || typeof row.value !== 'string') return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  setRawKey(key: string, value: unknown, updatedAt?: number): void {
    if (this.closed) return;
    this.s.setKv.run(key, JSON.stringify(value), updatedAt ?? this.now());
  }

  deleteRawKey(key: string): void {
    if (this.closed) return;
    this.s.deleteKv.run(key);
  }

  listKeysByPrefix(prefix: string, limit = 10_000): Array<{ key: string; updatedAt: number }> {
    if (this.closed || !prefix) return [];
    const safeLimit = Math.max(1, Math.min(200_000, Math.floor(limit)));
    const rows = this.s.listByPrefix.all(prefix, nextPrefixBound(prefix), safeLimit) as Array<{
      key: string;
      updated_at: number;
    }>;
    return rows.map((r) => ({ key: String(r.key), updatedAt: Number(r.updated_at ?? 0) }));
  }

  private resolveUndoBlobPath(sha256: string): string | null {
    if (!this.undoBlobDir || !SHA256_HEX_RE.test(sha256)) return null;
    return path.join(this.undoBlobDir, sha256.slice(0, 2), `${sha256}.bin`);
  }

  private encodeUndoData(data: Buffer): StoredUndoData {
    if (!this.undoBlobDir || data.byteLength <= this.inlineUndoMaxBytes) {
      return data.toString('base64');
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    const targetPath = this.resolveUndoBlobPath(sha256)!;
    let needsWrite = true;
    try {
      const st = fs.lstatSync(targetPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error('remote_cas_journal_invalid');
      }
      if (st.size === data.byteLength) {
        const existing = fs.readFileSync(targetPath);
        if (createHash('sha256').update(existing).digest('hex') === sha256) {
          needsWrite = false;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (needsWrite) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
      try {
        fs.writeFileSync(tmpPath, data, { mode: 0o600 });
        fs.renameSync(tmpPath, targetPath);
      } catch (err) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Best-effort cleanup.
        }
        throw err;
      }
    }
    return { __leafUndoBlob: sha256, bytes: data.byteLength };
  }

  private decodeUndoData(stored: StoredUndoData): Buffer {
    if (typeof stored === 'string') {
      return Buffer.from(stored, 'base64');
    }
    if (!isExternalUndoBlobRef(stored)) {
      throw new Error('remote_cas_journal_invalid');
    }
    const targetPath = this.resolveUndoBlobPath(stored.__leafUndoBlob);
    if (!targetPath) {
      throw new Error('remote_cas_journal_invalid');
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(targetPath);
    } catch {
      throw new Error('remote_cas_journal_invalid');
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size !== stored.bytes) {
      throw new Error('remote_cas_journal_invalid');
    }
    const buf = fs.readFileSync(targetPath);
    if (buf.byteLength !== stored.bytes) {
      throw new Error('remote_cas_journal_invalid');
    }
    const actualSha = createHash('sha256').update(buf).digest('hex');
    if (actualSha !== stored.__leafUndoBlob) {
      throw new Error('remote_cas_journal_invalid');
    }
    return buf;
  }

  private collectAllReferencedExternalUndoBlobs(): Set<string> {
    const referenced = new Set<string>();
    for (const prefix of ['undo:', 'undo-part:', 'quarantine-undo:']) {
      for (const { key } of this.listKeysByPrefix(prefix, 100_000)) {
        if (prefix === 'undo-part:' && key.endsWith(':restore')) continue;
        const entry = this.getRawKey<PendingHostUndo<StoredUndoData>>(key);
        collectExternalUndoBlobHashes(entry, referenced);
      }
    }
    return referenced;
  }

  private pruneExternalUndoBlobs(candidates?: ReadonlySet<string>, sweepDiskOrphans = false): void {
    if (!this.undoBlobDir) return;
    if (!sweepDiskOrphans && (!candidates || candidates.size === 0)) return;
    const live = this.collectAllReferencedExternalUndoBlobs();
    if (candidates && candidates.size > 0) {
      for (const sha256 of candidates) {
        if (live.has(sha256)) continue;
        const blobPath = this.resolveUndoBlobPath(sha256);
        if (!blobPath) continue;
        try {
          fs.unlinkSync(blobPath);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    if (!sweepDiskOrphans) return;
    const cutoffMs = this.now() - this.undoBlobOrphanGraceMs;
    let shardDirs: fs.Dirent[];
    try {
      shardDirs = fs.readdirSync(this.undoBlobDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const shard of shardDirs) {
      if (!shard.isDirectory() || shard.isSymbolicLink()) continue;
      const shardPath = path.join(this.undoBlobDir, shard.name);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(shardPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const fullPath = path.join(shardPath, entry.name);
        let st: fs.Stats;
        try {
          st = fs.lstatSync(fullPath);
        } catch {
          continue;
        }
        if (st.mtimeMs > cutoffMs) continue;
        if (entry.name.includes('.tmp.')) {
          try {
            fs.unlinkSync(fullPath);
          } catch {
            // Best-effort cleanup.
          }
          continue;
        }
        if (entry.name.endsWith('.bin')) {
          const sha = entry.name.slice(0, -4);
          if (SHA256_HEX_RE.test(sha) && !live.has(sha)) {
            try {
              fs.unlinkSync(fullPath);
            } catch {
              // Best-effort cleanup.
            }
          }
        }
      }
    }
  }

  private readIdList(key: string): string[] {
    const raw = this.getRawKey<unknown>(key);
    if (!Array.isArray(raw)) return [];
    return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  }

  private readOne(turnId: string): NodeTurnResultRecord | null {
    const clean = turnId.trim();
    if (!clean) return null;
    const raw = this.getRawKey<unknown>(`turn:${clean}`);
    return isValidPersistedTurnResult(raw) ? raw : null;
  }

  private intents(id: string): Array<{ key: string; updatedAt: number }> {
    return this.listKeysByPrefix(intentPrefix(id), 100_000);
  }

  private clearIntents(id: string, freedBlobs?: Set<string>): void {
    for (const { key } of this.intents(id)) {
      if (freedBlobs && !key.endsWith(':restore')) {
        collectExternalUndoBlobHashes(this.getRawKey<PendingHostUndo<StoredUndoData>>(key), freedBlobs);
      }
      this.deleteRawKey(key);
    }
  }

  private readUndo(id: string): PendingHostUndo<StoredUndoData> | null {
    const saved = this.getRawKey<PendingHostUndo<StoredUndoData>>('undo:' + id);
    if (saved) {
      if (saved.phase === 'rollback') {
        const intent = this.getRawKey<{
          target: 'workspace' | 'deliverables';
          link: RestoreLink;
          actorId: string;
          epoch: number;
        }>(intentPrefix(id) + 'restore');
        if (intent) {
          const part = saved[intent.target];
          const op =
            part?.kind === 'files' &&
            part.ops.find(
              (candidate) =>
                (candidate.kind === 'restore_file' || candidate.kind === 'restore_blob') &&
                !candidate.published &&
                candidate.target === intent.link.target,
            );
          if (
            !op ||
            (op.kind !== 'restore_file' && op.kind !== 'restore_blob') ||
            intent.actorId !== saved.actorId ||
            intent.epoch !== saved.epoch
          ) {
            throw new Error('remote_cas_journal_invalid');
          }
          op.restoreLink = intent.link;
        }
      }
      return saved;
    }
    let journal: PendingHostUndo<StoredUndoData> | null = null;
    for (const { key } of this.intents(id).sort((a, b) => a.key.localeCompare(b.key))) {
      const part = this.getRawKey<PendingHostUndo<StoredUndoData>>(key);
      if (!part || (journal && (part.actorId !== journal.actorId || part.epoch !== journal.epoch))) {
        throw new Error('remote_cas_journal_invalid');
      }
      journal ??= { actorId: part.actorId, epoch: part.epoch, phase: 'publishing' };
      for (const target of ['workspace', 'deliverables'] as const) {
        const next = part[target];
        if (!next) continue;
        const prior = journal[target];
        if (prior?.kind === 'files' && next.kind === 'files') prior.ops.push(...next.ops);
        else journal[target] = next;
      }
    }
    return journal;
  }

  sweep(): void {
    if (this.closed) return;
    const nowMs = this.now();
    const cutoffMs = this.maxEntryAgeMs > 0 ? nowMs - this.maxEntryAgeMs : null;

    const rawRecent = this.readIdList('recent');
    const keptRecent: string[] = [];
    const seenRecent = new Set<string>();
    let recentChanged = false;
    for (const id of rawRecent) {
      if (seenRecent.has(id)) {
        recentChanged = true;
        continue;
      }
      seenRecent.add(id);
      const rec = this.readOne(id);
      if (!rec) {
        recentChanged = true;
        continue;
      }
      if (keptRecent.length >= this.cap || (cutoffMs !== null && rec.completedAt < cutoffMs)) {
        this.deleteRawKey(`turn:${id}`);
        recentChanged = true;
        continue;
      }
      keptRecent.push(id);
    }
    if (recentChanged) {
      this.setRawKey('recent', keptRecent, nowMs);
    }

    const liveTurnSet = new Set(keptRecent);
    const isLiveTurn = (id: string): boolean => {
      if (liveTurnSet.has(id)) return true;
      const rec = this.readOne(id);
      if (!rec) return false;
      if (cutoffMs !== null && rec.completedAt < cutoffMs) {
        this.deleteRawKey(`turn:${id}`);
        return false;
      }
      return true;
    };

    const actorRows = this.listKeysByPrefix(ACTOR_KV_PREFIX);
    const keptActors: string[] = [];
    for (const row of actorRows) {
      const actorId = row.key.slice(ACTOR_KV_PREFIX.length);
      const turnIds = this.readIdList(row.key);
      const surviving = turnIds.filter(isLiveTurn).slice(0, MAX_PERSISTED_TURNS_PER_ACTOR);
      const terminalExpired =
        Boolean(actorId) &&
        typeof this.isTerminalActor === 'function' &&
        nowMs - row.updatedAt >= this.terminalActorGraceMs &&
        this.isTerminalActor(actorId);
      if (surviving.length === 0 || terminalExpired || keptActors.length >= this.actorCap) {
        this.deleteRawKey(row.key);
        continue;
      }
      keptActors.push(actorId);
      if (surviving.length !== turnIds.length) {
        this.setRawKey(row.key, surviving, row.updatedAt || nowMs);
      }
    }
    if (actorRows.length > 0 || this.readIdList(RECENT_ACTORS_KEY).length > 0) {
      this.setRawKey(RECENT_ACTORS_KEY, keptActors, nowMs);
    }

    const dispatchedRows = this.listKeysByPrefix(DISPATCHED_KV_PREFIX);
    let keptDispatched = 0;
    for (const row of dispatchedRows) {
      const meta = this.getRawKey<unknown>(row.key);
      if (
        !isValidPersistedDispatchedTurn(meta) ||
        (cutoffMs !== null && meta.dispatchedAt < cutoffMs) ||
        keptDispatched >= this.cap
      ) {
        this.deleteRawKey(row.key);
        continue;
      }
      keptDispatched += 1;
    }

    const sessionRows = this.listKeysByPrefix(REMOTE_SESSION_KV_PREFIX);
    let keptSessions = 0;
    for (const row of sessionRows) {
      const state = this.getRawKey<unknown>(row.key);
      const terminalExpired =
        isValidPersistedRemoteSession(state) &&
        typeof this.isTerminalActor === 'function' &&
        nowMs - state.updatedAt >= this.terminalActorGraceMs &&
        this.isTerminalActor(state.actorId);
      if (
        !isValidPersistedRemoteSession(state) ||
        (cutoffMs !== null && state.updatedAt < cutoffMs) ||
        terminalExpired ||
        keptSessions >= this.actorCap
      ) {
        this.deleteRawKey(row.key);
        continue;
      }
      keptSessions += 1;
    }

    this.pruneExternalUndoBlobs(undefined, true);
  }

  queueFailure(record: NodeTurnResultRecord): void {
    this.setRawKey('drain:' + record.turnId, record, this.now());
  }

  pendingDrains(): NodeTurnResultRecord[] {
    return this.listKeysByPrefix('drain:').flatMap(({ key }) => {
      const record = this.getRawKey<unknown>(key);
      return isValidPersistedTurnResult(record) ? [record] : [];
    });
  }

  // Keep original bytes private and separate from public turn history.
  // Checkpoint before publication and again before committing to Kernel.
  saveHostUndo(
    turnId: string,
    undo: PendingHostUndo | null,
    restore?: { target: 'workspace' | 'deliverables'; link: RestoreLink },
  ): void {
    if (this.closed) throw new Error('remote_cas_journal_closed');
    const key = 'undo:' + turnId;
    // Compensation is serial. Only one link can be in flight. Record it
    // separately instead of re-encoding every preimage on each restore.
    if (undo?.phase === 'rollback' && restore) {
      this.setRawKey(
        intentPrefix(turnId) + 'restore',
        { ...restore, actorId: undo.actorId, epoch: undo.epoch },
        this.now(),
      );
      return;
    }
    if (undo?.phase === 'publishing') {
      for (const target of ['workspace', 'deliverables'] as const) {
        const part = undo[target];
        if (!part) continue;
        const list = part.kind === 'files' ? part.ops : part;
        const start = this.written.get(list) ?? 0;
        const end = part.kind === 'files' ? part.ops.length : 1;
        if (end <= start) continue;
        const fragment: PendingHostUndo = {
          actorId: undo.actorId,
          epoch: undo.epoch,
          phase: 'publishing',
          [target]: part.kind === 'files' ? { kind: 'files', ops: part.ops.slice(start) } : part,
        };
        this.setRawKey(
          intentPrefix(turnId) + target + String(start).padStart(8, '0'),
          mapUndoBytes(fragment, (data) => this.encodeUndoData(data)),
          this.now(),
        );
        // The in-flight stage owns this slot until the publication intent
        // atomically replaces it. Don't skip a same-length tail update.
        if (part.kind !== 'files' || part.ops[end - 1]?.kind !== 'stage') {
          this.written.set(list, end);
        }
      }
      return;
    }
    const freedBlobs = new Set<string>();
    collectExternalUndoBlobHashes(this.getRawKey<PendingHostUndo<StoredUndoData>>(key), freedBlobs);
    if (undo) {
      this.setRawKey(
        key,
        mapUndoBytes(undo, (data) => this.encodeUndoData(data)),
        this.now(),
      );
    }
    this.clearIntents(turnId, freedBlobs);
    if (!undo) {
      this.deleteRawKey(key);
    }
    if (freedBlobs.size > 0) {
      this.pruneExternalUndoBlobs(freedBlobs);
    }
  }

  getHostUndo(turnId: string): PendingHostUndo | null {
    const undo = this.readUndo(turnId);
    return undo && mapUndoBytes(undo, (data) => this.decodeUndoData(data));
  }

  listReferencedHostUndoBlobs(): Set<string> {
    const referenced = new Set<string>();
    for (const prefix of ['undo:', 'undo-part:', 'quarantine-undo:']) {
      for (const { key } of this.listKeysByPrefix(prefix, 100_000)) {
        const entry = this.getRawKey<PendingHostUndo<StoredUndoData>>(key);
        if (!entry || typeof entry !== 'object') continue;
        collectHostUndoBlobIds(entry.workspace, referenced);
        collectHostUndoBlobIds(entry.deliverables, referenced);
      }
    }
    return referenced;
  }

  quarantineDrain(record: NodeTurnResultRecord, preserveUndo?: boolean): void {
    const freedBlobs = new Set<string>();
    if (preserveUndo) {
      const undo = this.readUndo(record.turnId);
      if (undo) {
        this.setRawKey('quarantine-undo:' + record.turnId, undo, this.now());
      }
    } else {
      collectExternalUndoBlobHashes(
        this.getRawKey<PendingHostUndo<StoredUndoData>>('undo:' + record.turnId),
        freedBlobs,
      );
    }
    this.setRawKey('quarantine:' + record.turnId, record, this.now());
    this.clearIntents(record.turnId, preserveUndo ? undefined : freedBlobs);
    this.deleteRawKey('undo:' + record.turnId);
    this.deleteRawKey('drain:' + record.turnId);
    if (freedBlobs.size > 0) {
      this.pruneExternalUndoBlobs(freedBlobs);
    }
  }

  finishDrain(turnId: string): void {
    const freedBlobs = new Set<string>();
    collectExternalUndoBlobHashes(this.getRawKey<PendingHostUndo<StoredUndoData>>('undo:' + turnId), freedBlobs);
    this.clearIntents(turnId, freedBlobs);
    this.deleteRawKey('undo:' + turnId);
    this.deleteRawKey('drain:' + turnId);
    if (freedBlobs.size > 0) {
      this.pruneExternalUndoBlobs(freedBlobs);
    }
  }

  get(turnId: string): NodeTurnResultRecord | null {
    return this.readOne(turnId);
  }

  set(turnId: string, record: NodeTurnResultRecord): void {
    if (this.closed) return;
    const clean = turnId.trim();
    if (!clean) return;
    const nowMs = this.now();
    const currentActorId = record.actorId?.trim() || '';
    // Keep outstanding deliveries independent of the bounded result history.
    if (
      record.transportMode === 'remote-cas' &&
      record.outcome === 'ok' &&
      currentActorId &&
      record.inboxSeqs?.length
    ) {
      this.setRawKey('drain:' + clean, record, nowMs);
    }
    this.setRawKey(`turn:${clean}`, record, nowMs);
    const recent = [clean, ...this.readIdList('recent').filter((id) => id !== clean)];
    const evictedByActor = new Map<string, Set<string>>();
    if (recent.length > this.cap) {
      for (const evicted of recent.splice(this.cap)) {
        const evictedRec = this.readOne(evicted);
        const evictedActorId = evictedRec?.actorId?.trim();
        if (evictedActorId) {
          let set = evictedByActor.get(evictedActorId);
          if (!set) evictedByActor.set(evictedActorId, (set = new Set()));
          set.add(evicted);
        }
        this.deleteRawKey(`turn:${evicted}`);
      }
    }
    this.setRawKey('recent', recent, nowMs);
    const recentSet = new Set(recent);
    let recentActors = this.readIdList(RECENT_ACTORS_KEY);
    let recentActorsChanged = false;

    if (evictedByActor.size > 0) {
      for (const [evictedActorId, evictedTurnSet] of evictedByActor) {
        if (evictedActorId === currentActorId) continue;
        const actorKey = `${ACTOR_KV_PREFIX}${evictedActorId}`;
        const remaining = this.readIdList(actorKey).filter(
          (id) => !evictedTurnSet.has(id) && recentSet.has(id),
        );
        if (remaining.length === 0) {
          this.deleteRawKey(actorKey);
          const nextActors = recentActors.filter((id) => id !== evictedActorId);
          if (nextActors.length !== recentActors.length) {
            recentActors = nextActors;
            recentActorsChanged = true;
          }
        } else {
          const latestRemainingAt = this.readOne(remaining[0]!)?.completedAt ?? nowMs;
          this.setRawKey(actorKey, remaining, latestRemainingAt);
        }
      }
    }

    if (currentActorId) {
      const actorKey = `${ACTOR_KV_PREFIX}${currentActorId}`;
      const actorIds = [
        clean,
        ...this.readIdList(actorKey).filter((id) => id !== clean && recentSet.has(id)),
      ].slice(0, MAX_PERSISTED_TURNS_PER_ACTOR);
      this.setRawKey(actorKey, actorIds, nowMs);
      recentActors = [currentActorId, ...recentActors.filter((id) => id !== currentActorId)];
      if (recentActors.length > this.actorCap) {
        for (const evictedActorId of recentActors.splice(this.actorCap)) {
          this.deleteRawKey(`${ACTOR_KV_PREFIX}${evictedActorId}`);
        }
      }
      recentActorsChanged = true;
    }

    if (recentActorsChanged) {
      this.setRawKey(RECENT_ACTORS_KEY, recentActors, nowMs);
    }

    this.writesSinceSweep += 1;
    if (this.writesSinceSweep >= this.sweepIntervalWrites) {
      this.writesSinceSweep = 0;
      this.sweep();
    }
  }

  list(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 50)));
    const actorId = opts?.actorId?.trim() || '';
    const key = actorId ? `${ACTOR_KV_PREFIX}${actorId}` : 'recent';
    const ids = this.readIdList(key);
    const out: NodeTurnResultRecord[] = [];
    for (const id of ids) {
      if (out.length >= limit) break;
      const rec = this.readOne(id);
      if (rec) out.push(rec);
    }
    if (actorId && ids.length > 0 && out.length === 0) {
      this.deleteRawKey(key);
    }
    return out;
  }

  saveDispatchedTurn(meta: PersistedDispatchedTurnMeta): void {
    if (this.closed) return;
    const cleanTurnId = meta.turnId.trim();
    const cleanActorId = meta.actorId.trim();
    if (!cleanTurnId || !cleanActorId) return;
    const cleanSeqs = Array.isArray(meta.inboxSeqs)
      ? [
          ...new Set(
            meta.inboxSeqs.filter((s) => Number.isFinite(s) && s > 0).map((s) => Math.trunc(s)),
          ),
        ].sort((a, b) => a - b)
      : undefined;
    const cleanOldest =
      meta.oldestInboxSeq !== null && Number.isFinite(meta.oldestInboxSeq) && meta.oldestInboxSeq > 0
        ? Math.trunc(meta.oldestInboxSeq)
        : (cleanSeqs?.[0] ?? null);
    const record: PersistedDispatchedTurnMeta = {
      turnId: cleanTurnId,
      actorId: cleanActorId,
      ...(meta.cliId?.trim() ? { cliId: meta.cliId.trim() } : {}),
      ...(meta.issueId?.trim() ? { issueId: meta.issueId.trim() } : {}),
      ...(meta.workspaceBinding ? { workspaceBinding: meta.workspaceBinding } : {}),
      ...(meta.deliverablesBinding ? { deliverablesBinding: meta.deliverablesBinding } : {}),
      ...(meta.blobRefs?.length ? { blobRefs: [...meta.blobRefs] } : {}),
      ...(meta.inputManifestSha256?.trim() ? { inputManifestSha256: meta.inputManifestSha256.trim() } : {}),
      ...(meta.nodeId?.trim() ? { nodeId: meta.nodeId.trim() } : {}),
      ...(typeof meta.leaseEpoch === 'number' && Number.isInteger(meta.leaseEpoch) && meta.leaseEpoch > 0
        ? { leaseEpoch: meta.leaseEpoch }
        : {}),
      ...(typeof meta.kernelTurnLeaseEpoch === 'number' &&
      Number.isInteger(meta.kernelTurnLeaseEpoch) &&
      meta.kernelTurnLeaseEpoch > 0
        ? { kernelTurnLeaseEpoch: meta.kernelTurnLeaseEpoch }
        : {}),
      ...(meta.transportMode ? { transportMode: meta.transportMode } : {}),
      oldestInboxSeq: cleanOldest,
      ...(cleanSeqs && cleanSeqs.length > 0 ? { inboxSeqs: cleanSeqs } : {}),
      ...(meta.remotePrompt ? { remotePrompt: meta.remotePrompt } : {}),
      ...(meta.requiredCapabilities?.length ? { requiredCapabilities: [...meta.requiredCapabilities] } : {}),
      ...(meta.sandboxMode ? { sandboxMode: meta.sandboxMode } : {}),
      dispatchedAt: Number.isFinite(meta.dispatchedAt) ? Math.floor(meta.dispatchedAt) : this.now(),
    };
    this.setRawKey(`${DISPATCHED_KV_PREFIX}${cleanTurnId}`, record, this.now());
  }

  getDispatchedTurn(turnId: string): PersistedDispatchedTurnMeta | null {
    if (this.closed) return null;
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return null;
    const raw = this.getRawKey<unknown>(`${DISPATCHED_KV_PREFIX}${cleanTurnId}`);
    return isValidPersistedDispatchedTurn(raw) ? raw : null;
  }

  deleteDispatchedTurn(turnId: string): void {
    if (this.closed) return;
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return;
    this.deleteRawKey(`${DISPATCHED_KV_PREFIX}${cleanTurnId}`);
  }

  saveRemoteSession(state: RemoteWorkerSessionState): void {
    if (this.closed) return;
    const cleanActorId = state.actorId.trim();
    if (!cleanActorId || !state.nodeId.trim()) return;
    const key = encodeRemoteSessionKvKey(cleanActorId, state.issueId);
    this.setRawKey(key, state, state.updatedAt || this.now());
  }

  getRemoteSession(actorId: string, issueId?: string): RemoteWorkerSessionState | null {
    if (this.closed) return null;
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return null;
    const raw = this.getRawKey<unknown>(encodeRemoteSessionKvKey(cleanActorId, issueId));
    return isValidPersistedRemoteSession(raw) ? raw : null;
  }

  listRemoteSessions(actorId: string): RemoteWorkerSessionState[] {
    if (this.closed) return [];
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return [];
    const prefix = `${REMOTE_SESSION_KV_PREFIX}${encodeURIComponent(cleanActorId)}:`;
    const out: RemoteWorkerSessionState[] = [];
    for (const row of this.listKeysByPrefix(prefix)) {
      const raw = this.getRawKey<unknown>(row.key);
      if (isValidPersistedRemoteSession(raw)) out.push(raw);
    }
    return out;
  }

  deleteRemoteSession(actorId: string, issueId?: string): void {
    if (this.closed) return;
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return;
    if (issueId?.trim()) {
      this.deleteRawKey(encodeRemoteSessionKvKey(cleanActorId, issueId));
      return;
    }
    const prefix = `${REMOTE_SESSION_KV_PREFIX}${encodeURIComponent(cleanActorId)}:`;
    for (const row of this.listKeysByPrefix(prefix)) {
      this.deleteRawKey(row.key);
    }
  }

  /**
   * Purge workspace-epoch-bound turn history, dispatched leases, and remote CLI sessions
   * while preserving quarantined host-undo journals for manual/diagnostic safety.
   */
  onWorkspaceEpochChange(_dbEpoch?: string): void {
    if (this.closed) return;
    this.withImmediateTx(() => {
      for (const prefix of ['turn:', ACTOR_KV_PREFIX, DISPATCHED_KV_PREFIX, REMOTE_SESSION_KV_PREFIX]) {
        this.s.deleteByPrefix.run(prefix, nextPrefixBound(prefix));
      }
      this.s.deleteKv.run('recent');
      this.s.deleteKv.run(RECENT_ACTORS_KEY);
    });
  }

  checkpointWal(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): NodeTurnWalCheckpointResult | null {
    if (this.closed || this.dbPath === ':memory:') return null;
    const stmt = mode === 'TRUNCATE' ? this.truncateCheckpointStmt : this.passiveCheckpointStmt;
    if (!stmt) return null;
    const row = stmt.get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
    const result: NodeTurnWalCheckpointResult = {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
      truncated: mode === 'TRUNCATE' && Number(row?.busy ?? 0) === 0,
    };
    if (
      mode === 'PASSIVE' &&
      this.walTruncateThresholdBytes > 0 &&
      result.busy === 0 &&
      result.log > 0 &&
      result.checkpointed >= result.log &&
      this.truncateCheckpointStmt
    ) {
      let walSize = 0;
      try {
        walSize = fs.statSync(`${this.dbPath}-wal`).size;
      } catch {
        walSize = 0;
      }
      if (walSize >= this.walTruncateThresholdBytes) {
        const trRow = this.truncateCheckpointStmt.get() as
          | { busy?: number; log?: number; checkpointed?: number }
          | undefined;
        return {
          busy: Number(trRow?.busy ?? 0),
          log: Number(trRow?.log ?? 0),
          checkpointed: Number(trRow?.checkpointed ?? 0),
          truncated: Number(trRow?.busy ?? 0) === 0,
        };
      }
    }
    return result;
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    if (this.walCheckpointTimer) {
      clearInterval(this.walCheckpointTimer);
      this.walCheckpointTimer = null;
    }
    try {
      this.checkpointWal('PASSIVE');
    } catch {
      // Best-effort checkpoint on shutdown.
    }
    this.closed = true;
    this.db.close();
  }
}
