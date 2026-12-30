import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PendingHostUndo } from '../node-turn-routing.ts';
import {
  collectExternalUndoBlobHashes,
  isExternalUndoBlobRef,
  type NodeTurnKvAccess,
  SHA256_HEX_RE,
  type StoredUndoData,
} from './contracts.ts';

export interface ExternalUndoBlobStoreConfig {
  readonly kv: NodeTurnKvAccess;
  readonly undoBlobDir: string | null;
  readonly inlineUndoMaxBytes: number;
  readonly undoBlobOrphanGraceMs: number;
  readonly now: () => number;
}

export class ExternalUndoBlobStore {
  private readonly kv: NodeTurnKvAccess;
  private readonly undoBlobDir: string | null;
  private readonly inlineUndoMaxBytes: number;
  private readonly undoBlobOrphanGraceMs: number;
  private readonly now: () => number;

  constructor(config: ExternalUndoBlobStoreConfig) {
    this.kv = config.kv;
    this.undoBlobDir = config.undoBlobDir;
    this.inlineUndoMaxBytes = config.inlineUndoMaxBytes;
    this.undoBlobOrphanGraceMs = config.undoBlobOrphanGraceMs;
    this.now = config.now;
  }

  resolveUndoBlobPath(sha256: string): string | null {
    if (!this.undoBlobDir || !SHA256_HEX_RE.test(sha256)) return null;
    return path.join(this.undoBlobDir, sha256.slice(0, 2), `${sha256}.bin`);
  }

  encodeUndoData(data: Buffer): StoredUndoData {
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

  decodeUndoData(stored: StoredUndoData): Buffer {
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

  collectAllReferencedExternalUndoBlobs(): Set<string> {
    const referenced = new Set<string>();
    for (const prefix of ['undo:', 'undo-part:', 'quarantine-undo:']) {
      for (const { key } of this.kv.listKeysByPrefix(prefix, 100_000)) {
        if (prefix === 'undo-part:' && key.endsWith(':restore')) continue;
        const entry = this.kv.getRawKey<PendingHostUndo<StoredUndoData>>(key);
        collectExternalUndoBlobHashes(entry, referenced);
      }
    }
    return referenced;
  }

  pruneExternalUndoBlobs(candidates?: ReadonlySet<string>, sweepDiskOrphans = false): void {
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
}
