import { activeDiscoveryProject } from '../../../store/src/index.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { matchesIfNoneMatch, negotiateEncoding, recordResponseStage, selectEncodedBufferAsync, varyByEncoding } from '../../../platform/src/index.ts';
import { getRequestConsoleOrigin, isSecureRequest, sendError, sendJson, trustsForwardedOrigin } from '../auth.ts';
import { isLoopbackAddress } from '../config.ts';
import {
  probeDeliverableHtmlPageEtag, probeDeliverablePageAssetEtag,
  readDeliverableFileView, readDeliverableHtmlPage, readDeliverablePageAsset, readWorkFileView,
  type DeliverableCapOptions,
} from '../deliverables.ts';
import {
  basenameCrossPlatform,
  inferAssetMime,
  inferFileFormat,
  isActiveDeliverableMime,
  isBinaryDownloadFilename,
  resolveSafeWorkFilePath,
  verifyNoSymlinkPathUnderRoot,
} from '../deliverables/paths.ts';
import {
  isStreamingDeliverableMime,
  isStreamingMediaMime,
  openDeliverablePageAssetStream,
  openDeliverableRawStream,
  readDeliverableRawResponse,
} from '../deliverables/readers.ts';
import { isDeliverableHtmlNavigation, sendDeliverableSignInGate } from '../deliverables/signin-gate.ts';
import type { DeliverableBinaryStreamResult } from '../deliverables/types.ts';
import {
  buildContentDisposition,
  checkAuth,
  checkLoopbackHostInLocalNoAuthMode,
  parseOptionalInt,
  safeDecodeURIComponent,
  type RouteRequest,
} from './context.ts';
import { bridgedPage, deliverableView, standaloneSkin } from './deliverable-view.ts';
import { handleDeliverablePageReply, handleDeliverablePageState, resolvePageReplyOrigin, resolveVerifiedDeliverableCap, standaloneDraftScope } from './deliverables-page.ts';
import { isCompressibleMime, sendCachedJson, sendNegotiatedBuffer, sendNegotiatedJson } from './response-cache.ts';

const DELIVERABLE_CACHE_CONTROL = 'private, no-cache';
const FRAME_VIEW_ETAG_SALT = crypto.createHash('sha256').update(bridgedPage('')).digest('hex').slice(0, 12);
const STANDALONE_VIEW_ETAG_SALT = `v2-${crypto.createHash('sha256').update(deliverableView.toString()).digest('hex').slice(0, 12)}`;

function buildDeliverableModeAuthTag(
  capScope: ReturnType<RouteRequest['ctx']['auth']['resolveRequestDeliverableCapScope']>,
  inspected: ReturnType<RouteRequest['ctx']['auth']['inspectDetailed']>,
): string {
  const scopePart = capScope
    ? capScope.kind === 'local'
      ? 'local'
      : `${capScope.kind}:${capScope.id}`
    : 'none';
  return `${scopePart}\0${inspected.session.role}\0${inspected.sessionTokenId ?? ''}`;
}

