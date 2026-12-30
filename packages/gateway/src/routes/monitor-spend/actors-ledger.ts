import {
  isSentinelBudgetCents,
  type DbVersionSnapshot,
  type MonitorSpendReadOnlyQueries,
  type SpendActorBaseRow,
  type SpendWatermarkPart,
} from '../../../../store/src/index.ts';
import {
  BEFORE_FIRST_ROWID,
  INACTIVE_ACTOR_STATUSES,
  SPEND_CHUNK_LIMIT,
  canExtendSpendIndex,
  sameSpendWatermarkPart,
  sumCents,
  type PreparedActorsContext,
  type ProjectLedgerEntry,
  type SpendActorRow,
  type SpendActorsCacheEntry,
  type TombstoneSummary,
} from './types.ts';

function buildPreparedActorsContext(
  baseRows: SpendActorBaseRow[],
  remainderByActor: Map<string, number>,
  tombstones: TombstoneSummary,
): PreparedActorsContext {
  const rows: SpendActorRow[] = new Array(baseRows.length);
  const actorById = new Map<string, SpendActorRow>();
  let latestUpdatedAt = 0;
  let lifetimeSpentCents = 0;
  const projectLabels = new Map<string, string>();
  const ledgerByProject = new Map<string, ProjectLedgerEntry>();

  for (let i = 0; i < baseRows.length; i += 1) {
    const raw = baseRows[i]!;
    const rem = remainderByActor.get(raw.id) ?? 0;
    const computedSpent = Number(raw.base_spent_cents ?? 0) + rem / 1_000_000;
    const a: SpendActorRow = {
      id: raw.id,
      kind: raw.kind,
      name: raw.name,
      project_id: raw.project_id,
      status: raw.status,
      model: raw.model,
      budget_cents: raw.budget_cents,
      spent_cents: computedSpent,
      updated_at: raw.updated_at,
      issue_id: raw.issue_id,
    };
    rows[i] = a;
    actorById.set(a.id, a);
    const u = Number(a.updated_at ?? 0);
    if (u > latestUpdatedAt) latestUpdatedAt = u;

    const isRoot = a.kind === 'root';
    const isOwner = isRoot || (Boolean(a.project_id) && a.id === a.project_id);
    const isActive = !INACTIVE_ACTOR_STATUSES.has(a.status);
    if (isRoot) projectLabels.set('root', a.name || 'Master');
    else if (isOwner) projectLabels.set(a.id, a.name || a.id);

    const spentCents = Math.max(0, Number(a.spent_cents ?? 0));
    lifetimeSpentCents = sumCents(lifetimeSpentCents, spentCents);
    const budgetCents = Number(a.budget_cents ?? -1);
    const key = isRoot ? 'root' : (a.project_id ?? 'root');
    let ledger = ledgerByProject.get(key);
    if (!ledger) {
      ledger = { spentCents: 0, ownerBudget: 0, maxFiniteBudget: 0, maxBudget: 0, hasOwner: false, activeOwner: false, activeActor: false };
      ledgerByProject.set(key, ledger);
    }
    ledger.spentCents = sumCents(ledger.spentCents, spentCents);
    if (isOwner) {
      ledger.hasOwner = true;
      if (isActive) ledger.activeOwner = true;
      if (budgetCents > ledger.ownerBudget) ledger.ownerBudget = budgetCents;
      if (!ledger.provider && typeof a.model === 'string') {
        const s = a.model.trim();
        const slash = s.indexOf('/');
        if (slash > 0) ledger.provider = s.slice(0, slash);
      }
    } else if (isActive) {
      ledger.activeActor = true;
    }
    if (!isSentinelBudgetCents(budgetCents) && budgetCents > ledger.maxFiniteBudget) ledger.maxFiniteBudget = budgetCents;
    if (budgetCents > ledger.maxBudget) ledger.maxBudget = budgetCents;
  }

  // Deleted workers contribute to lifetime spend, never to live budget pools.
  for (const [projectKey, spentCents] of tombstones.spentByProject) {
    lifetimeSpentCents = sumCents(lifetimeSpentCents, spentCents);
    let ledger = ledgerByProject.get(projectKey);
    if (!ledger) {
      ledger = { spentCents: 0, ownerBudget: 0, maxFiniteBudget: 0, maxBudget: 0, hasOwner: false, activeOwner: false, activeActor: false };
      ledgerByProject.set(projectKey, ledger);
    }
    ledger.spentCents = sumCents(ledger.spentCents, spentCents);
  }

  return {
    rows,
    actorById,
    tombstones,
    projectLabels,
    ledgerByProject,
    latestUpdatedAt,
    lifetimeSpentCents: Math.round(lifetimeSpentCents),
  };
}

