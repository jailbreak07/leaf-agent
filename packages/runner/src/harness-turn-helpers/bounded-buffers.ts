export const DEFAULT_TURN_STDERR_MAX_BYTES = 64 * 1024;
const MIN_TURN_STDERR_MAX_BYTES = 256;
const STDERR_TRUNCATION_MARKER_BUDGET_BYTES = 64;

export interface BoundedStderrBuffer {
  push(text: string): void;
  toString(): string;
  readonly totalBytes: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
  readonly maxBytes: number;
}

export function resolveTurnStderrMaxBytes(env?: NodeJS.ProcessEnv): number {
  const raw = env?.LEAF_RUNNER_STDERR_MAX_BYTES?.trim();
  if (!raw) return DEFAULT_TURN_STDERR_MAX_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TURN_STDERR_MAX_BYTES;
  return Math.max(MIN_TURN_STDERR_MAX_BYTES, parsed);
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  if (maxBytes <= 0) return Buffer.alloc(0);
  let end = maxBytes;
  if ((buf[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end -= 1;
    if (end > 0) end -= 1;
  }
  return buf.subarray(0, end);
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  if (maxBytes <= 0) return Buffer.alloc(0);
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start);
}

/**
 * Bounded per-turn stderr diagnostic buffer:
 * - Lossless while total bytes <= `maxBytes` (default 64 KiB).
 * - Above `maxBytes`, keeps a fixed head window (25%) + sliding tail window (75%)
 *   with UTF-8-safe slicing and copy-on-slice so large chunks are never retained in RAM.
 */
export function createBoundedStderrBuffer(maxBytes = DEFAULT_TURN_STDERR_MAX_BYTES): BoundedStderrBuffer {
  const effectiveMax = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.max(MIN_TURN_STDERR_MAX_BYTES, Math.floor(maxBytes))
    : DEFAULT_TURN_STDERR_MAX_BYTES;
  const usable = Math.max(0, effectiveMax - STDERR_TRUNCATION_MARKER_BUDGET_BYTES);
  const headCap = Math.floor(usable / 4);
  const tailCap = usable - headCap;

  const headChunks: Buffer[] = [];
  let headBytes = 0;
  let headBuf: Buffer = Buffer.alloc(0);
  let tailChunks: Buffer[] = [];
  let tailStartIdx = 0;
  let tailBytes = 0;
  let totalBytes = 0;
  let truncated = false;

  const appendTail = (chunk: Buffer): void => {
    if (chunk.length === 0 || tailCap <= 0) return;
    if (chunk.length >= tailCap) {
      const kept = Buffer.from(sliceUtf8Tail(chunk, tailCap));
      tailChunks = kept.length > 0 ? [kept] : [];
      tailStartIdx = 0;
      tailBytes = kept.length;
      return;
    }
    const owned = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength ? chunk : Buffer.from(chunk);
    tailChunks.push(owned);
    tailBytes += owned.length;
    while (tailBytes > tailCap && tailStartIdx < tailChunks.length) {
      const front = tailChunks[tailStartIdx]!;
      if (tailBytes - front.length >= tailCap) {
        tailBytes -= front.length;
        tailChunks[tailStartIdx] = undefined as unknown as Buffer;
        tailStartIdx += 1;
      } else {
        const keep = front.length - (tailBytes - tailCap);
        const trimmed = Buffer.from(sliceUtf8Tail(front, keep));
        tailBytes -= front.length - trimmed.length;
        tailChunks[tailStartIdx] = trimmed;
        break;
      }
    }
    if (tailStartIdx > 64 && tailStartIdx * 2 >= tailChunks.length) {
      tailChunks = tailChunks.slice(tailStartIdx);
      tailStartIdx = 0;
    }
  };

  return {
    push(text: string): void {
      if (!text) return;
      const buf = Buffer.from(text, 'utf8');
      if (buf.length === 0) return;
      totalBytes += buf.length;
      if (!truncated) {
        if (headBytes + buf.length <= effectiveMax) {
          headChunks.push(buf);
          headBytes += buf.length;
          return;
        }
        truncated = true;
        const existing = headBytes > 0 ? Buffer.concat(headChunks, headBytes) : Buffer.alloc(0);
        headChunks.length = 0;
        headBytes = 0;
        if (existing.length >= headCap) {
          headBuf = Buffer.from(sliceUtf8Head(existing, headCap));
          appendTail(existing.subarray(headBuf.length));
          appendTail(buf);
        } else {
          const headExtra = sliceUtf8Head(buf, headCap - existing.length);
          headBuf = existing.length > 0 ? Buffer.concat([existing, headExtra]) : Buffer.from(headExtra);
          appendTail(buf.subarray(headExtra.length));
        }
        return;
      }
      appendTail(buf);
    },
    toString(): string {
      if (!truncated) {
        return headBytes > 0 ? Buffer.concat(headChunks, headBytes).toString('utf8') : '';
      }
      const tailBuf = tailBytes > 0 ? Buffer.concat(tailChunks.slice(tailStartIdx), tailBytes) : Buffer.alloc(0);
      const omittedBytes = Math.max(0, totalBytes - headBuf.length - tailBuf.length);
      const marker = `\n...[stderr truncated: ${omittedBytes} bytes omitted]...\n`;
      return `${headBuf.toString('utf8')}${marker}${tailBuf.toString('utf8')}`;
    },
    get totalBytes() { return totalBytes; },
    get retainedBytes() { return truncated ? headBuf.length + tailBytes : headBytes; },
    get truncated() { return truncated; },
    get maxBytes() { return effectiveMax; },
  };
}

export const DEFAULT_TURN_TEXT_MAX_BYTES = 4 * 1024 * 1024;
const MIN_TURN_TEXT_MAX_BYTES = 512;
const TEXT_TRUNCATION_MARKER_BUDGET_BYTES = 64;

export interface BoundedTurnTextAccumulator {
  push(text: string): void;
  clear(): void;
  toString(): string;
  readonly totalBytes: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
  readonly hasNonEmptyText: boolean;
  readonly maxBytes: number;
}

export function resolveTurnTextMaxBytes(env?: NodeJS.ProcessEnv): number {
  const raw = env?.LEAF_RUNNER_TEXT_MAX_BYTES?.trim();
  if (!raw) return DEFAULT_TURN_TEXT_MAX_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TURN_TEXT_MAX_BYTES;
  return Math.max(MIN_TURN_TEXT_MAX_BYTES, parsed);
}

export function createBoundedTextBuffer(maxBytes = DEFAULT_TURN_TEXT_MAX_BYTES): BoundedTurnTextAccumulator {
  const effectiveMax = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.max(MIN_TURN_TEXT_MAX_BYTES, Math.floor(maxBytes))
    : DEFAULT_TURN_TEXT_MAX_BYTES;
  const usable = Math.max(0, effectiveMax - TEXT_TRUNCATION_MARKER_BUDGET_BYTES);
  const headCap = Math.floor(usable / 4);
  const tailCap = usable - headCap;

  let headChunks: Buffer[] = [];
  let headBytes = 0;
  let headBuf: Buffer = Buffer.alloc(0);
  let tailChunks: Buffer[] = [];
  let tailStartIdx = 0;
  let tailBytes = 0;
  let totalBytes = 0;
  let truncated = false;
  let hasNonEmptyText = false;

  const appendTail = (chunk: Buffer): void => {
    if (chunk.length === 0 || tailCap <= 0) return;
    if (chunk.length >= tailCap) {
      const kept = Buffer.from(sliceUtf8Tail(chunk, tailCap));
      tailChunks = kept.length > 0 ? [kept] : [];
      tailStartIdx = 0;
      tailBytes = kept.length;
      return;
    }
    const owned = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength ? chunk : Buffer.from(chunk);
    tailChunks.push(owned);
    tailBytes += owned.length;
    while (tailBytes > tailCap && tailStartIdx < tailChunks.length) {
      const front = tailChunks[tailStartIdx]!;
      if (tailBytes - front.length >= tailCap) {
        tailBytes -= front.length;
        tailChunks[tailStartIdx] = undefined as unknown as Buffer;
        tailStartIdx += 1;
      } else {
        const keep = front.length - (tailBytes - tailCap);
        const trimmed = Buffer.from(sliceUtf8Tail(front, keep));
        tailBytes -= front.length - trimmed.length;
        tailChunks[tailStartIdx] = trimmed;
        break;
      }
    }
    if (tailStartIdx > 64 && tailStartIdx * 2 >= tailChunks.length) {
      tailChunks = tailChunks.slice(tailStartIdx);
      tailStartIdx = 0;
    }
  };

  return {
    push(text: string): void {
      if (!text) return;
      if (!hasNonEmptyText && text.trim().length > 0) hasNonEmptyText = true;
      const buf = Buffer.from(text, 'utf8');
      if (buf.length === 0) return;
      totalBytes += buf.length;
      if (!truncated) {
        if (headBytes + buf.length <= effectiveMax) {
          headChunks.push(buf);
          headBytes += buf.length;
          return;
        }
        truncated = true;
        const existing = headBytes > 0 ? Buffer.concat(headChunks, headBytes) : Buffer.alloc(0);
        headChunks.length = 0;
        headBytes = 0;
        if (existing.length >= headCap) {
          headBuf = Buffer.from(sliceUtf8Head(existing, headCap));
          appendTail(existing.subarray(headBuf.length));
          appendTail(buf);
        } else {
          const headExtra = sliceUtf8Head(buf, headCap - existing.length);
          headBuf = existing.length > 0 ? Buffer.concat([existing, headExtra]) : Buffer.from(headExtra);
          appendTail(buf.subarray(headExtra.length));
        }
        return;
      }
      appendTail(buf);
    },
    clear(): void {
      headChunks = [];
      headBytes = 0;
      headBuf = Buffer.alloc(0);
      tailChunks = [];
      tailStartIdx = 0;
      tailBytes = 0;
      totalBytes = 0;
      truncated = false;
      hasNonEmptyText = false;
    },
    toString(): string {
      if (!truncated) {
        return headBytes > 0 ? Buffer.concat(headChunks, headBytes).toString('utf8') : '';
      }
      const tailBuf = tailBytes > 0 ? Buffer.concat(tailChunks.slice(tailStartIdx), tailBytes) : Buffer.alloc(0);
      const omittedBytes = Math.max(0, totalBytes - headBuf.length - tailBuf.length);
      const marker = `\n...[output truncated: ${omittedBytes} bytes omitted]...\n`;
      return `${headBuf.toString('utf8')}${marker}${tailBuf.toString('utf8')}`;
    },
    get totalBytes() { return totalBytes; },
    get retainedBytes() { return truncated ? headBuf.length + tailBytes : headBytes; },
    get truncated() { return truncated; },
    get hasNonEmptyText() { return hasNonEmptyText; },
    get maxBytes() { return effectiveMax; },
  };
}
