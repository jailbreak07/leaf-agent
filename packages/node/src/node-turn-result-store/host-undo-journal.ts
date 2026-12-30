import type {
  NodeTurnResultRecord,
  PendingHostUndo,
} from '../node-turn-routing.ts';
import { collectHostUndoBlobIds, type RestoreLink } from '../remote-cas-workspace.ts';
import {
  collectExternalUndoBlobHashes,
  intentPrefix,
  isValidPersistedTurnResult,
  mapUndoBytes,
  type NodeTurnKvAccess,
  type StoredUndoData,
} from './contracts.ts';
import type { ExternalUndoBlobStore } from './undo-blobs.ts';

export interface HostUndoJournalStoreConfig {
  readonly kv: NodeTurnKvAccess;
  readonly undoBlobs: ExternalUndoBlobStore;
  readonly now: () => number;
}

export class HostUndoJournalStore {
  private readonly kv: NodeTurnKvAccess;
  private readonly undoBlobs: ExternalUndoBlobStore;
  private readonly now: () => number;
  private readonly written = new WeakMap<object, number>();

  constructor(config: HostUndoJournalStoreConfig) {
    this.kv = config.kv;
    this.undoBlobs = config.undoBlobs;
    this.now = config.now;
  }

  private intents(id: string): Array<{ key: string; updatedAt: number }> {
    return this.kv.listKeysByPrefix(intentPrefix(id), 100_000);
  }

  private clearIntents(id: string, freedBlobs?: Set<string>): void {
    for (const { key } of this.intents(id)) {
      if (freedBlobs && !key.endsWith(':restore')) {
        collectExternalUndoBlobHashes(this.kv.getRawKey<PendingHostUndo<StoredUndoData>>(key), freedBlobs);
      }
      this.kv.deleteRawKey(key);
    }
  }

  private readUndo(id: string): PendingHostUndo<StoredUndoData> | null {
    const saved = this.kv.getRawKey<PendingHostUndo<StoredUndoData>>('undo:' + id);
    if (saved) {
      if (saved.phase === 'rollback') {
        const intent = this.kv.getRawKey<{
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
      const part = this.kv.getRawKey<PendingHostUndo<StoredUndoData>>(key);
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

  queueFailure(record: NodeTurnResultRecord): void {
    this.kv.setRawKey('drain:' + record.turnId, record, this.now());
  }

  pendingDrains(): NodeTurnResultRecord[] {
    return this.kv.listKeysByPrefix('drain:').flatMap(({ key }) => {
      const record = this.kv.getRawKey<unknown>(key);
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
    if (this.kv.isClosed()) throw new Error('remote_cas_journal_closed');
    const key = 'undo:' + turnId;
    // Compensation is serial. Only one link can be in flight. Record it
    // separately instead of re-encoding every preimage on each restore.
    if (undo?.phase === 'rollback' && restore) {
      this.kv.setRawKey(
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
        this.kv.setRawKey(
          intentPrefix(turnId) + target + String(start).padStart(8, '0'),
          mapUndoBytes(fragment, (data) => this.undoBlobs.encodeUndoData(data)),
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
    collectExternalUndoBlobHashes(this.kv.getRawKey<PendingHostUndo<StoredUndoData>>(key), freedBlobs);
    if (undo) {
      this.kv.setRawKey(
        key,
        mapUndoBytes(undo, (data) => this.undoBlobs.encodeUndoData(data)),
        this.now(),
      );
    }
    this.clearIntents(turnId, freedBlobs);
    if (!undo) {
      this.kv.deleteRawKey(key);
    }
    if (freedBlobs.size > 0) {
      this.undoBlobs.pruneExternalUndoBlobs(freedBlobs);
    }
  }

  getHostUndo(turnId: string): PendingHostUndo | null {
    const undo = this.readUndo(turnId);
    return undo && mapUndoBytes(undo, (data) => this.undoBlobs.decodeUndoData(data));
  }

  listReferencedHostUndoBlobs(): Set<string> {
    const referenced = new Set<string>();
    for (const prefix of ['undo:', 'undo-part:', 'quarantine-undo:']) {
      for (const { key } of this.kv.listKeysByPrefix(prefix, 100_000)) {
        const entry = this.kv.getRawKey<PendingHostUndo<StoredUndoData>>(key);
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
        this.kv.setRawKey('quarantine-undo:' + record.turnId, undo, this.now());
      }
    } else {
      collectExternalUndoBlobHashes(
        this.kv.getRawKey<PendingHostUndo<StoredUndoData>>('undo:' + record.turnId),
        freedBlobs,
      );
    }
    this.kv.setRawKey('quarantine:' + record.turnId, record, this.now());
    this.clearIntents(record.turnId, preserveUndo ? undefined : freedBlobs);
    this.kv.deleteRawKey('undo:' + record.turnId);
    this.kv.deleteRawKey('drain:' + record.turnId);
    if (freedBlobs.size > 0) {
      this.undoBlobs.pruneExternalUndoBlobs(freedBlobs);
    }
  }

  finishDrain(turnId: string): void {
    const freedBlobs = new Set<string>();
    collectExternalUndoBlobHashes(this.kv.getRawKey<PendingHostUndo<StoredUndoData>>('undo:' + turnId), freedBlobs);
    this.clearIntents(turnId, freedBlobs);
    this.kv.deleteRawKey('undo:' + turnId);
    this.kv.deleteRawKey('drain:' + turnId);
    if (freedBlobs.size > 0) {
      this.undoBlobs.pruneExternalUndoBlobs(freedBlobs);
    }
  }
}
