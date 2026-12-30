import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import {
  CasPayloadTooLargeError,
  CasRequestTimeoutError,
  DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS,
  OPEN_READ_FLAGS,
  OPEN_WRITE_FLAGS,
  assertNotSymlinkIfExistsAsync,
  resolveCasBlobPath,
  writeAllAsync,
  type StreamPutPrepared,
} from './gate-and-fs.ts';

function streamReqToHandleAsync(
  req: IncomingMessage,
  fh: fsp.FileHandle,
  maxBytes: number,
  idleTimeoutMs = DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS,
): Promise<{ bytes: number; sha256: string }> {
  return new Promise((resolve, reject) => {
    if (
      req.destroyed ||
      req.aborted ||
      req.readableAborted ||
      req.errored ||
      (req.closed && !req.complete && !req.readableEnded)
    ) {
      reject(req.errored ?? new Error('Request aborted before CAS upload started'));
      return;
    }
    const hasher = crypto.createHash('sha256');
    if (req.readableEnded) {
      resolve({ bytes: 0, sha256: hasher.digest('hex') });
      return;
    }
    const effectiveIdleTimeoutMs =
      Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
        ? Math.floor(idleTimeoutMs)
        : DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS;
    let totalBytes = 0;
    let settled = false;
    let ended = false;
    let writing = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const queue: Buffer[] = [];

    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const cleanupListeners = () => {
      clearIdleTimer();
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      queue.length = 0;
      cleanupListeners();
      req.pause();
      reject(err);
    };

    const armIdleTimer = () => {
      if (settled || ended) return;
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        fail(new CasRequestTimeoutError(`CAS upload body stream idle after ${effectiveIdleTimeoutMs}ms`));
      }, effectiveIdleTimeoutMs);
      idleTimer.unref?.();
    };

    const finishIfDone = () => {
      if (!settled && ended && !writing && queue.length === 0) {
        settled = true;
        cleanupListeners();
        resolve({ bytes: totalBytes, sha256: hasher.digest('hex') });
      }
    };

    const pump = () => {
      if (settled || writing) return;
      const next = queue.shift();
      if (!next) {
        finishIfDone();
        return;
      }
      writing = true;
      writeAllAsync(fh, next)
        .then(() => {
          writing = false;
          if (settled) return;
          if (queue.length === 0 && !ended) {
            req.resume();
            armIdleTimer();
          }
          pump();
        })
        .catch((err) => {
          writing = false;
          fail(err instanceof Error ? err : new Error(String(err)));
        });
    };

    const onData = (rawChunk: Buffer | string) => {
      if (settled) return;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        fail(new CasPayloadTooLargeError(`Request body too large (exceeds ${maxBytes} bytes)`));
        return;
      }
      hasher.update(chunk);
      queue.push(chunk);
      if (writing || queue.length >= 2) {
        clearIdleTimer();
        req.pause();
      } else {
        armIdleTimer();
      }
      pump();
    };

    const onEnd = () => {
      ended = true;
      clearIdleTimer();
      finishIfDone();
    };

    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new Error('Request aborted during CAS upload'));
    const onClose = () => {
      if (!ended && !req.complete) {
        fail(new Error('Request closed during CAS upload'));
      }
    };

    armIdleTimer();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

