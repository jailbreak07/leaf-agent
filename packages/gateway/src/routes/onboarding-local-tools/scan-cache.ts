import {
  cliCatalogIdToShortId,
  cliProbeProfileKey,
  shortIdToCliCatalogId,
  type CanonicalCliCatalogId,
  type CodingCliDiscovery,
} from '../../../../node/src/index.ts';
import type { RouteRequest } from '../context.ts';
import {
  nextCliObservationSeq,
  readRecentCliProbeSnapshot,
  registerRecentCliScanProbeListener,
  type CliModelsProbeResult,
} from '../onboarding-cli-models.ts';
import { scanGatewayLocalTools } from './scanner.ts';
import {
  CLI_DISPLAY_NAMES,
  type CliSnapshot,
  type GatewayLocalCodingCliEntry,
  type GatewayLocalToolsScanResult,
} from './types.ts';

const RECENT_CLI_SCAN_TTL_MS = 5 * 60 * 1_000;
export const INVENTORY_TTL_MS = 15_000;

export interface InventoryScan {
  result: Promise<GatewayLocalToolsScanResult>;
  path: string | undefined;
  profile: string;
  refresh: boolean;
  expiresAt?: number;
}

export const recentScans = new WeakMap<
  RouteRequest['ctx']['store'],
  { at: number; seq: number; profile: string; clis: CliSnapshot[] }
>();

// Keep the HTTP inventory separate from the longer-lived runtime-switch guard.
// A cache hit must never advance the guard's observation time.
export const quickScans = new WeakMap<RouteRequest['ctx']['store'], InventoryScan>();
export const fullScans = new WeakMap<RouteRequest['ctx']['store'], InventoryScan>();

export function toCliSnapshots(
  clis: readonly GatewayLocalCodingCliEntry[],
  at: number,
  seq: number,
): CliSnapshot[] {
  return clis.map(({ id, name, binaryPath, readiness, version }) => ({
    id,
    name,
    binaryPath,
    readiness,
    version,
    at,
    seq,
  }));
}

export function invalidateRecentCliScan(
  store: RouteRequest['ctx']['store'] | null | undefined,
  _cliId?: CanonicalCliCatalogId,
): void {
  if (!store) return;
  recentScans.delete(store);
  quickScans.delete(store);
  fullScans.delete(store);
}

export function syncRecentCliScanWithProbe(
  store: RouteRequest['ctx']['store'] | null | undefined,
  result: CliModelsProbeResult,
  probedAt: number = Date.now(),
  seq: number = nextCliObservationSeq(),
): void {
  if (!store || result.preview === true) return;
  const recent = recentScans.get(store);
  if (!recent || Date.now() - recent.at >= RECENT_CLI_SCAN_TTL_MS) return;

  const idx = recent.clis.findIndex((c) => c.id === result.cliId);
  const existing = idx >= 0 ? recent.clis[idx] : undefined;
  const existingAt = existing?.at ?? recent.at;
  const existingSeq = existing?.seq ?? recent.seq;
  if (probedAt < existingAt || (probedAt === existingAt && seq < existingSeq)) return;

  if (result.installationState === 'not_found') {
    fullScans.delete(store);
    quickScans.delete(store);
    if (idx >= 0) recent.clis.splice(idx, 1);
    return;
  }

  let nextReadiness: GatewayLocalCodingCliEntry['readiness'] | null = null;
  if (result.installationState === 'unsupported') {
    nextReadiness = 'unsupported';
  } else if (result.authState === 'authenticated') {
    nextReadiness = 'ready';
  } else if (result.authState === 'unauthenticated') {
    nextReadiness = 'needs_sign_in';
  } else if (
    result.authState === 'unknown' &&
    result.installationState === 'available' &&
    existing?.readiness === 'unsupported'
  ) {
    nextReadiness = 'unknown';
  }
  if (!nextReadiness) return;
  if (existing?.readiness !== nextReadiness) fullScans.delete(store);

  const shortId = cliCatalogIdToShortId(result.cliId);
  const nextEntry: CliSnapshot = {
    id: result.cliId,
    name: existing?.name || CLI_DISPLAY_NAMES[shortId] || result.cliId,
    binaryPath: result.binaryPath ?? existing?.binaryPath ?? '',
    version: result.version !== undefined ? result.version : (existing?.version ?? null),
    readiness: nextReadiness,
    at: probedAt,
    seq,
  };
  if (idx >= 0) {
    recent.clis[idx] = nextEntry;
  } else {
    recent.clis.push(nextEntry);
  }
}