function buildFrameDeliverableEtag(pageSha256: string, authTag: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`frame\0${FRAME_VIEW_ETAG_SALT}\0${pageSha256}\0${authTag}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `"frame-${digest}"`;
}

function buildStandaloneDeliverableEtag(
  pageSha256: string,
  authTag: string,
  origin: ReturnType<typeof resolvePageReplyOrigin>,
  draftScope: ReturnType<typeof standaloneDraftScope>,
  standaloneTitle: string,
  rawSkin: string | null,
): string {
  const safeSkin = standaloneSkin(rawSkin);
  const originKey = origin
    ? `${origin.issue?.id ?? ''}\0${(origin.issue?.status ?? '').trim().toLowerCase()}\0${origin.issue?.title ?? ''}`
    : 'none';
  const draftKey = draftScope ? `${draftScope.dbEpoch}\0${draftScope.backup ? '1' : '0'}` : 'none';
  const digest = crypto
    .createHash('sha256')
    .update(
      `standalone\0${STANDALONE_VIEW_ETAG_SALT}\0${pageSha256}\0${authTag}\0${originKey}\0${draftKey}\0${standaloneTitle}\0${safeSkin}`,
      'utf8',
    )
    .digest('hex')
    .slice(0, 32);
  return `"standalone-${digest}"`;
}
function serializeCspSourcePrefix(origin: string, pathPrefix: string): string {
  return `${origin}${pathPrefix}`.replace(/[\s;,']/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

function resolveDeliverablePageOriginAndMount(
  ctx: RouteRequest['ctx'],
  req: RouteRequest['req'],
): { origin: string | null; mountPrefix: string } {
  const configuredOrigin = getRequestConsoleOrigin(req);
  let mountPrefix = '';
  if (ctx.config.consoleBaseUrl?.trim()) {
    try {
      const parsed = new URL(ctx.config.consoleBaseUrl.trim());
      const cleanPath = parsed.pathname.replace(/\/+$/, '');
      if (cleanPath && cleanPath !== '/') mountPrefix = cleanPath;
    } catch { /* ignore invalid consoleBaseUrl */ }
  }
  const forwardedHost =
    trustsForwardedOrigin(req, ctx.config.trustProxy) && typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0]?.trim() ?? ''
      : '';
  const rawHost = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
  const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (
    configuredOrigin &&
    (!rawHost || (isLoopbackAuthority(rawHost) && (trustsForwardedOrigin(req, ctx.config.trustProxy) || reqOrigin === configuredOrigin)))
  ) {
    return { origin: configuredOrigin, mountPrefix };
  }
  if (!rawHost || /[\s/?#@\\]/.test(rawHost)) {
    return { origin: configuredOrigin, mountPrefix };
  }
  const proto = isSecureRequest(req, ctx.config.trustProxy) ? 'https:' : 'http:';
  try {
    const parsed = new URL(`${proto}//${rawHost}`);
    if (!parsed.host || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return { origin: configuredOrigin, mountPrefix };
    }
    return { origin: parsed.origin, mountPrefix };
  } catch {
    return { origin: configuredOrigin, mountPrefix };
  }
}

function buildDeliverablePageCsp(
  ctx: RouteRequest['ctx'],
  req: RouteRequest['req'],
  baseHref: string,
  standaloneFrame: boolean,
): string {
  const sandbox = standaloneFrame
    ? 'sandbox allow-scripts allow-downloads allow-modals'
    : 'sandbox allow-scripts allow-downloads';
  const { origin, mountPrefix } = resolveDeliverablePageOriginAndMount(ctx, req);
  if (!origin) {
    return [
      sandbox,
      "default-src 'none'",
      "base-uri 'none'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      'img-src data: blob:',
      'font-src data:',
      'media-src data: blob:',
      "connect-src 'none'",
      "form-action 'none'",
      "frame-src 'none'",
      "object-src 'none'",
      "worker-src 'none'",
      "frame-ancestors 'self'",
    ].join('; ');
  }
  const capSources = [serializeCspSourcePrefix(origin, baseHref)];
  const libSources = [serializeCspSourcePrefix(origin, '/artifact-libs/')];
  if (mountPrefix) {
    capSources.unshift(serializeCspSourcePrefix(origin, `${mountPrefix}${baseHref}`));
    libSources.unshift(serializeCspSourcePrefix(origin, `${mountPrefix}/artifact-libs/`));
  }
  const capExpr = capSources.join(' ');
  const libExpr = libSources.join(' ');
  return [
    sandbox,
    "default-src 'none'",
    `base-uri ${capExpr}`,
    `script-src 'unsafe-inline' ${capExpr} ${libExpr}`,
    `style-src 'unsafe-inline' ${capExpr}`,
    `img-src ${capExpr} data: blob:`,
    `font-src ${capExpr} data:`,
    `media-src ${capExpr} data: blob:`,
    "connect-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
    "frame-ancestors 'self'",
  ].join('; ');
}