async function verifyExistingRegularBlobAsync(
  targetPath: string,
  expectedBytes: number,
  now: number,
): Promise<boolean> {
  let existingFh: fsp.FileHandle | null = null;
  try {
    existingFh = await fsp.open(targetPath, OPEN_READ_FLAGS);
    const st = await existingFh.stat();
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular file in CAS path: ${path.basename(targetPath)}`);
    }
    if (st.size !== expectedBytes) {
      throw new Error(
        `Existing CAS blob size mismatch (${st.size} != ${expectedBytes}) at ${path.basename(targetPath)}`,
      );
    }
    await existingFh.utimes(new Date(now), new Date(now)).catch(() => {});
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return false;
    if (code === 'ELOOP') {
      throw new Error(`Refusing symlink in CAS path: ${path.basename(targetPath)}`);
    }
    throw err;
  } finally {
    if (existingFh) await existingFh.close().catch(() => {});
  }
}

export async function streamCasBlobPutPrepareAsync(
  rootDir: string,
  expectedSha256: string,
  req: IncomingMessage,
  maxBytes: number,
  idleTimeoutMs = DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS,
): Promise<StreamPutPrepared> {
  const contentLength = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    req.pause();
    throw new CasPayloadTooLargeError(`Request body too large (${contentLength} > ${maxBytes} bytes)`);
  }

  if (
    req.destroyed ||
    req.aborted ||
    req.readableAborted ||
    req.errored ||
    (req.closed && !req.complete && !req.readableEnded)
  ) {
    throw req.errored ?? new Error('Request aborted before CAS upload started');
  }

  // Capture close/abort/error events synchronously across async filesystem prep
  // (`mkdir` / `lstat` / `open`) so a mid-prep client disconnect can never be missed
  // before `streamReqToHandleAsync` attaches its listeners.
  let earlyCloseError: Error | null = null;
  let earlyListenersAttached = false;
  const onEarlyError = (err: Error) => {
    if (!earlyCloseError) earlyCloseError = err;
  };
  const onEarlyAborted = () => {
    if (!earlyCloseError) earlyCloseError = new Error('Request aborted before CAS upload started');
  };
  const onEarlyClose = () => {
    if (!earlyCloseError && !req.complete && !req.readableEnded) {
      earlyCloseError = new Error('Request closed before CAS upload started');
    }
  };
  const detachEarlyListeners = () => {
    if (!earlyListenersAttached) return;
    earlyListenersAttached = false;
    req.removeListener('error', onEarlyError);
    req.removeListener('aborted', onEarlyAborted);
    req.removeListener('close', onEarlyClose);
  };
  req.on('error', onEarlyError);
  req.on('aborted', onEarlyAborted);
  req.on('close', onEarlyClose);
  earlyListenersAttached = true;

  const targetPath = resolveCasBlobPath(rootDir, expectedSha256, 'raw');
  const shardDir = path.dirname(targetPath);
  try {
    await fsp.mkdir(shardDir, { recursive: true });
    await assertNotSymlinkIfExistsAsync(shardDir);
    await assertNotSymlinkIfExistsAsync(targetPath);

    if (
      earlyCloseError ||
      req.destroyed ||
      req.aborted ||
      req.readableAborted ||
      req.errored ||
      (req.closed && !req.complete && !req.readableEnded)
    ) {
      throw earlyCloseError ?? req.errored ?? new Error('Request aborted before CAS upload started');
    }
  } catch (err) {
    detachEarlyListeners();
    throw err;
  }

  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  let fh: fsp.FileHandle | null = null;
  let cleaned = false;

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    if (fh) {
      const h = fh;
      fh = null;
      await h.close().catch(() => {});
    }
    await fsp.unlink(tmpPath).catch(() => {});
  };

  try {
    fh = await fsp.open(tmpPath, OPEN_WRITE_FLAGS, 0o600);
    detachEarlyListeners();
    if (earlyCloseError) {
      throw earlyCloseError;
    }
    const { bytes, sha256 } = await streamReqToHandleAsync(req, fh, maxBytes, idleTimeoutMs);
    if (process.platform !== 'win32') {
      await fh.chmod(0o600);
    }
    await fh.close();
    fh = null;

    const commit = async (now = Date.now()): Promise<{ deduplicated: boolean }> => {
      if (await verifyExistingRegularBlobAsync(targetPath, bytes, now)) {
        await cleanup();
        return { deduplicated: true };
      }

      try {
        await assertNotSymlinkIfExistsAsync(shardDir);
        await assertNotSymlinkIfExistsAsync(targetPath);
        await fsp.rename(tmpPath, targetPath);
        cleaned = true;
        return { deduplicated: false };
      } catch (err) {
        await cleanup();
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') {
          // Only treat rename EEXIST/EPERM/EACCES as deduplicated if targetPath is verified
          // via O_RDONLY|O_NOFOLLOW + fstat to exist as a regular file of the expected size.
          // Real permission/ACL/immutable errors when targetPath is absent or invalid MUST fail.
          try {
            if (await verifyExistingRegularBlobAsync(targetPath, bytes, now)) {
              return { deduplicated: true };
            }
          } catch {
            // Verification failed (e.g. ELOOP, non-regular file, size mismatch, EACCES) -> rethrow original err.
          }
        }
        throw err;
      }
    };

    return { tmpPath, targetPath, sha256, bytes, cleanup, commit };
  } catch (err) {
    detachEarlyListeners();
    await cleanup();
    throw err;
  }
}