registerRecentCliScanProbeListener(syncRecentCliScanWithProbe, (ctx, id) => {
  const scan = fullScans.get(ctx.store);
  if (
    !scan?.expiresAt ||
    scan.expiresAt <= (ctx.now ?? Date.now)() ||
    scan.path !== (ctx.env ?? process.env).PATH ||
    scan.profile !== cliProbeProfileKey(ctx.env)
  ) {
    return;
  }
  const inventory = recentScans.get(ctx.store);
  if (!inventory) return;
  const cli = inventory.clis.find((c) => c.id === id);
  if (!cli) return 'not_found';
  if (cli.readiness === 'needs_sign_in' || cli.readiness === 'unsupported') return cli.readiness;
});

export async function checkCliRuntimeReadiness(
  ctx: RouteRequest['ctx'],
  shortCliId: string,
): Promise<{ code: string; message: string } | null> {
  const cliId = shortIdToCliCatalogId(shortCliId as CodingCliDiscovery['id']);
  if (!cliId) return null;
  const fallbackName = CLI_DISPLAY_NAMES[shortCliId as CodingCliDiscovery['id']] ?? shortCliId;
  const evaluateEntry = (entry: CliSnapshot | undefined): { code: string; message: string } | null => {
    if (!entry) return null;
    const label = entry.name || fallbackName;
    if (entry.readiness === 'needs_sign_in') {
      // The next inventory request may follow an external sign-in.
      fullScans.delete(ctx.store);
      return {
        code: 'CLI_NOT_SIGNED_IN',
        message: `${label} 需登录，请先在运行 Leaf 的电脑上完成登录后再切换。`,
      };
    }
    if (entry.readiness === 'unsupported') {
      return {
        code: 'CLI_UNSUPPORTED',
        message: `${label} 暂不支持作为激活运行工具，请先安装独立命令行工具或选择已就绪的引擎。`,
      };
    }
    return null;
  };

  let recent = recentScans.get(ctx.store);
  if (
    recent &&
    (Date.now() - recent.at >= RECENT_CLI_SCAN_TTL_MS || recent.profile !== cliProbeProfileKey(ctx.env))
  ) {
    recent = undefined;
  }
  if (!recent && ctx.scanLocalOnboardingTools) {
    try {
      const scanned = await ctx.scanLocalOnboardingTools({
        env: ctx.env ?? process.env,
        platform: process.platform,
        skipLocalModels: true,
      });
      const at = Date.now();
      const seq = nextCliObservationSeq();
      recent = {
        at,
        seq,
        profile: cliProbeProfileKey(ctx.env),
        clis: toCliSnapshots(scanned.codingClis, at, seq),
      };
      recentScans.set(ctx.store, recent);
    } catch {
      // Best-effort guard; avoid failing unrelated saves on scanner error.
    }
  }
  const fromScan = recent?.clis.find((c) => c.id === cliId);
  const probed = readRecentCliProbeSnapshot(ctx, cliId);
  const scanAt = fromScan?.at ?? recent?.at ?? 0;
  const scanSeq = fromScan?.seq ?? recent?.seq ?? 0;
  const probeIsFresher =
    probed !== null &&
    (probed.probedAt > scanAt || (probed.probedAt === scanAt && probed.seq > scanSeq));

  if (fromScan && !probeIsFresher) return evaluateEntry(fromScan);

  if (probed && (!fromScan || probeIsFresher)) {
    const label = fromScan?.name || fallbackName;
    if (probed.installationState === 'unsupported') {
      return {
        code: 'CLI_UNSUPPORTED',
        message: `${label} 暂不支持作为激活运行工具，请先安装独立命令行工具或选择已就绪的引擎。`,
      };
    }
    if (probed.authState === 'unauthenticated') {
      return {
        code: 'CLI_NOT_SIGNED_IN',
        message: `${label} 需登录，请先在运行 Leaf 的电脑上完成登录后再切换。`,
      };
    }
    if (probed.authState === 'authenticated') {
      return null;
    }
    if (fromScan && !(fromScan.readiness === 'unsupported' && probed.installationState === 'available')) {
      return evaluateEntry(fromScan);
    }
    return null;
  }

  return evaluateEntry(fromScan);
}

export async function getDiagnosticClis(ctx: RouteRequest['ctx']): Promise<readonly CliSnapshot[]> {
  const recent = recentScans.get(ctx.store);
  if (recent && recent.profile === cliProbeProfileKey(ctx.env) && Date.now() - recent.at < 60_000) return recent.clis;
  const scan = ctx.scanLocalOnboardingTools ?? scanGatewayLocalTools;
  return (await scan({ env: ctx.env, skipCliAuthProbe: true, skipLocalModels: true })).codingClis;
}
