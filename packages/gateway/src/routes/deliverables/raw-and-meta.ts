import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {
  matchesIfNoneMatch,
  negotiateEncoding,
  recordResponseStage,
  selectEncodedBufferAsync,
  varyByEncoding,
} from '../../../../platform/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import { readDeliverableFileView } from '../../deliverables.ts';
import {
  inferAssetMime,
  isActiveDeliverableMime,
  isBinaryDownloadFilename,
  resolveSafeWorkFilePath,
  verifyNoSymlinkPathUnderRoot,
} from '../../deliverables/paths.ts';
import {
  isStreamingDeliverableMime,
  openDeliverableRawStream,
  readDeliverableRawResponse,
} from '../../deliverables/readers.ts';
import { buildContentDisposition, checkAuth, safeDecodeURIComponent, type RouteRequest } from '../context.ts';
import { isCompressibleMime, sendNegotiatedJson } from '../response-cache.ts';
import {
  DELIVERABLE_CACHE_CONTROL,
  resolveDeliverableRawCsp,
  sendDeliverableNotModified,
  type DeliverableWorkFileOpts,
} from './policy.ts';
import { rawChunks, sendDeliverableStream } from './streaming.ts';

export async function handleDeliverableRaw(
  r: RouteRequest,
  decodedPath: string,
  workFileOpts: DeliverableWorkFileOpts,
): Promise<boolean> {
  const { req, res, method, url } = r;
  const ifNoneMatch = req.headers['if-none-match'];
  const downloadParam = url.searchParams.get('download')?.trim().toLowerCase();
  const forceDownload = downloadParam === '1' || downloadParam === 'true';
  const isRawDownloadFile = isBinaryDownloadFilename(decodedPath);
  if (isRawDownloadFile || isStreamingDeliverableMime(inferAssetMime(decodedPath))) {
    const streamRes = openDeliverableRawStream(decodedPath, workFileOpts);
    if (!streamRes.ok) { sendError(res, streamRes.status, streamRes.code, streamRes.error); return true; }
    const baseStreamMime = streamRes.mime.split(';')[0]?.trim().toLowerCase() ?? '';
    // Only advertise real siblings on the authenticated video metadata request.
    // Range requests and page assets need no additional filesystem lookups.
    if (method === 'HEAD' && baseStreamMime.startsWith('video/') && /\.(mp4|mov|webm)$/i.test(decodedPath)) {
      const sidecars = ['poster.webp', 'vtt'].filter((ext) => {
        try {
          const sibling = resolveSafeWorkFilePath(decodedPath.replace(/\.[^.]+$/, '.' + ext), workFileOpts);
          if (!sibling.ok) return false;
          const stat = fs.lstatSync(sibling.candidatePath ?? sibling.realPath);
          return stat.isFile() && stat.nlink === 1;
        } catch { return false; }
      });
      if (sidecars.length) {
        res.setHeader('X-Leaf-Video-Sidecars', sidecars.join(','));
        res.setHeader('Access-Control-Expose-Headers', 'X-Leaf-Video-Sidecars');
      }
    }
    const disposition =
      forceDownload ||
      isRawDownloadFile ||
      isActiveDeliverableMime(streamRes.mime, streamRes.name) ||
      baseStreamMime === 'application/octet-stream'
        ? 'attachment'
        : 'inline';
    await sendDeliverableStream(r, streamRes, disposition);
    return true;
  }
  const rawReadOpts = { ...workFileOpts, offlineHtmlExport: forceDownload };
  const accept = req.headers['accept-encoding'];
  const negotiated = negotiateEncoding(accept);
  const rawRes = await readDeliverableRawResponse(decodedPath, rawReadOpts, (meta) =>
    matchesIfNoneMatch(ifNoneMatch, meta.etag) ||
    (method === 'HEAD' && (!isCompressibleMime(meta.mime) || meta.lengths[negotiated] !== undefined)),
  );
  if (res.destroyed) return true;
  if (!rawRes.ok) {
    if (rawRes.status === 413 && !isActiveDeliverableMime(inferAssetMime(decodedPath), decodedPath)) {
      const streamRes = openDeliverableRawStream(decodedPath, workFileOpts);
      if (!streamRes.ok) { sendError(res, streamRes.status, streamRes.code, streamRes.error); return true; }
      const baseStreamMime = streamRes.mime.split(';')[0]?.trim().toLowerCase() ?? '';
      const disposition =
        forceDownload ||
        isRawDownloadFile ||
        isActiveDeliverableMime(streamRes.mime, streamRes.name) ||
        baseStreamMime === 'application/octet-stream'
          ? 'attachment'
          : 'inline';
      await sendDeliverableStream(r, streamRes, disposition);
      return true;
    }
    sendError(res, rawRes.status, rawRes.code, rawRes.error);
    return true;
  }
  const { meta, payload } = rawRes;
  const baseMime = meta.mime.split(';')[0]?.trim().toLowerCase() ?? '';
  const mustAttach =
    forceDownload ||
    isActiveDeliverableMime(meta.mime, rawRes.name) ||
    baseMime === 'application/octet-stream';
  const responseMime =
    !mustAttach && (baseMime === 'text/csv' || baseMime === 'text/tab-separated-values' || baseMime === 'text/markdown')
      ? meta.mime.replace(/^[^;]+/, 'text/plain')
      : meta.mime;
  const rawCsp = resolveDeliverableRawCsp(responseMime, mustAttach ? 'attachment' : 'inline');
  const compressible = isCompressibleMime(responseMime);
  if (matchesIfNoneMatch(ifNoneMatch, meta.etag)) {
    sendDeliverableNotModified(res, meta.etag, rawCsp, compressible);
    return true;
  }
  const rawHeaders: Record<string, string | number> = {
    'Content-Type': responseMime,
    'Cache-Control': DELIVERABLE_CACHE_CONTROL,
    ETag: meta.etag,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': rawCsp,
  };
  if (mustAttach) {
    rawHeaders['Content-Disposition'] = buildContentDisposition('attachment', rawRes.name, 'download');
  } else if (baseMime.startsWith('text/') || baseMime === 'application/json' || baseMime === 'application/pdf') {
    rawHeaders['Content-Disposition'] = buildContentDisposition('inline', rawRes.name, 'preview');
  }
  let body: Buffer | undefined;
  if (payload) {
    const selected = await selectEncodedBufferAsync(payload, accept, {
      compressible,
      onCompressed: (ms) => recordResponseStage(res, 'compressMs', ms),
    });
    if (res.destroyed) return true;
    body = selected.body;
    if (negotiated !== 'identity') {
      meta.lengths[negotiated] = selected.encoding === 'identity' ? null : body.byteLength;
    }
  }
  const encoded = compressible && negotiated !== 'identity' ? meta.lengths[negotiated] : null;
  res.writeHead(200, {
    ...rawHeaders,
    'Content-Length': encoded ?? meta.lengths.identity,
    ...(compressible ? { Vary: varyByEncoding(res) } : {}),
    ...(encoded != null ? { 'Content-Encoding': negotiated } : {}),
  });
  if (method === 'HEAD') res.end();
  else if (body && body.length > 256 * 1024) {
    await pipeline(rawChunks(body), res).catch(() => res.destroy());
  } else res.end(body);
  return true;
}

