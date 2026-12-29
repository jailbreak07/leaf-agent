import type { DatabaseSync } from 'node:sqlite';
import { RELEASE_CANARY_ACTOR_ID } from '../../../../platform/src/index.ts';
import { hasTableColumn } from '../../../../store/src/index.ts';
import { parseJsonSafe } from '../../cli-output.ts';
import { hasTableSafe as hasTable } from '../env.ts';

export type PoolReportedHealth = 'healthy' | 'degraded' | 'unavailable';

export interface PoolCapacityEntry {
  agentType: string;
  availableConcurrency: number;
  maxConcurrency: number;
  reportedHealth: PoolReportedHealth;
  effectiveHealth: PoolReportedHealth;
  onlineNodes: number;
  heldCircuitBreakerCount: number;
  heldAuthRequiredCount: number;
  falseHealthyWarning: string | null;
}

export interface RawPoolNodeInput {
  nodeId: string;
  status: string;
  runtimes: ReadonlyArray<{
    agentType?: unknown;
    maxConcurrency?: unknown;
    availableConcurrency?: unknown;
    health?: unknown;
  }>;
}

export interface RawHeldWorkerInput {
  id: string;
  model?: string | null;
  holdReason?: string | null;
  statusLine?: string | null;
}

const AUTH_REQUIRED_STATUS_RE =
  /\b(?:auth_required|delegate_auth_required|runtime_auth_required|[a-z0-9_]+_cli_auth_required|authentication\s+required|not\s+(?:signed|logged)\s+in)\b/i;
const AUTH_POOL_FROM_STATUS_RE =
  /\b(?:delegate_auth_required|runtime_auth_required|auth_required):([a-z0-9_-]+)/i;
const DEL_ACTOR_PREFIX_RE = /^del-([a-z0-9]+)-/i;

function normalizePoolHealth(raw: unknown): PoolReportedHealth {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'healthy' || s === 'degraded' || s === 'unavailable') return s;
  return 'degraded';
}

function parseNodeRuntimesJson(raw: string | null | undefined): RawPoolNodeInput['runtimes'] {
  const parsed = parseJsonSafe(raw);
  return Array.isArray(parsed) ? (parsed as RawPoolNodeInput['runtimes']) : [];
}

/**
 * Infers the pool `agentType` (e.g. `agy`, `codex`, `claude`, `devin`) for a held worker
 * from its `model`, `status_line`, or `del-<cli>-*` actor ID prefix.
 */
function extractPoolAgentTypeFromActor(actor: RawHeldWorkerInput): string | null {
  const statusLine = typeof actor.statusLine === 'string' ? actor.statusLine.trim() : '';
  const statusPoolMatch = AUTH_POOL_FROM_STATUS_RE.exec(statusLine);
  if (statusPoolMatch?.[1]) {
    return statusPoolMatch[1].trim().toLowerCase();
  }

  const rawModel = typeof actor.model === 'string' ? actor.model.trim().toLowerCase() : '';
  if (rawModel) {
    let base = rawModel.startsWith('delegate:') ? rawModel.slice('delegate:'.length) : rawModel;
    const slashIdx = base.indexOf('/');
    if (slashIdx > 0) base = base.slice(0, slashIdx);
    const colonIdx = base.indexOf(':');
    if (colonIdx > 0) base = base.slice(0, colonIdx);
    if (base.endsWith('-cli') && base.length > 4) {
      base = base.slice(0, -4);
    }
    base = base.trim();
    if (base && base !== 'auto' && base !== 'mock') {
      return base;
    }
  }

  const idMatch = DEL_ACTOR_PREFIX_RE.exec(actor.id.trim());
  if (idMatch?.[1]) {
    return idMatch[1].trim().toLowerCase();
  }
  return null;
}

function isAuthRequiredHeldWorker(actor: RawHeldWorkerInput): boolean {
  const holdReason = typeof actor.holdReason === 'string' ? actor.holdReason.trim().toLowerCase() : '';
  if (holdReason === 'auth_required') return true;
  const statusLine = typeof actor.statusLine === 'string' ? actor.statusLine : '';
  return AUTH_REQUIRED_STATUS_RE.test(statusLine);
}

