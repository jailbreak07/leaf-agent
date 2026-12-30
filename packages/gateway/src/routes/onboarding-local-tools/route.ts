import { cliProbeProfileKey } from '../../../../node/src/index.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import { isManagedRuntimeMode } from '../../managed-runtime.ts';
import { admitRoute, readEffectiveSettings, type RouteRequest } from '../context.ts';
import { canDeferBlankCliProfiles, nextCliObservationSeq } from '../onboarding-cli-models.ts';
import {
  INVENTORY_TTL_MS,
  fullScans,
  quickScans,
  recentScans,
  toCliSnapshots,
  type InventoryScan,
} from './scan-cache.ts';
import {
  defaultScanBudgetMs,
  type GatewayLocalToolsScanResult,
  type GatewayLocalToolsScanner,
} from './types.ts';

const CLI_ENV_READY_WAIT_BUDGET_MS = 4_000;

async function awaitCliEnvReadyBounded(promise: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), CLI_ENV_READY_WAIT_BUDGET_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readInventory(
  ctx: RouteRequest['ctx'],
  scan: GatewayLocalToolsScanner,
  quick: boolean,
  refresh: boolean,
): Promise<GatewayLocalToolsScanResult> {
  const { store } = ctx;
  const deadline = performance.now() + defaultScanBudgetMs(process.platform);
  // The recovered shell PATH may differ from the one used by the early quick scan,
  // but never block HTTP onboarding past client fetch timeouts if shell hydration stalls.
  let envReadySettled = true;
  if (!quick && ctx.cliEnvironmentReady) {
    envReadySettled = await awaitCliEnvReadyBounded(ctx.cliEnvironmentReady);
    if (!envReadySettled) {
      const invalidateOnHydrated = () => {
        fullScans.delete(store);
        quickScans.delete(store);
      };
      void ctx.cliEnvironmentReady.then(invalidateOnHydrated, invalidateOnHydrated);
    }
  }
  const cache = quick ? quickScans : fullScans;
  const previous = cache.get(store);
  const env = ctx.env ?? process.env;
  const now = ctx.now ?? Date.now;
  const profile = cliProbeProfileKey(env);
  if (previous && previous.path === env.PATH && previous.profile === profile) {
    if (previous.expiresAt === undefined && (!refresh || previous.refresh)) return previous.result;
    if (!refresh && previous.expiresAt !== undefined && previous.expiresAt > now()) return previous.result;
  }
  if (refresh && !quick) quickScans.delete(store);
  const entry: InventoryScan = {
    path: env.PATH,
    profile,
    refresh,
    result: scan({
      env,
      platform: process.platform,
      fetchImpl: ctx.fetchImpl,
      refresh,
      ...(quick
        ? {
            skipCliAuthProbe: true,
            deferBlankProfiles:
              !refresh && !isManagedRuntimeMode(env) && canDeferBlankCliProfiles(readEffectiveSettings(ctx)),
            localModelTimeoutMs: 350,
          }
        : {
            cliScanDeadlineMs: Math.max(0, Math.ceil(deadline - performance.now())),
            ...(process.platform === 'win32' ? { localModelTimeoutMs: 1_200 } : {}),
          }),
    }),
  };
  cache.set(store, entry);
  try {
    const result = await entry.result;
    // A forced scan or login may have superseded this one while it was running.
    if (cache.get(store) !== entry) return result;
    if (!envReadySettled) {
      cache.delete(store);
      return result;
    }
    entry.expiresAt = now() + INVENTORY_TTL_MS;
    if (!quick) {
      const at = Date.now();
      const seq = nextCliObservationSeq();
      recentScans.set(store, { at, seq, profile, clis: toCliSnapshots(result.codingClis, at, seq) });
    }
    return result;
  } catch (err) {
    if (cache.get(store) === entry) cache.delete(store);
    throw err;
  }
}

export async function handleOnboardingLocalToolsRoute(
  r: RouteRequest,
  scan: GatewayLocalToolsScanner,
): Promise<boolean> {
  const { ctx, res, pathname } = r;
  if (pathname !== '/api/onboarding/local-tools') return false;
  if (!admitRoute(r, ['GET'], 'owner', { sendAllow: true })) return true;

  try {
    const quick = r.url.searchParams.get('quick') === '1';
    const refresh = r.url.searchParams.get('refresh') === '1';
    const managed = isManagedRuntimeMode(ctx.env ?? process.env);
    const effectiveScan: GatewayLocalToolsScanner = managed
      ? (opts) => scan({ ...opts, skipCliAuthProbe: true, skipLocalModels: true })
      : scan;
    const result = await readInventory(ctx, effectiveScan, quick || managed, refresh);
    if (managed) {
      const codingClis = result.codingClis.map(
        ({ binaryPath: _bp, ideInstallPath: _ip, credential: _cred, ...rest }) => ({
          ...rest,
          credential: null,
        }),
      );
      sendJson(res, 200, {
        ok: true,
        managedRuntime: true,
        platform: result.platform,
        scannedAt: result.scannedAt,
        scanLatencyMs: result.scanLatencyMs,
        codingClis,
        localModels: [],
      });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  } catch (err: unknown) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    sendError(res, 500, 'LOCAL_TOOLS_SCAN_ERROR', msg);
    return true;
  }
}
