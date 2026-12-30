import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ImAttachment } from '../../gateway/src/index.ts';
import {
  MAX_MODEL_IMAGE_BASE64_BYTES,
  normalizeUploadImage,
  renderScreenImage,
} from '../../platform/src/screen-image.ts';
import { UploadSecurityError, validateSafeUploadPath } from '@leaf/platform/security-policy/upload-reader';
import { isSensitiveFilePath } from '@leaf/platform/security-policy/sensitive-paths';
import { isPortableAttachmentName } from '../../platform/src/upload-paths.ts';
import {
  FeishuApiError,
  createRequestAbortScope,
  isFeishuInvalidTokenResponse,
  isFeishuRateLimitCode,
  raceWithAbort,
  readJsonWithAbort,
  resolvePositiveTimeoutMs,
} from './http-timeout.ts';
import { clipUtf8ByBytes } from './markdown.ts';
import { extensionForMime, sanitizeFileToken, sniffImageMagicMime, sniffMimeType } from './message-parser/attachments.ts';
import {
  DEFAULT_MEDIA_UPLOAD_TIMEOUT_MS,
  DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS,
  FEISHU_MAX_FILE_DOWNLOAD_BYTES,
  FEISHU_MAX_FILE_UPLOAD_BYTES,
  FEISHU_MAX_IMAGE_DOWNLOAD_BYTES,
  FEISHU_MAX_IMAGE_UPLOAD_BYTES,
  type FeishuImageType,
  type FeishuRequestOptions,
  type FeishuUploadFileType,
  type ResolvedFeishuConfig,
} from './types.ts';

export { FeishuApiError };

export class FeishuMediaValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'FeishuMediaValidationError';
    this.code = code;
  }
}

const FILE_EXT_TO_FEISHU_TYPE: Readonly<Record<string, FeishuUploadFileType>> = {
  '.opus': 'opus', '.mp4': 'mp4', '.pdf': 'pdf',
  '.doc': 'doc', '.docx': 'doc', '.xls': 'xls', '.xlsx': 'xls', '.ppt': 'ppt', '.pptx': 'ppt',
};

export function inferFeishuFileType(fileName: string): FeishuUploadFileType {
  const ext = path.extname(fileName).toLowerCase();
  return FILE_EXT_TO_FEISHU_TYPE[ext] ?? 'stream';
}

export function mapUploadSecurityError(
  err: unknown,
  filePath: string,
  kind: 'image' | 'file',
  maxBytes?: number,
): FeishuMediaValidationError {
  if (err instanceof FeishuMediaValidationError) return err;
  if (err instanceof UploadSecurityError) {
    switch (err.code) {
      case 'NOT_FOUND':
        return new FeishuMediaValidationError('FEISHU_MEDIA_NOT_FOUND', `Feishu ${kind} not found: ${filePath}`);
      case 'NOT_REGULAR_FILE':
        return new FeishuMediaValidationError('FEISHU_MEDIA_INVALID', `Feishu ${kind} is not a file: ${filePath}`);
      case 'FILE_TOO_LARGE': {
        const limit = err.maxBytes ?? maxBytes ?? 0;
        const mb = Math.round(limit / (1024 * 1024));
        return new FeishuMediaValidationError(
          'FEISHU_MEDIA_TOO_LARGE',
          `Feishu ${kind} exceeds ${mb}MB (${err.sizeBytes ?? 0}B): ${filePath}`,
        );
      }
      case 'HARDLINK_BLOCKED':
        return new FeishuMediaValidationError('FEISHU_MEDIA_HARDLINK_BLOCKED', err.message);
      case 'SYMLINK_BLOCKED':
      case 'PATH_DENIED':
      default:
        return new FeishuMediaValidationError('FEISHU_MEDIA_PATH_DENIED', err.message);
    }
  }
  return new FeishuMediaValidationError(
    'FEISHU_MEDIA_PATH_DENIED',
    err instanceof Error ? err.message : String(err),
  );
}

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

export function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  if (!trimmed) return undefined;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const dateMs = Date.parse(trimmed);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
}

