import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LocalCasBlobStore } from './blob-store.ts';
import { GIT_SYNC_MAX_BUNDLE_CHUNKS } from './git-sync.ts';
import type { GatewayNodeWssBridge } from './kernel-bridge.ts';
import { deliverableInputBlobRefs } from './protocol.ts';

// Match the remote executor's explicit manifest fields. Never follow nested
// manifests or trust a file whose content does not match its dispatched digest.
export async function readManifestRefs(root: string, sha: string): Promise<Set<string>> {
  const refs = new Set<string>();
  if (!/^[a-f0-9]{64}$/.test(sha)) return refs;
  const limit = 2 * 1024 * 1024;
  try {
    const cas = new LocalCasBlobStore({ rootDir: root, maxDecompressBytes: limit });
    const blob = await cas.get(sha);
    if (!blob) return refs;
    const manifest = JSON.parse(blob.data.toString('utf8'));
    const archive = manifest?.workspaceArchiveSha256 ?? manifest?.workspace_archive_sha256;
    if (typeof archive === 'string') refs.add(archive);
    if (Array.isArray(manifest?.files) && manifest.files.length <= 256) {
      for (const file of manifest.files) if (typeof file?.sha256 === 'string') refs.add(file.sha256);
    }
    const reports = manifest?.deliverables?.files;
    if (Array.isArray(reports) && reports.length <= 256) {
      for (const file of reports) for (const refSha of deliverableInputBlobRefs(file) ?? []) refs.add(refSha);
    }
    if (Array.isArray(manifest?.attachments) && manifest.attachments.length <= 32) {
      for (const a of manifest.attachments) if (typeof a?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(a.sha256)) refs.add(a.sha256);
    }
    const gitSync = manifest?.gitSync;
    if (gitSync && typeof gitSync === 'object' && !Array.isArray(gitSync) && gitSync.mode === 'bundle') {
      if (typeof gitSync.bundleSha256 === 'string' && /^[a-f0-9]{64}$/.test(gitSync.bundleSha256)) {
        refs.add(gitSync.bundleSha256);
      }
      if (Array.isArray(gitSync.bundleChunks) && gitSync.bundleChunks.length <= GIT_SYNC_MAX_BUNDLE_CHUNKS) {
        for (const chunkSha of gitSync.bundleChunks) {
          if (typeof chunkSha === 'string' && /^[a-f0-9]{64}$/.test(chunkSha)) {
            refs.add(chunkSha);
          }
        }
      }
      if (typeof gitSync.patchSha256 === 'string' && /^[a-f0-9]{64}$/.test(gitSync.patchSha256)) {
        refs.add(gitSync.patchSha256);
      }
      if (Array.isArray(gitSync.untrackedFiles) && gitSync.untrackedFiles.length <= 2048) {
        for (const file of gitSync.untrackedFiles) {
          if (typeof file?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(file.sha256)) {
            refs.add(file.sha256);
          }
        }
      }
    }
  } catch {
    // Missing, corrupt and oversized manifests confer no additional access.
  }
  return refs;
}

const NODE_OBJECT_LIMIT = 65536;
const TOTAL_OBJECT_LIMIT = 262144;
const RECONCILE_COOLDOWN_MIN_OBJECTS = 256;
const DEFAULT_RECONCILE_COOLDOWN_MS = 5_000;
const DEFAULT_FSYNC_DEBOUNCE_MS = 50;
const DEFAULT_FSYNC_MAX_DELAY_MS = 250;

interface LedgerHandle {
  fd: number;
  dev: number;
  ino: number;
  inFlight: number;
  writeInFlight: boolean;
  inFlightPayload?: Buffer;
  // Payloads appended since the last path identity check. Kernel CAS GC may
  // atomically replace the pathname while this handle remains open. Retaining
  // the payloads lets a rotation replay every write made to the unlinked inode.
  appendedPayloads: Buffer[];
  syncInFlight: boolean;
  closing: boolean;
  closed: boolean;
}

interface PendingWaiter {
  resolve: () => void;
  reject: (err: unknown) => void;
}

