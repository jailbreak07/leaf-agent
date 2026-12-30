import { rejectOverBudget } from './workspace-budget.ts';
import { redactSecrets } from '../../../platform/src/index.ts';
import { inferRecordKind, validateHttpSearchParams } from '../../../store/src/index.ts';
import { sendError, sendJson } from '../auth.ts';
import {
  checkAuth,
  parseOptionalInt,
  readJsonBody,
  type RouteRequest,
} from './context.ts';
import { invalidateResponseCacheDomain, sendNegotiatedJson } from './response-cache.ts';
import { parseInlineResolveRequestsBody } from './issues-verbs.ts';
import { handleAutopilot } from './autopilot.ts';
import { handleChannelsRoutes } from './channels.ts';
import { handleDesktopUpdateRoute } from './desktop-update.ts';
import { handleOnboardingRoutes } from './onboarding.ts';
import { applyRuntimeModeToActorModel, handleSettingsRoute } from './settings.ts';
import { invalidateSyncReadDomains } from './sync-and-sse.ts';
import { getSyncEpoch } from './sync-vnext-compat.ts';

export { applyRuntimeModeToActorModel };

type EpochInput = { provided: boolean; value?: string; invalid?: boolean };

function readDbEpochInput(req: RouteRequest['req'], body: Record<string, unknown>): EpochInput {
  const rawHeader = req.headers['x-leaf-db-epoch'];
  const headerValues = Array.isArray(rawHeader) ? rawHeader : rawHeader === undefined ? [] : [rawHeader];
  const bodyHasEpoch = Object.prototype.hasOwnProperty.call(body, 'dbEpoch');
  const values: string[] = [];

  for (const raw of headerValues) {
    if (typeof raw !== 'string' || !raw.trim()) return { provided: true, invalid: true };
    values.push(raw.trim());
  }
  if (bodyHasEpoch) {
    if (typeof body.dbEpoch !== 'string' || !body.dbEpoch.trim()) return { provided: true, invalid: true };
    values.push(body.dbEpoch.trim());
  }
  if (values.length === 0) return { provided: false };
  const first = values[0]!;
  return { provided: true, value: first, invalid: values.some(value => value !== first) };
}

function isBrowserMutationRequest(req: RouteRequest['req']): boolean {
  return Boolean(req.headers.origin || req.headers['sec-fetch-site'] || req.headers.cookie);
}

function rejectStaleSayEpoch(r: RouteRequest, body: Record<string, unknown>): boolean {
  const { ctx, req, res } = r;
  const currentDbEpoch = getSyncEpoch(ctx.store).dbEpoch;
  const supplied = readDbEpochInput(req, body);
  if (supplied.invalid) {
    sendError(res, 400, 'INVALID_ARGUMENT', 'Expected one non-empty dbEpoch in the body or X-Leaf-Db-Epoch header');
    return true;
  }
  if (supplied.provided && supplied.value !== currentDbEpoch) {
    sendError(res, 409, 'DB_EPOCH_MISMATCH', 'Workspace changed. Reload before sending.', { dbEpoch: currentDbEpoch });
    return true;
  }
  // Requests from an old browser tab cannot identify which workspace they loaded.
  // Keep non-browser/headless callers compatible while requiring browser mutations
  // to carry the epoch learned from /api/bootstrap or /api/sync.
  if (!supplied.provided && isBrowserMutationRequest(req)) {
    sendError(res, 409, 'DB_EPOCH_REQUIRED', 'Reload the page before sending.', { dbEpoch: currentDbEpoch });
    return true;
  }
  return false;
}

function isTerminalActorPostError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };
  const msg = typeof e.message === 'string' ? e.message : '';
  return (
    (e.code === 'FAILED_PRECONDITION' && /terminal actor/i.test(msg)) ||
    /Cannot post inbox message to terminal actor/i.test(msg)
  );
}