/**
 * Pure aggregation combining online `nodes.runtimes_json` with held circuit-breaker/auth workers.
 * Shared by both local read-only SQLite reads and proxy RPC fallbacks.
 */
export function aggregatePoolCapacity(
  nodes: readonly RawPoolNodeInput[],
  heldWorkers: readonly RawHeldWorkerInput[],
): PoolCapacityEntry[] {
  interface MutablePoolBucket {
    agentType: string;
    availableConcurrency: number;
    maxConcurrency: number;
    nodeIds: Set<string>;
    hasHealthy: boolean;
    hasDegraded: boolean;
    hasUnavailable: boolean;
    heldCircuitBreakerCount: number;
    heldAuthRequiredCount: number;
  }

  const buckets = new Map<string, MutablePoolBucket>();
  const getOrCreate = (agentType: string): MutablePoolBucket => {
    let b = buckets.get(agentType);
    if (!b) {
      b = {
        agentType,
        availableConcurrency: 0,
        maxConcurrency: 0,
        nodeIds: new Set<string>(),
        hasHealthy: false,
        hasDegraded: false,
        hasUnavailable: false,
        heldCircuitBreakerCount: 0,
        heldAuthRequiredCount: 0,
      };
      buckets.set(agentType, b);
    }
    return b;
  };

  for (const node of nodes) {
    if (String(node.status ?? '').trim().toLowerCase() !== 'online') continue;
    for (const rt of node.runtimes) {
      if (!rt || typeof rt !== 'object') continue;
      const agentType = typeof rt.agentType === 'string' ? rt.agentType.trim().toLowerCase() : '';
      if (!agentType) continue;
      const rawMax = Number(rt.maxConcurrency ?? 0);
      const rawAvail = Number(rt.availableConcurrency ?? 0);
      const maxConcurrency = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : 0;
      const availableConcurrency = Number.isFinite(rawAvail)
        ? Math.min(maxConcurrency, Math.max(0, Math.floor(rawAvail)))
        : 0;
      const health = normalizePoolHealth(rt.health);

      const b = getOrCreate(agentType);
      b.maxConcurrency += maxConcurrency;
      b.availableConcurrency += availableConcurrency;
      b.nodeIds.add(node.nodeId);
      if (health === 'healthy') b.hasHealthy = true;
      else if (health === 'degraded') b.hasDegraded = true;
      else b.hasUnavailable = true;
    }
  }

  for (const worker of heldWorkers) {
    if (worker.id === RELEASE_CANARY_ACTOR_ID) continue;
    const holdReason = typeof worker.holdReason === 'string' ? worker.holdReason.trim().toLowerCase() : '';
    const isAuth = isAuthRequiredHeldWorker(worker);
    if (holdReason !== 'circuit_breaker' && !isAuth) continue;
    const agentType = extractPoolAgentTypeFromActor(worker);
    if (!agentType) continue;

    const b = getOrCreate(agentType);
    b.heldCircuitBreakerCount += 1;
    if (isAuth) b.heldAuthRequiredCount += 1;
  }

  const entries: PoolCapacityEntry[] = [];
  for (const b of buckets.values()) {
    const reportedHealth: PoolReportedHealth =
      b.nodeIds.size === 0
        ? 'unavailable'
        : !b.hasHealthy && !b.hasDegraded
          ? 'unavailable'
          : !b.hasDegraded && !b.hasUnavailable
            ? 'healthy'
            : 'degraded';

    let falseHealthyWarning: string | null = null;
    if (b.heldCircuitBreakerCount > 0) {
      if (b.heldAuthRequiredCount > 0) {
        const otherCb = b.heldCircuitBreakerCount - b.heldAuthRequiredCount;
        falseHealthyWarning =
          otherCb > 0
            ? `${b.heldAuthRequiredCount} held auth_required, ${otherCb} held circuit_breaker`
            : `${b.heldAuthRequiredCount} held auth_required`;
      } else {
        falseHealthyWarning = `${b.heldCircuitBreakerCount} held circuit_breaker`;
      }
    }

    const effectiveHealth: PoolReportedHealth =
      falseHealthyWarning !== null && reportedHealth === 'healthy' ? 'degraded' : reportedHealth;

    entries.push({
      agentType: b.agentType,
      availableConcurrency: b.availableConcurrency,
      maxConcurrency: b.maxConcurrency,
      reportedHealth,
      effectiveHealth,
      onlineNodes: b.nodeIds.size,
      heldCircuitBreakerCount: b.heldCircuitBreakerCount,
      heldAuthRequiredCount: b.heldAuthRequiredCount,
      falseHealthyWarning,
    });
  }

  entries.sort((a, b) => a.agentType.localeCompare(b.agentType));
  return entries;
}