function limit(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env['LEAF_NODE_CAS_' + name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeLimit(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env['LEAF_NODE_CAS_' + name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function writeAllFdSync(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) {
      throw new Error('Short write to node upload ledger');
    }
    offset += written;
  }
}

function writeAllFdAsync(fd: number, buf: Buffer, cb: (err: NodeJS.ErrnoException | null) => void): void {
  let offset = 0;
  const step = () => {
    fs.write(fd, buf, offset, buf.byteLength - offset, null, (err, bytesWritten) => {
      if (err) {
        cb(err);
        return;
      }
      if (bytesWritten <= 0) {
        cb(new Error('Short write to node upload ledger') as NodeJS.ErrnoException);
        return;
      }
      offset += bytesWritten;
      if (offset < buf.byteLength) {
        step();
        return;
      }
      cb(null);
    });
  };
  step();
}

export class NodeCasPolicy {
  private readonly requests = new Map<string, number[]>();
  private readonly manifests = new WeakMap<object, Promise<Set<string>>>();
  private ledgerHandle?: LedgerHandle;
  private readonly uploads = new Map<string, { digests: Map<string, number>; bytes: number }>();
  private readonly pendingCommit = new Set<string>();
  private pendingLines: string[] = [];
  private writeScheduled = false;
  private writeWaiters: PendingWaiter[] = [];
  private needsSync = false;
  private firstDirtyAt = 0;
  private syncTimer?: ReturnType<typeof setTimeout>;
  private syncWaiters: PendingWaiter[] = [];
  private usedBytes = 0;
  private objects = 0;
  private lastNoopReconcileAt = 0;
  private readonly root: string;
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly nodeBytes: number;
  private readonly totalBytes: number;
  private readonly freeReserve: number;
  private readonly reconcileCooldownMs: number;
  private readonly fsyncDebounceMs: number;
  private readonly fsyncMaxDelayMs: number;
  private staged = 0;

  constructor(root: string, env: NodeJS.ProcessEnv) {
    this.root = root;
    this.windowMs = limit(env, 'RATE_WINDOW_MS', 60_000);
    this.maxRequests = limit(env, 'RATE_MAX', 600);
    this.nodeBytes = limit(env, 'NODE_QUOTA_BYTES', 1024 ** 3);
    this.totalBytes = limit(env, 'TOTAL_QUOTA_BYTES', 4 * 1024 ** 3);
    this.freeReserve = limit(env, 'MIN_FREE_BYTES', 256 * 1024 ** 2);
    this.reconcileCooldownMs = limit(env, 'RECONCILE_COOLDOWN_MS', DEFAULT_RECONCILE_COOLDOWN_MS);
    this.fsyncDebounceMs = nonNegativeLimit(env, 'FSYNC_DEBOUNCE_MS', DEFAULT_FSYNC_DEBOUNCE_MS);
    this.fsyncMaxDelayMs = Math.max(
      this.fsyncDebounceMs,
      nonNegativeLimit(env, 'FSYNC_MAX_DELAY_MS', DEFAULT_FSYNC_MAX_DELAY_MS),
    );
  }

  private clearSyncTimer(): void {
    if (this.syncTimer !== undefined) {
      clearTimeout(this.syncTimer);
      this.syncTimer = undefined;
    }
  }

  private ledgerFilename(): string {
    return path.join(this.root, '.node-uploads.jsonl');
  }

  private openLedgerHandle(fd: number): LedgerHandle {
    const stat = fs.fstatSync(fd);
    return {
      fd,
      dev: stat.dev,
      ino: stat.ino,
      inFlight: 0,
      writeInFlight: false,
      appendedPayloads: [],
      syncInFlight: false,
      closing: false,
      closed: false,
    };
  }

  private ledgerPathMatches(handle: LedgerHandle): boolean {
    try {
      const stat = fs.statSync(this.ledgerFilename());
      return stat.dev === handle.dev && stat.ino === handle.ino;
    } catch {
      return false;
    }
  }

  /**
   * Reopen the ledger when Kernel CAS GC replaced the pathname while this
   * policy still held the previous inode. All payloads issued on the old
   * handle are queued for the new inode before any subsequent charge can
   * publish another record. This covers both completed writes and an async
   * write that is still in flight when the replacement is observed.
   */
  private reopenReplacedLedger(handle: LedgerHandle): void {
    if (this.ledgerHandle !== handle || this.ledgerPathMatches(handle)) return;

    this.clearSyncTimer();
    const replay = handle.appendedPayloads.map((payload) => Buffer.from(payload));
    this.ledgerHandle = undefined;
    this.pendingLines = [
      ...replay.map((payload) => payload.toString('utf8')),
      ...this.pendingLines,
    ];
    this.writeScheduled = false;
    this.needsSync = false;
    this.firstDirtyAt = 0;
    this.lastNoopReconcileAt = 0;
    this.retireHandle(handle, true);

    fs.mkdirSync(this.root, { recursive: true });
    const { O_CREAT, O_RDWR, O_APPEND, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(this.ledgerFilename(), O_CREAT | O_RDWR | O_APPEND | (O_NOFOLLOW ?? 0), 0o600);
    const next = this.openLedgerHandle(fd);
    this.ledgerHandle = next;
    if (this.pendingLines.length > 0) this.schedulePendingWriteDrain();
  }

  private ensureCurrentLedger(): void {
    const handle = this.ledgerHandle;
    if (!handle) return;
    if (this.ledgerPathMatches(handle)) {
      if (!handle.writeInFlight) handle.appendedPayloads = [];
      return;
    }
    this.reopenReplacedLedger(handle);
  }

  private retireHandle(handle: LedgerHandle | undefined, syncClose = true): void {
    if (!handle) return;
    handle.closing = true;
    if (handle.inFlight === 0 && !handle.closed) {
      handle.closed = true;
      if (syncClose) {
        try { fs.closeSync(handle.fd); } catch {}
      } else {
        fs.close(handle.fd, () => {});
      }
    }
  }

  private resolveWaiters(waiters: PendingWaiter[]): void {
    for (const w of waiters) w.resolve();
  }

  private rejectWaiters(waiters: PendingWaiter[], err: unknown): void {
    for (const w of waiters) w.reject(err);
  }

  private resolveWriteBatchAfterRotation(waiters: PendingWaiter[]): void {
    const currentHandle = this.ledgerHandle;
    if (currentHandle && !currentHandle.closing &&
        (currentHandle.writeInFlight || this.pendingLines.length > 0)) {
      // A replacement queues the old payload for replay on the current fd.
      // Keep the batch waiters attached to that replay instead of resolving
      // `flushWrites()` while the payload is still only on an unlinked inode.
      this.writeWaiters.unshift(...waiters);
      if (this.pendingLines.length > 0) this.schedulePendingWriteDrain();
      return;
    }
    this.resolveWaiters(waiters);
  }

  private resetOnPersistError(err: unknown, extraWaiters: PendingWaiter[] = []): void {
    const waiters = [...extraWaiters, ...this.writeWaiters.splice(0), ...this.syncWaiters.splice(0)];
    this.clearSyncTimer();
    const handle = this.ledgerHandle;
    this.ledgerHandle = undefined;
    this.pendingLines = [];
    this.writeScheduled = false;
    this.needsSync = false;
    this.firstDirtyAt = 0;
    this.uploads.clear();
    this.pendingCommit.clear();
    this.usedBytes = this.objects = 0;
    this.lastNoopReconcileAt = 0;
    this.retireHandle(handle, false);
    this.rejectWaiters(waiters, err);
  }

  private scheduleAsyncSync(): void {
    const handle = this.ledgerHandle;
    if (!handle || handle.closing || !this.needsSync) return;
    if (this.firstDirtyAt === 0) this.firstDirtyAt = Date.now();
    const elapsed = Date.now() - this.firstDirtyAt;
    const remainingMax = Math.max(0, this.fsyncMaxDelayMs - elapsed);
    const delay = Math.min(this.fsyncDebounceMs, remainingMax);
    this.clearSyncTimer();
    if (delay === 0) {
      this.runAsyncSync();
      return;
    }
    this.syncTimer = setTimeout(() => {
      this.syncTimer = undefined;
      this.runAsyncSync();
    }, delay);
    this.syncTimer.unref?.();
  }

  private runAsyncSync(): void {
    const handle = this.ledgerHandle;
    if (!handle || handle.closing) {
      this.resolveWaiters(this.syncWaiters.splice(0));
      return;
    }
    if (handle.syncInFlight) return;
    if (!this.needsSync) {
      this.resolveWaiters(this.syncWaiters.splice(0));
      return;
    }
    this.clearSyncTimer();
    this.needsSync = false;
    this.firstDirtyAt = 0;
    handle.syncInFlight = true;
    handle.inFlight++;
    const batchWaiters = this.syncWaiters.splice(0);
    fs.fdatasync(handle.fd, (err) => {
      handle.inFlight--;
      handle.syncInFlight = false;
      if (handle.closing && handle.inFlight === 0 && !handle.closed) {
        handle.closed = true;
        fs.close(handle.fd, () => {});
      }
      if (this.ledgerHandle !== handle) {
        this.resolveWaiters(batchWaiters);
        return;
      }
      if (err) {
        this.resetOnPersistError(err, batchWaiters);
        return;
      }
      this.resolveWaiters(batchWaiters);
      if (this.needsSync) {
        if (this.syncWaiters.length > 0) this.runAsyncSync();
        else this.scheduleAsyncSync();
      } else {
        this.resolveWaiters(this.syncWaiters.splice(0));
      }
    });
  }

  private drainPendingWritesAsync(): void {
    this.writeScheduled = false;
    const handle = this.ledgerHandle;
    if (!handle || handle.closing) {
      this.resolveWaiters(this.writeWaiters.splice(0));
      return;
    }
    this.reopenReplacedLedger(handle);
    const currentHandle = this.ledgerHandle;
    if (!currentHandle || currentHandle !== handle || currentHandle.closing) {
      if (this.pendingLines.length > 0) this.schedulePendingWriteDrain();
      return;
    }
    if (handle.writeInFlight) return;
    if (this.pendingLines.length === 0) {
      this.resolveWaiters(this.writeWaiters.splice(0));
      return;
    }
    const payload = Buffer.from(this.pendingLines.join(''), 'utf8');
    this.pendingLines = [];
    const batchWaiters = this.writeWaiters.splice(0);
    handle.writeInFlight = true;
    handle.inFlightPayload = payload;
    handle.appendedPayloads.push(payload);
    handle.inFlight++;
    writeAllFdAsync(handle.fd, payload, (err) => {
      handle.inFlight--;
      handle.writeInFlight = false;
      handle.inFlightPayload = undefined;
      if (handle.closing && handle.inFlight === 0 && !handle.closed) {
        handle.closed = true;
        fs.close(handle.fd, () => {});
      }
      if (this.ledgerHandle !== handle) {
        this.resolveWriteBatchAfterRotation(batchWaiters);
        return;
      }
      // A rename can happen after the write syscall starts but before its
      // callback runs. Rotate immediately so this payload is replayed onto the
      // pathname that a future reopen will read.
      if (!this.ledgerPathMatches(handle)) {
        this.reopenReplacedLedger(handle);
        // `reopenReplacedLedger` schedules the replay on the new fd. Keep
        // callers waiting until that replay is written too. Resolving here
        // would let `flushWrites()` return while the only copy of this batch
        // still lived on the unlinked inode.
        this.resolveWriteBatchAfterRotation(batchWaiters);
        return;
      }
      handle.appendedPayloads = [];
      if (err) {
        this.resetOnPersistError(err, batchWaiters);
        return;
      }
      this.needsSync = true;
      this.resolveWaiters(batchWaiters);
      if (this.pendingLines.length > 0) {
        this.drainPendingWritesAsync();
      } else {
        this.resolveWaiters(this.writeWaiters.splice(0));
        if (this.syncWaiters.length > 0) {
          this.runAsyncSync();
        } else {
          this.scheduleAsyncSync();
        }
      }
    });
  }

  private schedulePendingWriteDrain(): void {
    if (this.writeScheduled) return;
    const handle = this.ledgerHandle;
    if (!handle || handle.closing || handle.writeInFlight) return;
    this.writeScheduled = true;
    queueMicrotask(() => {
      this.drainPendingWritesAsync();
    });
  }

  /** Wait for all currently charged records to be written asynchronously to `.node-uploads.jsonl`. */
  flushWrites(): Promise<void> {
    this.ensureCurrentLedger();
    const handle = this.ledgerHandle;
    if (!handle || handle.closing) return Promise.resolve();
    if (this.pendingLines.length === 0 && !handle.writeInFlight) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.writeWaiters.push({ resolve, reject });
      if (!handle.writeInFlight) {
        this.drainPendingWritesAsync();
      }
    });
  }

  /** Wait for all charged records to be written and durably synced (`fdatasync`) asynchronously. */
  async flush(): Promise<void> {
    await this.flushWrites();
    this.ensureCurrentLedger();
    const handle = this.ledgerHandle;
    if (!handle || handle.closing) return;
    if (!this.needsSync && !handle.syncInFlight) return;
    await new Promise<void>((resolve, reject) => {
      this.syncWaiters.push({ resolve, reject });
      if (!handle.syncInFlight) {
        this.runAsyncSync();
      }
    });
  }

  close(): void {
    this.ensureCurrentLedger();
    this.clearSyncTimer();
    const handle = this.ledgerHandle;
    this.ledgerHandle = undefined;
    this.writeScheduled = false;
    const pending = this.pendingLines.length > 0 ? this.pendingLines.join('') : '';
    this.pendingLines = [];
    const wasDirty = this.needsSync || pending.length > 0;
    this.needsSync = false;
    this.firstDirtyAt = 0;
    const writeWaiters = this.writeWaiters.splice(0);
    const syncWaiters = this.syncWaiters.splice(0);
    this.uploads.clear();
    this.pendingCommit.clear();
    this.usedBytes = this.objects = 0;
    this.lastNoopReconcileAt = 0;
    if (handle && !handle.closing) {
      try {
        const syncParts: Buffer[] = [];
        if (handle.inFlightPayload && handle.inFlightPayload.byteLength > 0) {
          syncParts.push(handle.inFlightPayload);
        }
        if (pending.length > 0) {
          syncParts.push(Buffer.from(pending, 'utf8'));
        }
        if (syncParts.length > 0) {
          writeAllFdSync(handle.fd, syncParts.length === 1 ? syncParts[0]! : Buffer.concat(syncParts));
        }
        if (wasDirty || syncParts.length > 0) {
          fs.fsyncSync(handle.fd);
        }
      } catch {
        // Best-effort flush on close; ledger replay handles any torn tail on next start.
      }
      this.retireHandle(handle, true);
    }
    this.resolveWaiters(writeWaiters);
    this.resolveWaiters(syncWaiters);
  }

  retryAfter(node: string, now = Date.now()): number {
    if (!this.requests.has(node)) {
      for (const [key, bucket] of this.requests) {
        if (bucket[bucket.length - 1]! <= now - this.windowMs) this.requests.delete(key);
      }
    }
    const times = (this.requests.get(node) ?? []).filter(t => t > now - this.windowMs);
    if (times.length >= this.maxRequests) return Math.ceil((times[0]! + this.windowMs - now) / 1000);
    times.push(now);
    this.requests.set(node, times);
    return 0;
  }

  private record(node: string, sha: string, bytes: number): boolean {
    let own = this.uploads.get(node);
    if (!own) {
      own = { digests: new Map(), bytes: 0 };
      this.uploads.set(node, own);
    }
    if (own.digests.has(sha)) return false;
    own.digests.set(sha, bytes);
    own.bytes += bytes;
    this.usedBytes += bytes;
    this.objects++;
    return true;
  }

  private blobExistsOnDisk(
    sha: string,
    shardCache: Map<string, boolean>,
    blobCache: Map<string, boolean>,
    checkPendingTmp: boolean,
  ): boolean {
    const cached = blobCache.get(sha);
    if (cached !== undefined) return cached;
    const prefix = sha.slice(0, 2);
    const shardDir = path.join(this.root, prefix);
    let shardOk = shardCache.get(prefix);
    if (shardOk === undefined) {
      shardOk = false;
      try {
        const st = fs.lstatSync(shardDir);
        shardOk = !st.isSymbolicLink() && st.isDirectory();
      } catch {
        shardOk = false;
      }
      shardCache.set(prefix, shardOk);
    }
    if (!shardOk) {
      if (checkPendingTmp) this.pendingCommit.delete(sha);
      blobCache.set(sha, false);
      return false;
    }
    for (const candidate of [sha, `${sha}.zst`, `${sha}.raw`]) {
      try {
        const st = fs.lstatSync(path.join(shardDir, candidate));
        if (!st.isSymbolicLink() && st.isFile()) {
          if (checkPendingTmp) this.pendingCommit.delete(sha);
          blobCache.set(sha, true);
          return true;
        }
      } catch {
        // Missing or unreadable candidate; continue checking other codecs.
      }
    }
    if (checkPendingTmp && this.staged > 0 && this.pendingCommit.has(sha)) {
      try {
        const tmpPrefix = `${sha}.tmp.`;
        const entries = fs.readdirSync(shardDir);
        if (entries.some((name) => name.startsWith(tmpPrefix))) {
          blobCache.set(sha, true);
          return true;
        }
      } catch {
        // Ignore shard read errors; fall through to absent.
      }
      this.pendingCommit.delete(sha);
    }
    blobCache.set(sha, false);
    return false;
  }

  private fsyncRootDir(): void {
    if (process.platform === 'win32') return;
    const dir = fs.openSync(this.root, 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }

  private compactLedger(): LedgerHandle {
    const filename = path.join(this.root, '.node-uploads.jsonl');
    const tmpPath = path.join(this.root, `.node-uploads.jsonl.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
    const { O_WRONLY, O_CREAT, O_EXCL, O_RDWR, O_APPEND, O_NOFOLLOW } = fs.constants;
    const lines: string[] = [];
    for (const [node, own] of this.uploads) {
      for (const [sha, bytes] of own.digests) {
        lines.push(JSON.stringify([node, sha, bytes]));
      }
    }
    const payload = lines.length > 0 ? lines.join('\n') + '\n' : '';
    let tmpFd: number | undefined;
    try {
      tmpFd = fs.openSync(tmpPath, O_WRONLY | O_CREAT | O_EXCL | (O_NOFOLLOW ?? 0), 0o600);
      if (payload.length > 0) fs.writeFileSync(tmpFd, payload);
      fs.fsyncSync(tmpFd);
      fs.closeSync(tmpFd);
      tmpFd = undefined;

      this.clearSyncTimer();
      const prevHandle = this.ledgerHandle;
      this.ledgerHandle = undefined;
      this.pendingLines = [];
      this.writeScheduled = false;
      this.needsSync = false;
      this.firstDirtyAt = 0;
      this.retireHandle(prevHandle, true);

      fs.renameSync(tmpPath, filename);
      this.fsyncRootDir();
      const newFd = fs.openSync(filename, O_CREAT | O_RDWR | O_APPEND | (O_NOFOLLOW ?? 0), 0o600);
      const handle = this.openLedgerHandle(newFd);
      this.ledgerHandle = handle;
      this.resolveWaiters(this.writeWaiters.splice(0));
      this.resolveWaiters(this.syncWaiters.splice(0));
      return handle;
    } catch (err) {
      if (tmpFd !== undefined) {
        try { fs.closeSync(tmpFd); } catch {}
      }
      try { fs.unlinkSync(tmpPath); } catch {}
      this.close();
      throw err;
    }
  }

  // Reconcile in-memory and persisted upload records against live CAS blobs on disk,
  // pruning entries whose blobs were deleted (e.g. by CAS GC) and compacting the ledger.
  reconcile(): number {
    this.ensureCurrentLedger();
    this.ledger();
    if (this.objects === 0) return 0;
    const shardCache = new Map<string, boolean>();
    const blobCache = new Map<string, boolean>();
    let pruned = 0;
    for (const [node, own] of this.uploads) {
      for (const [sha, bytes] of own.digests) {
        if (!this.blobExistsOnDisk(sha, shardCache, blobCache, true)) {
          own.digests.delete(sha);
          own.bytes -= bytes;
          this.usedBytes -= bytes;
          this.objects--;
          pruned++;
        }
      }
      if (own.digests.size === 0) this.uploads.delete(node);
    }
    if (pruned > 0) {
      this.lastNoopReconcileAt = 0;
      this.compactLedger();
    } else {
      this.lastNoopReconcileAt = Date.now();
    }
    return pruned;
  }

  private maybeReconcile(): void {
    if (this.objects === 0) return;
    if (
      this.objects >= RECONCILE_COOLDOWN_MIN_OBJECTS &&
      this.lastNoopReconcileAt > 0 &&
      Date.now() - this.lastNoopReconcileAt < this.reconcileCooldownMs
    ) {
      return;
    }
    this.reconcile();
  }

  // One Gateway writes each traces directory. Replay lazily so unused nodes
  // don't create files. Only a newline commits a record, even for a torn UTF-8 tail.
  private ledger(): LedgerHandle {
    if (this.ledgerHandle !== undefined) {
      this.ensureCurrentLedger();
      return this.ledgerHandle!;
    }
    fs.mkdirSync(this.root, { recursive: true });
    const filename = this.ledgerFilename();
    const { O_CREAT, O_RDWR, O_APPEND, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(filename, O_CREAT | O_RDWR | O_APPEND | (O_NOFOLLOW ?? 0), 0o600);
    const handle = this.openLedgerHandle(fd);
    this.ledgerHandle = handle;
    try {
      const data = fs.readFileSync(fd);
      const shardCache = new Map<string, boolean>();
      const blobCache = new Map<string, boolean>();
      let start = 0;
      let needsCompact = false;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
        const row = JSON.parse(data.toString('utf8', start, end));
        if (!Array.isArray(row) || row.length !== 3 || typeof row[0] !== 'string' ||
            typeof row[1] !== 'string' || !/^[0-9a-f]{64}$/.test(row[1]) ||
            !Number.isSafeInteger(row[2]) || row[2] < 0) {
          throw new Error('Invalid node upload ledger record');
        }
        if (this.blobExistsOnDisk(row[1], shardCache, blobCache, false)) {
          if (!this.record(row[0], row[1], row[2])) needsCompact = true;
        } else {
          needsCompact = true;
        }
        start = end + 1;
      }
      if (needsCompact) {
        return this.compactLedger();
      }
      if (start < data.length) {
        fs.ftruncateSync(fd, start);
        fs.fsyncSync(fd);
        this.fsyncRootDir();
      }
      return handle;
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private owns(node: string, sha: string): boolean {
    this.ledger();
    return this.uploads.get(node)?.digests.has(sha) ?? false;
  }

  private rawRemaining(node: string, sha: string): number {
    if (this.owns(node, sha)) return Number.MAX_SAFE_INTEGER;
    const own = this.uploads.get(node);
    if ((own?.digests.size ?? 0) >= NODE_OBJECT_LIMIT || this.objects >= TOTAL_OBJECT_LIMIT) return 0;
    return Math.min(this.nodeBytes - (own?.bytes ?? 0), this.totalBytes - this.usedBytes);
  }

  private describeQuotaRejection(node: string, sha: string, requestedBytes: number): string {
    const reqDesc = Number.isFinite(requestedBytes) ? String(requestedBytes) : 'chunked';
    if (this.owns(node, sha)) return `quota_unavailable: requested=${reqDesc}`;
    const own = this.uploads.get(node);
    const ownObjects = own?.digests.size ?? 0;
    if (ownObjects >= NODE_OBJECT_LIMIT) {
      return `node_object_limit: objects=${ownObjects}/${NODE_OBJECT_LIMIT}`;
    }
    if (this.objects >= TOTAL_OBJECT_LIMIT) {
      return `total_object_limit: objects=${this.objects}/${TOTAL_OBJECT_LIMIT}`;
    }
    const ownBytes = own?.bytes ?? 0;
    const nodeAvail = this.nodeBytes - ownBytes;
    const totalAvail = this.totalBytes - this.usedBytes;
    if (nodeAvail <= totalAvail) {
      return `node_quota_bytes: used=${ownBytes}/${this.nodeBytes}, requested=${reqDesc}`;
    }
    return `total_quota_bytes: used=${this.usedBytes}/${this.totalBytes}, requested=${reqDesc}`;
  }

  /** Clear in-flight staging marker once `prepared.commit()` succeeds or cleans up. */
  finishCommit(sha: string): void {
    this.pendingCommit.delete(sha);
  }

  async canRead(bridge: GatewayNodeWssBridge, node: string, sha: string): Promise<boolean> {
    if (this.owns(node, sha)) return true;
    const leases = bridge.listActiveTurnLeases(node);
    for (const { inputs } of leases) {
      if (inputs?.blobRefs?.includes(sha) || inputs?.inputManifestSha256 === sha) return true;
    }
    for (const lease of leases) {
      const inputs = lease.inputs;
      // Only expand an explicit dispatched manifest, never JSON from an upload
      // or ordinary blobRef. Lease copies share this immutable inputs object.
      if (!inputs?.inputManifestSha256) continue;
      let refs = this.manifests.get(inputs);
      if (!refs) {
        refs = readManifestRefs(this.root, inputs.inputManifestSha256);
        this.manifests.set(inputs, refs);
      }
      if ((await refs).has(sha) && bridge.getTurnLease(lease.turnId)?.inputs === inputs) return true;
    }
    return false;
  }

  remaining(node: string, sha: string): number {
    let avail = this.rawRemaining(node, sha);
    if (avail <= 0 && this.objects > 0) {
      this.maybeReconcile();
      avail = this.rawRemaining(node, sha);
    }
    return avail;
  }

  // Leave headroom for state.db even on volumes smaller than the configured
  // budgets. Include temporary files for concurrent and deduplicated uploads.
  async reserveDetailed(
    node: string,
    sha: string,
    maxBytes: number,
    length: number,
  ): Promise<{ ok: true; limit: number; release: () => void } | { ok: false; reason: string }> {
    if (Number.isFinite(length) && length < 0) {
      return { ok: false, reason: `invalid_content_length: requested=${length}` };
    }
    let available = Math.min(maxBytes, this.rawRemaining(node, sha));
    if (
      (available <= 0 || length > available || (!Number.isFinite(length) && available < maxBytes)) &&
      this.objects > 0
    ) {
      this.maybeReconcile();
      available = Math.min(maxBytes, this.rawRemaining(node, sha));
    }
    if (available <= 0 || length > available) {
      return { ok: false, reason: this.describeQuotaRejection(node, sha, length) };
    }
    const stat = await fs.promises.statfs(this.root);
    const diskAvail = stat.bavail * stat.bsize;
    const limit = Math.min(available, diskAvail - this.freeReserve - this.staged);
    if (limit <= 0 || length > limit) {
      const reqDesc = Number.isFinite(length) ? String(length) : 'chunked';
      return {
        ok: false,
        reason: `disk_free_reserve: avail=${diskAvail}, reserve=${this.freeReserve}, staged=${this.staged}, requested=${reqDesc}`,
      };
    }
    const reserved = Number.isFinite(length) ? length : limit;
    this.staged += reserved;
    let released = false;
    return {
      ok: true,
      limit,
      release: () => {
        if (released) return;
        released = true;
        this.staged = Math.max(0, this.staged - reserved);
      },
    };
  }

  async reserve(node: string, sha: string, maxBytes: number, length: number) {
    const res = await this.reserveDetailed(node, sha, maxBytes, length);
    return res.ok ? { limit: res.limit, release: res.release } : null;
  }

  // Recheck atomically after streaming. Record in memory immediately and persist
  // asynchronously with coalesced writes + debounced fdatasync (zero event-loop fsyncSync stall).
  // Callers that require the append to reach the OS ledger before publishing should await `flushWrites()`.
  chargeDetailed(node: string, sha: string, bytes: number): { ok: true } | { ok: false; reason: string } {
    this.ensureCurrentLedger();
    const needed = Math.max(1, bytes);
    if (this.rawRemaining(node, sha) < needed && this.objects > 0) {
      this.maybeReconcile();
    }
    if (this.rawRemaining(node, sha) < needed) {
      return { ok: false, reason: this.describeQuotaRejection(node, sha, bytes) };
    }
    if (this.owns(node, sha)) return { ok: true };
    this.ledger();
    this.record(node, sha, bytes);
    this.pendingCommit.add(sha);
    this.pendingLines.push(JSON.stringify([node, sha, bytes]) + '\n');
    this.schedulePendingWriteDrain();
    return { ok: true };
  }

  charge(node: string, sha: string, bytes: number): boolean {
    return this.chargeDetailed(node, sha, bytes).ok;
  }
}