// The lifetime ledger cannot use the requested window as a cutoff. Page to
// the captured rowid once, then reuse the project totals and attribution map.
function* loadTombstoneSummary(queries: MonitorSpendReadOnlyQueries, last: number | null) {
  const projectByActor = new Map<string, string>();
  const spentByProject = new Map<string, number>();
  let cursor = BEFORE_FIRST_ROWID;
  while (queries.hasTombstones && last !== null && cursor < last) {
    const rows = queries.readTombstonesChunk(cursor, last, SPEND_CHUNK_LIMIT);
    for (const t of rows) {
      const project = t.project_id ?? 'root';
      projectByActor.set(t.actor_id, project);
      // GC retains the rounded debit and the last api_spend remainder.
      // Restore the fraction before summing workers within a project.
      const spent = Math.max(0, t.spent_cents + (t.latest_remainder ?? 0) / 1_000_000);
      spentByProject.set(project, sumCents(spentByProject.get(project) ?? 0, spent));
    }
    if (rows.length < SPEND_CHUNK_LIMIT) break;
    cursor = rows.at(-1)!.rowid;
    yield;
  }
  return { projectByActor, spentByProject };
}

export function* loadSpendActors(
  queries: MonitorSpendReadOnlyQueries,
  ver: DbVersionSnapshot,
  apiWm: SpendWatermarkPart,
  tombstoneWm: SpendWatermarkPart,
  prev: SpendActorsCacheEntry | undefined,
) {
  if (
    prev &&
    prev.dv === ver.dataVersion &&
    prev.sv === ver.schemaVersion &&
    prev.tc === ver.totalChanges &&
    sameSpendWatermarkPart(prev.tombstoneWm, tombstoneWm)
  ) {
    return prev;
  }

  const apiPureAppend = prev && prev.apiWm.last !== null && apiWm.last !== null &&
    canExtendSpendIndex(prev.apiWm, apiWm) &&
    apiWm.last > prev.apiWm.last &&
    apiWm.last - prev.apiWm.last <= 5_000;
  let baseRows: SpendActorBaseRow[];
  let remainderByActor: Map<string, number>;
  let tombstones: TombstoneSummary | undefined;
  if (prev && prev.sv === ver.schemaVersion && (sameSpendWatermarkPart(prev.apiWm, apiWm) || apiPureAppend)) {
    if (sameSpendWatermarkPart(prev.tombstoneWm, tombstoneWm)) tombstones = prev.ctx.tombstones;
    remainderByActor = apiPureAppend ? new Map(prev.remainderByActor) : prev.remainderByActor;
    if (apiPureAppend && queries.hasApiRemainderDelta) {
      const deltaRows = queries.readApiRemainderDelta(prev.apiWm.last!, apiWm.last!);
      for (const r of deltaRows) {
        if (tombstones?.projectByActor.has(r.actor_id)) tombstones = undefined;
        const rem = Number(r.remainder ?? 0);
        if (rem !== 0) remainderByActor.set(r.actor_id, rem);
        else remainderByActor.delete(r.actor_id);
      }
    }
    baseRows = queries.readActorsBase();
  } else {
    baseRows = queries.readActorsWithRemainder();
    remainderByActor = new Map<string, number>();
    for (const r of baseRows) {
      const rem = Number(r.latest_remainder ?? 0);
      if (rem !== 0) remainderByActor.set(r.id, rem);
    }
  }
  if (!tombstones) tombstones = yield* loadTombstoneSummary(queries, tombstoneWm.last);
  const ctx = buildPreparedActorsContext(baseRows, remainderByActor, tombstones);
  return {
    dv: ver.dataVersion,
    sv: ver.schemaVersion,
    tc: ver.totalChanges,
    apiWm,
    tombstoneWm,
    remainderByActor,
    ctx,
  };
}
