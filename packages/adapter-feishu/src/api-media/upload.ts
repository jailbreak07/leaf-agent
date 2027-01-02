import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { UploadSecurityError, validateSafeUploadPath } from '@leaf/platform/security-policy/upload-reader';
import { isSensitiveFilePath } from '@leaf/platform/security-policy/sensitive-paths';
import {
  FeishuApiError,
  SsrfBlockedError,
  createRequestAbortScope,
  feishuGuardedFetch,
  isFeishuInvalidTokenResponse,
  isFeishuRateLimitCode,
  raceWithAbort,
  readJsonWithAbort,
  resolvePositiveTimeoutMs,
} from '../http-timeout.ts';
import { sniffImageMagicMime, sniffMimeType } from '../message-parser/attachments.ts';
import {
  DEFAULT_MEDIA_UPLOAD_TIMEOUT_MS,
  FEISHU_MAX_FILE_UPLOAD_BYTES,
  FEISHU_MAX_IMAGE_UPLOAD_BYTES,
  type FeishuImageType,
  type FeishuRequestOptions,
  type FeishuUploadFileType,
  type ResolvedFeishuConfig,
} from '../types.ts';

import {
  FeishuMediaValidationError, inferFeishuFileType, mapUploadSecurityError, parseRetryAfterMs, type TokenProvider,
} from '../api-media.ts';

