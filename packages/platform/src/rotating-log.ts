import fs from 'node:fs';
import path from 'node:path';

export interface RotatingLogOptions {
  readonly maxBytes?: number;
  readonly backups?: number;
}

/** Small synchronous service log writer used on child-process output paths. */
export class RotatingLog {
  readonly filePath: string;
  readonly maxBytes: number;
  readonly backups: number;

  constructor(filePath: string, opts: RotatingLogOptions = {}) {
    this.filePath = filePath;
    this.maxBytes = Math.max(1024, Math.floor(opts.maxBytes ?? 10 * 1024 * 1024));
    this.backups = Math.max(1, Math.min(9, Math.floor(opts.backups ?? 3)));
  }

  append(line: string): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const payload = Buffer.from(line, 'utf8');
      const bounded = payload.byteLength > this.maxBytes
        ? `${payload.subarray(0, Math.max(1, this.maxBytes - 1)).toString('utf8')}\n`
        : line;
      const size = fs.statSync(this.filePath).size;
      if (size + Buffer.byteLength(bounded, 'utf8') > this.maxBytes) this.rotate();
      fs.appendFileSync(this.filePath, bounded, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Logging must never change child lifecycle or readiness behavior.
    }
  }

  private rotate(): void {
    for (let i = this.backups; i >= 1; i -= 1) {
      const src = i === 1 ? this.filePath : `${this.filePath}.${i - 1}`;
      const dst = `${this.filePath}.${i}`;
      try { if (i === this.backups) fs.rmSync(dst, { force: true }); } catch { /* best effort */ }
      try { fs.renameSync(src, dst); } catch { /* missing source is fine */ }
    }
  }
}

export function serviceLogName(childName: string): string {
  const value = childName.toLowerCase();
  if (value.includes('kernel')) return 'kernel';
  if (value.includes('gateway')) return 'gateway';
  if (value.includes('execd')) return 'execd';
  return 'runner';
}