function admitDeliverableReadOrSignInGate(r: RouteRequest): boolean {
  const { ctx, req, res, method, url } = r;
  const hostVerdict = checkLoopbackHostInLocalNoAuthMode(ctx, req);
  if (!hostVerdict.ok) {
    sendError(res, hostVerdict.status, hostVerdict.code, hostVerdict.error);
    return false;
  }
  const verdict = ctx.auth.admit(req, 'read', ctx.env);
  if (verdict.ok) return true;
  if (verdict.status === 401 && verdict.code === 'signin' && isDeliverableHtmlNavigation(req, url)) {
    sendDeliverableSignInGate(res, method);
    return false;
  }
  if (verdict.status === 429 && verdict.retryAfterSec !== undefined) {
    res.setHeader('Retry-After', String(verdict.retryAfterSec));
    sendError(res, verdict.status, verdict.code, verdict.error, { retryAfterSec: verdict.retryAfterSec });
  } else {
    sendError(res, verdict.status, verdict.code, verdict.error);
  }
  return false;
}

function resolveStandaloneDeliverableTitle(
  ctx: RouteRequest['ctx'],
  decodedPath: string,
  targetPath: string,
  issue: { id: string; title?: string } | null | undefined,
  workPathAliases: RouteRequest['ctx']['config']['workPathAliases'],
): string {
  const fileName = basenameCrossPlatform(decodedPath) || basenameCrossPlatform(targetPath);
  try {
    const items = ctx.store.listHumanEmbeddedArtifacts({
      aliases: workPathAliases,
      path: targetPath,
      ...(issue?.id ? { issueId: issue.id } : {}),
      limit: 1,
      lookahead: true,
      nowMs: ctx.now ? ctx.now() : Date.now(),
    });
    const indexedLabel = typeof items[0]?.label === 'string' ? items[0].label.trim() : '';
    if (indexedLabel) return indexedLabel;
  } catch {
    // Fall back to verified issue title or filename.
  }
  const issueTitle = typeof issue?.title === 'string' ? issue.title.trim() : '';
  return issueTitle || fileName || '交付物回复';
}
const DELIVERABLE_MEDIA_INLINE_CSP =
  "sandbox; default-src 'none'; media-src 'self' blob:; img-src 'self' data:; style-src 'unsafe-inline'";
export const DELIVERABLE_PDF_INLINE_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'self'; frame-ancestors 'self'";

function isPdfMime(mime: string): boolean {
  return (mime.split(';')[0]?.trim().toLowerCase() ?? '') === 'application/pdf';
}

function resolveDeliverableRawCsp(mime: string, disposition: 'inline' | 'attachment'): string {
  if (disposition === 'inline') {
    if (isStreamingMediaMime(mime)) return DELIVERABLE_MEDIA_INLINE_CSP;
    if (isPdfMime(mime)) return DELIVERABLE_PDF_INLINE_CSP;
  }
  return 'sandbox';
}

function isPageAssetAttachment(relAsset: string, mime: string): boolean {
  const baseMime = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return isBinaryDownloadFilename(relAsset) || baseMime === 'application/octet-stream';
}

function hasForeignHttpOrigin(req: RouteRequest['req']): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !origin.trim() || origin.trim() === 'null') return false;
  const host = req.headers.host;
  if (!host) return true;
  try {
    const originUrl = new URL(origin);
    const configuredOrigin = getRequestConsoleOrigin(req);
    if (
      configuredOrigin &&
      originUrl.origin === configuredOrigin &&
      isLoopbackAuthority(host)
    ) {
      return false;
    }
    return originUrl.host.toLowerCase() !== host.toLowerCase();
  } catch {
    return true;
  }
}