async function readValidatedUploadFileAsync(
  filePath: string,
  maxBytes: number,
  kind: 'image' | 'file',
  allowedRoots: readonly string[],
): Promise<{ buf: Buffer; baseName: string }> {
  let realPath: string;
  try {
    realPath = validateSafeUploadPath(filePath, { allowRoots: allowedRoots });
  } catch (err) {
    throw mapUploadSecurityError(err, filePath, kind, maxBytes);
  }

  const resolvedRaw = path.resolve(filePath);
  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);

  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(resolvedRaw, openFlags);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw mapUploadSecurityError(
        new UploadSecurityError('SYMLINK_BLOCKED', `SYMLINK_BLOCKED: Refusing to open symbolic link for upload: ${filePath}`),
        filePath,
        kind,
        maxBytes,
      );
    }
    if (code === 'ENXIO' || code === 'EISDIR') {
      throw mapUploadSecurityError(
        new UploadSecurityError('NOT_REGULAR_FILE', `Upload path is not a regular file: ${filePath}`),
        filePath,
        kind,
        maxBytes,
      );
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw mapUploadSecurityError(
        new UploadSecurityError('NOT_FOUND', `Upload file not found: ${filePath}`),
        filePath,
        kind,
        maxBytes,
      );
    }
    throw mapUploadSecurityError(
      new UploadSecurityError('PATH_DENIED', `Failed to open upload file safely (${code ?? 'EIO'}): ${filePath}`),
      filePath,
      kind,
      maxBytes,
    );
  }

  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new UploadSecurityError('NOT_REGULAR_FILE', `Upload path is not a regular file: ${filePath}`);
    }
    if (st.nlink > 1) {
      throw new UploadSecurityError(
        'HARDLINK_BLOCKED',
        `HARDLINK_BLOCKED: Refusing to upload hardlinked file (nlink=${st.nlink}): ${filePath}`,
      );
    }

    let postLstat: fs.Stats;
    try {
      postLstat = await fsp.lstat(resolvedRaw);
    } catch {
      throw new UploadSecurityError('PATH_DENIED', `Upload target disappeared while opening: ${filePath}`);
    }
    if (postLstat.isSymbolicLink()) {
      throw new UploadSecurityError('SYMLINK_BLOCKED', `SYMLINK_BLOCKED: Upload target swapped to symbolic link: ${filePath}`);
    }
    if (postLstat.nlink > 1 || st.nlink > 1) {
      throw new UploadSecurityError(
        'HARDLINK_BLOCKED',
        `HARDLINK_BLOCKED: Refusing to upload hardlinked file (nlink=${Math.max(postLstat.nlink, st.nlink)}): ${filePath}`,
      );
    }
    if (!postLstat.isFile() || postLstat.dev !== st.dev || postLstat.ino !== st.ino || postLstat.nlink !== 1) {
      throw new UploadSecurityError('PATH_DENIED', `Upload target inode changed while opening: ${filePath}`);
    }
    if (st.size > maxBytes) {
      throw new UploadSecurityError(
        'FILE_TOO_LARGE',
        `Upload file exceeds maxBytes (${st.size}B > ${maxBytes}B): ${filePath}`,
        { sizeBytes: st.size, maxBytes },
      );
    }

    let verifiedRealPath = realPath;
    if (process.platform === 'linux') {
      const fdReal = await fsp.readlink(`/proc/self/fd/${fh.fd}`).catch(() => null);
      if (fdReal !== null) {
        if (!fdReal || fdReal.endsWith(' (deleted)')) {
          throw new UploadSecurityError('PATH_DENIED', `Upload file was unlinked or replaced while opening: ${filePath}`);
        }
        const fdCheck = isSensitiveFilePath(fdReal, { workFileRoots: allowedRoots });
        if (fdCheck.blocked) {
          throw new UploadSecurityError('PATH_DENIED', `Sensitive file descriptor target blocked (${fdCheck.reason ?? 'policy'}): ${filePath}`);
        }
        if (fdReal !== realPath) {
          throw new UploadSecurityError('PATH_DENIED', `Opened file descriptor path diverged from resolved target: ${filePath}`);
        }
        verifiedRealPath = fdReal;
      }
    }

    if (st.size <= 0) {
      throw new FeishuMediaValidationError('FEISHU_MEDIA_EMPTY', `Feishu ${kind} is empty: ${filePath}`);
    }

    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await fh.read(buf, offset, st.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }

    const probe = Buffer.allocUnsafe(1);
    const extra = await fh.read(probe, 0, 1, offset);
    let finalBuf = offset === st.size ? buf : buf.subarray(0, offset);
    if (extra.bytesRead > 0) {
      let totalBytes = offset + 1;
      if (totalBytes > maxBytes) {
        throw new UploadSecurityError(
          'FILE_TOO_LARGE',
          `Upload file grew beyond maxBytes (${totalBytes}B > ${maxBytes}B): ${filePath}`,
          { sizeBytes: totalBytes, maxBytes },
        );
      }
      const tailChunks: Buffer[] = [finalBuf, probe.subarray(0, 1)];
      while (true) {
        const toRead = Math.min(65_536, maxBytes - totalBytes + 1);
        const chunk = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await fh.read(chunk, 0, toRead, totalBytes);
        if (bytesRead === 0) break;
        totalBytes += bytesRead;
        if (totalBytes > maxBytes) {
          throw new UploadSecurityError(
            'FILE_TOO_LARGE',
            `Upload file grew beyond maxBytes (${totalBytes}B > ${maxBytes}B): ${filePath}`,
            { sizeBytes: totalBytes, maxBytes },
          );
        }
        tailChunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
      }
      finalBuf = Buffer.concat(tailChunks, totalBytes);
    }

    if (finalBuf.byteLength <= 0) {
      throw new FeishuMediaValidationError('FEISHU_MEDIA_EMPTY', `Feishu ${kind} is empty: ${filePath}`);
    }
    return { buf: finalBuf, baseName: path.basename(verifiedRealPath) };
  } catch (err) {
    throw mapUploadSecurityError(err, filePath, kind, maxBytes);
  } finally {
    try {
      await fh.close();
    } catch {
      /* best-effort close */
    }
  }
}

function bufferToZeroCopyBlob(buf: Buffer, mime: string): Blob {
  const view = new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength);
  return new Blob([view], { type: mime });
}

