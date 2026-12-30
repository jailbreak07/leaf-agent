
export const DEFAULT_MAX_NDJSON_LINE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_TURN_TEXT_BYTES = 4 * 1024 * 1024;
export const MIN_MAX_TURN_TEXT_BYTES = 512;
export const TURN_TEXT_TRUNCATION_MARKER_BUDGET_BYTES = 64;
export const MAX_CAPTURED_STDERR_BYTES = 64 * 1024;
export const MAX_RAW_UNSTRUCTURED_STDOUT_BYTES = 2048;
export const EXIT_CLOSE_FALLBACK_MS = 500;
export const MAX_SAFE_TIMER_MS = 2_147_483_647;
export const MAX_CANCEL_GRACE_MS = MAX_SAFE_TIMER_MS - 1_000;

export function clampSafeTimerMs(raw: number, fallback: number, minMs = 1, maxMs = MAX_SAFE_TIMER_MS): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(maxMs, Math.max(minMs, Math.floor(raw)));
}

export interface BoundedTurnTextBuffer {
  push(text: string): void;
  toString(): string;
  readonly totalBytes: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
  readonly hasChunks: boolean;
  readonly hasNonEmptyText: boolean;
  readonly maxBytes: number;
}

function sliceUtf8HeadSafe(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  if (maxBytes <= 0) return Buffer.alloc(0);
  let end = maxBytes;
  if ((buf[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end -= 1;
    if (end > 0) end -= 1;
  }
  return buf.subarray(0, end);
}

function sliceUtf8TailSafe(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  if (maxBytes <= 0) return Buffer.alloc(0);
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start);
}

export function sliceTextUtf8Safe(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly bytes: number; readonly droppedBytes: number } {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (maxBytes <= 0 || totalBytes === 0) {
    return { text: '', bytes: 0, droppedBytes: totalBytes };
  }
  if (totalBytes <= maxBytes) {
    return { text, bytes: totalBytes, droppedBytes: 0 };
  }
  // Every UTF-16 code unit encodes to >= 1 UTF-8 byte, so `maxBytes` UTF-8 bytes
  // always reside within the first `maxBytes` code units (+1 keeps a trailing surrogate pair intact).
  const prefix = text.length > maxBytes + 1 ? text.slice(0, maxBytes + 1) : text;
  const keptBuf = sliceUtf8HeadSafe(Buffer.from(prefix, 'utf8'), maxBytes);
  const keptText = keptBuf.length > 0 ? keptBuf.toString('utf8') : '';
  return {
    text: keptText,
    bytes: keptBuf.length,
    droppedBytes: totalBytes - keptBuf.length,
  };
}

export interface BoundedStderrBuffer {
  push(text: string): {
    readonly captured: string;
    readonly capturedBytes: number;
    readonly droppedBytes: number;
  };
  toString(): string;
  readonly retainedBytes: number;
  readonly droppedBytes: number;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly maxBytes: number;
}

/**
 * Strictly UTF-8 byte-bounded prefix capture buffer for child-process stderr diagnostics.
 * Never exceeds `maxBytes` even on a single multi-MB chunk and never splits multi-byte codepoints.
 */
export function createBoundedStderrBuffer(maxBytes = MAX_CAPTURED_STDERR_BYTES): BoundedStderrBuffer {
  const effectiveMax = Number.isFinite(maxBytes) && maxBytes >= 0
    ? Math.floor(maxBytes)
    : MAX_CAPTURED_STDERR_BYTES;
  const parts: string[] = [];
  let retainedBytes = 0;
  let droppedBytes = 0;
  let totalBytes = 0;

  return {
    push(text: string) {
      if (!text) return { captured: '', capturedBytes: 0, droppedBytes: 0 };
      const chunkBytes = Buffer.byteLength(text, 'utf8');
      if (chunkBytes === 0) return { captured: '', capturedBytes: 0, droppedBytes: 0 };
      totalBytes += chunkBytes;
      if (droppedBytes > 0 || retainedBytes >= effectiveMax) {
        droppedBytes += chunkBytes;
        return { captured: '', capturedBytes: 0, droppedBytes: chunkBytes };
      }
      const remaining = effectiveMax - retainedBytes;
      if (chunkBytes <= remaining) {
        parts.push(text);
        retainedBytes += chunkBytes;
        return { captured: text, capturedBytes: chunkBytes, droppedBytes: 0 };
      }
      const sliced = sliceTextUtf8Safe(text, remaining);
      if (sliced.bytes > 0) {
        parts.push(sliced.text);
        retainedBytes += sliced.bytes;
      }
      droppedBytes += sliced.droppedBytes;
      return {
        captured: sliced.text,
        capturedBytes: sliced.bytes,
        droppedBytes: sliced.droppedBytes,
      };
    },
    toString(): string {
      return parts.join('');
    },
    get retainedBytes() { return retainedBytes; },
    get droppedBytes() { return droppedBytes; },
    get totalBytes() { return totalBytes; },
    get truncated() { return droppedBytes > 0; },
    get maxBytes() { return effectiveMax; },
  };
}

export function createBoundedTurnTextBuffer(maxBytes = DEFAULT_MAX_TURN_TEXT_BYTES): BoundedTurnTextBuffer {
  const effectiveMax = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.max(MIN_MAX_TURN_TEXT_BYTES, Math.floor(maxBytes))
    : DEFAULT_MAX_TURN_TEXT_BYTES;
  const usable = Math.max(0, effectiveMax - TURN_TEXT_TRUNCATION_MARKER_BUDGET_BYTES);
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
  let hasChunks = false;
  let hasNonEmptyText = false;

  const appendTail = (chunk: Buffer): void => {
    if (chunk.length === 0 || tailCap <= 0) return;
    if (chunk.length >= tailCap) {
      const kept = Buffer.from(sliceUtf8TailSafe(chunk, tailCap));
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
        const trimmed = Buffer.from(sliceUtf8TailSafe(front, keep));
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
      hasChunks = true;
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
          headBuf = Buffer.from(sliceUtf8HeadSafe(existing, headCap));
          appendTail(existing.subarray(headBuf.length));
          appendTail(buf);
        } else {
          const headExtra = sliceUtf8HeadSafe(buf, headCap - existing.length);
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
      const marker = `\n...[output truncated: ${omittedBytes} bytes omitted]...\n`;
      return `${headBuf.toString('utf8')}${marker}${tailBuf.toString('utf8')}`;
    },
    get totalBytes() { return totalBytes; },
    get retainedBytes() { return truncated ? headBuf.length + tailBytes : headBytes; },
    get truncated() { return truncated; },
    get hasChunks() { return hasChunks; },
    get hasNonEmptyText() { return hasNonEmptyText; },
    get maxBytes() { return effectiveMax; },
  };
}
