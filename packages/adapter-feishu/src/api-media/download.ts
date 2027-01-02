import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ImAttachment } from '../../../gateway/src/index.ts';
import {
  FeishuApiError,
  SsrfBlockedError,
  createRequestAbortScope,
  feishuGuardedFetch,
  isFeishuInvalidTokenResponse,
  isFeishuRateLimitCode,
  raceWithAbort,
  resolvePositiveTimeoutMs,
} from '../http-timeout.ts';
import { sniffMimeType } from '../message-parser/attachments.ts';
import {
  DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS,
  FEISHU_MAX_FILE_DOWNLOAD_BYTES,
  FEISHU_MAX_IMAGE_DOWNLOAD_BYTES,
  type ResolvedFeishuConfig,
} from '../types.ts';
import { parseRetryAfterMs, type TokenProvider } from '../api-media.ts';
import {
  ATTACHMENT_FINAL_FILE_MODE, ATTACHMENT_TMP_FILE_MODE, MAGIC_SNIFF_BYTES,
  ensureSafeAttachmentsDir, publishAttachment, sweepAttachmentsDirQuota,
} from './storage.ts';

const JSON_ERROR_SNIFF_MAX_BYTES = 64 * 1024;

function cancelResponseBody(res: Response): void {
  try {
    void res.body?.cancel().catch(() => {});
  } catch {
    /* ignore body cancel errors */
  }
}

function cleanupStreamReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  streamDone: boolean,
): void {
  if (!streamDone) {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      /* ignore */
    }
  }
  try {
    reader.releaseLock();
  } catch {
    /* ignore */
  }
}

async function readBoundedErrorBody(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
  timeoutError: Error,
): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let streamDone = false;
  try {
    while (true) {
      const { done, value } = await raceWithAbort(reader.read(), signal, timeoutError, () => {
        void reader.cancel(timeoutError).catch(() => {});
      });
      if (done) {
        streamDone = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(Buffer.from(slice));
      total += slice.byteLength;
      if (total >= maxBytes) break;
    }
  } finally {
    cleanupStreamReader(reader, streamDone);
  }
  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
}

function parseFeishuJsonError(buf: Buffer): { code?: number; msg?: string } | null {
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as { code?: unknown; msg?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return {
      ...(typeof parsed.code === 'number' ? { code: parsed.code } : {}),
      ...(typeof parsed.msg === 'string' ? { msg: parsed.msg } : {}),
    };
  } catch {
    return null;
  }
}

const DOWNLOAD_BACKOFF_MS = [100, 200];
const MAX_DOWNLOAD_RETRY_AFTER_MS = 1_000;
const BACKGROUND_DOWNLOAD_BACKOFF_MS = [500, 1_500, 4_000];
const MAX_BACKGROUND_DOWNLOAD_RETRY_AFTER_MS = 10_000;

type DownloadAttemptResult =
  | { status: 'ok'; attachment: ImAttachment }
  | { status: 'retry_token' }
  | { status: 'transient'; detail: string; retryAfterMs?: number }
  | { status: 'error'; detail: string };

