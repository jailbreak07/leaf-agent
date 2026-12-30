import path from 'node:path';
import { matchesIfNoneMatch, varyByEncoding } from '../../../../platform/src/index.ts';
import { sendError } from '../../auth.ts';
import {
  probeDeliverableHtmlPageEtag,
  probeDeliverablePageAssetEtag,
  readDeliverableHtmlPage,
  readDeliverablePageAsset,
  type DeliverableCapOptions,
} from '../../deliverables.ts';
import {
  inferAssetMime,
  inferFileFormat,
  isActiveDeliverableMime,
  isBinaryDownloadFilename,
  resolveSafeWorkFilePath,
} from '../../deliverables/paths.ts';
import { isStreamingDeliverableMime, openDeliverablePageAssetStream } from '../../deliverables/readers.ts';
import { isDeliverableHtmlNavigation, sendDeliverableSignInGate } from '../../deliverables/signin-gate.ts';
import { buildContentDisposition, safeDecodeURIComponent, type RouteRequest } from '../context.ts';
import { bridgedPage, deliverableView } from '../deliverable-view.ts';
import { resolvePageReplyOrigin, resolveVerifiedDeliverableCap, standaloneDraftScope } from '../deliverables-page.ts';
import { isCompressibleMime, sendNegotiatedBuffer } from '../response-cache.ts';
import {
  buildDeliverableModeAuthTag,
  buildDeliverablePageCsp,
  buildFrameDeliverableEtag,
  buildStandaloneDeliverableEtag,
  DELIVERABLE_CACHE_CONTROL,
  hasForeignHttpOrigin,
  isBlockedCrossSiteSiblingProbe,
  isMediaOrVttMime,
  isPageAssetAttachment,
  isPdfMime,
  pageAssetHeaders,
  resolveDeliverableRawCsp,
  resolveStandaloneDeliverableTitle,
  sendDeliverableNotModified,
  type DeliverableWorkFileOpts,
} from './policy.ts';
import {
  looksLikeDeliverableCapToken,
  resolveRelativeSiblingDeliverable,
  sendRelativeDeliverableRedirect,
} from './siblings.ts';
import { sendDeliverableStream } from './streaming.ts';

