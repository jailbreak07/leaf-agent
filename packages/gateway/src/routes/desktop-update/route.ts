import { sendError, sendJson } from '../../auth.ts';
import {
  admitAuth, checkAuth, getEphemeralUiState, readJsonBody, readEffectiveSettings, sendCaughtRouteError,
  type RouteContext,
  type RouteRequest,
} from '../context.ts';
import { parseSemver } from './manifest.ts';
import { checkDesktopUpdate } from './check.ts';

export async function handleDesktopUpdateRoute(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;
  if (pathname === '/api/desktop/update-drain') {
    const uiState = getEphemeralUiState(ctx.store);
    if (method === 'GET') {
      if (!admitAuth(ctx, req, res, 'read')) return true;
      const gate = await ctx.bridge.getExecutionGate();
      const draining = Boolean(uiState.updateDraining || gate.updateDraining);
      sendJson(res, 200, {
        ok: true,
        draining,
        nodePaused: Boolean(gate.nodePaused),
        panicEngaged: Boolean(gate.panicEngaged),
      });
      return true;
    }
    if (method !== 'PUT') {
      res.setHeader('Allow', 'GET, PUT');
      sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Only GET and PUT are supported for /api/desktop/update-drain');
      return true;
    }
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req, 16 * 1024);
    } catch (err) {
      return sendCaughtRouteError(res, err, 'BAD_REQUEST');
    }
    if (typeof body.draining !== 'boolean') {
      sendError(res, 400, 'BAD_REQUEST', 'Field "draining" must be a boolean');
      return true;
    }
    const draining = body.draining;
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 120).toLowerCase() : undefined;
    const panic = reason === 'panic_stop' || reason?.startsWith('panic_stop:');
    try {
      // Panic and desktop node holds must reach Kernel in both modes. Only a
      // software update drain can stay local to the inline runner, allowing
      // worker handoffs to finish while holding new user messages and timers.
      // A stale panic latch can survive a desktop pause. When settings already
      // record that panic was cleared, engage node_paused first, then clear the
      // desktop latch so the node remains paused throughout both RPCs.
      let gateRes: Awaited<ReturnType<RouteContext['bridge']['setExecutionGate']>> | undefined;
      const pauseWithClearedPanic =
        reason === 'node_paused' && draining && readEffectiveSettings(ctx)['desktop.panicEngaged'] === false;
      if (pauseWithClearedPanic) {
        gateRes = await ctx.bridge.setExecutionGate({ draining, reason });
        gateRes = await ctx.bridge.setExecutionGate({ draining: false, reason: 'desktop_execution_gate' });
      } else if (!ctx.onUpdateDrainChange || panic || reason === 'desktop_execution_gate'
        || reason === 'node_paused' || reason === 'node_resumed') {
        gateRes = await ctx.bridge.setExecutionGate({ draining, reason });
      }
      const hookRes = await ctx.onUpdateDrainChange?.({
        draining,
        reason: panic ? 'panic_stop' : reason,
      });
      uiState.updateDraining = hookRes?.draining ?? gateRes?.updateDraining ?? draining;
      const activeTurnCount = hookRes?.activeTurnCount ?? gateRes?.activeTurnCount;
      const effectiveDraining = Boolean(uiState.updateDraining || gateRes?.updateDraining === true);
      sendJson(res, 200, {
        ok: true,
        draining: effectiveDraining,
        ...(gateRes?.nodePaused !== undefined ? { nodePaused: gateRes.nodePaused } : {}),
        ...(gateRes?.panicEngaged !== undefined ? { panicEngaged: gateRes.panicEngaged } : {}),
        ...(activeTurnCount !== undefined ? { activeTurnCount } : {}),
      });
      return true;
    } catch (err) {
      return sendCaughtRouteError(res, err, 'INTERNAL_ERROR');
    }
  }
  if (pathname !== '/api/desktop/update-check') return false;
  if (method !== 'GET') {
    sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Only GET is supported for /api/desktop/update-check');
    return true;
  }
  if (!checkAuth(ctx, req, res, 'read')) return true;

  const forceRaw = url.searchParams.get('force')?.trim().toLowerCase();
  const force = forceRaw === '1' || forceRaw === 'true';
  const os = url.searchParams.get('platform')?.toLowerCase();
  const cpu = url.searchParams.get('arch')?.toLowerCase();
  const platform = os === 'macos' ? 'darwin' : os === 'windows' ? 'win32' : os;
  const arch = cpu === 'aarch64' ? 'arm64' : cpu === 'x86_64' ? 'x64' : cpu;
  const currentVersion = url.searchParams.get('currentVersion') ?? undefined;
  if ((platform !== undefined && platform !== 'darwin' && platform !== 'win32' && platform !== 'linux') ||
      (arch !== undefined && arch !== 'arm64' && arch !== 'x64') ||
      (currentVersion !== undefined && (currentVersion.length > 128 || !parseSemver(currentVersion)))) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid desktop platform, arch or currentVersion');
    return true;
  }
  const result = await checkDesktopUpdate(ctx, { force, platform, arch, currentVersion });
  sendJson(res, 200, result);
  return true;
}
