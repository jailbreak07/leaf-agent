// Async and sync streaming file/gzip runners for tar archive validation.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  DesktopBuildGuardrailError,
  MAX_UNCOMPRESSED_TAR_BYTES,
  STREAM_CHUNK_BYTES,
  resolveMaxEntriesBudget,
  resolveMaxUncompressedBytesBudget,
  type AssertSafeTarArchiveAsyncOptions,
  type AssertSafeTarArchiveOptions,
  type ValidatedTarArchiveInfo,
} from './contract.ts';
import { TarHeaderStreamValidator } from './stream-validator.ts';

/**
 * Streaming async 512-byte USTAR/PAX/GNU-LongLink tar header validator (`createReadStream -> createGunzip`).
 * Bounds streaming I/O buffers and entry-table growth (`maxEntries`), yields to the Node event loop
 * between chunks, and enforces fail-closed tar-slip, symlink-chain, pre-existing disk symlink,
 * Unicode/case-folding, and uncompressed byte budget invariants.
 */
export async function assertSafeTarArchiveAsync(
  archivePath: string,
  stagingDir: string,
  opts: AssertSafeTarArchiveAsyncOptions = {},
): Promise<ValidatedTarArchiveInfo> {
  if (opts.signal?.aborted) {
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('Tar archive validation aborted');
  }
  const resolvedStagingDir = path.resolve(stagingDir);
  const maxUncompressedBytes = resolveMaxUncompressedBytesBudget(opts);
  const maxEntries = resolveMaxEntriesBudget(opts);

  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(archivePath, 'r');
  } catch (err) {
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Failed to read workspace tarball: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let isGzip = false;
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        'Failed to read workspace tarball: Archive path is not a regular file',
      );
    }
    if (st.size > MAX_UNCOMPRESSED_TAR_BYTES) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Failed to read workspace tarball: Archive exceeds maximum allowed size (${st.size} > ${MAX_UNCOMPRESSED_TAR_BYTES} bytes)`,
      );
    }
    const probe = Buffer.allocUnsafe(2);
    const { bytesRead } = await fh.read(probe, 0, 2, 0);
    isGzip = bytesRead >= 2 && probe[0] === 0x1f && probe[1] === 0x8b;
    if (!isGzip && st.size > maxUncompressedBytes) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Workspace tar archive exceeds maximum allowed uncompressed size (${st.size} > ${maxUncompressedBytes} bytes)`,
      );
    }
  } catch (err) {
    await fh.close().catch(() => {});
    if (err instanceof DesktopBuildGuardrailError) throw err;
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Failed to read workspace tarball: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const validator = new TarHeaderStreamValidator(resolvedStagingDir, maxUncompressedBytes, maxEntries, isGzip);

  return new Promise<ValidatedTarArchiveInfo>((resolve, reject) => {
    const readStream = fh.createReadStream({
      start: 0,
      highWaterMark: STREAM_CHUNK_BYTES,
      autoClose: true,
    });
    const gunzip = isGzip ? zlib.createGunzip({ chunkSize: STREAM_CHUNK_BYTES }) : null;
    const sourceStream = gunzip ?? readStream;

    let settled = false;
    let pendingResult: ValidatedTarArchiveInfo | null = null;
    let pendingError: Error | null = null;
    let readClosed = false;

    const tryFinalize = () => {
      if (!settled || !readClosed) return;
      opts.signal?.removeEventListener('abort', onAbort);
      if (pendingError) {
        reject(pendingError);
      } else {
        resolve(pendingResult!);
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      pendingError = err;
      if (gunzip && !gunzip.destroyed) gunzip.destroy();
      if (!readStream.destroyed) readStream.destroy();
      tryFinalize();
    };

    const onAbort = () => {
      const reason =
        opts.signal?.reason instanceof Error ? opts.signal.reason : new Error('Tar archive validation aborted');
      fail(reason);
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    readStream.once('close', () => {
      readClosed = true;
      tryFinalize();
    });

    readStream.on('error', (err) => {
      fail(
        new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Failed to read workspace tarball: ${err.message}`,
        ),
      );
    });

    if (gunzip) {
      gunzip.on('error', (err) => {
        fail(
          new DesktopBuildGuardrailError(
            'UNSAFE_WORKSPACE_ARCHIVE',
            `Failed to decompress workspace tarball (corrupt gzip or exceeds ${maxUncompressedBytes}-byte limit): ${err.message}`,
          ),
        );
      });
      readStream.pipe(gunzip);
    }

    sourceStream.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      try {
        validator.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    sourceStream.once('end', () => {
      if (settled) return;
      try {
        pendingResult = validator.finish();
        settled = true;
        if (!readClosed && !readStream.destroyed) {
          readStream.destroy();
        }
        tryFinalize();
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

interface ZlibSyncHandle {
  writeSync(
    flushFlag: number,
    inBuf: Buffer,
    inOff: number,
    inLen: number,
    outBuf: Buffer,
    outOff: number,
    outLen: number,
  ): void;
  onerror?: ((message: string, errno: number, code: string) => void) | null;
}

interface GunzipWithSyncHandle extends zlib.Gunzip {
  readonly _handle?: ZlibSyncHandle | null;
  readonly _writeState?: Uint32Array;
}

const EMPTY_BUFFER = Buffer.alloc(0);

/**
 * Incrementally decompresses a gzip file descriptor in fixed 64 KiB input/output chunks without
 * buffering the whole compressed or uncompressed archive in RAM.
 */
function streamGunzipFdSync(
  fd: number,
  stSize: number,
  maxUncompressedBytes: number,
  validator: TarHeaderStreamValidator,
): void {
  const gunzip = zlib.createGunzip({ chunkSize: STREAM_CHUNK_BYTES }) as GunzipWithSyncHandle;
  const handle = gunzip._handle;
  const writeState = gunzip._writeState;

  if (
    typeof handle?.writeSync !== 'function' ||
    !(writeState instanceof Uint32Array) ||
    writeState.length < 2
  ) {
    try { gunzip.close(); } catch { /* ignore */ }
    const rawArchive = Buffer.allocUnsafe(stSize);
    let offset = 0;
    while (offset < stSize) {
      const n = fs.readSync(fd, rawArchive, offset, stSize - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    let tarBuf: Buffer;
    try {
      tarBuf = zlib.gunzipSync(
        offset === rawArchive.byteLength ? rawArchive : rawArchive.subarray(0, offset),
        { maxOutputLength: maxUncompressedBytes },
      );
    } catch (err) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Failed to decompress workspace tarball (corrupt gzip or exceeds ${maxUncompressedBytes}-byte limit): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    validator.push(tarBuf);
    return;
  }

  let zlibErr: Error | null = null;
  const origOnError = handle.onerror;
  handle.onerror = function onSyncZlibError(message: string, errno: number, code: string) {
    zlibErr = Object.assign(new Error(message || 'zlib decompression failed'), { errno, code });
    if (typeof origOnError === 'function') {
      origOnError.call(this, message, errno, code);
    }
  };
  // Prevent unhandled async 'error' event emitted when origOnError calls self.destroy(err).
  gunzip.on('error', () => {});

  const readBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const outBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const { Z_NO_FLUSH, Z_FINISH } = zlib.constants;

  try {
    let filePos = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, readBuf, 0, STREAM_CHUNK_BYTES, filePos);
      if (bytesRead <= 0) break;
      filePos += bytesRead;
      if (filePos > MAX_UNCOMPRESSED_TAR_BYTES) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Failed to read workspace tarball: Archive exceeds maximum allowed size (${filePos} > ${MAX_UNCOMPRESSED_TAR_BYTES} bytes)`,
        );
      }

      let inOff = 0;
      let inLen = bytesRead;
      while (true) {
        handle.writeSync(Z_NO_FLUSH, readBuf, inOff, inLen, outBuf, 0, outBuf.byteLength);
        if (zlibErr) throw zlibErr;
        const availOutAfter = writeState[0]!;
        const availInAfter = writeState[1]!;
        const have = outBuf.byteLength - availOutAfter;
        const consumed = inLen - availInAfter;
        inOff += consumed;
        inLen = availInAfter;
        if (have > 0) {
          validator.push(outBuf.subarray(0, have));
        }
        if (availOutAfter > 0 && inLen === 0) break;
        if (have === 0 && consumed === 0) {
          if (inLen > 0) {
            throw Object.assign(new Error('unexpected trailing data after gzip stream'), { code: 'Z_DATA_ERROR' });
          }
          break;
        }
      }
    }

    while (true) {
      handle.writeSync(Z_FINISH, EMPTY_BUFFER, 0, 0, outBuf, 0, outBuf.byteLength);
      if (zlibErr) throw zlibErr;
      const availOutAfter = writeState[0]!;
      const have = outBuf.byteLength - availOutAfter;
      if (have > 0) {
        validator.push(outBuf.subarray(0, have));
      }
      if (availOutAfter > 0) break;
    }
  } catch (err) {
    if (err instanceof DesktopBuildGuardrailError) throw err;
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Failed to decompress workspace tarball (corrupt gzip or exceeds ${maxUncompressedBytes}-byte limit): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    try {
      gunzip.close();
    } catch {
      // Ignore close errors
    }
  }
}

/**
 * Pure-Node, locale-independent 512-byte USTAR/PAX/GNU-LongLink tar header validator.
 * Supports both gzip-compressed (`.tar.gz`, magic `0x1f 0x8b`) and uncompressed (`.tar`) archives.
 * Fail-closed against gzip bombs, unbounded entry counts, tar-slip (`..`, absolute, drive, `~`, NUL),
 * disallowed special-file typeflags (char/block/FIFO/unknown), hardlink escapes, pre-existing
 * on-disk destination symlinks, and 1-hop/2-hop/N-hop or out-of-order symlink-chain escapes.
 * MUST be called BEFORE `tar -x` writes anything to disk.
 *
 * Exposes `assertSafeTarArchiveSync.async` (`assertSafeTarArchiveAsync`) for non-blocking
 * streaming validation on async turn/build paths.
 */
function assertSafeTarArchiveSyncImpl(
  archivePath: string,
  stagingDir: string,
  opts: AssertSafeTarArchiveOptions = {},
): ValidatedTarArchiveInfo {
  const resolvedStagingDir = path.resolve(stagingDir);
  const maxUncompressedBytes = resolveMaxUncompressedBytesBudget(opts);
  const maxEntries = resolveMaxEntriesBudget(opts);

  let fd: number;
  try {
    fd = fs.openSync(archivePath, 'r');
  } catch (err) {
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Failed to read workspace tarball: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        'Failed to read workspace tarball: Archive path is not a regular file',
      );
    }
    if (st.size > MAX_UNCOMPRESSED_TAR_BYTES) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Failed to read workspace tarball: Archive exceeds maximum allowed size (${st.size} > ${MAX_UNCOMPRESSED_TAR_BYTES} bytes)`,
      );
    }

    const probe = Buffer.allocUnsafe(2);
    const probeRead = fs.readSync(fd, probe, 0, 2, 0);
    const isGzip = probeRead >= 2 && probe[0] === 0x1f && probe[1] === 0x8b;

    if (!isGzip) {
      if (st.size > maxUncompressedBytes) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Workspace tar archive exceeds maximum allowed uncompressed size (${st.size} > ${maxUncompressedBytes} bytes)`,
        );
      }
      const validator = new TarHeaderStreamValidator(resolvedStagingDir, maxUncompressedBytes, maxEntries, false);
      const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      let pos = 0;
      while (true) {
        const bytesRead = fs.readSync(fd, chunkBuf, 0, STREAM_CHUNK_BYTES, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        validator.push(chunkBuf.subarray(0, bytesRead));
      }
      return validator.finish();
    }

    const validator = new TarHeaderStreamValidator(resolvedStagingDir, maxUncompressedBytes, maxEntries, true);
    streamGunzipFdSync(fd, st.size, maxUncompressedBytes, validator);
    return validator.finish();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors
    }
  }
}

export const assertSafeTarArchiveSync: typeof assertSafeTarArchiveSyncImpl & {
  readonly async: typeof assertSafeTarArchiveAsync;
} = Object.assign(assertSafeTarArchiveSyncImpl, {
  async: assertSafeTarArchiveAsync,
});
