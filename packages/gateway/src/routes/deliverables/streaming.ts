import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { matchesIfNoneMatch } from '../../../../platform/src/index.ts';
import type { DeliverableBinaryStreamResult } from '../../deliverables/types.ts';
import { buildContentDisposition, type RouteRequest } from '../context.ts';
import {
  DELIVERABLE_CACHE_CONTROL,
  pageAssetHeaders,
  resolveDeliverableRawCsp,
  sendDeliverableNotModified,
} from './policy.ts';

type ParsedByteRange =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' };

function matchesStrongIfRange(
  ifRangeHeader: string | string[] | undefined,
  etag: string,
): boolean {
  const raw = Array.isArray(ifRangeHeader) ? ifRangeHeader[0] : ifRangeHeader;
  if (typeof raw !== 'string') return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  // RFC 9110 §13.1.5: If-Range entity-tag matching requires strong comparison (no W/ prefix).
  if (trimmed.startsWith('W/') || etag.startsWith('W/')) return false;
  return trimmed === etag;
}

export function parseDeliverableByteRange(
  rangeHeader: string | string[] | undefined,
  ifRangeHeader: string | string[] | undefined,
  totalSize: number,
  etag: string,
): ParsedByteRange {
  const raw = Array.isArray(rangeHeader) ? rangeHeader.join(', ') : rangeHeader;
  if (typeof raw !== 'string' || !raw.trim()) return { kind: 'full' };
  if (!matchesStrongIfRange(ifRangeHeader, etag)) return { kind: 'full' };

  const unitMatch = /^bytes=(.*)$/i.exec(raw.trim());
  if (!unitMatch) return { kind: 'unsatisfiable' };
  const setStr = unitMatch[1]!.trim();
  if (!setStr) return { kind: 'unsatisfiable' };

  const rawParts = setStr.split(',');
  if (rawParts.length > 16) return { kind: 'unsatisfiable' };

  const validRanges: Array<{ start: number; end: number }> = [];
  const totalBig = BigInt(totalSize);

  for (const rawPart of rawParts) {
    const part = rawPart.trim();
    if (!part) return { kind: 'unsatisfiable' };

    const suffixMatch = /^-(\d+)$/.exec(part);
    if (suffixMatch) {
      if (totalSize <= 0) continue;
      const suffixLen = BigInt(suffixMatch[1]!);
      if (suffixLen <= 0n) continue;
      const len = suffixLen >= totalBig ? totalSize : Number(suffixLen);
      validRanges.push({ start: totalSize - len, end: totalSize - 1 });
      continue;
    }

    const intMatch = /^(\d+)-(\d*)$/.exec(part);
    if (!intMatch) return { kind: 'unsatisfiable' };

    const startBig = BigInt(intMatch[1]!);
    const endStr = intMatch[2]!;
    if (endStr !== '') {
      const endBig = BigInt(endStr);
      if (startBig > endBig) return { kind: 'unsatisfiable' };
      if (totalSize <= 0 || startBig >= totalBig) continue;
      const end = endBig >= totalBig ? totalSize - 1 : Number(endBig);
      validRanges.push({ start: Number(startBig), end });
    } else {
      if (totalSize <= 0 || startBig >= totalBig) continue;
      validRanges.push({ start: Number(startBig), end: totalSize - 1 });
    }
  }

  if (validRanges.length === 0) return { kind: 'unsatisfiable' };
  if (rawParts.length > 1) {
    // RFC 9110 §14.2: decline multipart/byteranges and fall back to full 200 OK.
    return { kind: 'full' };
  }
  return { kind: 'partial', start: validRanges[0]!.start, end: validRanges[0]!.end };
}

export async function sendDeliverableStream(
  r: RouteRequest,
  streamRes: Extract<DeliverableBinaryStreamResult, { ok: true }>,
  disposition: 'inline' | 'attachment',
  capExpiresAtMs?: number,
): Promise<void> {
  const { req, res, method } = r;
  let fdClosed = false;
  const closeFd = () => {
    if (fdClosed) return;
    fdClosed = true;
    try { fs.closeSync(streamRes.fd); } catch { /* Best-effort close */ }
  };

  if (res.writableEnded || res.destroyed || res.headersSent) {
    closeFd();
    return;
  }

  const csp = resolveDeliverableRawCsp(streamRes.mime, disposition);
  const assetHeaders = capExpiresAtMs === undefined ? undefined
    : pageAssetHeaders(r, capExpiresAtMs, streamRes.mime, disposition);

  const ifNoneMatch = req.headers['if-none-match'];
  if (matchesIfNoneMatch(ifNoneMatch, streamRes.etag)) {
    closeFd();
    sendDeliverableNotModified(res, streamRes.etag, csp, false, { 'Accept-Ranges': 'bytes', ...assetHeaders });
    return;
  }

  const baseHeaders: Record<string, string | number> = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': DELIVERABLE_CACHE_CONTROL,
    ETag: streamRes.etag,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': csp,
    ...assetHeaders,
  };

  const rangeRes = parseDeliverableByteRange(
    req.headers.range,
    req.headers['if-range'],
    streamRes.size,
    streamRes.etag,
  );
  if (rangeRes.kind === 'unsatisfiable') {
    closeFd();
    res.writeHead(416, {
      ...baseHeaders,
      'Cache-Control': 'no-store',
      'Content-Type': streamRes.mime,
      'Content-Range': `bytes */${streamRes.size}`,
      'Content-Length': 0,
    });
    res.end();
    return;
  }

  const contentDisposition = buildContentDisposition(
    disposition,
    streamRes.name,
    disposition === 'inline' ? 'preview' : 'download',
  );
  const status = rangeRes.kind === 'partial' ? 206 : 200;
  const start = rangeRes.kind === 'partial' ? rangeRes.start : 0;
  const end = rangeRes.kind === 'partial' ? rangeRes.end : streamRes.size - 1;
  const sliceLength = rangeRes.kind === 'partial' ? end - start + 1 : streamRes.size;

  const headers: Record<string, string | number> = {
    ...baseHeaders,
    'Content-Type': streamRes.mime,
    'Content-Length': sliceLength,
    'Content-Disposition': contentDisposition,
    ...(rangeRes.kind === 'partial'
      ? { 'Content-Range': `bytes ${start}-${end}/${streamRes.size}` }
      : {}),
  };

  if (method === 'HEAD' || sliceLength === 0) {
    closeFd();
    res.writeHead(status, headers);
    res.end();
    return;
  }

  res.writeHead(status, headers);
  fdClosed = true;
  const fileStream = fs.createReadStream('', {
    fd: streamRes.fd,
    autoClose: true,
    start,
    end,
    highWaterMark: 64 * 1024,
  });

  const destroyStream = () => {
    if (!fileStream.destroyed) {
      fileStream.destroy();
    }
  };
  req.on('aborted', destroyStream);
  res.on('close', destroyStream);

  try {
    await pipeline(fileStream, res);
  } catch {
    destroyStream();
    if (!res.destroyed && !res.writableEnded) {
      res.destroy();
    }
  } finally {
    req.off('aborted', destroyStream);
    res.off('close', destroyStream);
  }
}

// A burst of multi-megabyte res.end() calls can occupy the loop for an
// entire socket buffer per reader. Yield between bounded, zero-copy views.
export async function* rawChunks(body: Buffer) {
  const size = 128 * 1024;
  for (let offset = 0; offset < body.length; offset += size) {
    if (offset) await setImmediate();
    yield body.subarray(offset, offset + size);
  }
}
