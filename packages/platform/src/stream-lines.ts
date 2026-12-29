// UTF-8 safe streaming line decoder with bounded single-line protection (32 MiB).
// Uses Node's StringDecoder('utf8') so multi-byte characters split across arbitrary chunk
// boundaries NEVER corrupt into U+FFFD, and oversized lines drop cleanly without OOM.

import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_MAX_STREAM_LINE_BYTES = 32 * 1024 * 1024;

export interface Utf8LineDecoderOptions {
  maxLineBytes?: number;
  onOversizedLine?: (droppedBytes: number) => void;
}

export interface Utf8LineDecoder {
  push(chunk: Buffer | Uint8Array | string): void;
  flush(): void;
}

export function createUtf8LineDecoder(
  onLine: (line: string) => void,
  opts: Utf8LineDecoderOptions = {},
): Utf8LineDecoder {
  const maxLineBytes = Math.max(1024, opts.maxLineBytes ?? DEFAULT_MAX_STREAM_LINE_BYTES);
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let bufferedBytes = 0;
  let droppingOversized = false;
  let droppedBytes = 0;

  const emitLine = (raw: string): void => {
    const cleaned = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    onLine(cleaned);
  };

  const processDecoded = (text: string): void => {
    if (!text) return;
    let start = 0;
    while (start < text.length) {
      const nlIdx = text.indexOf('\n', start);
      if (droppingOversized) {
        if (nlIdx === -1) {
          droppedBytes += Buffer.byteLength(text.slice(start), 'utf8');
          return;
        }
        droppedBytes += Buffer.byteLength(text.slice(start, nlIdx + 1), 'utf8');
        opts.onOversizedLine?.(droppedBytes);
        droppingOversized = false;
        droppedBytes = 0;
        start = nlIdx + 1;
        continue;
      }

      if (nlIdx === -1) {
        const tail = text.slice(start);
        const tailBytes = Buffer.byteLength(tail, 'utf8');
        if (bufferedBytes + tailBytes > maxLineBytes) {
          droppingOversized = true;
          droppedBytes = bufferedBytes + tailBytes;
          buffer = '';
          bufferedBytes = 0;
        } else {
          buffer += tail;
          bufferedBytes += tailBytes;
        }
        return;
      }

      const segment = text.slice(start, nlIdx);
      const segBytes = Buffer.byteLength(segment, 'utf8');
      if (bufferedBytes + segBytes > maxLineBytes) {
        opts.onOversizedLine?.(bufferedBytes + segBytes + 1);
        buffer = '';
        bufferedBytes = 0;
      } else {
        const fullLine = buffer ? buffer + segment : segment;
        buffer = '';
        bufferedBytes = 0;
        emitLine(fullLine);
      }
      start = nlIdx + 1;
    }
  };

  return {
    push(chunk: Buffer | Uint8Array | string): void {
      if (typeof chunk === 'string') {
        processDecoded(chunk);
      } else {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        processDecoded(decoder.write(buf));
      }
    },
    flush(): void {
      const tail = decoder.end();
      if (tail) processDecoded(tail);
      if (droppingOversized) {
        opts.onOversizedLine?.(droppedBytes);
        droppingOversized = false;
        droppedBytes = 0;
        return;
      }
      if (buffer.length > 0) {
        const rem = buffer;
        buffer = '';
        bufferedBytes = 0;
        emitLine(rem);
      }
    },
  };
}

/**
 * One handler per socket with setEncoding('utf8'). Count the untrimmed bytes
 * before LF, reject oversized prefixes immediately and never flush a partial frame.
 */
export function createNdjsonChunkHandler(options: {
  onLine: (line: string) => void;
  isStopped?: () => boolean;
  limit: { maxFrameBytes: number; onOversized: () => void } | null;
}): (chunk: string) => void {
  const { limit } = options;
  const parts: string[] = [];
  let frameBytes = 0;

  return (chunk) => {
    if (options.isStopped?.()) return;
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf('\n', start);
      const part = chunk.slice(start, nl === -1 ? chunk.length : nl);
      if (limit) {
        frameBytes += Buffer.byteLength(part, 'utf8');
        if (frameBytes > limit.maxFrameBytes) {
          parts.length = 0;
          frameBytes = 0;
          limit.onOversized();
          return;
        }
      }

      if (nl === -1) {
        parts.push(part);
        return;
      }
      let line = part;
      if (parts.length) {
        parts.push(part);
        line = parts.join('');
        parts.length = 0;
      }
      frameBytes = 0;
      line = line.trim();
      if (line) {
        options.onLine(line);
        if (options.isStopped?.()) return;
      }
      start = nl + 1;
    }
  };
}
