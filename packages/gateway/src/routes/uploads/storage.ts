// Quota-enforced upload persistence, metadata lookup, strong ETag, and HTTP Range streaming.

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import type http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { matchesIfNoneMatch, SCREEN_IMAGE_SUFFIX } from '../../../../platform/src/index.ts';
import { parseNonNegativeIntEnv, parsePositiveIntEnv, sendError } from '../../auth.ts';
import { buildContentDisposition, type RouteRequest } from '../context.ts';
import { parseDeliverableByteRange } from '../deliverables.ts';
import {
  lstatIfPresent,
  openUpload,
  readBoundedRegularFileNoFollow,
  streamUpload,
  uploadError,
  writeUploadPart,
  type OpenUpload,
  type ReadFailure,
} from '../upload-io.ts';
import { DEFAULT_ACTIVE_GRACE_MS, withUploadQuota } from '../upload-quota.ts';
import { DEFAULT_UPLOAD_QUOTA_BYTES } from './admission.ts';
import {
  MAX_UPLOAD_META_BYTES,
  MIME_TO_EXT,
  SAFE_DISK_EXTS,
  SAFE_INLINE_MIMES,
  UPLOAD_MEDIA_INLINE_CSP,
  UPLOAD_PDF_INLINE_CSP,
  normalizeMime,
  type StoredUploadMeta,
} from './mime-and-extensions.ts';

export type StoredUpload = OpenUpload & { meta: StoredUploadMeta };

export async function writeStoredUpload(
  { ctx, res }: RouteRequest, baseDir: string, meta: StoredUploadMeta & { ext: string }, data: Buffer[], writeOnce = false,
  screen?: Buffer,
): Promise<boolean> {
  const quotaBytes = parsePositiveIntEnv(ctx.env, 'LEAF_UPLOAD_QUOTA_BYTES', DEFAULT_UPLOAD_QUOTA_BYTES);
  const activeGraceMs = parseNonNegativeIntEnv(ctx.env, 'LEAF_UPLOAD_ACTIVE_GRACE_MS', DEFAULT_ACTIVE_GRACE_MS);
  const file = meta.id + meta.ext;
  const sidecar = meta.id + '.meta.json';
  const json = JSON.stringify(meta);
  const cost = async (name: string, size: number) => {
    if (!writeOnce) return size;
    const stat = await lstatIfPresent(path.join(baseDir, name));
    if (stat && !stat.isFile()) throw uploadError(403, 'FORBIDDEN', 'Invalid upload target');
    return stat?.nlink === 1 ? 0 : size;
  };
  const usedBytes = await withUploadQuota(ctx.config.uploadsDir, quotaBytes, meta.id, SAFE_DISK_EXTS,
    async () => {
      for (const dir of [ctx.config.uploadsDir, baseDir]) {
        const stat = await lstatIfPresent(dir);
        if (stat && !stat.isDirectory()) throw uploadError(403, 'FORBIDDEN', 'Refusing redirected upload directory');
      }
      return await cost(file, meta.size) + await cost(sidecar, Buffer.byteLength(json));
    },
    async (spareBytes) => {
      if (!await writeUploadPart(baseDir, file, data, writeOnce)) {
        const now = new Date();
        await fsp.lutimes(path.join(baseDir, file), now, now);
      }
      await writeUploadPart(baseDir, sidecar, json, writeOnce);
      if (screen && screen.length <= spareBytes) {
        try {
          if (await writeUploadPart(baseDir, meta.id + SCREEN_IMAGE_SUFFIX, screen, writeOnce)) return screen.length;
        } catch { /* Optional local rendition. Runner can still render from the original. */ }
      }
      return 0;
    },
    { activeGraceMs });
  if (usedBytes === null) return true;
  sendError(res, 507, 'UPLOAD_QUOTA_EXCEEDED',
    '附件存储空间不足，请缩小文件或稍后重试。空间不足时会自动按最久未使用顺序清理非活跃旧附件。',
    { usedBytes, quotaBytes });
  return false;
}

export async function readStoredUpload(
  baseDir: string,
  id: string,
  maxBytes: number,
  notFound: { code: string; message: string },
): Promise<StoredUpload | ReadFailure> {
  const root = await lstatIfPresent(path.dirname(baseDir));
  if (root && !root.isDirectory()) return { ok: false, status: 403, code: 'FORBIDDEN', message: 'Invalid upload directory' };
  const metaRes = await readBoundedRegularFileNoFollow(baseDir, `${id}.meta.json`, MAX_UPLOAD_META_BYTES, {
    notFoundCode: notFound.code,
    notFoundMessage: notFound.message,
    label: 'Upload metadata',
  });
  if (!metaRes.ok) return metaRes;

  let parsed: unknown;
  try { parsed = JSON.parse(metaRes.data.toString('utf8')); } catch {
    return { ok: false, status: 404, code: notFound.code, message: notFound.message };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 404, code: notFound.code, message: notFound.message };
  }
  const rawMeta = parsed as StoredUploadMeta;
  const exts = new Set<string>();
  if (typeof rawMeta.ext === 'string') {
    const mExt = rawMeta.ext.toLowerCase();
    if (SAFE_DISK_EXTS.has(mExt) || mExt === '.bin') exts.add(mExt);
  }
  const mimeKey = normalizeMime(rawMeta.mime, '');
  if (Object.hasOwn(MIME_TO_EXT, mimeKey)) exts.add(MIME_TO_EXT[mimeKey]!);
  if (typeof rawMeta.name === 'string') {
    const byName = path.extname(rawMeta.name).toLowerCase();
    const normName = byName === '.jpeg' ? '.jpg' : byName;
    if (SAFE_DISK_EXTS.has(normName)) exts.add(normName);
  }
  exts.add('.bin');
  for (const ext of exts) {
    const fileRes = await openUpload(baseDir, `${id}${ext}`, maxBytes, {
      notFoundCode: notFound.code,
      notFoundMessage: notFound.message,
      label: 'Upload',
    });
    if (fileRes.ok) {
      const now = new Date();
      await fileRes.handle.utimes(now, now).catch(() => {}); // read-only storage
      return { ...fileRes, meta: rawMeta };
    }
    if (fileRes.status === 403 || fileRes.status === 413) return fileRes;
  }
  return { ok: false, status: 404, code: notFound.code, message: notFound.message };
}

