import crypto from 'node:crypto';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import { varyByEncoding } from '../../../../platform/src/index.ts';
import { activeDiscoveryProject } from '../../../../store/src/index.ts';
import { getRequestConsoleOrigin, isSecureRequest, sendError, trustsForwardedOrigin } from '../../auth.ts';
import { isLoopbackAddress } from '../../config.ts';
import { basenameCrossPlatform, isBinaryDownloadFilename } from '../../deliverables/paths.ts';
import { isStreamingMediaMime } from '../../deliverables/readers.ts';
import { isDeliverableHtmlNavigation, sendDeliverableSignInGate } from '../../deliverables/signin-gate.ts';
import { checkLoopbackHostInLocalNoAuthMode, parseOptionalInt, type RouteRequest } from '../context.ts';
import { bridgedPage, deliverableView, standaloneSkin } from '../deliverable-view.ts';
import type { resolvePageReplyOrigin, standaloneDraftScope } from '../deliverables-page.ts';

export const DELIVERABLE_CACHE_CONTROL = 'private, no-cache';
const FRAME_VIEW_ETAG_SALT = crypto.createHash('sha256').update(bridgedPage('')).digest('hex').slice(0, 12);
const STANDALONE_VIEW_ETAG_SALT = `v2-${crypto.createHash('sha256').update(deliverableView.toString()).digest('hex').slice(0, 12)}`;

const DELIVERABLE_MEDIA_INLINE_CSP =
  "sandbox; default-src 'none'; media-src 'self' blob:; img-src 'self' data:; style-src 'unsafe-inline'";
export const DELIVERABLE_PDF_INLINE_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'self'; frame-ancestors 'self'";

// A sandboxed srcDoc may omit cookies. The signed URL itself partitions the cache
// by parent, version and session. Unscoped /raw paths still need authorization on
// every read. Sibling names can be overwritten, so keep the reuse window short.
const PAGE_ASSET_MAX_AGE_SECONDS = 120;
const PAGE_ASSET_VARY = 'Origin, Cookie, Sec-Fetch-Dest, X-Leaf-Token, X-Session-Key, X-Token, X-Leaf-Root-Token';

export interface DeliverableWorkFileOpts {
  roots: readonly string[];
  aliases: RouteRequest['ctx']['config']['workPathAliases'];
  home: string;
  offset: number | undefined;
  limit: number | undefined;
}

export function resolveDeliverableWorkFileOpts(
  ctx: RouteRequest['ctx'],
  url: RouteRequest['url'],
): DeliverableWorkFileOpts {
  const envHome = ctx.env?.HOME?.trim() || ctx.env?.USERPROFILE?.trim() || os.homedir();
  const roots = ctx.config.fileReadRoots ?? ctx.config.workFileRoots;
  const project = ctx.env?.LEAF_WORK_FILE_ROOTS?.trim() ? undefined : activeDiscoveryProject(ctx.store.db, ctx.env);
  return {
    roots: project ? [...roots, project.selected] : roots,
    aliases: ctx.config.workPathAliases,
    home: envHome,
    offset: parseOptionalInt(url.searchParams.get('offset')),
    limit: parseOptionalInt(url.searchParams.get('limit')),
  };
}

export function buildDeliverableModeAuthTag(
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

export function buildFrameDeliverableEtag(pageSha256: string, authTag: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`frame\0${FRAME_VIEW_ETAG_SALT}\0${pageSha256}\0${authTag}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `"frame-${digest}"`;
}

export function buildStandaloneDeliverableEtag(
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

export function buildDeliverablePageCsp(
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

export function admitDeliverableReadOrSignInGate(r: RouteRequest): boolean {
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

export function resolveStandaloneDeliverableTitle(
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

export function isPdfMime(mime: string): boolean {
  return (mime.split(';')[0]?.trim().toLowerCase() ?? '') === 'application/pdf';
}

export function resolveDeliverableRawCsp(mime: string, disposition: 'inline' | 'attachment'): string {
  if (disposition === 'inline') {
    if (isStreamingMediaMime(mime)) return DELIVERABLE_MEDIA_INLINE_CSP;
    if (isPdfMime(mime)) return DELIVERABLE_PDF_INLINE_CSP;
  }
  return 'sandbox';
}

export function isPageAssetAttachment(relAsset: string, mime: string): boolean {
  const baseMime = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return isBinaryDownloadFilename(relAsset) || baseMime === 'application/octet-stream';
}

export function hasForeignHttpOrigin(req: RouteRequest['req']): boolean {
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

export function isLoopbackAuthority(raw: string): boolean {
  if (!raw || /[\s/?#@\\]/.test(raw)) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    return Boolean(parsed.host) && !parsed.username && !parsed.password && parsed.pathname === '/' &&
      !parsed.search && !parsed.hash && isLoopbackAddress(parsed.hostname);
  } catch {
    return false;
  }
}

export function isMediaOrVttMime(mime: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return isStreamingMediaMime(base) || base === 'text/vtt';
}

export function isBlockedCrossSiteSiblingProbe(req: RouteRequest['req']): boolean {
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

export function pageAssetHeaders(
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

export function sendDeliverableNotModified(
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