export type TokenProvider = (forceRefresh?: boolean, opts?: FeishuRequestOptions) => Promise<string>;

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
      const res = await raceWithAbort(
        config.fetchImpl(`${config.apiBase}${endpoint}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: buildForm(),
          signal: scope.signal,
        }),
        scope.signal,
        () => scope.createError(),
      );
      const { parsedOk, value } = await readJsonWithAbort(res, scope.signal, () => scope.createError());
      const data = (
        parsedOk && value && typeof value === 'object' && !Array.isArray(value) ? value : {}
      ) as { code?: number; msg?: string; data?: T };
      return { res, data };
    } catch (err) {
      if (scope.timedOut || scope.externalAborted) {
        throw scope.createError();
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

const MAGIC_SNIFF_BYTES = 64;
const JSON_ERROR_SNIFF_MAX_BYTES = 64 * 1024;
const ATTACHMENT_TMP_FILE_MODE = 0o600;
const ATTACHMENT_FINAL_FILE_MODE = 0o644;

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

function ensureSafeAttachmentsDir(dir: string): string {
  let preDir: fs.Stats | null = null;
  try {
    preDir = fs.lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    fs.mkdirSync(dir, { recursive: true });
  }
  const dirStat = preDir ?? fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing to write attachment into symlink or non-directory: ${dir}`);
  }
  return fs.realpathSync(dir);
}

