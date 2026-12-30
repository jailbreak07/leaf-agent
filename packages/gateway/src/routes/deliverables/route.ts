import { sendError } from '../../auth.ts';
import { readWorkFileView } from '../../deliverables.ts';
import { checkAuth, parseOptionalInt, safeDecodeURIComponent, type RouteRequest } from '../context.ts';
import { handleDeliverablePageReply, handleDeliverablePageState } from '../deliverables-page.ts';
import { sendCachedJson, sendNegotiatedJson } from '../response-cache.ts';
import { handleDeliverableHtmlPage, handleDeliverablePageAsset } from './page-and-assets.ts';
import {
  admitDeliverableReadOrSignInGate,
  resolveDeliverableWorkFileOpts,
  type DeliverableWorkFileOpts,
} from './policy.ts';
import { handleDeliverableMeta, handleDeliverableRaw } from './raw-and-meta.ts';
import { tryHandleRelativeSiblingRedirect } from './siblings.ts';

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
        const items = ctx.store.listHumanEmbeddedArtifacts({
          aliases: ctx.config.workPathAliases,
          ...query,
          lookahead: true,
          nowMs,
        });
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

  let resolvedWorkFileOpts: DeliverableWorkFileOpts | undefined;
  const getWorkFileOpts = () => {
    if (resolvedWorkFileOpts) return resolvedWorkFileOpts;
    resolvedWorkFileOpts = resolveDeliverableWorkFileOpts(ctx, url);
    return resolvedWorkFileOpts;
  };

  const delivPageAssetMatch = /^\/api\/deliverables\/([^/]+)\/([^/]+)\/page\/([^/]+)\/(.*)$/.exec(pathname);
  if (delivPageAssetMatch && (method === 'GET' || method === 'HEAD')) {
    return await handleDeliverablePageAsset(r, delivPageAssetMatch, getWorkFileOpts);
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
    if (delivSubMatch[3] === 'page') {
      return await handleDeliverableHtmlPage(r, decodedPath, version, workFileOpts);
    }
    return await handleDeliverableRaw(r, decodedPath, workFileOpts);
  }

  const delivMetaMatch = /^\/api\/deliverables\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (delivMetaMatch && method === 'GET') {
    return await handleDeliverableMeta(r, delivMetaMatch, getWorkFileOpts);
  }

  if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/api/deliverables/')) {
    if (tryHandleRelativeSiblingRedirect(r, getWorkFileOpts)) return true;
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
