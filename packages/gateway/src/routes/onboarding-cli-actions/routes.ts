import { normalizeCliCatalogId } from '../../../../node/src/index.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import { isManagedRuntimeMode } from '../../managed-runtime.ts';
import {
  admitAuth,
  admitRoute,
  assertOriginCsrfHeaders,
  readJsonBody,
  safeDecodeURIComponent,
  sendCaughtRouteError,
  type RouteRequest,
} from '../context.ts';
import { startCliOnboardingActionJob } from './job-runner.ts';
import {
  cancelCliOnboardingActionJobAsync,
  getCliOnboardingActionJobAsync,
  submitCliOnboardingActionInput,
} from './job-store.ts';

export async function handleOnboardingCliActionRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, pathname } = r;

  if (
    isManagedRuntimeMode(ctx.env ?? process.env) &&
    (pathname === '/api/onboarding/cli-action' || pathname.startsWith('/api/onboarding/cli-action/'))
  ) {
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    const msg = '托管在线工作台不支持修改服务端 CLI 安装或登录状态';
    sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
    return true;
  }

  // 1. POST /api/onboarding/cli-action
  if (pathname === '/api/onboarding/cli-action') {
    if (!admitRoute(r, ['POST'], 'owner')) return true;

    try {
      const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 16 * 1024));
      const cliId = normalizeCliCatalogId(typeof body.cliId === 'string' ? body.cliId : '');
      const action = body.action === 'install' || body.action === 'login' ? body.action : null;
      if (!cliId || !action) {
        sendError(
          res,
          400,
          'BAD_REQUEST',
          'Invalid cliId or action (expected cliId in cli-claude-code|cli-codex|cli-antigravity|cli-opencode|cli-devin|cli-kimi|cli-pi and action in install|login)',
        );
        return true;
      }

      const job = await startCliOnboardingActionJob({
        ctx,
        cliId,
        action,
        workspaceDir: typeof body.workspaceDir === 'string' ? body.workspaceDir : undefined,
        deviceAuth: typeof body.deviceAuth === 'boolean' ? body.deviceAuth : undefined,
        clientLocality:
          body.clientLocality === 'remote' || body.clientLocality === 'local' ? body.clientLocality : undefined,
      });

      sendJson(res, 200, { ok: true, job });
      return true;
    } catch (err: unknown) {
      return sendCaughtRouteError(res, err, 'CLI_ACTION_ERROR', {
        formatMessage: (e) => redactSecrets(e instanceof Error ? e.message : String(e)),
      });
    }
  }

  return handleCliActionJobRoutes(r);
}

// Both route families address the same jobs. Preserve the pool's Allow header and error redaction.
export async function handleCliActionJobRoutes(
  r: RouteRequest,
  poolError?: (res: RouteRequest['res'], err: unknown, code: string) => true,
): Promise<boolean> {
  const { ctx, req, res, pathname } = r;
  const options = { sendAllow: !!poolError };
  const sendActionJobOrNotFound = (jobId: string, job: unknown): true => {
    if (!job) {
      sendError(res, 404, 'NOT_FOUND', `Unknown ${poolError ? 'runtime reauth' : 'CLI onboarding action'} job: ${jobId}`);
      return true;
    }
    sendJson(res, 200, { ok: true, job });
    return true;
  };

  // 2. GET /api/onboarding/cli-action/:jobId
  const statusMatch = /^\/api\/onboarding\/cli-action\/([^/]+)$/.exec(pathname);
  const statusAlias = /^\/api\/runtime-pools\/reauth\/([^/]+)$/.exec(pathname);
  if (statusMatch || statusAlias) {
    if (!admitRoute(r, ['GET'], 'owner', options)) return true;
    const jobId = safeDecodeURIComponent((statusMatch ?? statusAlias)![1]!);
    return sendActionJobOrNotFound(jobId, await getCliOnboardingActionJobAsync(ctx, jobId));
  }

  // 3. POST /api/onboarding/cli-action/:jobId/input (interactive auth code / callback URL submission)
  const inputMatch = /^\/api\/onboarding\/cli-action\/([^/]+)\/input$/.exec(pathname);
  const inputAlias = /^\/api\/runtime-pools\/reauth\/([^/]+)\/input$/.exec(pathname);
  if (inputMatch || inputAlias) {
    if (!admitRoute(r, ['POST'], 'owner', options)) return true;
    try {
      const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 16 * 1024));
      const rawInput =
        typeof body.input === 'string' ? body.input : typeof body.code === 'string' ? body.code : '';
      const jobId = safeDecodeURIComponent((inputMatch ?? inputAlias)![1]!);
      const result = submitCliOnboardingActionInput(ctx, jobId, rawInput);
      if (!result.ok) {
        sendError(res, result.status, result.code, result.error);
        return true;
      }
      sendJson(res, 200, { ok: true, job: result.job });
      return true;
    } catch (err: unknown) {
      if (poolError) return poolError(res, err, 'BAD_REQUEST');
      return sendCaughtRouteError(res, err, 'CLI_ACTION_INPUT_ERROR', {
        defaultStatus: 400,
        formatMessage: (e) => redactSecrets(e instanceof Error ? e.message : String(e)),
      });
    }
  }

  // 4. POST /api/onboarding/cli-action/:jobId/cancel
  const cancelMatch = /^\/api\/onboarding\/cli-action\/([^/]+)\/cancel$/.exec(pathname);
  const cancelAlias = /^\/api\/runtime-pools\/reauth\/([^/]+)\/cancel$/.exec(pathname);
  if (cancelMatch || cancelAlias) {
    if (!admitRoute(r, ['POST'], 'owner', options)) return true;
    try {
      assertOriginCsrfHeaders(req);
    } catch (err: unknown) {
      if (poolError) return poolError(res, err, 'CSRF_ORIGIN_DENIED');
      return sendCaughtRouteError(res, err, 'CSRF_ORIGIN_DENIED', {
        defaultStatus: 403,
        formatMessage: (e) => (e instanceof Error ? e.message : 'CSRF rejected'),
      });
    }
    const jobId = safeDecodeURIComponent((cancelMatch ?? cancelAlias)![1]!);
    return sendActionJobOrNotFound(jobId, await cancelCliOnboardingActionJobAsync(ctx, jobId));
  }

  return false;
}