export async function handleDeliverableMeta(
  r: RouteRequest,
  match: RegExpExecArray,
  getWorkFileOpts: () => DeliverableWorkFileOpts,
): Promise<boolean> {
  const { ctx, req, res, url } = r;
  if (!checkAuth(ctx, req, res, 'read')) return true;
  const workFileOpts = getWorkFileOpts();
  const decodedPath = safeDecodeURIComponent(match[1]);
  const version = Number.parseInt(safeDecodeURIComponent(match[2]), 10) || 1;
  if (url.searchParams.get('status') === '1') {
    const resolved = resolveSafeWorkFilePath(decodedPath, workFileOpts);
    if (!resolved.ok) { sendError(res, resolved.status, resolved.code, resolved.error); return true; }
    const targetPath = resolved.candidatePath ?? resolved.realPath;
    const linkCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, workFileOpts);
    if (!linkCheck.ok) {
      if (linkCheck.reason === 'symlink') {
        sendError(res, 403, 'forbidden', `SYMLINK_BLOCKED: Refusing symbolic link: ${decodedPath}`);
      } else if (linkCheck.reason === 'denied') {
        sendError(res, 403, 'forbidden', 'Permission denied');
      } else {
        sendError(res, 404, 'not_found', `no file ${decodedPath}`);
      }
      return true;
    }
    const stat = linkCheck.leafStat;
    if (stat.isFile() && stat.nlink > 1n) { sendError(res, 403, 'forbidden', `HARDLINK_BLOCKED: Refusing hardlinked deliverable: ${decodedPath}`); return true; }
    const delivMeta = ctx.store.getDeliverableOrigin(decodedPath, {
      aliases: ctx.config.workPathAliases,
      workFileRoots: workFileOpts.roots,
    });
    const versions = Math.max(version, delivMeta.versions ?? version);
    const mtimeMs = Number(stat.mtimeNs / 1_000_000_000n) * 1000 + Number(stat.mtimeNs % 1_000_000_000n) / 1e6;
    sendJson(res, 200, {
      v: version,
      versions,
      latest: { message: delivMeta.message ?? `deliverable:${resolved.name}`, n: 0 },
      currentPath: decodedPath,
      mtime: Math.floor(mtimeMs),
    });
    return true;
  }
  const delivMeta = ctx.store.getDeliverableOrigin(decodedPath, {
    aliases: ctx.config.workPathAliases,
    workFileRoots: workFileOpts.roots,
  });
  const viewRes = readDeliverableFileView(decodedPath, version, {
    ...workFileOpts,
    capSecret: ctx.config.sessionSecret,
    ...(delivMeta.message ? { message: delivMeta.message } : {}),
    ...(delivMeta.from ? { from: delivMeta.from } : {}),
    ...(delivMeta.at !== undefined ? { at: delivMeta.at } : {}),
    ...(delivMeta.versions !== undefined ? { versions: delivMeta.versions } : {}),
    ...(delivMeta.origin ? { origin: delivMeta.origin } : {}),
  });
  if (!viewRes.ok) { sendError(res, viewRes.status, viewRes.code, viewRes.error); return true; }
  await sendNegotiatedJson(req, res, 200, viewRes.view);
  return true;
}
