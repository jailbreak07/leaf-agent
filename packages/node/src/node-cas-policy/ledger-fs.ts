import fs from 'node:fs';
import path from 'node:path';

export const NODE_UPLOAD_LEDGER_FILENAME = '.node-uploads.jsonl';

export interface LedgerHandle {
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

export interface PendingWaiter {
  resolve: () => void;
  reject: (err: unknown) => void;
}

export type UploadLedgerRow = [node: string, sha: string, bytes: number];

export function writeAllFdSync(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) {
      throw new Error('Short write to node upload ledger');
    }
    offset += written;
  }
}

export function writeAllFdAsync(fd: number, buf: Buffer, cb: (err: NodeJS.ErrnoException | null) => void): void {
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

export function fsyncDirSync(dirPath: string): void {
  if (process.platform === 'win32') return;
  const dir = fs.openSync(dirPath, 'r');
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
}

export function createLedgerHandle(fd: number): LedgerHandle {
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

export function openLedgerHandleSync(root: string): LedgerHandle {
  const { O_CREAT, O_RDWR, O_APPEND, O_NOFOLLOW } = fs.constants;
  const filename = path.join(root, NODE_UPLOAD_LEDGER_FILENAME);
  const fd = fs.openSync(filename, O_CREAT | O_RDWR | O_APPEND | (O_NOFOLLOW ?? 0), 0o600);
  return createLedgerHandle(fd);
}

export function ledgerPathMatches(ledgerPath: string, handle: LedgerHandle): boolean {
  try {
    const stat = fs.statSync(ledgerPath);
    return stat.dev === handle.dev && stat.ino === handle.ino;
  } catch {
    return false;
  }
}

export function retireLedgerHandle(handle: LedgerHandle | undefined, syncClose = true): void {
  if (!handle) return;
  handle.closing = true;
  if (handle.inFlight === 0 && !handle.closed) {
    handle.closed = true;
    if (syncClose) {
      try {
        fs.closeSync(handle.fd);
      } catch {}
    } else {
      fs.close(handle.fd, () => {});
    }
  }
}

export function parseLedgerRows(data: Buffer): { rows: UploadLedgerRow[]; validEnd: number } {
  const rows: UploadLedgerRow[] = [];
  let start = 0;
  for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
    const row = JSON.parse(data.toString('utf8', start, end));
    if (
      !Array.isArray(row) ||
      row.length !== 3 ||
      typeof row[0] !== 'string' ||
      typeof row[1] !== 'string' ||
      !/^[0-9a-f]{64}$/.test(row[1]) ||
      !Number.isSafeInteger(row[2]) ||
      row[2] < 0
    ) {
      throw new Error('Invalid node upload ledger record');
    }
    rows.push([row[0], row[1], row[2]]);
    start = end + 1;
  }
  return { rows, validEnd: start };
}

export function casBlobExistsOnDisk(
  root: string,
  sha: string,
  shardCache: Map<string, boolean>,
  blobCache: Map<string, boolean>,
  pendingCommit: Set<string>,
  staged: number,
  checkPendingTmp: boolean,
): boolean {
  const cached = blobCache.get(sha);
  if (cached !== undefined) return cached;
  const prefix = sha.slice(0, 2);
  const shardDir = path.join(root, prefix);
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
    if (checkPendingTmp) pendingCommit.delete(sha);
    blobCache.set(sha, false);
    return false;
  }
  for (const candidate of [sha, `${sha}.zst`, `${sha}.raw`]) {
    try {
      const st = fs.lstatSync(path.join(shardDir, candidate));
      if (!st.isSymbolicLink() && st.isFile()) {
        if (checkPendingTmp) pendingCommit.delete(sha);
        blobCache.set(sha, true);
        return true;
      }
    } catch {
      // Missing or unreadable candidate; continue checking other codecs.
    }
  }
  if (checkPendingTmp && staged > 0 && pendingCommit.has(sha)) {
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
    pendingCommit.delete(sha);
  }
  blobCache.set(sha, false);
  return false;
}