export async function handleDeliverablePageAsset(
  r: RouteRequest,
  match: RegExpExecArray,
  getWorkFileOpts: () => DeliverableWorkFileOpts,
): Promise<boolean> {
  const { ctx, req, res, method, url } = r;
  const decodedPath = safeDecodeURIComponent(match[1]);
  const rawVer = safeDecodeURIComponent(match[2]);
  const version = /^\d+$/.test(rawVer) ? Number.parseInt(rawVer, 10) : 0;
  const providedCap = safeDecodeURIComponent(match[3]);
  const nowMs = ctx.now ? ctx.now() : Date.now();
  const authVerdict = ctx.auth.admit(req, 'read', ctx.env);
  const callerScope = authVerdict.ok ? ctx.auth.resolveRequestDeliverableCapScope(req, ctx.env) : null;
  const cap =
    inferFileFormat(decodedPath).format === 'html' &&
    resolveVerifiedDeliverableCap(ctx.config.sessionSecret, decodedPath, version, providedCap, {
      nowMs,
      shard: ctx.config.deliverableShard,
      requireAuth: ctx.config.requireAuth,
      isScopeActive: (scope, atMs) => ctx.auth.isDeliverableCapScopeActive(scope, atMs),
      callerScope,
    });
  if (!cap) {
    if (!authVerdict.ok) {
      if (authVerdict.status === 401 && authVerdict.code === 'signin' && isDeliverableHtmlNavigation(req, url)) {
        sendDeliverableSignInGate(res, method);
        return true;
      }
      if (authVerdict.status === 429 && authVerdict.retryAfterSec !== undefined) {
        res.setHeader('Retry-After', String(authVerdict.retryAfterSec));
        sendError(res, authVerdict.status, authVerdict.code, authVerdict.error, {
          retryAfterSec: authVerdict.retryAfterSec,
        });
      } else {
        sendError(res, authVerdict.status, authVerdict.code, authVerdict.error);
      }
      return true;
    }
    if (
      version >= 1 &&
      !isBlockedCrossSiteSiblingProbe(req) &&
      providedCap !== 'reply' &&
      providedCap !== 'state' &&
      !looksLikeDeliverableCapToken(providedCap)
    ) {
      const sibling = resolveRelativeSiblingDeliverable(
        decodedPath,
        1,
        `${match[3]}/${match[4]}`,
        getWorkFileOpts(),
      );
      if (sibling) {
        sendRelativeDeliverableRedirect(res, sibling, url.search);
        return true;
      }
    }
    sendError(res, 403, 'FORBIDDEN', 'Invalid deliverable capability');
    return true;
  }
  if (hasForeignHttpOrigin(req)) {
    sendError(res, 403, 'FORBIDDEN', 'Cross-origin capability request denied');
    return true;
  }
  const workFileOpts = getWorkFileOpts();
  const relAsset = safeDecodeURIComponent(match[4]);
  const assetDownloadParam = url.searchParams.get('download')?.trim().toLowerCase();
  const forceAssetDownload = assetDownloadParam === '1' || assetDownloadParam === 'true';
  const isAssetDownloadFile = isBinaryDownloadFilename(relAsset);
  if (isAssetDownloadFile || isStreamingDeliverableMime(inferAssetMime(relAsset))) {
    const streamRes = openDeliverablePageAssetStream(decodedPath, relAsset, workFileOpts);
    if (!streamRes.ok) { sendError(res, streamRes.status, streamRes.code, streamRes.error); return true; }
    const disposition = forceAssetDownload || isPageAssetAttachment(relAsset, streamRes.mime) ? 'attachment' : 'inline';
    await sendDeliverableStream(r, streamRes, disposition, cap.expiresAtMs);
    return true;
  }
  const ifNoneMatch = req.headers['if-none-match'];
  if (ifNoneMatch) {
    const probed = probeDeliverablePageAssetEtag(decodedPath, relAsset, workFileOpts);
    if (probed && matchesIfNoneMatch(ifNoneMatch, probed.etag)) {
      const probedDisposition =
        forceAssetDownload || isPageAssetAttachment(relAsset, probed.mime) ? 'attachment' : 'inline';
      sendDeliverableNotModified(
        res,
        probed.etag,
        resolveDeliverableRawCsp(probed.mime, probedDisposition),
        isCompressibleMime(probed.mime) && !isMediaOrVttMime(probed.mime),
        pageAssetHeaders(r, cap.expiresAtMs, probed.mime, probedDisposition),
      );
      return true;
    }
  }
  // Only an authenticated host download can access non-subresources such as
  // sibling notes. A page capability or opaque Origin alone never suffices.
  const hostDownload = forceAssetDownload && authVerdict.ok && req.headers.origin !== 'null';
  const assetRes = readDeliverablePageAsset(decodedPath, relAsset, workFileOpts, hostDownload);
  if (!assetRes.ok) {
    if (assetRes.status === 413 && !isActiveDeliverableMime(inferAssetMime(relAsset), relAsset)) {
      const streamRes = openDeliverablePageAssetStream(decodedPath, relAsset, workFileOpts);
      if (!streamRes.ok) { sendError(res, streamRes.status, streamRes.code, streamRes.error); return true; }
      const disposition = forceAssetDownload || isPageAssetAttachment(relAsset, streamRes.mime) ? 'attachment' : 'inline';
      await sendDeliverableStream(r, streamRes, disposition, cap.expiresAtMs);
      return true;
    }
    sendError(res, assetRes.status, assetRes.code, assetRes.error);
    return true;
  }
  const compressible = isCompressibleMime(assetRes.mime) && !isMediaOrVttMime(assetRes.mime);
  const assetMustAttach = forceAssetDownload || isPageAssetAttachment(relAsset, assetRes.mime);
  const disposition = assetMustAttach ? 'attachment' : 'inline';
  const assetCsp = resolveDeliverableRawCsp(assetRes.mime, disposition);
  const headers = pageAssetHeaders(r, cap.expiresAtMs, assetRes.mime, disposition);
  if (matchesIfNoneMatch(ifNoneMatch, assetRes.etag)) {
    sendDeliverableNotModified(res, assetRes.etag, assetCsp, compressible, headers);
    return true;
  }
  const assetHeaders: Record<string, string | number> = {
    ...headers,
    'Content-Type': assetRes.mime,
    ETag: assetRes.etag,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': assetCsp,
  };
  if (assetMustAttach) {
    // Let the same-origin anchor suggest a filename for text notes while
    // preserving the established attachment filename for binary assets.
    assetHeaders['Content-Disposition'] = hostDownload && !isPageAssetAttachment(relAsset, assetRes.mime)
      ? 'attachment'
      : buildContentDisposition('attachment', path.basename(relAsset), 'download');
  } else if (isPdfMime(assetRes.mime)) {
    assetHeaders['Content-Disposition'] = buildContentDisposition('inline', path.basename(relAsset), 'preview');
  }
  await sendNegotiatedBuffer(req, res, assetRes.buffer, {
    headers: assetHeaders,
    method,
    compressible,
  });
  return true;
}