export async function downloadFeishuMessageResource(params: {
  config: ResolvedFeishuConfig;
  getTenantAccessToken: TokenProvider;
  getAttachmentsDir: () => string;
  messageId: string;
  fileKey: string;
  type: 'image' | 'file';
  fileName?: string;
  onError?: (detail: string, retryable: boolean) => void;
  signal?: AbortSignal;
  backgroundRetry?: boolean;
}): Promise<ImAttachment | null> {
  const {
    config,
    getTenantAccessToken,
    getAttachmentsDir,
    messageId,
    fileKey,
    type,
    fileName,
    onError,
    signal,
    backgroundRetry = false,
  } = params;
  if (!config.appId || !config.appSecret) {
    return null;
  }

  const timeoutMs = resolvePositiveTimeoutMs(
    undefined,
    config.resourceDownloadTimeoutMs,
    DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS,
  );
  const maxBytes = resolvePositiveTimeoutMs(
    undefined,
    type === 'image' ? config.maxInboundImageBytes : config.maxInboundFileBytes,
    type === 'image' ? FEISHU_MAX_IMAGE_DOWNLOAD_BYTES : FEISHU_MAX_FILE_DOWNLOAD_BYTES,
    1,
  );

  // Keep the original deadline across transfers, backoff and token refresh. A stalled
  // attempt leaves time to retry, while a progressing stream can use the full budget.
  const deadline = performance.now() + timeoutMs;
  const budget = createRequestAbortScope({ label: 'resource download', timeoutMs, signal });
  const stallMs = Math.max(10, Math.floor(timeoutMs * 2 / 3));
  let tokenMode: 'cached' | 'refresh' | 'refreshed' = 'cached';
  const attemptDownload = async (): Promise<DownloadAttemptResult> => {
    const scope = createRequestAbortScope({
      label: 'resource download',
      timeoutMs: stallMs,
      signal: budget.signal,
    });
    const timeoutError = new Error(`Feishu resource download timed out after ${timeoutMs}ms`);

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let streamDone = false;
    let fh: fsp.FileHandle | null = null;
    let tmpPath = '';
    let tmpCreated = false;
    // A broken response stream can recover. Local validation and filesystem errors cannot
    // be fixed by re-fetching the same resource.
    let readingNetwork = true;

    try {
      const token = await raceWithAbort(
        getTenantAccessToken(tokenMode === 'refresh', { signal: scope.signal }),
        scope.signal,
        () => scope.createError(),
      );
      if (tokenMode === 'refresh') tokenMode = 'refreshed';
      scope.refreshTimeout();
      const url = `${config.apiBase}/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${encodeURIComponent(type)}`;
      await using guarded = await raceWithAbort(
        feishuGuardedFetch(
          config,
          url,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            signal: scope.signal,
          },
          { maxRedirects: 5 },
        ),
        scope.signal,
        () => scope.createError(),
      );
      const res = guarded.response;

      scope.refreshTimeout();
      const transient = (detail: string): DownloadAttemptResult => ({
        status: 'transient',
        detail,
        retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
      });
      if (res.status >= 500 || res.status === 408 || res.status === 429) {
        cancelResponseBody(res);
        return transient(`Feishu resource download HTTP ${res.status}`);
      }
      if (res.status === 401 && tokenMode !== 'refreshed') {
        cancelResponseBody(res);
        return { status: 'retry_token' };
      }

      const contentType = res.headers.get('content-type');
      const isJsonContentType = Boolean(contentType && contentType.toLowerCase().includes('application/json'));

      if (!res.ok) {
        // The optional error body cannot make a permanent HTTP rejection transient.
        readingNetwork = false;
        if (isJsonContentType) {
          const errBuf = await readBoundedErrorBody(res, JSON_ERROR_SNIFF_MAX_BYTES, scope.signal, timeoutError);
          const parsed = parseFeishuJsonError(errBuf);
          if (isFeishuRateLimitCode(parsed?.code)) return transient(parsed?.msg ?? 'Feishu rate limited');
          if (isFeishuInvalidTokenResponse(res.status, parsed?.code) && tokenMode !== 'refreshed') {
            return { status: 'retry_token' };
          }
          return {
            status: 'error',
            detail: parsed?.msg ?? `Feishu resource download error (code=${parsed?.code ?? res.status})`,
          };
        }
        cancelResponseBody(res);
        return { status: 'error', detail: `Feishu resource download HTTP ${res.status}` };
      }

      const rawContentLength = res.headers.get('content-length');
      if (rawContentLength !== null) {
        const trimmed = rawContentLength.trim();
        if (/^\d+$/.test(trimmed)) {
          const declaredBytes = Number(trimmed);
          if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
            cancelResponseBody(res);
            return {
              status: 'error',
              detail: `Feishu ${type} resource exceeds maximum size of ${maxBytes} bytes (Content-Length=${declaredBytes})`,
            };
          }
        }
      }

      readingNetwork = false;
      const dir = getAttachmentsDir();
      const realDir = ensureSafeAttachmentsDir(dir);
      tmpPath = path.join(realDir, `.feishu-dl-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`);
      const openFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0);
      fh = await fsp.open(tmpPath, openFlags, ATTACHMENT_TMP_FILE_MODE);
      tmpCreated = true;

      const hasher = crypto.createHash('sha256');
      const magicBuf = Buffer.alloc(MAGIC_SNIFF_BYTES);
      let magicLen = 0;
      let sizeBytes = 0;
      // An explicit attachment is user data, even if it looks like a Feishu error envelope.
      const isAttachment = /^\s*attachment\s*(?:;|$)/i.test(res.headers.get('content-disposition') ?? '');
      let jsonSniffChunks: Buffer[] | null = isJsonContentType && !isAttachment ? [] : null;

      if (res.body) {
        reader = res.body.getReader();
        while (true) {
          readingNetwork = true;
          const { done, value } = await raceWithAbort(reader.read(), scope.signal, timeoutError, () => {
            void reader?.cancel(timeoutError).catch(() => {});
          });
          readingNetwork = false;
          if (done) {
            streamDone = true;
            break;
          }
          if (!value || value.byteLength === 0) continue;
          scope.refreshTimeout();
          sizeBytes += value.byteLength;
          if (sizeBytes > maxBytes) {
            return {
              status: 'error',
              detail: `Feishu ${type} resource exceeds maximum size of ${maxBytes} bytes`,
            };
          }
          hasher.update(value);
          if (magicLen < MAGIC_SNIFF_BYTES) {
            const copyLen = Math.min(MAGIC_SNIFF_BYTES - magicLen, value.byteLength);
            magicBuf.set(value.subarray(0, copyLen), magicLen);
            magicLen += copyLen;
          }
          if (jsonSniffChunks !== null) {
            if (sizeBytes <= JSON_ERROR_SNIFF_MAX_BYTES) {
              jsonSniffChunks.push(Buffer.from(value));
            } else {
              jsonSniffChunks = null;
            }
          }
          let offset = 0;
          while (offset < value.byteLength) {
            const { bytesWritten } = await fh.write(value, offset, value.byteLength - offset);
            if (bytesWritten <= 0) {
              throw new Error('Short write to attachment temporary file');
            }
            offset += bytesWritten;
          }
        }
      } else {
        streamDone = true;
      }

      // Feishu may return HTTP 200 with JSON error payload on expired/invalid token or permission error.
      if (jsonSniffChunks !== null) {
        const parsed = parseFeishuJsonError(Buffer.concat(jsonSniffChunks, sizeBytes));
        if (isFeishuRateLimitCode(parsed?.code)) return transient(parsed?.msg ?? 'Feishu rate limited');
        if (isFeishuInvalidTokenResponse(res.status, parsed?.code) && tokenMode !== 'refreshed') {
          return { status: 'retry_token' };
        }
        if (parsed?.code !== undefined && parsed.code !== 0) {
          return {
            status: 'error',
            detail: parsed.msg ?? `Feishu resource download error (code=${parsed.code})`,
          };
        }
      }

      const magicBytes = magicBuf.subarray(0, magicLen);
      const originalMime = sniffMimeType(magicBytes, contentType, type, fileName);
      const originalHash = hasher.digest('hex');

      if (process.platform !== 'win32') {
        await fh.chmod(ATTACHMENT_FINAL_FILE_MODE);
      }
      await fh.close();
      fh = null;

      const { displayName, finalDiskName, effectiveType, mimeType, sha256, sizeBytes: storedBytes } =
        await publishAttachment({
          tmpPath, realDir, openFlags, messageId, fileKey, fileName, type,
          magicSlice: magicBytes, mimeType: originalMime, sha256: originalHash, sizeBytes,
        });
      tmpCreated = false;
      sizeBytes = storedBytes;
      await sweepAttachmentsDirQuota(realDir, config, finalDiskName, sizeBytes);

      const localPath = path.join(realDir, finalDiskName);
      return {
        status: 'ok',
        attachment: {
          kind: effectiveType,
          type: effectiveType,
          name: displayName,
          mime: mimeType,
          mimeType,
          localPath,
          ...(effectiveType === 'file' ? { url: `/api/attachments/${encodeURIComponent(finalDiskName)}?download=${sha256}` } : {}),
          fileKey,
          sizeBytes,
          sha256,
        },
      };
    } catch (err) {
      const failure = scope.signal.aborted ? scope.createError() : err;
      const detail = failure instanceof Error ? failure.message : String(failure);
      if (failure instanceof SsrfBlockedError) {
        return { status: 'error', detail };
      }
      if (readingNetwork && (!(failure instanceof FeishuApiError) || failure.retryable)) {
        return {
          status: 'transient',
          detail,
          retryAfterMs: failure instanceof FeishuApiError ? failure.retryAfterMs : undefined,
        };
      }
      return { status: 'error', detail };
    } finally {
      scope.cleanup();
      if (reader) cleanupStreamReader(reader, streamDone);
      if (fh) {
        try {
          await fh.close();
        } catch {
          /* ignore */
        }
      }
      if (tmpCreated && tmpPath) {
        try {
          await fsp.unlink(tmpPath);
        } catch {
          /* ignore */
        }
      }
    }
  };

  try {
    let retries = 0;
    while (!budget.signal.aborted) {
      const result = await attemptDownload();
      if (result.status === 'ok') return result.attachment;
      if (result.status === 'error') {
        onError?.(result.detail, false);
        return null;
      }
      if (result.status === 'retry_token') {
        tokenMode = 'refresh';
        continue;
      }
      const backoffTable = backgroundRetry ? BACKGROUND_DOWNLOAD_BACKOFF_MS : DOWNLOAD_BACKOFF_MS;
      const maxRetryAfterCap = backgroundRetry
        ? MAX_BACKGROUND_DOWNLOAD_RETRY_AFTER_MS
        : MAX_DOWNLOAD_RETRY_AFTER_MS;
      const backoff = backoffTable[retries++];
      const baseCap = backgroundRetry ? Math.floor(timeoutMs / 3) : Math.floor(timeoutMs / 10);
      const baseMs = Math.min(backoff ?? 0, baseCap);
      const waitMs = Math.max(baseMs, Math.min(maxRetryAfterCap, result.retryAfterMs ?? 0));
      if (backoff === undefined || performance.now() + waitMs >= deadline) {
        onError?.(result.detail, true);
        return null;
      }
      try {
        await delay(waitMs, undefined, { signal: budget.signal });
      } catch (err) {
        if (!budget.signal.aborted) throw err;
      }
    }
    const err = budget.createError();
    onError?.(err.message, err.retryable);
    return null;
  } finally {
    budget.cleanup();
  }
}
