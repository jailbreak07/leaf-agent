import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  NODE_UPLOAD_LEDGER_FILENAME,
  fsyncDirSync,
  ledgerPathMatches,
  openLedgerHandleSync,
  parseLedgerRows,
  retireLedgerHandle,
  writeAllFdAsync,
  writeAllFdSync,
  type LedgerHandle,
  type PendingWaiter,
} from './ledger-fs.ts';

export interface NodeUploadLedgerOptions {
  root: string;
  fsyncDebounceMs: number;
  fsyncMaxDelayMs: number;
  onRotated: () => void;
  onReset: () => void;
}

export class NodeUploadLedger {
  private readonly root: string;
  private readonly fsyncDebounceMs: number;
  private readonly fsyncMaxDelayMs: number;
  private readonly onRotated: () => void;
  private readonly onReset: () => void;
  private ledgerHandle?: LedgerHandle;
  private pendingLines: string[] = [];
  private writeScheduled = false;
  private writeWaiters: PendingWaiter[] = [];
  private needsSync = false;
  private firstDirtyAt = 0;
  private syncTimer?: ReturnType<typeof setTimeout>;
  private syncWaiters: PendingWaiter[] = [];

  constructor(opts: NodeUploadLedgerOptions) {
    this.root = opts.root;
    this.fsyncDebounceMs = opts.fsyncDebounceMs;
    this.fsyncMaxDelayMs = opts.fsyncMaxDelayMs;
    this.onRotated = opts.onRotated;
    this.onReset = opts.onReset;
  }

  private clearSyncTimer(): void {
    if (this.syncTimer !== undefined) {
      clearTimeout(this.syncTimer);
      this.syncTimer = undefined;
    }
  }

  private ledgerFilename(): string {
    return path.join(this.root, NODE_UPLOAD_LEDGER_FILENAME);
  }

  private resolveWaiters(waiters: PendingWaiter[]): void {
    for (const w of waiters) w.resolve();
  }

  private rejectWaiters(waiters: PendingWaiter[], err: unknown): void {
    for (const w of waiters) w.reject(err);
  }

  /**
   * Reopen the ledger when Kernel CAS GC replaced the pathname while this
   * policy still held the previous inode. All payloads issued on the old
   * handle are queued for the new inode before any subsequent charge can
   * publish another record. This covers both completed writes and an async
   * write that is still in flight when the replacement is observed.
   */
  private reopenReplacedLedger(handle: LedgerHandle): void {
    if (this.ledgerHandle !== handle || ledgerPathMatches(this.ledgerFilename(), handle)) return;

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
    this.onRotated();
    retireLedgerHandle(handle, true);

    fs.mkdirSync(this.root, { recursive: true });
    this.ledgerHandle = openLedgerHandleSync(this.root);
    if (this.pendingLines.length > 0) this.schedulePendingWriteDrain();
  }

  ensureCurrent(): void {
    const handle = this.ledgerHandle;
    if (!handle) return;
    if (ledgerPathMatches(this.ledgerFilename(), handle)) {
      if (!handle.writeInFlight) handle.appendedPayloads = [];
      return;
    }
    this.reopenReplacedLedger(handle);
  }

  private resolveWriteBatchAfterRotation(waiters: PendingWaiter[]): void {
    const currentHandle = this.ledgerHandle;
    if (
      currentHandle &&
      !currentHandle.closing &&
      (currentHandle.writeInFlight || this.pendingLines.length > 0)
    ) {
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
    this.onReset();
    retireLedgerHandle(handle, false);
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
      if (!ledgerPathMatches(this.ledgerFilename(), handle)) {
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

  appendLine(line: string): void {
    this.pendingLines.push(line);
    this.schedulePendingWriteDrain();
  }

  // One Gateway writes each traces directory. Replay lazily so unused nodes
  // don't create files. Only a newline commits a record, even for a torn UTF-8 tail.
  ensureLoaded(
    createReplayRecordHandler: () => (node: string, sha: string, bytes: number) => boolean,
    getCompactLines: () => string[],
  ): LedgerHandle {
    if (this.ledgerHandle !== undefined) {
      this.ensureCurrent();
      return this.ledgerHandle!;
    }
    fs.mkdirSync(this.root, { recursive: true });
    const handle = openLedgerHandleSync(this.root);
    this.ledgerHandle = handle;
    try {
      const data = fs.readFileSync(handle.fd);
      const { rows, validEnd } = parseLedgerRows(data);
      const onReplayRecord = createReplayRecordHandler();
      let needsCompact = false;
      for (const [node, sha, bytes] of rows) {
        if (!onReplayRecord(node, sha, bytes)) needsCompact = true;
      }
      if (needsCompact) {
        return this.compact(getCompactLines());
      }
      if (validEnd < data.length) {
        fs.ftruncateSync(handle.fd, validEnd);
        fs.fsyncSync(handle.fd);
        fsyncDirSync(this.root);
      }
      return handle;
    } catch (err) {
      this.close();
      throw err;
    }
  }

  compact(lines: string[]): LedgerHandle {
    const filename = this.ledgerFilename();
    const tmpPath = path.join(
      this.root,
      `${NODE_UPLOAD_LEDGER_FILENAME}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`,
    );
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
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
      retireLedgerHandle(prevHandle, true);

      fs.renameSync(tmpPath, filename);
      fsyncDirSync(this.root);
      const handle = openLedgerHandleSync(this.root);
      this.ledgerHandle = handle;
      this.resolveWaiters(this.writeWaiters.splice(0));
      this.resolveWaiters(this.syncWaiters.splice(0));
      return handle;
    } catch (err) {
      if (tmpFd !== undefined) {
        try {
          fs.closeSync(tmpFd);
        } catch {}
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
      this.close();
      throw err;
    }
  }

  flushWrites(): Promise<void> {
    this.ensureCurrent();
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

  async flush(): Promise<void> {
    await this.flushWrites();
    this.ensureCurrent();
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
    this.ensureCurrent();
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
    this.onReset();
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
      retireLedgerHandle(handle, true);
    }
    this.resolveWaiters(writeWaiters);
    this.resolveWaiters(syncWaiters);
  }
}