export async function handleFeedAndOverview(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;

  // 7. Generic user input: POST /api/say (Owner-only: posts senderId='user' to root/actors & may resolveRequests)
  if (method === 'POST' && pathname === '/api/say') {
    if (!checkAuth(ctx, req, res, 'owner')) return true;
    const body = await readJsonBody(req, ctx.config.maxBodyBytes);
    if (rejectStaleSayEpoch(r, body)) return true;
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim()) { sendError(res, 400, 'BAD_REQUEST', 'text is required'); return true; }
    const targetActorId = typeof body.to === 'string' && body.to.trim() ? body.to.trim() : 'root';
    const clientMutationId =
      typeof body.clientMutationId === 'string' && body.clientMutationId.trim()
        ? body.clientMutationId.trim() : undefined;
    const refId = typeof body.about === 'string' ? body.about : null;
    const replyTo = typeof body.replyTo === 'string' && body.replyTo.trim() ? body.replyTo.trim() : null;
    const parsedResolves = parseInlineResolveRequestsBody(body);
    if (parsedResolves.error) {
      sendError(res, 400, 'BAD_REQUEST', parsedResolves.error);
      return true;
    }
    if (rejectOverBudget(r, targetActorId)) return true;
    const resolveRequests = parsedResolves.bindings;
    let posted: { inboxSeq: number; syncSeq: number; targetActorId?: string };
    try {
      posted = await ctx.bridge.postInbox({
        targetActorId, senderId: 'user', kind: 'user_message', refId, readUrgency: 'now',
        ...(replyTo ? { replyTo } : {}),
        ...(resolveRequests.length > 0 ? { resolveRequests } : {}),
        ...(clientMutationId ? { dedupKey: `cmid:${clientMutationId}` } : {}),
        payload: {
          text,
          replyTo,
          ...(body.noInterrupt === true ? { noInterrupt: true } : {}),
          images: Array.isArray(body.images) ? body.images : [],
          files: Array.isArray(body.files) ? body.files : [],
          ...(clientMutationId ? { clientMutationId } : {}),
        },
      });
    } catch (err) {
      if (isTerminalActorPostError(err)) {
        const rawData = err && typeof err === 'object' && 'data' in err ? (err as { data?: unknown }).data : null;
        const actorStatus =
          (rawData && typeof rawData === 'object' && typeof (rawData as { status?: unknown }).status === 'string'
            ? (rawData as { status: string }).status
            : /\(status=([a-z_]+)\)/i.exec(err instanceof Error ? err.message : '')?.[1]) ?? undefined;
        sendError(
          res,
          409,
          'ACTOR_TERMINATED',
          err instanceof Error && err.message.trim()
            ? err.message
            : `Cannot post inbox message to terminal actor ${targetActorId}`,
          { targetActorId, ...(actorStatus ? { actorStatus } : {}) },
        );
        return true;
      }
      throw err;
    }
    let lastSyncSeq = posted.syncSeq;
    if (refId?.trim() || resolveRequests.length > 0) invalidateResponseCacheDomain(ctx.store, 'issues');
    invalidateSyncReadDomains(ctx.store);
    sendJson(res, 200, {
      ok: true, input: `inbox:${posted.inboxSeq}`, inboxSeq: posted.inboxSeq,
      targetActorId, seq: lastSyncSeq, ...(clientMutationId ? { clientMutationId } : {}),
    });
    return true;
  }

  // 9. Record cold read: GET /api/record/:name
  const recordMatch = /^\/api\/record\/([^/]+)$/.exec(pathname);
  if (recordMatch && method === 'GET') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    let name: string;
    try { name = decodeURIComponent(recordMatch[1]); }
    catch { sendError(res, 400, 'BAD_REQUEST', 'Malformed record name encoding'); return true; }
    const from = parseOptionalInt(url.searchParams.get('from'));
    const lines = url.searchParams.get('lines') ?? undefined;
    const quoteParam = url.searchParams.get('quote');
    const quote = quoteParam === '1' || quoteParam === 'true';
    const record = ctx.store.readRecord(name, { from, lines, quote });
    if (!record) {
      const kind = inferRecordKind(name);
      const reason = /^(?:input|message|note)\d+$/.test(name) ? 'not_present_in_store' : 'record_not_found';
      const message = `Record not found: ${name}`;
      sendJson(res, 404, {
        found: false, id: name, name, kind, reason, code: 'NOT_FOUND', message,
        error: { code: 'NOT_FOUND', message },
      });
      return true;
    }
    await sendNegotiatedJson(req, res, 200, record);
    return true;
  }

  // 10. Full-text search (FTS5 lexical v2 + streaming rg + RRF): GET /api/search
  if (method === 'GET' && pathname === '/api/search') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const q = url.searchParams.get('q') ?? '';
    const limit = parseOptionalInt(url.searchParams.get('limit')) ?? 20;
    const scope = url.searchParams.get('scope');
    const cursor = url.searchParams.get('cursor');
    const rawGlobs = url.searchParams.getAll('glob');
    const rawPaths = url.searchParams.getAll('path');
    const context = parseOptionalInt(url.searchParams.get('context'));
    const authorizedRoots = ctx.store.getAuthorizedSearchRoots(ctx.config.workFileRoots, ctx.env);
    const validated = validateHttpSearchParams(rawPaths, rawGlobs, authorizedRoots);
    if (!validated.ok) { sendError(res, validated.status, validated.code, validated.message); return true; }
    const abortController = new AbortController();
    const onReqAborted = () => abortController.abort();
    const onReqClose = () => {
      if (!req.complete) abortController.abort();
    };
    const onResClose = () => {
      if (!res.writableEnded && !res.writableFinished) abortController.abort();
    };
    if (res.destroyed && !res.writableEnded) {
      abortController.abort();
      return true;
    }
    req.on('aborted', onReqAborted);
    req.on('close', onReqClose);
    res.on('close', onResClose);
    try {
      const resPayload = await ctx.store.searchAsync(q, limit, scope, {
        cursor,
        consoleFeed: url.searchParams.get('view') === 'console',
        word: url.searchParams.get('word') === '1' || url.searchParams.get('word') === 'true',
        fixed: url.searchParams.get('fixed') === '1' || url.searchParams.get('fixed') === 'true',
        ignoreCase: url.searchParams.get('ignoreCase') === '1' || url.searchParams.get('ignoreCase') === 'true',
        ...(validated.globs.length > 0 ? { globs: validated.globs } : {}),
        ...(validated.paths.length > 0 ? { paths: validated.paths } : {}),
        ...(context !== undefined ? { context } : {}),
        allWorkspaces: url.searchParams.get('allWorkspaces') === '1',
        allowCwdFallback: false,
        allowedRoots: authorizedRoots,
        extraRoots: authorizedRoots,
        signal: abortController.signal,
      });
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) return true;
      const safePayload = {
        ...resPayload,
        hits: resPayload.hits.map((hit) => ({
          ...hit,
          title: redactSecrets(hit.title),
          snippet: redactSecrets(hit.snippet),
          ...(typeof hit.issue_title === 'string' ? { issue_title: redactSecrets(hit.issue_title) } : {}),
        })),
      };
      await sendNegotiatedJson(req, res, 200, safePayload);
      return true;
    } finally {
      req.off('aborted', onReqAborted);
      req.off('close', onReqClose);
      res.off('close', onResClose);
    }
  }

  // 11. Settings, Desktop Update Check & Onboarding
  if (pathname === '/api/autopilot') return handleAutopilot(r);
  if (pathname === '/api/settings') return handleSettingsRoute(r);
  if (pathname === '/api/settings/channels' || pathname.startsWith('/api/settings/channels/')) {
    return handleChannelsRoutes(r);
  }
  if (pathname === '/api/desktop/update-check' || pathname === '/api/desktop/update-drain') {
    return handleDesktopUpdateRoute(r);
  }
  if (
    pathname === '/api/onboarding/discovery' ||
    pathname === '/api/onboarding/status' ||
    pathname === '/api/onboarding/local-tools' ||
    pathname === '/api/onboarding/verify-provider' ||
    pathname === '/api/onboarding/cli-models' ||
    pathname === '/api/onboarding/cli-history' ||
    pathname === '/api/onboarding/cli-history/import' ||
    pathname === '/api/onboarding/cli-action' ||
    pathname.startsWith('/api/onboarding/cli-action/') ||
    pathname === '/api/settings/provider-models' ||
    pathname === '/api/settings/provider-keys' ||
    pathname.startsWith('/api/settings/provider-keys/')
  ) {
    return handleOnboardingRoutes(r);
  }

  return false;
}