function isLoopbackAuthority(raw: string): boolean {
  if (!raw || /[\s/?#@\\]/.test(raw)) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    return Boolean(parsed.host) && !parsed.username && !parsed.password && parsed.pathname === '/' &&
      !parsed.search && !parsed.hash && isLoopbackAddress(parsed.hostname);
  } catch {
    return false;
  }
}

function isMediaOrVttMime(mime: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return isStreamingMediaMime(base) || base === 'text/vtt';
}

// A sandboxed srcDoc may omit cookies. The signed URL itself partitions the cache
// by parent, version and session. Unscoped /raw paths still need authorization on
// every read. Sibling names can be overwritten, so keep the reuse window short.
const PAGE_ASSET_MAX_AGE_SECONDS = 120;
const PAGE_ASSET_VARY = 'Origin, Cookie, Sec-Fetch-Dest, X-Leaf-Token, X-Session-Key, X-Token, X-Leaf-Root-Token';

function isBlockedCrossSiteSiblingProbe(req: RouteRequest['req']): boolean {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim().toLowerCase() : '';
  if (origin === 'null') return true;
  if (hasForeignHttpOrigin(req)) return true;
  const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string'
    ? req.headers['sec-fetch-site'].trim().toLowerCase()
    : '';
  if (secFetchSite !== 'cross-site') return false;
  const mode = typeof req.headers['sec-fetch-mode'] === 'string' ? req.headers['sec-fetch-mode'].trim().toLowerCase() : '';
  const dest = typeof req.headers['sec-fetch-dest'] === 'string' ? req.headers['sec-fetch-dest'].trim().toLowerCase() : '';
  return !(mode === 'navigate' && dest === 'document');
}

function pageAssetHeaders(
  { req, res, ctx }: RouteRequest,
  expiresAtMs: number,
  mime: string,
  disposition: 'inline' | 'attachment',
): Record<string, string> {
  // Plain HTTP on the LAN cannot rely on Clear-Site-Data at logout.
  const canPurge = !ctx.config.requireAuth || isSecureRequest(req, ctx.config.trustProxy) ||
    isLoopbackAuthority(req.headers.host ?? '');
  const reusable = canPurge && disposition === 'inline' && (/^(image|font)\//.test(mime) || isPdfMime(mime));
  const remaining = Math.floor((expiresAtMs - (ctx.now?.() ?? Date.now())) / 1000);
  const age = Math.min(PAGE_ASSET_MAX_AGE_SECONDS, remaining);
  // Set Vary on the response so compression can append Accept-Encoding on 200 and 304.
  // Chromium revalidates Vary: Authorization even for anonymous image requests.
  // Browser image/font loads cannot set a bearer header. Vary by destination to
  // separate them from fetch(), navigations and clients without Fetch Metadata.
  const dest = req.headers['sec-fetch-dest'];
  const embedded = (dest === 'image' || dest === 'font') && !req.headers.authorization;
  const vary = embedded ? PAGE_ASSET_VARY : PAGE_ASSET_VARY + ', Authorization';
  res.setHeader('Vary', reusable ? vary : 'Origin');
  // Valid capability-scoped assets must remain loadable by sandboxed opaque-origin
  // deliverable iframes (which are cross-origin to the Gateway).
  return {
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Cache-Control': reusable && age > 0 ? `private, max-age=${age}, must-revalidate` : DELIVERABLE_CACHE_CONTROL,
    ...(req.headers.origin === 'null' ? { 'Access-Control-Allow-Origin': 'null' } : {}),
  };
}

const DELIVERABLE_ROOT_PREFIX_RE = /^([A-Za-z0-9._-]{2,}:~\/|~\/|[A-Za-z0-9._-]{2,}:\/|[A-Za-z]:\/|\/)(.*)$/;

function looksLikeDeliverableCapToken(seg: string): boolean {
  return seg.startsWith('v2.') || /^cap[_-]/i.test(seg) || /^[0-9a-f]{32,64}$/i.test(seg);
}

function resolveRelativeSiblingDeliverable(
  decodedParentPath: string,
  upLevels: number,
  rawTail: string,
  workFileOpts: Parameters<typeof resolveSafeWorkFilePath>[1],
): string | null {
  if (!rawTail || rawTail.endsWith('/') || inferFileFormat(decodedParentPath).format !== 'html') return null;
  const relSegs: string[] = [];
  for (const rawSeg of rawTail.split('/')) {
    if (!rawSeg) return null;
    let seg: string;
    try { seg = decodeURIComponent(rawSeg); } catch { return null; }
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return null;
    }
    relSegs.push(seg);
  }
  if (relSegs.length === 0) return null;

  const parentRes = resolveSafeWorkFilePath(decodedParentPath, workFileOpts);
  if (!parentRes.ok) return null;
  let pStat: fs.Stats;
  try { pStat = fs.lstatSync(parentRes.candidatePath ?? parentRes.realPath); } catch { return null; }
  if (pStat.isSymbolicLink() || !pStat.isFile() || pStat.nlink !== 1) return null;

  const pNorm = decodedParentPath.replace(/\\/g, '/');
  const pm = DELIVERABLE_ROOT_PREFIX_RE.exec(pNorm);
  const rootPrefix = pm ? pm[1]! : '';
  const rest = pm ? pm[2]! : pNorm;
  const clean = rest.split('/').filter(Boolean);
  if (
    clean.some((c) => c === '.' || c === '..') ||
    (!rootPrefix && clean.length < 2) ||
    (rootPrefix && clean.length < 1)
  ) {
    return null;
  }
  const dirSegs = clean.slice(0, -1);
  let dIdx = -1;
  for (let i = 0; i < dirSegs.length; i++) {
    const low = dirSegs[i]!.toLowerCase();
    if (low === 'deliverables' || low === 'deliver') dIdx = i;
  }
  const minKeep = dIdx >= 0 ? dIdx + 1 : !rootPrefix ? 1 : Math.min(1, dirSegs.length);
  if (upLevels > dirSegs.length - minKeep) return null;

  const siblingAskedPath = `${rootPrefix}${[...dirSegs.slice(0, dirSegs.length - upLevels), ...relSegs].join('/')}`;
  const targetRes = resolveSafeWorkFilePath(siblingAskedPath, workFileOpts);
  if (!targetRes.ok || targetRes.root !== parentRes.root) return null;
  let tStat: fs.Stats;
  try { tStat = fs.lstatSync(targetRes.candidatePath ?? targetRes.realPath); } catch { return null; }
  if (tStat.isSymbolicLink() || !tStat.isFile() || tStat.nlink !== 1) return null;
  return siblingAskedPath;
}

function sendRelativeDeliverableRedirect(res: ServerResponse, siblingAskedPath: string, search: string): void {
  const sub = inferFileFormat(siblingAskedPath).format === 'html' ? 'page' : 'raw';
  res.writeHead(302, {
    Location: `/api/deliverables/${encodeURIComponent(siblingAskedPath)}/1/${sub}${search}`,
    'Cache-Control': DELIVERABLE_CACHE_CONTROL,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end();
}

function sendDeliverableNotModified(
  res: ServerResponse,
  etag: string,
  csp: string,
  compressible: boolean,
  extraHeaders?: Record<string, string | number>,
): void {
  res.writeHead(304, {
    ETag: etag,
    'Cache-Control': DELIVERABLE_CACHE_CONTROL,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': csp,
    ...(compressible ? { Vary: varyByEncoding(res) } : {}),
    ...extraHeaders,
  });
  res.end();
}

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

async function sendDeliverableStream(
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
async function* rawChunks(body: Buffer) {
  const size = 128 * 1024;
  for (let offset = 0; offset < body.length; offset += size) {
    if (offset) await setImmediate();
    yield body.subarray(offset, offset + size);
  }
}

function isDeliverableSubRead(method: string, pathname: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (/^\/api\/deliverables\/([^/]+)\/([^/]+)\/(page|raw)$/.test(pathname)) return true;
  return false;
}

export async function handleDeliverables(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;

  if (method === 'GET' && pathname === '/api/artifacts') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const params = url.searchParams;
    const query = {
      q: params.get('q') ?? undefined,
      status: params.get('status') ?? undefined,
      kind: params.get('kind') ?? undefined,
      issueId: params.get('issueId') ?? undefined,
      path: params.get('path') ?? undefined,
      offset: Math.max(0, parseOptionalInt(params.get('offset')) ?? 0),
      limit: Math.max(1, Math.min(parseOptionalInt(params.get('limit')) ?? 200, 500)),
    };
    const nowMs = ctx.now ? ctx.now() : Date.now();
    await sendCachedJson(
      ctx.store,
      res,
      `artifacts|${JSON.stringify(query)}`,
      () => {
        const items = ctx.store.listHumanEmbeddedArtifacts({ aliases: ctx.config.workPathAliases, ...query, lookahead: true, nowMs });
        return { ok: true, items: items.slice(0, query.limit), hasMore: items.length > query.limit };
      },
      {
        req,
        domain: 'artifacts',
        ignoreDataVersion: true,
        freshnessToken: ctx.store.getHumanArtifactsFreshnessToken(),
        maxBytes: 2 * 1024 * 1024,
        ...(ctx.now ? { now: ctx.now } : {}),
        getExpiresAt: () => ctx.store.getNextScheduledOwnerInboxDeliverAt(nowMs),
      },
    );
    return true;
  }

  const isDeliverableRoute =
    pathname.startsWith('/api/deliverables/') ||
    pathname === '/api/work-file' ||
    pathname.startsWith('/api/files/');
  if (!isDeliverableRoute) return false;

  let resolvedWorkFileOpts:
    | {
        roots: readonly string[];
        aliases: RouteRequest['ctx']['config']['workPathAliases'];
        home: string;
        offset: number | undefined;
        limit: number | undefined;
      }
    | undefined;
  const getWorkFileOpts = () => {
    if (resolvedWorkFileOpts) return resolvedWorkFileOpts;
    const envHome = ctx.env?.HOME?.trim() || ctx.env?.USERPROFILE?.trim() || os.homedir();
    const roots = ctx.config.fileReadRoots ?? ctx.config.workFileRoots;
    const project = ctx.env?.LEAF_WORK_FILE_ROOTS?.trim() ? undefined : activeDiscoveryProject(ctx.store.db, ctx.env);
    resolvedWorkFileOpts = {
      roots: project ? [...roots, project.selected] : roots,
      aliases: ctx.config.workPathAliases,
      home: envHome,
      offset: parseOptionalInt(url.searchParams.get('offset')),
      limit: parseOptionalInt(url.searchParams.get('limit')),
    };
    return resolvedWorkFileOpts;
  };

  const delivPageAssetMatch = /^\/api\/deliverables\/([^/]+)\/([^/]+)\/page\/([^/]+)\/(.*)$/.exec(pathname);
  if (delivPageAssetMatch && (method === 'GET' || method === 'HEAD')) {
    const decodedPath = safeDecodeURIComponent(delivPageAssetMatch[1]);
    const rawVer = safeDecodeURIComponent(delivPageAssetMatch[2]);
    const version = /^\d+$/.test(rawVer) ? Number.parseInt(rawVer, 10) : 0;
    const providedCap = safeDecodeURIComponent(delivPageAssetMatch[3]);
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
          `${delivPageAssetMatch[3]}/${delivPageAssetMatch[4]}`,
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
    const relAsset = safeDecodeURIComponent(delivPageAssetMatch[4]);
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

  const delivPageReplyMatch = /^\/api\/deliverables\/([^/]+)\/([^/]+)\/page\/reply$/.exec(pathname);
  if (delivPageReplyMatch && method === 'POST') {
    return await handleDeliverablePageReply(r, delivPageReplyMatch[1], delivPageReplyMatch[2], getWorkFileOpts());
  }

  const delivPageStateMatch = /^\/api\/deliverables\/([^/]+)\/([^/]+)\/page\/state$/.exec(pathname);
  if (delivPageStateMatch && (method === 'GET' || method === 'PUT')) {
    return await handleDeliverablePageState(r, delivPageStateMatch[1], delivPageStateMatch[2], getWorkFileOpts());
  }

  const delivSubMatch = /^\/api\/deliverables\/([^/]+)\/([^/]+)\/(page|raw)$/.exec(pathname);
  if (delivSubMatch && isDeliverableSubRead(method, pathname)) {
    if (!admitDeliverableReadOrSignInGate(r)) return true;
    const workFileOpts = getWorkFileOpts();
    const decodedPath = safeDecodeURIComponent(delivSubMatch[1]);
    const version = Number.parseInt(safeDecodeURIComponent(delivSubMatch[2]), 10) || 1;
    const ifNoneMatch = req.headers['if-none-match'];
    if (delivSubMatch[3] === 'page') {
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
          method, compressible: true,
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
          method, compressible: true,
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
        const sidecars = ['poster.webp', 'vtt'].filter(ext => {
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
    const rawRes = await readDeliverableRawResponse(decodedPath, rawReadOpts, meta =>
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
        compressible, onCompressed: ms => recordResponseStage(res, 'compressMs', ms),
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

  const delivMetaMatch = /^\/api\/deliverables\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (delivMetaMatch && method === 'GET') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const workFileOpts = getWorkFileOpts();
    const decodedPath = safeDecodeURIComponent(delivMetaMatch[1]);
    const version = Number.parseInt(safeDecodeURIComponent(delivMetaMatch[2]), 10) || 1;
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
        v: version, versions,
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

  if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/api/deliverables/')) {
    const up1SingleMatch = /^\/api\/deliverables\/([^/]+)\/(\d+)\/page\/([^/]+)$/.exec(pathname);
    const up2Match = !up1SingleMatch ? /^\/api\/deliverables\/([^/]+)\/(\d+)\/([^/]+(?:\/[^/]+)*)$/.exec(pathname) : null;
    const up3Match = !up1SingleMatch && !up2Match ? /^\/api\/deliverables\/([^/]+)\/([^/]+)\/([^/]+(?:\/[^/]+)*)$/.exec(pathname) : null;
    let encParent: string | null = null;
    let upLevels = 0;
    let rawTail = '';
    if (up1SingleMatch) {
      const seg3 = safeDecodeURIComponent(up1SingleMatch[3]);
      if (seg3 !== 'reply' && seg3 !== 'state' && !looksLikeDeliverableCapToken(seg3)) {
        encParent = up1SingleMatch[1]!;
        upLevels = 1;
        rawTail = up1SingleMatch[3]!;
      }
    } else if (up2Match) {
      const firstSeg = safeDecodeURIComponent(up2Match[3]!.split('/')[0]!);
      if (firstSeg !== 'page' && firstSeg !== 'raw') {
        encParent = up2Match[1]!;
        upLevels = 2;
        rawTail = up2Match[3]!;
      }
    } else if (up3Match && !/^\d+$/.test(safeDecodeURIComponent(up3Match[2]))) {
      encParent = up3Match[1]!;
      upLevels = 3;
      rawTail = `${up3Match[2]}/${up3Match[3]}`;
    }
    if (encParent) {
      if (!admitDeliverableReadOrSignInGate(r)) return true;
      if (isBlockedCrossSiteSiblingProbe(req)) {
        sendError(res, 403, 'FORBIDDEN', 'Cross-origin capability request denied');
        return true;
      }
      const sibling = resolveRelativeSiblingDeliverable(
        safeDecodeURIComponent(encParent),
        upLevels,
        rawTail,
        getWorkFileOpts(),
      );
      if (sibling) {
        sendRelativeDeliverableRedirect(res, sibling, url.search);
        return true;
      }
    }
  }

  if (method === 'GET' && pathname === '/api/work-file') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const reqPath = url.searchParams.get('path') ?? '';
    const checkOnly = url.searchParams.get('check') === '1';
    const workRes = readWorkFileView(reqPath, { ...getWorkFileOpts(), checkOnly });
    if (!workRes.ok) { sendError(res, workRes.status, workRes.code, workRes.error); return true; }
    await sendNegotiatedJson(req, res, 200, workRes.view);
    return true;
  }

  return false;
}
