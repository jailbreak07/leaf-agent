import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

const EXPORT_SPOOL_MEMORY_LIMIT_BYTES = 512 * 1024;

function writeAllSync(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) throw new Error('Workspace export spool write made no progress');
    offset += written;
  }
}

// Spools raw SQLite table batches inside a strictly synchronous BEGIN...COMMIT
// transaction so WAL aReadMark is released immediately before async redaction,
// trace hydration, upload rewriting, and chunk streaming, while preserving
// point-in-time consistency and bounded memory.
export class ExportTableSpool {
  private readonly maxMemoryBytes: number;
  private memChunks: Buffer[] = [];
  private memBytes = 0;
  private tempDir: string | null = null;
  private tempPath: string | null = null;
  private writeFd: number | null = null;

  constructor(maxMemoryBytes = EXPORT_SPOOL_MEMORY_LIMIT_BYTES) {
    this.maxMemoryBytes = maxMemoryBytes;
  }

  write(text: string): void {
    if (!text) return;
    const buf = Buffer.from(text, 'utf8');
    if (this.writeFd === null && this.memBytes + buf.length <= this.maxMemoryBytes) {
      this.memChunks.push(buf);
      this.memBytes += buf.length;
      return;
    }
    writeAllSync(this.writeFd ?? this.spillToDisk(), buf);
  }

  private spillToDisk(): number {
    this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-export-spool-'));
    fs.chmodSync(this.tempDir, 0o700);
    const file = path.join(this.tempDir, 'tables.json');
    const fd = fs.openSync(file, 'wx', 0o600);
    this.tempPath = file;
    this.writeFd = fd;
    for (const chunk of this.memChunks) {
      writeAllSync(fd, chunk);
    }
    this.memChunks = [];
    this.memBytes = 0;
    return fd;
  }

  finishWriting(): void {
    if (this.writeFd !== null) {
      fs.closeSync(this.writeFd);
      this.writeFd = null;
    }
  }

  async *readBatches(chunkBytes: number): AsyncGenerator<[string, Record<string, unknown>[]]> {
    this.finishWriting();
    if (this.tempPath !== null) {
      const fd = fs.openSync(this.tempPath, 'r');
      try {
        const scratch = Buffer.allocUnsafe(chunkBytes);
        let carry: Buffer[] = [];
        for (;;) {
          const n = fs.readSync(fd, scratch, 0, chunkBytes, null);
          if (n <= 0) break;
          const view = scratch.subarray(0, n);
          let start = 0;
          while (start < n) {
            const nl = view.indexOf(0x0a, start);
            if (nl === -1) {
              carry.push(Buffer.from(view.subarray(start, n)));
              break;
            }
            const slice = view.subarray(start, nl);
            const lineBuf = carry.length > 0 ? Buffer.concat([...carry, slice]) : slice;
            carry = [];
            if (lineBuf.length > 0) {
              yield JSON.parse(lineBuf.toString('utf8')) as [string, Record<string, unknown>[]];
              await setImmediate();
            }
            start = nl + 1;
          }
        }
        if (carry.length > 0) {
          const lineBuf = Buffer.concat(carry);
          if (lineBuf.length > 0) {
            yield JSON.parse(lineBuf.toString('utf8')) as [string, Record<string, unknown>[]];
            await setImmediate();
          }
        }
      } finally {
        fs.closeSync(fd);
      }
      return;
    }
    const chunks = this.memChunks;
    this.memChunks = [];
    this.memBytes = 0;
    for (const chunk of chunks) {
      if (chunk.length === 0) continue;
      yield JSON.parse(chunk.toString('utf8')) as [string, Record<string, unknown>[]];
      await setImmediate();
    }
  }

  cleanup(): void {
    if (this.writeFd !== null) {
      try { fs.closeSync(this.writeFd); } catch { /* ignore */ }
      this.writeFd = null;
    }
    if (this.tempDir !== null) {
      try {
        // After EMFILE, even a recursive removal of an empty directory can need a spare fd.
        if (this.tempPath === null) fs.rmdirSync(this.tempDir);
        else fs.rmSync(this.tempDir, { recursive: true, force: true });
      } catch { /* ignore */ }
      this.tempDir = null;
      this.tempPath = null;
    }
    this.memChunks = [];
    this.memBytes = 0;
  }
}
