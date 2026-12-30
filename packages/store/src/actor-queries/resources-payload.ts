import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_ACTOR_PAGE_LIMIT,
  MAX_ACTOR_PAGE_LIMIT,
  classifyModelProvider,
  queryActorAggregateSummary,
  queryActorPage,
} from './pagination-and-summary.ts';
import {
  RESOURCES_RANGE_MS,
  hasAnySpendLedgerRows,
  normalizeResourcesRange,
  readActorLifetimeRows,
  readLedgerSpendFallback,
  readTombstoneLifetimeRows,
  sumCents,
  type GatewayResourcesSpendInput,
} from './resources-spend.ts';

export function buildGatewayResourcesPayload(
  db: DatabaseSync,
  opts: {
    now?: number;
    range?: string;
    canonicalDeliverableHost?: string;
    availableModels?: readonly string[];
    defaultModel?: string | null;
    openIssuesCount: number;
    cursor?: string | null;
    limit?: number;
    spend?: GatewayResourcesSpendInput;
  },
): Record<string, unknown> {
  const now = opts.now ?? Date.now();
  const range = normalizeResourcesRange(opts.range);
  const rangeMs = RESOURCES_RANGE_MS[range];
  const cutoff = rangeMs !== null ? Math.floor(now - rangeMs) : null;

  const summary = queryActorAggregateSummary(db);
  const actorPage = queryActorPage(db, {
    cursor: opts.cursor,
    limit: opts.limit,
    defaultLimit: DEFAULT_ACTOR_PAGE_LIMIT,
    maxLimit: MAX_ACTOR_PAGE_LIMIT,
  });
  const mem = process.memoryUsage();
  const loadAvg = os.loadavg();

  const providerMap = new Map<
    string,
    {
      provider: string;
      models: Set<string>;
      actors: number;
      spentCents: number;
      billedCostCents: number;
      subscriptionEstimatedCents: number;
      estimatedEquivalentCents: number;
      status: 'configured' | 'archived';
    }
  >();

  const ensureProvider = (provider: string, status: 'configured' | 'archived' = 'configured') => {
    let entry = providerMap.get(provider);
    if (!entry) {
      entry = {
        provider,
        models: new Set(),
        actors: 0,
        spentCents: 0,
        billedCostCents: 0,
        subscriptionEstimatedCents: 0,
        estimatedEquivalentCents: 0,
        status,
      };
      providerMap.set(provider, entry);
    }
    return entry;
  };

  const addProviderActors = (modelName: string, actors: number) => {
    const trimmed = modelName.trim();
    if (!trimmed || trimmed === 'default') return;
    const provider = classifyModelProvider(trimmed);
    const entry = ensureProvider(provider);
    if (trimmed !== 'unknown' && trimmed !== 'provider/unknown') entry.models.add(trimmed);
    entry.actors += actors;
  };

  const addProviderSpend = (
    modelName: string,
    billedCents: number,
    subEstCents: number,
    status: 'configured' | 'archived' = 'configured',
  ) => {
    const trimmed = modelName.trim();
    const billed = Math.max(0, Number.isFinite(billedCents) ? billedCents : 0);
    const subEst = Math.max(0, Number.isFinite(subEstCents) ? subEstCents : 0);
    if (billed <= 0 && subEst <= 0) return;
    const provider =
      status === 'archived'
        ? 'archived'
        : !trimmed || trimmed === 'default'
          ? opts.defaultModel
            ? classifyModelProvider(opts.defaultModel)
            : 'unknown'
          : classifyModelProvider(trimmed);
    const entry = ensureProvider(provider, status);
    if (status !== 'archived' && trimmed && trimmed !== 'default' && trimmed !== 'unknown' && trimmed !== 'provider/unknown') {
      entry.models.add(trimmed);
    }
    entry.billedCostCents = sumCents(entry.billedCostCents, billed);
    entry.spentCents = entry.billedCostCents;
    entry.subscriptionEstimatedCents = sumCents(entry.subscriptionEstimatedCents, subEst);
    entry.estimatedEquivalentCents = sumCents(entry.billedCostCents, entry.subscriptionEstimatedCents);
  };

  for (const m of opts.availableModels ?? []) addProviderActors(m, 0);
  if (opts.defaultModel) addProviderActors(opts.defaultModel, 0);
  for (const m of summary.models) {
    if (m.model !== 'default') {
      addProviderActors(m.model, m.actors);
    } else if (opts.defaultModel) {
      addProviderActors(opts.defaultModel, m.actors);
    }
  }

  const actorRows = readActorLifetimeRows(db);
  const tombstoneRows = readTombstoneLifetimeRows(db);

  let totalTombstoneSpentCents = 0;
  for (const t of tombstoneRows) {
    const spent = Math.max(0, Number(t.spent_cents ?? 0) + Number(t.latest_remainder ?? 0) / 1_000_000);
    totalTombstoneSpentCents = sumCents(totalTombstoneSpentCents, spent);
  }
  let computedLifetimeSpentCents = totalTombstoneSpentCents;
  for (const a of actorRows) {
    const spent = Math.max(0, Number(a.spent_cents ?? 0) + Number(a.latest_remainder ?? 0) / 1_000_000);
    computedLifetimeSpentCents = sumCents(computedLifetimeSpentCents, spent);
  }

  let totalBilledCostCents = 0;
  let totalSubscriptionEstimatedCents = 0;
  let lifetimeSpentCents = Math.round(computedLifetimeSpentCents);

  const hasLedger = hasAnySpendLedgerRows(db);
  if (!hasLedger) {
    // Pure legacy/seeded DB without ledger tables populated: filter actors & tombstones by range cutoff.
    let legacyTombstoneCents = 0;
    for (const a of actorRows) {
      if (cutoff !== null && Number(a.updated_at ?? 0) < cutoff) continue;
      const spent = Math.max(0, Number(a.spent_cents ?? 0) + Number(a.latest_remainder ?? 0) / 1_000_000);
      if (spent <= 0) continue;
      const model = a.model && a.model.trim() && a.model.trim() !== 'default' ? a.model.trim() : (opts.defaultModel ?? 'unknown');
      addProviderSpend(model, spent, 0);
      totalBilledCostCents = sumCents(totalBilledCostCents, spent);
    }
    for (const t of tombstoneRows) {
      if (cutoff !== null && Number(t.deleted_at ?? 0) < cutoff) continue;
      const spent = Math.max(0, Number(t.spent_cents ?? 0) + Number(t.latest_remainder ?? 0) / 1_000_000);
      if (spent <= 0) continue;
      legacyTombstoneCents = sumCents(legacyTombstoneCents, spent);
    }
    if (legacyTombstoneCents > 0) {
      addProviderSpend('archived', legacyTombstoneCents, 0, 'archived');
      totalBilledCostCents = sumCents(totalBilledCostCents, legacyTombstoneCents);
    }
  } else {
    const spend =
      opts.spend && opts.spend.window === range
        ? opts.spend
        : readLedgerSpendFallback(db, range, cutoff);
    if (opts.spend && opts.spend.window === range && Number.isFinite(opts.spend.lifetimeSpentCents)) {
      lifetimeSpentCents = opts.spend.lifetimeSpentCents;
    }

    for (const m of spend.byModel) {
      const billed = Math.max(0, Number(m.billedCostCents ?? 0));
      const subEst = Math.max(0, Number(m.subscriptionEstimatedCents ?? 0));
      addProviderSpend(m.id, billed, subEst);
      totalBilledCostCents = sumCents(totalBilledCostCents, billed);
      totalSubscriptionEstimatedCents = sumCents(totalSubscriptionEstimatedCents, subEst);
    }

    // For `range=all`, reconcile any lifetime spend on tombstones or live actors that is not
    // already backed by ledger rows (e.g. legacy reaped workers or compacted tombstone rollups).
    if (range === 'all') {
      const ledgerBilledByActor = new Map<string, number>();
      for (const a of spend.byActor) {
        ledgerBilledByActor.set(a.actorId, sumCents(ledgerBilledByActor.get(a.actorId) ?? 0, a.billedCostCents));
      }
      let unbackedTombstoneCents = 0;
      for (const t of tombstoneRows) {
        const tSpent = Math.max(0, Number(t.spent_cents ?? 0) + Number(t.latest_remainder ?? 0) / 1_000_000);
        const unbacked = sumCents(tSpent, -(ledgerBilledByActor.get(t.actor_id) ?? 0));
        if (unbacked >= 0.0001) {
          unbackedTombstoneCents = sumCents(unbackedTombstoneCents, unbacked);
        }
      }
      if (unbackedTombstoneCents > 0) {
        addProviderSpend('archived', unbackedTombstoneCents, 0, 'archived');
        totalBilledCostCents = sumCents(totalBilledCostCents, unbackedTombstoneCents);
      }
      for (const a of actorRows) {
        const aSpent = Math.max(0, Number(a.spent_cents ?? 0) + Number(a.latest_remainder ?? 0) / 1_000_000);
        const unbacked = sumCents(aSpent, -(ledgerBilledByActor.get(a.id) ?? 0));
        if (unbacked >= 0.0001) {
          const model = a.model && a.model.trim() && a.model.trim() !== 'default' ? a.model.trim() : (opts.defaultModel ?? 'unknown');
          addProviderSpend(model, unbacked, 0);
          totalBilledCostCents = sumCents(totalBilledCostCents, unbacked);
        }
      }
    }
  }

  const providers = [...providerMap.values()]
    .sort((a, b) => a.provider.localeCompare(b.provider))
    .map((p) => ({
      provider: p.provider,
      models: [...p.models].sort(),
      actors: p.actors,
      spentCents: p.spentCents,
      billedCostCents: p.billedCostCents,
      subscriptionEstimatedCents: p.subscriptionEstimatedCents,
      estimatedEquivalentCents: p.estimatedEquivalentCents,
      status: p.status,
    }));

  const machines = [
    {
      id: opts.canonicalDeliverableHost || os.hostname(),
      host: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      loadAvg,
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      uptimeSec: Math.floor(process.uptime()),
      actors: {
        total: summary.total,
        running: summary.running,
        idle: summary.idle,
        exited: summary.exited,
        byStatus: summary.byStatus,
        byRole: summary.byRole,
        byEngine: summary.byEngine,
      },
    },
  ];

  const samples = [
    {
      at: now,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      load1m: loadAvg[0] ?? 0,
      runningActors: summary.running,
      openIssues: opts.openIssuesCount,
    },
  ];

  return {
    at: now,
    range,
    spend: {
      range,
      billedCostCents: totalBilledCostCents,
      subscriptionEstimatedCents: totalSubscriptionEstimatedCents,
      estimatedEquivalentCents: sumCents(totalBilledCostCents, totalSubscriptionEstimatedCents),
      lifetimeSpentCents,
      tombstoneSpentCents: totalTombstoneSpentCents,
    },
    providers,
    machines,
    samples,
    actors: actorPage,
  };
}
