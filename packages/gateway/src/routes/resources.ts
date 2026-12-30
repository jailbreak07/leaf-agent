import { buildGatewayResourcesPayload, normalizeResourcesRange } from '../../../store/src/index.ts';
import { sendJson } from '../auth.ts';
import { MANAGED_RUNTIME_HOST_LABEL, isManagedRuntimeMode } from '../managed-runtime.ts';
import { checkAuth, parseOptionalInt, type RouteRequest } from './context.ts';
import { buildMonitorSpendAsync, DEFAULT_SPEND_WINDOW, SPEND_WINDOWS } from './monitor-spend.ts';
import { collectResourcesTelemetry } from './resources/telemetry.ts';

export {
  RESOURCES_CACHE_TTL_MS,
  type ExecProbeFn,
  type ProcessSample,
  type ProjectWorkerRow,
  type ResourceMetric,
  type ResourcesTelemetryProbes,
  type ResourcesTelemetrySnapshot,
  type ServiceSliceRow,
} from './resources/types.ts';

export {
  defaultReadDarwinAvailableMem,
  defaultSampleProcesses,
  defaultStatfs,
  parseDarwinVmStatAvailableBytes,
  resolveStateDbFilePath,
  runGit,
} from './resources/probes.ts';

export {
  clearResourcesCache,
  collectResourcesTelemetry,
  invalidateResourcesSnapshotCache,
  prewarmResourcesCpuSnapshot,
} from './resources/telemetry.ts';

export async function handleResources(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;
  if (method !== 'GET' || pathname !== '/api/resources') return false;
  if (!checkAuth(ctx, req, res, 'read')) return true;

  const now = ctx.now?.() ?? Date.now();
  const range = normalizeResourcesRange(url.searchParams.get('range'));
  const winSpec = SPEND_WINDOWS.get(range) ?? DEFAULT_SPEND_WINDOW;
  const [spend, telemetry] = await Promise.all([
    buildMonitorSpendAsync(ctx.store, winSpec, now),
    collectResourcesTelemetry(ctx),
  ]);
  const health = ctx.store.getHealth();
  const basePayload = buildGatewayResourcesPayload(ctx.store.db, {
    now,
    range,
    canonicalDeliverableHost: ctx.config.canonicalDeliverableHost,
    availableModels: ctx.config.availableModels,
    defaultModel: ctx.config.defaultModel,
    openIssuesCount: health.openIssuesCount,
    cursor: url.searchParams.get('cursor'),
    limit: parseOptionalInt(url.searchParams.get('limit')),
    spend: {
      window: winSpec.id,
      billedCostCents: spend.billedCostCents,
      subscriptionEstimatedCents: spend.subscriptionEstimatedCents,
      estimatedEquivalentCents: spend.estimatedEquivalentCents,
      lifetimeSpentCents: spend.lifetimeSpentCents,
      byModel: spend.byModel,
      byActor: spend.byActor,
    },
  });

  const managed = isManagedRuntimeMode(ctx.env ?? process.env);
  const sanitizedPayload = (() => {
    if (!managed) return basePayload;
    const rawMachines = Array.isArray(basePayload.machines) ? basePayload.machines : [];
    const machines = rawMachines.map((m) =>
      m && typeof m === 'object'
        ? { ...(m as Record<string, unknown>), id: 'managed', host: MANAGED_RUNTIME_HOST_LABEL }
        : m,
    );
    const rawActors = basePayload.actors as { items?: unknown[] } | undefined;
    const actors =
      rawActors && typeof rawActors === 'object' && Array.isArray(rawActors.items)
        ? {
            ...rawActors,
            items: rawActors.items.map((item) =>
              item && typeof item === 'object' ? { ...(item as Record<string, unknown>), work_dir: null } : item,
            ),
          }
        : basePayload.actors;
    return {
      ...basePayload,
      managedRuntime: true,
      machines,
      actors,
    };
  })();

  const { snapshot, cached } = telemetry;
  const sanitizedBlocks = managed
    ? {
        ...snapshot.blocks,
        host: {
          ...snapshot.blocks.host,
          hostname: MANAGED_RUNTIME_HOST_LABEL,
        },
      }
    : snapshot.blocks;
  sendJson(res, 200, {
    ...sanitizedPayload,
    cached,
    ttlMs: snapshot.ttlMs,
    sampledAt: snapshot.sampledAt,
    verdict: snapshot.verdict,
    blocks: sanitizedBlocks,
  });
  return true;
}
