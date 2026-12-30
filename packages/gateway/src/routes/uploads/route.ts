// HTTP routes for file uploads (/api/files), image uploads (/api/images), and attachments (/api/attachments).

import crypto from 'node:crypto';
import path from 'node:path';
import {
  MAX_MODEL_IMAGE_BASE64_BYTES,
  MAX_UPLOADED_IMAGE_BYTES,
  SCREEN_IMAGE_SUFFIX,
  isPortableAttachmentName,
  matchesIfNoneMatch,
  needsUploadNormalization,
  normalizeUploadImage,
  parseAttachmentDownloadUrl,
  sniffImageMagicMime,
} from '../../../../platform/src/index.ts';
import { parsePositiveIntEnv, sendError, sendJson } from '../../auth.ts';
import { formatDeliverableStatWeakEtag } from '../../deliverables/readers.ts';
import {
  buildContentDisposition,
  checkAuth,
  safeDecodeURIComponent,
  sanitizeContentDispositionFilename,
  type RouteRequest,
} from '../context.ts';
import { lstatIfPresent, openUpload, readImageHeader, streamUpload, verifyUploadHash } from '../upload-io.ts';
import {
  DEFAULT_UPLOAD_STREAM_IDLE_TIMEOUT_MS,
  acquireUploadAdmission,
  admitUploadCreate,
  readUpload,
} from './admission.ts';
import { scheduleAttachmentsCleanupIfDue } from './attachment-reclaim.ts';
import {
  EXTREME_ASPECT_RATIO,
  TALL_MAX_LONG_EDGE,
  TALL_MAX_PIXELS,
  acquireUploadScreenSlot,
  encodeExtremeAspectWebp,
  imageBuffer,
  inspectUploadImageDimensions,
  isValidMultiFrameGif,
  releaseUploadScreenSlot,
  uploadScreen,
} from './image-processing.ts';
import {
  GENERIC_BINARY_MIMES,
  MAGIC_REQUIRED_MIMES,
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_ATTACHMENT_IMAGE_BYTES,
  MIME_TO_EXT,
  SAFE_FILE_ID_RE,
  SAFE_IMAGE_BLOB_RE,
  normalizeMime,
  resolveUploadExtension,
  sniffAttachmentImageMime,
  sniffUploadMagicMime,
} from './mime-and-extensions.ts';
import { readStoredUpload, sendStoredUpload, writeStoredUpload } from './storage.ts';