/**
 * Read-only SQLite query aggregating online `nodes.runtimes_json` and cross-checking
 * held `circuit_breaker`/auth workers to surface false-healthy pools.
 */
export function queryPoolCapacitySnapshot(db: DatabaseSync): PoolCapacityEntry[] {
  const nodes: RawPoolNodeInput[] = [];
  if (hasTable(db, 'nodes') && hasTableColumn(db, 'nodes', 'runtimes_json')) {
    try {
      const rows = db
        .prepare(`SELECT node_id, status, runtimes_json FROM nodes WHERE status = 'online'`)
        .all() as Array<{ node_id: string; status: string; runtimes_json: string | null }>;
      for (const r of rows) {
        nodes.push({
          nodeId: r.node_id,
          status: r.status,
          runtimes: parseNodeRuntimesJson(r.runtimes_json),
        });
      }
    } catch {
      // Minimal schema without nodes table/columns
    }
  }

  const heldWorkers: RawHeldWorkerInput[] = [];
  if (hasTable(db, 'actors')) {
    try {
      const holdReasonSelect = hasTableColumn(db, 'actors', 'hold_reason') ? 'hold_reason' : 'NULL AS hold_reason';
      const statusLineSelect = hasTableColumn(db, 'actors', 'status_line') ? 'status_line' : 'NULL AS status_line';
      const modelSelect = hasTableColumn(db, 'actors', 'model') ? 'model' : 'NULL AS model';
      const rows = db
        .prepare(
          `SELECT id, ${modelSelect}, ${holdReasonSelect}, ${statusLineSelect}
           FROM actors
           WHERE status = 'held' AND kind = 'worker' AND id != ?`,
        )
        .all(RELEASE_CANARY_ACTOR_ID) as Array<{
        id: string;
        model: string | null;
        hold_reason: string | null;
        status_line: string | null;
      }>;
      for (const r of rows) {
        heldWorkers.push({
          id: r.id,
          model: r.model,
          holdReason: r.hold_reason,
          statusLine: r.status_line,
        });
      }
    } catch {
      // Minimal schema without actors columns
    }
  }

  return aggregatePoolCapacity(nodes, heldWorkers);
}

/**
 * Formats a compact single-line `pool:` summary for `ctx ps --pipeline` and `ctx status`.
 * Returns `null` when there are no online pools or held circuit-breaker alerts to display.
 */
export function formatPoolCapacityLine(entries: readonly PoolCapacityEntry[]): string | null {
  if (entries.length === 0) return null;
  const parts = entries.map((e) => {
    if (e.falseHealthyWarning !== null && e.reportedHealth === 'healthy') {
      return `${e.agentType} ${e.availableConcurrency}/${e.maxConcurrency} reported (WARN: ${e.falseHealthyWarning})`;
    }
    if (e.falseHealthyWarning !== null) {
      return `${e.agentType} ${e.availableConcurrency}/${e.maxConcurrency} free (${e.reportedHealth}; WARN: ${e.falseHealthyWarning})`;
    }
    return `${e.agentType} ${e.availableConcurrency}/${e.maxConcurrency} free (${e.reportedHealth})`;
  });
  return `pool: ${parts.join('  |  ')}`;
}