async function* sliceUploadChunks(stored: StoredUpload, res: http.ServerResponse, start: number, end: number) {
  const chunkSize = 64 * 1024;
  for (let pos = start; pos <= end; pos += chunkSize) {
    if (res.destroyed) return;
    const len = Math.min(chunkSize, end - pos + 1);
    const buf = Buffer.allocUnsafe(len);
    for (let off = 0; off < len;) {
      const { bytesRead } = await stored.handle.read(buf, off, len - off, pos + off);
      if (!bytesRead) throw new Error('Upload truncated during read');
      off += bytesRead;
    }
    yield buf;
  }
}

function formatStoredUploadStrongEtag(stored: StoredUpload): string {
  const digest = crypto
    .createHash('sha256')
    .update(`upload:${stored.stat.dev}:${stored.stat.ino}:${stored.size}:${stored.meta.id}:${stored.meta.createdAt}`)
    .digest('hex')
    .slice(0, 32);
  return `"stat-${stored.size.toString(16)}-${digest}"`;
}

export async function sendStoredUpload(
  res: http.ServerResponse,
  stored: StoredUpload,
  opts: {
    req?: http.IncomingMessage;
    method?: string;
    defaultMime: string;
    cacheControl: string;
    fallbackName: string;
    alwaysDisposition: boolean;
    forceDownload?: boolean;
  },
): Promise<void> {
  try {
    if (res.destroyed) return;
    const normalizedMime = normalizeMime(stored.meta.mime, '');
    const canInline = SAFE_INLINE_MIMES.has(normalizedMime) && !opts.forceDownload;
    const isMedia = canInline && (normalizedMime.startsWith('video/') || normalizedMime.startsWith('audio/'));
    const isPdf = canInline && normalizedMime === 'application/pdf';
    const csp = isMedia ? UPLOAD_MEDIA_INLINE_CSP : isPdf ? UPLOAD_PDF_INLINE_CSP : 'sandbox';
    const cacheControl = isMedia || isPdf ? 'private, no-cache' : opts.cacheControl;
    const method = (opts.method ?? 'GET').toUpperCase();
    const contentType = canInline && normalizedMime.startsWith('text/')
      ? `${normalizedMime}; charset=utf-8`
      : normalizedMime || opts.defaultMime;
    const etag = formatStoredUploadStrongEtag(stored);
    const supportsRange = isMedia || isPdf || Boolean(opts.req?.headers.range);

    if (supportsRange && opts.req && matchesIfNoneMatch(opts.req.headers['if-none-match'], etag)) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': cacheControl,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      });
      res.end();
      return;
    }

    const rangeRes = supportsRange
      ? parseDeliverableByteRange(opts.req?.headers.range, opts.req?.headers['if-range'], stored.size, etag)
      : ({ kind: 'full' } as const);
    if (rangeRes.kind === 'unsatisfiable') {
      res.writeHead(416, {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        ETag: etag,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
        'Content-Range': `bytes */${stored.size}`,
        'Content-Length': 0,
      });
      res.end();
      return;
    }

    const isPartial = rangeRes.kind === 'partial';
    const start = isPartial ? rangeRes.start : 0;
    const end = isPartial ? rangeRes.end : stored.size - 1;
    const sliceLength = isPartial ? end - start + 1 : stored.size;
    const headers: Record<string, string | number> = {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': csp,
      'Content-Length': sliceLength,
      ...(supportsRange ? { 'Accept-Ranges': 'bytes', ETag: etag } : {}),
      ...(isPartial ? { 'Content-Range': `bytes ${start}-${end}/${stored.size}` } : {}),
    };
    if (opts.alwaysDisposition || !canInline) {
      const disposition = canInline ? 'inline' : 'attachment';
      headers['Content-Disposition'] = buildContentDisposition(disposition, stored.meta.name, opts.fallbackName);
    }
    res.writeHead(isPartial ? 206 : 200, headers);
    if (method === 'HEAD' || sliceLength === 0) {
      res.end();
      return;
    }
    try {
      if (isPartial) {
        await pipeline(sliceUploadChunks(stored, res, start, end), res);
      } else {
        await streamUpload(stored, res);
      }
    } catch {
      if (!res.destroyed && !res.writableEnded) res.destroy();
    }
  } finally {
    await stored.handle.close();
  }
}
