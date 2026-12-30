import crypto from 'node:crypto';
import type fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import { Transform, type Readable } from 'node:stream';
import zlib from 'node:zlib';
import { BlobIntegrityError } from '../../../../node/src/index.ts';
import {
  CHUNK_BYTES,
  SMALL_BLOB_BUFFER_THRESHOLD_BYTES,
  makeDecompressLimitError,
  openExistingBlobForReadAsync,
} from './gate-and-fs.ts';

function buildCasGetHeaders(sha256: string, contentLength: number | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    ETag: `"${sha256}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  };
  if (contentLength !== null) {
    headers['Content-Length'] = String(contentLength);
  }
  return headers;
}

// Parse standard zstd Frame_Content_Size (RFC 8878 §3.1.1) from the leading frame header bytes.
// Returns null if magic does not match, header is incomplete, or Frame_Content_Size is omitted.
function parseZstdFrameContentSize(header: Buffer): number | null {
  if (header.byteLength < 5) return null;
  if (header[0] !== 0x28 || header[1] !== 0xb5 || header[2] !== 0x2f || header[3] !== 0xfd) {
    return null;
  }
  const fhd = header[4]!;
  const fcsFlag = (fhd >> 6) & 3;
  const singleSeg = (fhd >> 5) & 1;
  const didFlag = fhd & 3;
  const didSize = didFlag === 0 ? 0 : 1 << (didFlag - 1);
  const winSize = singleSeg ? 0 : 1;
  const off = 5 + winSize + didSize;
  if (fcsFlag === 0) {
    if (!singleSeg) return null;
    return header.byteLength >= off + 1 ? header[off]! : null;
  }
  if (fcsFlag === 1) {
    return header.byteLength >= off + 2 ? header.readUInt16LE(off) + 256 : null;
  }
  if (fcsFlag === 2) {
    return header.byteLength >= off + 4 ? header.readUInt32LE(off) : null;
  }
  if (header.byteLength < off + 8) return null;
  const big = header.readBigUInt64LE(off);
  return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : Number.MAX_SAFE_INTEGER;
}

function writeResChunk(res: ServerResponse, chunk: Buffer): Promise<void> {
  if (chunk.byteLength === 0) return Promise.resolve();
  if (res.destroyed || res.writableEnded) {
    return Promise.reject(new Error('Response closed during CAS stream'));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let syncCallbackRan = false;
    let syncCallbackErr: Error | null = null;
    let inWriteCall = true;
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('error', onError);
      res.off('close', onClose);
    };
    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = (err: Error, fromErrorEvent = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!fromErrorEvent) {
        // Node Writable emits 'error' on nextTick after invoking write(cb) with err.
        res.once('error', () => {});
      }
      reject(err);
    };
    const onError = (err: Error) => fail(err, true);
    const onClose = () => fail(new Error('Response closed during CAS stream'));
    const onDrain = () => finishOk();
    res.once('error', onError);
    res.once('close', onClose);
    const writeOk = res.write(chunk, (err) => {
      if (inWriteCall) {
        syncCallbackRan = true;
        syncCallbackErr = err ?? null;
        return;
      }
      if (err) fail(err);
      else if (writeOk) finishOk();
    });
    inWriteCall = false;
    if (settled) return;
    if (syncCallbackRan) {
      if (syncCallbackErr) fail(syncCallbackErr);
      else if (writeOk) finishOk();
      else res.once('drain', onDrain);
      return;
    }
    if (!writeOk) {
      res.once('drain', onDrain);
    }
  });
}

function endRes(res: ServerResponse, finalChunk?: Buffer): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      res.off('finish', onFinish);
      res.off('error', onError);
      res.off('close', onClose);
    };
    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onFinish = () => finishOk();
    const onError = (err: Error) => fail(err);
    const onClose = () => {
      if (res.writableFinished) finishOk();
      else fail(new Error('Response closed before CAS stream finished'));
    };
    res.once('finish', onFinish);
    res.once('error', onError);
    res.once('close', onClose);
    if (finalChunk && finalChunk.byteLength > 0) {
      res.end(finalChunk);
    } else {
      res.end();
    }
  });
}

export async function streamCasBlobGetAsync(
  rootDir: string,
  sha256: string,
  maxBytes: number,
  res: ServerResponse,
): Promise<'sent' | 'not_found'> {
  const opened = await openExistingBlobForReadAsync(rootDir, sha256);
  if (!opened) return 'not_found';
  const fh = opened.fh;
  let fileStream: fs.ReadStream | null = null;
  let headerInspector: Transform | null = null;
  let decomp: ReturnType<typeof zlib.createZstdDecompress> | null = null;
  let headersWritten = false;
  try {
    if (res.destroyed || res.writableEnded) {
      return 'sent';
    }
    if (opened.codec === 'raw' && opened.storedBytes > maxBytes) {
      throw makeDecompressLimitError(opened.storedBytes, maxBytes);
    }

    let declaredLength: number | null = opened.codec === 'raw' ? opened.storedBytes : null;
    fileStream = fh.createReadStream({ start: 0, autoClose: false, highWaterMark: CHUNK_BYTES });

    let sourceStream: Readable;
    if (opened.codec === 'zstd') {
      decomp = zlib.createZstdDecompress({ maxOutputLength: maxBytes });
      const headerChunks: Buffer[] = [];
      let headerBytes = 0;
      let headerParsed = false;
      headerInspector = new Transform({
        transform(rawChunk, _enc, cb) {
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          if (!headerParsed) {
            if (headerBytes < 18) {
              const need = Math.min(chunk.byteLength, 18 - headerBytes);
              headerChunks.push(chunk.subarray(0, need));
              headerBytes += need;
            }
            const headerBuf = headerChunks.length === 1 ? headerChunks[0]! : Buffer.concat(headerChunks, headerBytes);
            const fcs = parseZstdFrameContentSize(headerBuf);
            if (fcs !== null) {
              declaredLength = fcs;
              headerParsed = true;
              if (fcs > maxBytes) {
                cb(makeDecompressLimitError(fcs, maxBytes));
                return;
              }
            } else if (headerBytes >= 18) {
              headerParsed = true;
            }
          }
          cb(null, chunk);
        },
      });
      const currentFileStream = fileStream;
      const currentInspector = headerInspector;
      const currentDecomp = decomp;
      currentFileStream.on('error', (err) => {
        currentInspector.destroy(err);
        currentDecomp.destroy(err);
      });
      currentInspector.on('error', (err) => {
        currentFileStream.destroy();
        currentDecomp.destroy(err);
      });
      currentFileStream.pipe(currentInspector).pipe(currentDecomp);
      sourceStream = currentDecomp;
    } else {
      sourceStream = fileStream;
    }

    const hasher = crypto.createHash('sha256');
    let totalBytes = 0;
    let bufferedChunks: Buffer[] = [];
    let bufferedBytes = 0;
    // Hold back the most recent full chunk (instead of splitting 1 trailing byte per 64 KiB
    // chunk) so SHA-256 verification still completes before the final bytes hit the wire while
    // eliminating the 1-byte writeResChunk storm and halving per-chunk write calls.
    let pendingChunk: Buffer | null = null;

    for await (const rawChunk of sourceStream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      if (chunk.byteLength === 0) continue;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        throw makeDecompressLimitError(totalBytes, maxBytes);
      }
      hasher.update(chunk);

      if (!headersWritten) {
        if (bufferedBytes + chunk.byteLength <= SMALL_BLOB_BUFFER_THRESHOLD_BYTES) {
          bufferedChunks.push(chunk);
          bufferedBytes += chunk.byteLength;
          continue;
        }
        if (res.destroyed || res.writableEnded) {
          return 'sent';
        }
        const safeContentLength =
          declaredLength !== null && declaredLength >= totalBytes ? declaredLength : null;
        res.writeHead(200, buildCasGetHeaders(sha256, safeContentLength));
        headersWritten = true;
        if (bufferedChunks.length > 0) {
          const initialPayload =
            bufferedChunks.length === 1
              ? bufferedChunks[0]!
              : Buffer.concat(bufferedChunks, bufferedBytes);
          bufferedChunks = [];
          bufferedBytes = 0;
          await writeResChunk(res, initialPayload);
        }
        pendingChunk = chunk;
        continue;
      }

      if (pendingChunk !== null) {
        const toFlush = pendingChunk;
        pendingChunk = chunk;
        await writeResChunk(res, toFlush);
      } else {
        pendingChunk = chunk;
      }
    }

    const actual = hasher.digest('hex');
    if (actual !== sha256) {
      throw new BlobIntegrityError(sha256, actual);
    }

    if (!headersWritten) {
      if (res.destroyed || res.writableEnded) {
        return 'sent';
      }
      res.writeHead(200, buildCasGetHeaders(sha256, totalBytes));
      headersWritten = true;
      const body =
        bufferedChunks.length === 0
          ? undefined
          : bufferedChunks.length === 1
            ? bufferedChunks[0]!
            : Buffer.concat(bufferedChunks, totalBytes);
      bufferedChunks = [];
      await endRes(res, body);
      return 'sent';
    }

    const finalChunk = pendingChunk;
    pendingChunk = null;
    await endRes(res, finalChunk ?? undefined);
    return 'sent';
  } catch (err) {
    fileStream?.destroy();
    headerInspector?.destroy();
    decomp?.destroy();
    if (headersWritten && !res.destroyed) {
      res.destroy();
    }
    throw err;
  } finally {
    fileStream?.destroy();
    headerInspector?.destroy();
    decomp?.destroy();
    await fh.close().catch(() => {});
  }
}