function assertTargetRegularOrMissing(targetPath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to overwrite symlink or non-regular file: ${targetPath}`);
  }
}

export function isStrictlyWithinDir(candidatePath: string, realDir: string): boolean {
  const rel = path.relative(realDir, candidatePath);
  if (!rel || rel === '.') return false;
  return !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

function resolveAttachmentDiskName(
  messageId: string,
  fileKey: string,
  mimeType: string,
  magicBuf: Buffer,
  fileName?: string,
): { displayName: string; diskName: string } {
  const safeMsgId = sanitizeFileToken(messageId);
  const safeKey = sanitizeFileToken(fileKey);
  const sniffedExt = extensionForMime(mimeType, magicBuf);
  const rawFileBase = fileName ? sanitizeFileToken(path.win32.basename(fileName)) : '';
  const rawExt = rawFileBase ? path.extname(rawFileBase).toLowerCase() : '';
  const rawFileExt = rawExt === '.' ? '' : rawExt;
  const stripTrailingDots = (s: string) => s.replace(/\.+$/, '');
  const hasMatchingExt = (base: string, ext: string): boolean => {
    const cur = path.extname(base).toLowerCase();
    return cur === ext || (cur === '.jpeg' && ext === '.jpg');
  };
  let displayName: string;
  if (rawFileBase) {
    if ((!rawFileExt || rawFileExt === '.bin') && sniffedExt !== '.bin') {
      const baseStem = rawFileExt === '.bin' ? rawFileBase.slice(0, -4) : rawFileBase;
      const stem = stripTrailingDots(baseStem) || stripTrailingDots(safeKey) || 'file';
      displayName = hasMatchingExt(stem, sniffedExt) ? stem : `${stem}${sniffedExt}`;
    } else {
      displayName = rawExt === '.' ? (stripTrailingDots(rawFileBase) || safeKey) : rawFileBase;
    }
  } else {
    const cleanKey = stripTrailingDots(safeKey) || 'file';
    if (cleanKey.toLowerCase().endsWith('.bin') && sniffedExt !== '.bin') {
      const stem = stripTrailingDots(cleanKey.slice(0, -4)) || 'file';
      displayName = hasMatchingExt(stem, sniffedExt) ? stem : `${stem}${sniffedExt}`;
    } else {
      displayName = hasMatchingExt(cleanKey, sniffedExt) ? cleanKey : `${cleanKey}${sniffedExt}`;
    }
  }
  return { displayName, diskName: `${safeMsgId}_${displayName}` };
}

function buildDisambiguatedAttachmentDiskName(
  safeMsgId: string,
  fileKey: string,
  sha256: string,
  displayName: string,
): string {
  const keyDigest = crypto
    .createHash('sha256')
    .update(`${fileKey}:${sha256}`)
    .digest('hex')
    .slice(0, 10);
  const ext = path.extname(displayName);
  const rawStem = ext ? displayName.slice(0, -ext.length) : displayName;
  const prefix = `${safeMsgId}_${keyDigest}_`;
  const maxCharsForStem = Math.max(8, 190 - prefix.length - ext.length);
  const maxBytesForStem = Math.max(16, 235 - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(ext, 'utf8'));
  let stem = rawStem.slice(0, maxCharsForStem);
  stem = clipUtf8ByBytes(stem, maxBytesForStem).text.replace(/\.+$/, '') || 'file';
  const candidate = `${prefix}${stem}${ext}`;
  return isPortableAttachmentName(candidate) ? candidate : `${prefix}file${ext}`;
}

async function computeRegularFileSha256IfSameSize(
  targetPath: string,
  expectedSizeBytes: number,
): Promise<string | null> {
  let st: fs.Stats;
  try {
    st = await fsp.lstat(targetPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size !== expectedSizeBytes) {
    return null;
  }
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(
      targetPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    const fst = await fh.stat();
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino || fst.size !== expectedSizeBytes) {
      return null;
    }
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, expectedSizeBytes)));
    let pos = 0;
    while (pos < expectedSizeBytes) {
      const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, expectedSizeBytes - pos), pos);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return pos === expectedSizeBytes ? hash.digest('hex') : null;
  } catch {
    return null;
  } finally {
    try {
      await fh?.close();
    } catch {
      /* ignore */
    }
  }
}

interface DirSweepState {
  inflight: Promise<void> | null;
  lastSweepAtMs: number;
  trackedBytes: number;
}

const ATTACHMENTS_SWEEP_THROTTLE_MS = 10_000;
const attachmentsSweepStateByDir = new Map<string, DirSweepState>();

export async function sweepAttachmentsDirQuota(
  realDir: string,
  config: Pick<
    ResolvedFeishuConfig,
    'maxAttachmentsDirBytes' | 'attachmentsRetentionMs' | 'attachmentsActiveGraceMs' | 'now'
  >,
  protectedDiskName?: string,
  addedBytes = 0,
  force = false,
): Promise<void> {
  const maxBytes = config.maxAttachmentsDirBytes;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return;

  let state = attachmentsSweepStateByDir.get(realDir);
  if (!state) {
    state = { inflight: null, lastSweepAtMs: 0, trackedBytes: 0 };
    attachmentsSweepStateByDir.set(realDir, state);
    if (attachmentsSweepStateByDir.size > 64) {
      const oldestKey = attachmentsSweepStateByDir.keys().next().value;
      if (oldestKey && oldestKey !== realDir) attachmentsSweepStateByDir.delete(oldestKey);
    }
  }

  const now = config.now();
  const projectedBytes = state.trackedBytes + Math.max(0, addedBytes);
  if (
    !force &&
    state.lastSweepAtMs > 0 &&
    now - state.lastSweepAtMs < ATTACHMENTS_SWEEP_THROTTLE_MS &&
    projectedBytes <= maxBytes
  ) {
    state.trackedBytes = projectedBytes;
    return;
  }

  if (state.inflight) {
    await state.inflight;
    if (!force && state.trackedBytes <= maxBytes) return;
  }

  const run = (async () => {
    try {
      const entries = await fsp.readdir(realDir, { withFileTypes: true });
      const candidates: Array<{ name: string; fullPath: string; size: number; mtimeMs: number }> = [];
      let totalBytes = 0;
      const curNow = config.now();
      const retentionMs = config.attachmentsRetentionMs;
      const activeGraceMs = Math.max(0, config.attachmentsActiveGraceMs);

      for (const entry of entries) {
        if (!entry.name || entry.name.startsWith('.')) continue;
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const fullPath = path.resolve(realDir, entry.name);
        if (!isStrictlyWithinDir(fullPath, realDir)) continue;
        let st: fs.Stats;
        try {
          st = await fsp.lstat(fullPath);
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) continue;
        const ageMs = curNow - st.mtimeMs;
        if (
          entry.name !== protectedDiskName &&
          retentionMs > 0 &&
          ageMs > retentionMs &&
          ageMs >= activeGraceMs
        ) {
          try {
            await fsp.unlink(fullPath);
            continue;
          } catch {
            /* keep counting if unlink failed */
          }
        }
        totalBytes += st.size;
        if (entry.name !== protectedDiskName && ageMs >= activeGraceMs) {
          candidates.push({ name: entry.name, fullPath, size: st.size, mtimeMs: st.mtimeMs });
        }
      }

      if (totalBytes > maxBytes && candidates.length > 0) {
        candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
        for (const item of candidates) {
          if (totalBytes <= maxBytes) break;
          try {
            await fsp.unlink(item.fullPath);
            totalBytes = Math.max(0, totalBytes - item.size);
          } catch {
            /* ignore concurrent unlink */
          }
        }
      }

      state!.trackedBytes = totalBytes;
      state!.lastSweepAtMs = curNow;
    } catch {
      /* best-effort quota maintenance must never fail inbound delivery */
    } finally {
      state!.inflight = null;
    }
  })();

  state.inflight = run;
  await run;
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
      const res = await raceWithAbort(
        config.fetchImpl(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          signal: scope.signal,
        }),
        scope.signal,
        () => scope.createError(),
      );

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

      let magicSlice = magicBuf.subarray(0, magicLen);
      let mimeType = sniffMimeType(magicSlice, contentType, type, fileName);
      let sha256 = hasher.digest('hex');
      let effectiveType: 'image' | 'file' = type;
      const safeMsgId = sanitizeFileToken(messageId);

      if (process.platform !== 'win32') {
        await fh.chmod(ATTACHMENT_FINAL_FILE_MODE);
      }
      await fh.close();
      fh = null;

      // Pre-compress HEIC/HEIF camera photos and oversize raw images (>5MB base64)
      // at Feishu ingress so downstream model APIs never reject raw camera payloads.
      // Fall back safely to the original file if decoding is unsupported or fails.
      const isHeifImage = mimeType === 'image/heic' || mimeType === 'image/heif';
      const isOversizeImage =
        type === 'image' && 4 * Math.ceil(sizeBytes / 3) > MAX_MODEL_IMAGE_BASE64_BYTES;
      if (isHeifImage || isOversizeImage) {
        try {
          const rawBytes = await fsp.readFile(tmpPath);
          const rendered =
            !isHeifImage && (mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp')
              ? (await renderScreenImage(rawBytes, mimeType, 'screen-v2', sha256).catch(() => null)) ??
                (await normalizeUploadImage(rawBytes).catch(() => null))
              : await normalizeUploadImage(rawBytes).catch(() => null);
          if (rendered?.data) {
            const outBytes = Buffer.from(rendered.data, 'base64');
            if (outBytes.length > 0 && (isHeifImage || outBytes.length < rawBytes.length)) {
              const outTmpPath = path.join(realDir, `.feishu-norm-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`);
              const outFh = await fsp.open(outTmpPath, openFlags, ATTACHMENT_TMP_FILE_MODE);
              try {
                await outFh.writeFile(outBytes);
                if (process.platform !== 'win32') {
                  await outFh.chmod(ATTACHMENT_FINAL_FILE_MODE);
                }
              } finally {
                await outFh.close();
              }
              await fsp.rename(outTmpPath, tmpPath);
              sizeBytes = outBytes.length;
              sha256 = crypto.createHash('sha256').update(outBytes).digest('hex');
              magicSlice = outBytes.subarray(0, Math.min(MAGIC_SNIFF_BYTES, outBytes.length));
              mimeType = rendered.mimeType;
              effectiveType = 'image';
            }
          }
        } catch {
          // Safe fallback: preserve original downloaded file intact.
        }
      }

      const { displayName, diskName: primaryDiskName } = resolveAttachmentDiskName(
        messageId,
        fileKey,
        mimeType,
        magicSlice,
        fileName,
      );
      if (!primaryDiskName || /[/\\\0]/.test(primaryDiskName) || path.basename(primaryDiskName) !== primaryDiskName) {
        throw new Error(`Invalid attachment filename: ${primaryDiskName}`);
      }
      let finalDiskName = primaryDiskName;
      let targetRealPath = path.resolve(realDir, finalDiskName);
      if (!isStrictlyWithinDir(targetRealPath, realDir)) {
        throw new Error(`Attachment target escapes attachments directory: ${finalDiskName}`);
      }

      assertTargetRegularOrMissing(targetRealPath);
      try {
        await fsp.link(tmpPath, targetRealPath);
        await fsp.unlink(tmpPath);
        tmpCreated = false;
      } catch (linkErr) {
        const linkCode = (linkErr as NodeJS.ErrnoException)?.code;
        if (linkCode === 'EEXIST') {
          const existingSha = await computeRegularFileSha256IfSameSize(targetRealPath, sizeBytes);
          if (existingSha === sha256) {
            await fsp.unlink(tmpPath);
            tmpCreated = false;
          } else {
            finalDiskName = buildDisambiguatedAttachmentDiskName(safeMsgId, fileKey, sha256, displayName);
            targetRealPath = path.resolve(realDir, finalDiskName);
            if (!isStrictlyWithinDir(targetRealPath, realDir)) {
              throw new Error(`Disambiguated attachment target escapes attachments directory: ${finalDiskName}`);
            }
            assertTargetRegularOrMissing(targetRealPath);
            try {
              await fsp.link(tmpPath, targetRealPath);
              await fsp.unlink(tmpPath);
              tmpCreated = false;
            } catch (secondErr) {
              if ((secondErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
                const secondSha = await computeRegularFileSha256IfSameSize(targetRealPath, sizeBytes);
                if (secondSha === sha256) {
                  await fsp.unlink(tmpPath);
                  tmpCreated = false;
                } else {
                  await fsp.rename(tmpPath, targetRealPath);
                  tmpCreated = false;
                }
              } else {
                await fsp.rename(tmpPath, targetRealPath);
                tmpCreated = false;
              }
            }
          }
        } else {
          // Filesystem without hardlink support: fall back to atomic rename.
          await fsp.rename(tmpPath, targetRealPath);
          tmpCreated = false;
        }
      }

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