async function postFeishuMultipart<T extends Record<string, unknown>>(
  config: ResolvedFeishuConfig,
  getTenantAccessToken: TokenProvider,
  endpoint: string,
  buildForm: () => FormData,
  label: string,
  opts: FeishuRequestOptions = {},
): Promise<T> {
  const timeoutMs = resolvePositiveTimeoutMs(
    opts.timeoutMs,
    config.mediaUploadTimeoutMs,
    DEFAULT_MEDIA_UPLOAD_TIMEOUT_MS,
  );
  const attempt = async (forceRefresh: boolean) => {
    const scope = createRequestAbortScope({
      label,
      timeoutMs,
      signal: opts.signal,
    });
    try {
      const token = await getTenantAccessToken(forceRefresh, { signal: scope.signal });
      await using guarded = await raceWithAbort(
        feishuGuardedFetch(config, `${config.apiBase}${endpoint}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: buildForm(),
          signal: scope.signal,
        }),
        scope.signal,
        () => scope.createError(),
      );
      const res = guarded.response;
      const { parsedOk, value } = await readJsonWithAbort(res, scope.signal, () => scope.createError());
      const data = (
        parsedOk && value && typeof value === 'object' && !Array.isArray(value) ? value : {}
      ) as { code?: number; msg?: string; data?: T };
      return { res, data };
    } catch (err) {
      if (scope.timedOut || scope.externalAborted) {
        throw scope.createError();
      }
      if (err instanceof SsrfBlockedError) {
        throw new FeishuApiError('FEISHU_SSRF_BLOCKED', err.message, { retryable: false });
      }
      throw err;
    } finally {
      scope.cleanup();
    }
  };
  let { res, data } = await attempt(false);
  if (isFeishuInvalidTokenResponse(res.status, data.code)) ({ res, data } = await attempt(true));
  if (!res.ok || data.code !== 0 || !data.data) {
    throw new FeishuApiError(
      'FEISHU_MEDIA_UPLOAD_ERROR',
      `Feishu ${label} failed (http=${res.status}, code=${data.code}): ${data.msg ?? 'error'}`,
      {
        httpStatus: res.status,
        feishuCode: data.code,
        retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
        retryable:
          res.status >= 500 ||
          res.status === 408 ||
          res.status === 429 ||
          isFeishuRateLimitCode(data.code) ||
          (res.ok && (typeof data.code !== 'number' || data.code === 0)),
      },
    );
  }
  return data.data;
}

export async function uploadFeishuImage(
  config: ResolvedFeishuConfig,
  getTenantAccessToken: TokenProvider,
  filePath: string,
  imageType: FeishuImageType = 'message',
  opts: FeishuRequestOptions = {},
): Promise<string> {
  const { buf, baseName } = await readValidatedUploadFileAsync(
    filePath,
    FEISHU_MAX_IMAGE_UPLOAD_BYTES,
    'image',
    config.uploadRoots,
  );
  const mime = sniffImageMagicMime(buf);
  if (!mime) {
    throw new FeishuMediaValidationError(
      'FEISHU_MEDIA_INVALID_IMAGE',
      `Feishu image magic bytes invalid (expected PNG/JPEG/GIF/WEBP): ${filePath}`,
    );
  }
  const imageBlob = bufferToZeroCopyBlob(buf, mime);
  const data = await postFeishuMultipart<{ image_key?: string }>(config, getTenantAccessToken, '/im/v1/images', () => {
    const form = new FormData();
    form.append('image_type', imageType);
    form.append('image', imageBlob, baseName);
    return form;
  }, 'uploadImage', opts);
  if (!data.image_key) throw new Error('Feishu uploadImage missing image_key');
  return data.image_key;
}

export async function uploadFeishuFile(
  config: ResolvedFeishuConfig,
  getTenantAccessToken: TokenProvider,
  filePath: string,
  fileType?: FeishuUploadFileType,
  fileName?: string,
  opts: FeishuRequestOptions = {},
): Promise<string> {
  const { buf, baseName } = await readValidatedUploadFileAsync(
    filePath,
    FEISHU_MAX_FILE_UPLOAD_BYTES,
    'file',
    config.uploadRoots,
  );
  const resolvedName = fileName?.trim() || baseName;
  const resolvedType = fileType ?? inferFeishuFileType(resolvedName);
  const mime = sniffMimeType(buf, null, 'file', resolvedName);
  const fileBlob = bufferToZeroCopyBlob(buf, mime);
  const data = await postFeishuMultipart<{ file_key?: string }>(config, getTenantAccessToken, '/im/v1/files', () => {
    const form = new FormData();
    form.append('file_type', resolvedType);
    form.append('file_name', resolvedName);
    form.append('file', fileBlob, resolvedName);
    return form;
  }, 'uploadFile', opts);
  if (!data.file_key) throw new Error('Feishu uploadFile missing file_key');
  return data.file_key;
}