export async function handleDeliverableHtmlPage(
  r: RouteRequest,
  decodedPath: string,
  version: number,
  workFileOpts: DeliverableWorkFileOpts,
): Promise<boolean> {
  const { ctx, req, res, method, url } = r;
  const ifNoneMatch = req.headers['if-none-match'];
  const nowMs = ctx.now ? ctx.now() : Date.now();
  const capScope = ctx.auth.resolveRequestDeliverableCapScope(req, ctx.env);
  const inspected = ctx.auth.inspectDetailed(req, ctx.env);
  const capOpts: DeliverableCapOptions = {
    shard: ctx.config.deliverableShard,
    ...(capScope ? { scope: capScope } : {}),
    ...(ctx.now ? { nowMs, bucketMs: 0 } : {}),
    ...(ctx.deliverableCapTtlMs !== undefined ? { ttlMs: ctx.deliverableCapTtlMs } : {}),
    ...(inspected.sessionExpiresAtMs !== undefined ? { maxExpiresAtMs: inspected.sessionExpiresAtMs } : {}),
  };
  const standalone = url.searchParams.get('standalone') === '1';
  const frame = url.searchParams.get('frame') === '1';

  if (standalone) {
    const authTag = buildDeliverableModeAuthTag(capScope, inspected);
    let pageSha256: string | null = null;
    if (ifNoneMatch) {
      const probed = probeDeliverableHtmlPageEtag(decodedPath, version, ctx.config.sessionSecret, workFileOpts, capOpts);
      if (probed) pageSha256 = probed.sha256;
    }
    if (pageSha256 === null) {
      const pageRes = readDeliverableHtmlPage(decodedPath, version, ctx.config.sessionSecret, workFileOpts, capOpts);
      if (!pageRes.ok) { sendError(res, pageRes.status, pageRes.code, pageRes.error); return true; }
      pageSha256 = pageRes.sha256;
    }
    const issueIds = url.searchParams.getAll('issueId');
    const delivOrigin = ctx.store.getDeliverableOrigin(decodedPath, { aliases: workFileOpts.aliases, workFileRoots: workFileOpts.roots });
    let origin = delivOrigin && issueIds.length <= 1
      ? resolvePageReplyOrigin(ctx, delivOrigin, issueIds[0])
      : null;
    let draftScope = origin ? standaloneDraftScope(r) : null;
    // Before indexing, the store returns only a target. Never override an existing binding
    // or grant private server backup access on the strength of a directory name.
    const requested = issueIds[0];
    if (!origin && !delivOrigin?.message && !delivOrigin?.issueMessages && !delivOrigin?.origin &&
        issueIds.length === 1 && requested && /^I[1-9]\d*$/.test(requested)) {
      const belongsToIssue = (file: string) => /(?:^|\/)deliverables\/([^/]+)\//.exec(file.replaceAll('\\', '/'))?.[1] === requested;
      const resolved = belongsToIssue(decodedPath) && resolveSafeWorkFilePath(decodedPath, workFileOpts);
      if (resolved && resolved.ok && belongsToIssue(resolved.realPath)) {
        const issue = ctx.store.getIssueById(requested);
        const scope = issue?.id === requested && standaloneDraftScope(r);
        if (issue && scope) {
          origin = { message: undefined, issue };
          draftScope = { ...scope, backup: false };
        }
      }
    }
    const standaloneTitle = resolveStandaloneDeliverableTitle(
      ctx,
      decodedPath,
      delivOrigin?.target ?? decodedPath,
      origin?.issue,
      workFileOpts.aliases,
    );
    const rawSkin = url.searchParams.get('skin');
    const standaloneEtag = buildStandaloneDeliverableEtag(
      pageSha256,
      authTag,
      origin,
      draftScope,
      standaloneTitle,
      rawSkin,
    );
    if (ifNoneMatch && matchesIfNoneMatch(ifNoneMatch, standaloneEtag)) {
      // Omit CSP on 304 so browsers retain the cached 200 response's matching nonce CSP (RFC 9110 §15.4.5).
      res.writeHead(304, {
        ETag: standaloneEtag,
        'Cache-Control': DELIVERABLE_CACHE_CONTROL,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        Vary: varyByEncoding(res),
      });
      res.end();
      return true;
    }
    const view = deliverableView(origin, draftScope, standaloneTitle, rawSkin);
    await sendNegotiatedBuffer(req, res, view.buffer, {
      method,
      compressible: true,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': DELIVERABLE_CACHE_CONTROL,
        ETag: standaloneEtag,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        'Content-Security-Policy': view.csp,
      },
    });
    return true;
  }

  if (frame) {
    const authTag = buildDeliverableModeAuthTag(capScope, inspected);
    if (ifNoneMatch) {
      const probed = probeDeliverableHtmlPageEtag(decodedPath, version, ctx.config.sessionSecret, workFileOpts, capOpts);
      if (probed) {
        const frameEtag = buildFrameDeliverableEtag(probed.sha256, authTag);
        if (matchesIfNoneMatch(ifNoneMatch, frameEtag)) {
          sendDeliverableNotModified(res, frameEtag, buildDeliverablePageCsp(ctx, req, probed.baseHref, true), true);
          return true;
        }
      }
    }
    const pageRes = readDeliverableHtmlPage(decodedPath, version, ctx.config.sessionSecret, workFileOpts, capOpts);
    if (!pageRes.ok) { sendError(res, pageRes.status, pageRes.code, pageRes.error); return true; }
    const frameCsp = buildDeliverablePageCsp(ctx, req, pageRes.baseHref, true);
    const frameEtag = buildFrameDeliverableEtag(pageRes.sha256, authTag);
    if (ifNoneMatch && matchesIfNoneMatch(ifNoneMatch, frameEtag)) {
      sendDeliverableNotModified(res, frameEtag, frameCsp, true);
      return true;
    }
    await sendNegotiatedBuffer(req, res, bridgedPage(pageRes.html), {
      method,
      compressible: true,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': DELIVERABLE_CACHE_CONTROL,
        ETag: frameEtag,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': frameCsp,
      },
    });
    return true;
  }

  if (ifNoneMatch) {
    const probed = probeDeliverableHtmlPageEtag(decodedPath, version, ctx.config.sessionSecret, workFileOpts, capOpts);
    if (probed && matchesIfNoneMatch(ifNoneMatch, probed.etag)) {
      sendDeliverableNotModified(res, probed.etag, buildDeliverablePageCsp(ctx, req, probed.baseHref, false), true);
      return true;
    }
  }
  const pageRes = readDeliverableHtmlPage(decodedPath, version, ctx.config.sessionSecret, workFileOpts, capOpts);
  if (!pageRes.ok) { sendError(res, pageRes.status, pageRes.code, pageRes.error); return true; }
  const pageCsp = buildDeliverablePageCsp(ctx, req, pageRes.baseHref, false);
  if (matchesIfNoneMatch(ifNoneMatch, pageRes.etag)) {
    sendDeliverableNotModified(res, pageRes.etag, pageCsp, true);
    return true;
  }
  await sendNegotiatedBuffer(req, res, pageRes.buffer, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': DELIVERABLE_CACHE_CONTROL,
      ETag: pageRes.etag,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': pageCsp,
    },
    method,
    compressible: true,
  });
  return true;
}
