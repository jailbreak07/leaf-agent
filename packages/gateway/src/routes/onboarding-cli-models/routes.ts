import {
  cliCatalogIdToShortId,
  normalizeCliCatalogId,
  resolveCodingCliBinaryPath,
  resolvePlatformScanEnv,
} from '../../../../node/src/index.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import { isManagedRuntimeMode } from '../../managed-runtime.ts';
import { admitRoute, readJsonBody, sendCaughtRouteError, type RouteRequest } from '../context.ts';
import {
  getLookupUnavailableCli,
  getRecentCliScanProbeListener,
  nextCliObservationSeq,
  readRecentCliProbeSnapshot,
} from './cache.ts';
import { resolveCliModelsCatalog } from './catalog-resolver.ts';
import { buildFallbackResult } from './env-and-normalize.ts';
import type { CliModelsProbeResult } from './types.ts';

export async function handleOnboardingCliModelsRoute(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, pathname } = r;
  if (pathname !== '/api/onboarding/cli-models') return false;

  if (!admitRoute(r, ['POST'], 'owner')) return true;

  const reqAbort = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) reqAbort.abort();
  };
  res.on('close', onResClose);

  try {
    const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 32 * 1024));
    if (reqAbort.signal.aborted || res.writableEnded || res.destroyed) return true;
    const cliId = normalizeCliCatalogId(typeof body.cliId === 'string' ? body.cliId : '');
    if (!cliId) {
      sendError(
        res,
        400,
        'BAD_REQUEST',
        'Unsupported or missing cliId (expected cli-claude-code|cli-codex|cli-antigravity|cli-opencode|cli-devin|cli-kimi|cli-pi)',
      );
      return true;
    }

    // Never treat a quick scan's unknown authentication as signed out. Explicit
    // retries and final launch verification must still see external logins.
    if (body.refresh !== true && body.preflight !== true) {
      const blocked = getLookupUnavailableCli()?.(ctx, cliId);
      if (blocked) {
        sendJson(res, 200, buildFallbackResult(cliId, ctx.env ?? process.env, 0, blocked === 'needs_sign_in'
          ? { installationState: 'available', authState: 'unauthenticated' }
          : { installationState: blocked }));
        return true;
      }
    }
    // Existing PATH hits can start immediately. Wait for shell recovery
    // only for missing binaries or the final forced live verification.
    if (ctx.cliEnvironmentReady && (body.refresh === true || body.preflight === true ||
        !resolveCodingCliBinaryPath(cliCatalogIdToShortId(cliId), resolvePlatformScanEnv(ctx.env ?? process.env, undefined), process.platform))) {
      await Promise.race([
        ctx.cliEnvironmentReady,
        new Promise<void>((resolve) => {
          if (reqAbort.signal.aborted) resolve();
          else reqAbort.signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      ]);
      if (reqAbort.signal.aborted || res.writableEnded || res.destroyed) return true;
    }
    const managed = isManagedRuntimeMode(ctx.env ?? process.env);
    const result = await resolveCliModelsCatalog({
      cliId,
      workspaceDir: !managed && typeof body.workspaceDir === 'string' ? body.workspaceDir : undefined,
      refresh: body.refresh === true,
      catalogMode: body.catalogMode === 'preview' || body.catalogMode === 'revalidate' ? body.catalogMode : undefined,
      preflight: body.preflight === true,
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
      signal: reqAbort.signal,
      env: ctx.env,
      probeCliModels: ctx.probeCliModels,
    });
    if (reqAbort.signal.aborted || res.writableEnded || res.destroyed) return true;
    if (ctx.store && result.preview !== true && !result.cached) {
      const freshSnap = readRecentCliProbeSnapshot(ctx, cliId);
      getRecentCliScanProbeListener()?.(
        ctx.store,
        result,
        freshSnap?.probedAt ?? Date.now(),
        freshSnap?.seq ?? nextCliObservationSeq(),
      );
    }
    if (managed) {
      const { binaryPath: _bp, ...sanitizedResult } = result as CliModelsProbeResult & { binaryPath?: unknown };
      sendJson(res, 200, sanitizedResult);
      return true;
    }
    sendJson(res, 200, result);
    return true;
  } catch (err: unknown) {
    if (reqAbort.signal.aborted || res.writableEnded || res.destroyed) return true;
    return sendCaughtRouteError(res, err, 'CLI_MODELS_ERROR', {
      formatMessage: (e) => redactSecrets(e instanceof Error ? e.message : String(e)),
    });
  } finally {
    res.off('close', onResClose);
  }
}