export async function handleUploads(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;
  const filesDir = path.join(ctx.config.uploadsDir, 'files');
  const imagesDir = path.join(ctx.config.uploadsDir, 'images');

  if (method === 'POST' && pathname === '/api/files') {
    if (!admitUploadCreate(r)) return true;
    scheduleAttachmentsCleanupIfDue(ctx.config.attachmentsDir, ctx.env);
    const lease = acquireUploadAdmission(r, ctx.config.maxUploadBytes);
    if (!lease) return true;
    try {
      const idleTimeoutMs = parsePositiveIntEnv(
        ctx.env,
        'LEAF_UPLOAD_STREAM_IDLE_TIMEOUT_MS',
        DEFAULT_UPLOAD_STREAM_IDLE_TIMEOUT_MS,
      );
      const body = await readUpload(req, res, ctx.config.maxUploadBytes, false, idleTimeoutMs, lease);
      if (!body) return true;
      const { header } = body;
      const id = crypto.randomUUID();
      const rawNameHeader = typeof req.headers['x-file-name'] === 'string'
        ? safeDecodeURIComponent(req.headers['x-file-name'])
        : url.searchParams.get('name');
      const name = sanitizeContentDispositionFilename(rawNameHeader, 'upload');
      const rawFileType = typeof req.headers['x-file-type'] === 'string' ? req.headers['x-file-type'] : undefined;
      const rawContentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
      const rawMime = normalizeMime(rawFileType, normalizeMime(rawContentType, 'application/octet-stream'));
      const magicMime = sniffUploadMagicMime(header);
      const lowerName = name.toLowerCase();
      const refinedMagicMime =
        magicMime === 'video/mp4' && (rawMime === 'audio/mp4' || rawMime === 'audio/x-m4a' || lowerName.endsWith('.m4a'))
          ? 'audio/mp4'
          : magicMime === 'video/mp4' && rawMime === 'video/quicktime' && lowerName.endsWith('.mov')
            ? 'video/quicktime'
            : magicMime;
      const mime = refinedMagicMime && Object.hasOwn(MIME_TO_EXT, refinedMagicMime)
        ? refinedMagicMime
        : GENERIC_BINARY_MIMES.has(rawMime) || MAGIC_REQUIRED_MIMES.has(rawMime)
          ? 'application/octet-stream'
          : rawMime;
      const ext = resolveUploadExtension(mime, name, header);
      const meta = { id, name, mime, ext, size: body.size, createdAt: Date.now() };
      if (!await writeStoredUpload(r, filesDir, meta, body.chunks)) return true;
      sendJson(res, 200, { ok: true, id, url: `/api/files/${id}`, name, mime, size: body.size });
      return true;
    } finally {
      lease.release();
    }
  }

  const fileIdMatch = /^\/api\/files\/([^/]+)$/.exec(pathname);
  if (fileIdMatch && (method === 'GET' || method === 'HEAD')) {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const id = safeDecodeURIComponent(fileIdMatch[1]);
    if (!SAFE_FILE_ID_RE.test(id)) { sendError(res, 400, 'BAD_REQUEST', 'Invalid file id'); return true; }
    const stored = await readStoredUpload(filesDir, id, ctx.config.maxUploadBytes, {
      code: 'FILE_NOT_FOUND',
      message: 'Uploaded file not found',
    });
    if (!stored.ok) { sendError(res, stored.status, stored.code, stored.message); return true; }
    const dl = url.searchParams.get('download')?.trim().toLowerCase();
    await sendStoredUpload(res, stored, {
      req,
      method,
      defaultMime: 'application/octet-stream',
      cacheControl: 'no-store',
      fallbackName: 'download',
      alwaysDisposition: true,
      forceDownload: dl === '1' || dl === 'true',
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/images') {
    if (!admitUploadCreate(r)) return true;
    scheduleAttachmentsCleanupIfDue(ctx.config.attachmentsDir, ctx.env);
    const maxImageBytes = ctx.config.maxImageUploadBytes;
    const lease = acquireUploadAdmission(r, maxImageBytes);
    if (!lease) return true;
    try {
      const idleTimeoutMs = parsePositiveIntEnv(
        ctx.env,
        'LEAF_UPLOAD_STREAM_IDLE_TIMEOUT_MS',
        DEFAULT_UPLOAD_STREAM_IDLE_TIMEOUT_MS,
      );
      const body = await readUpload(req, res, maxImageBytes, true, idleTimeoutMs, lease);
      if (!body) return true;
      let mime = sniffImageMagicMime(body.header);
      let blob = body.blob!;
      let { chunks, size } = body;
      let screen: Buffer | undefined;
      const data = await imageBuffer(chunks, size);
      const maxPreservedBytes = Math.min(MAX_UPLOADED_IMAGE_BYTES, ctx.config.maxUploadBytes, maxImageBytes);
      const isAnimatedGif = mime === 'image/gif' && size <= maxPreservedBytes && isValidMultiFrameGif(data);
      const inspected = isAnimatedGif ? null : inspectUploadImageDimensions(data, mime);
      const isExtremeAspect = Boolean(
        inspected &&
        inspected.width > 0 &&
        inspected.height > 0 &&
        Math.max(inspected.width, inspected.height) / Math.min(inspected.width, inspected.height) > EXTREME_ASPECT_RATIO,
      );
      let hasScreen = false;
      if (isAnimatedGif) {
        // Preserve multi-frame animated GIFs within size limits without flattening animation.
      } else if (isExtremeAspect && inspected) {
        const shortEdge = Math.min(inspected.width, inspected.height);
        const longEdge = Math.max(inspected.width, inspected.height);
        const tallNativeOk =
          (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp') &&
          !inspected.rotated &&
          size <= maxPreservedBytes &&
          4 * Math.ceil(size / 3) <= MAX_MODEL_IMAGE_BASE64_BYTES &&
          shortEdge <= 1568 &&
          longEdge <= TALL_MAX_LONG_EDGE &&
          inspected.width * inspected.height <= TALL_MAX_PIXELS;
        if (tallNativeOk && mime) {
          const existing = await lstatIfPresent(path.join(imagesDir, blob + SCREEN_IMAGE_SUFFIX));
          hasScreen = Boolean(existing?.isFile() && existing.nlink === 1 && existing.size > 0);
          if (!hasScreen && size >= 96 * 1024 && await acquireUploadScreenSlot()) {
            try {
              const encoded = await encodeExtremeAspectWebp(data, inspected.format);
              if (encoded && encoded.length < data.length * 0.9) screen = encoded;
            } finally {
              releaseUploadScreenSlot();
            }
          }
        } else {
          const encoded = await encodeExtremeAspectWebp(data, inspected.format);
          if (!encoded) {
            sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', '无法识别该图片内容，请换一张图片重试');
            return true;
          }
          if (encoded.length > maxImageBytes) {
            sendError(res, 413, 'PAYLOAD_TOO_LARGE', '文件超出服务端上限，请重试', { maxBytes: maxImageBytes });
            return true;
          }
          mime = 'image/webp';
          blob = crypto.createHash('sha256').update(encoded).digest('hex');
          chunks = [encoded];
          size = encoded.length;
        }
      } else {
        if (mime && size <= MAX_UPLOADED_IMAGE_BYTES) {
          const existing = await lstatIfPresent(path.join(imagesDir, blob + SCREEN_IMAGE_SUFFIX));
          hasScreen = Boolean(existing?.isFile() && existing.nlink === 1 && existing.size > 0);
          if (!hasScreen) screen = await uploadScreen(data, mime, blob);
        }
        // Preserve original native bytes where possible. Oversized originals,
        // alternate formats and large images skipped by the screen codec need
        // a model-safe primary blob, including when the screen cache is full.
        if (!mime || (!screen && !hasScreen && needsUploadNormalization(data, mime))) {
          const normalized = await normalizeUploadImage(data);
          if (!normalized) {
            sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', '无法识别该图片内容，请换一张图片重试');
            return true;
          }
          const bytes = Buffer.from(normalized.data, 'base64');
          if (bytes.length > maxImageBytes) {
            sendError(res, 413, 'PAYLOAD_TOO_LARGE', '文件超出服务端上限，请重试', { maxBytes: maxImageBytes });
            return true;
          }
          mime = 'image/webp';
          blob = crypto.createHash('sha256').update(bytes).digest('hex');
          chunks = [bytes];
          size = bytes.length;
        }
      }
      if (!mime) {
        sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', '无法识别该图片内容，请换一张图片重试');
        return true;
      }
      const ext = MIME_TO_EXT[mime]!;
      const meta = { id: blob, name: `${blob}${ext}`, mime, ext, size, createdAt: Date.now() };
      if (!await writeStoredUpload(r, imagesDir, meta, chunks, true, screen)) return true;
      sendJson(res, 200, { ok: true, blob, url: `/api/images/${blob}`, mime, size });
      return true;
    } finally {
      lease.release();
    }
  }

  const imageBlobMatch = /^\/api\/images\/([^/]+)$/.exec(pathname);
  if (imageBlobMatch && method === 'GET') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const blob = safeDecodeURIComponent(imageBlobMatch[1]).toLowerCase();
    if (!SAFE_IMAGE_BLOB_RE.test(blob)) { sendError(res, 400, 'BAD_REQUEST', 'Invalid image blob id'); return true; }
    const stored = await readStoredUpload(imagesDir, blob, ctx.config.maxUploadBytes, {
      code: 'IMAGE_NOT_FOUND',
      message: 'Image blob not found',
    });
    if (!stored.ok) { sendError(res, stored.status, stored.code, stored.message); return true; }
    const dl = url.searchParams.get('download')?.trim().toLowerCase();
    await sendStoredUpload(res, stored, {
      defaultMime: 'image/png',
      cacheControl: 'private, max-age=86400, immutable',
      fallbackName: 'image',
      alwaysDisposition: false,
      forceDownload: dl === '1' || dl === 'true',
    });
    return true;
  }

  const attachmentMatch = /^\/api\/attachments\/([^/]+)$/.exec(pathname);
  if (attachmentMatch && (method === 'GET' || method === 'HEAD')) {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    scheduleAttachmentsCleanupIfDue(ctx.config.attachmentsDir, ctx.env);
    const fileName = safeDecodeURIComponent(attachmentMatch[1]!);
    if (!isPortableAttachmentName(fileName)) {
      sendError(res, 400, 'BAD_REQUEST', 'Invalid attachment file name');
      return true;
    }
    const download = parseAttachmentDownloadUrl(pathname + url.search);
    if (url.searchParams.has('download') && !download) {
      sendError(res, 400, 'BAD_REQUEST', 'Invalid attachment download');
      return true;
    }
    const maxBytes = download ? MAX_ATTACHMENT_FILE_BYTES : MAX_ATTACHMENT_IMAGE_BYTES;
    const file = await openUpload(ctx.config.attachmentsDir, fileName, maxBytes, {
      notFoundCode: 'ATTACHMENT_NOT_FOUND', notFoundMessage: 'Attachment not found', label: 'Attachment', denySensitivePaths: !!download,
    });
    if (!file.ok) {
      sendError(res, file.status, file.code, file.message);
      return true;
    }
    try {
      if (res.destroyed) return true;
      // Verify the same bounded, no-follow handle that will be streamed. A
      // stale link must not download a different file with a reused name.
      if (download && !await verifyUploadHash(file, res, download.sha256, method === 'HEAD')) {
        if (!res.destroyed) sendError(res, 404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');
        return true;
      }
      const mime = download ? 'application/octet-stream' : sniffAttachmentImageMime(await readImageHeader(file));
      if (!mime) {
        sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported attachment media type');
        return true;
      }
      const headers = {
        ETag: formatDeliverableStatWeakEtag(file.stat),
        'Cache-Control': 'private, max-age=31536000, immutable',
        'Content-Security-Policy': "default-src 'none'",
        'X-Content-Type-Options': 'nosniff',
        ...(download ? { 'Content-Disposition': buildContentDisposition('attachment', fileName) } : {}),
      };
      if (matchesIfNoneMatch(req.headers['if-none-match'], headers.ETag)) {
        res.writeHead(304, headers);
        res.end();
      } else {
        res.writeHead(200, { ...headers, 'Content-Type': mime, 'Content-Length': file.size });
        if (method === 'HEAD') res.end();
        else await streamUpload(file, res);
      }
    } finally {
      await file.handle.close();
    }
    return true;
  }

  return false;
}
