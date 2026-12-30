import crypto from 'node:crypto';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  checkSystemdUnitDrift,
  isSecretKeyName,
  redactSecrets,
  RELEASE_CANARY_ACTOR_ID,
  roundDurationMs,
  type CheckSystemdDriftOptions,
  type SystemdDriftReport,
} from '../../../../platform/src/index.ts';
import {
  evaluateFrictionDigest,
  IDLE_COMPLETED_WORKER_EXCLUDE_SQL,
  type FrictionDigestReport,
  type StepFrictionRecord,
} from './friction-digest.ts';
import { evaluateConservationInvariants, type ConservationReport } from './diagnostics-invariants.ts';
import {
  isDbInTransaction,
  isReadOnlyQueryOnlyDb,
  scanGlobalMessageMetaHeaders,
  type MessageMetaHeaderTuple,
  type MessagesMetaSyncHint,
} from './diagnostics-invariants-cache.ts';
import {
  MAX_REDACT_DEPTH,
  type DiagnosticsWorkerEvalActor,
  type SystemDiagnosticsDbHealth,
  type SystemDiagnosticsSelfAudit,
} from './system-diagnostics-worker.ts';

const SENSITIVE_HTTP_HEADER_KEYS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
]);
const DB_HEALTH_META_TAIL_LIMIT = 2_000;
const DB_HEALTH_OVERSIZED_META_BYTES = 32 * 1024;
const DB_HEALTH_LARGE_VIEW_TOKENS = 100_000;
const DB_HEALTH_MAX_HOPS = 16;
const DB_HEALTH_SUBTREE_CTE = `WITH RECURSIVE subtree(id, depth) AS (
  SELECT ? AS id, 0 AS depth
  UNION
  SELECT a.id, s.depth + 1 FROM actors a
  JOIN subtree s ON (a.parent_id = s.id OR a.project_id = s.id)
  WHERE s.depth < ${DB_HEALTH_MAX_HOPS} AND a.id != s.id
)`;
const SYSTEMD_HASH_CACHE_MAX_ENTRIES = 256;

function isSensitiveDiagKey(key: string): boolean {
  return SENSITIVE_HTTP_HEADER_KEYS.has(key.toLowerCase()) || isSecretKeyName(key);
}

/**
 * Recursively redacts secret strings and secret-named object keys using `@leaf/platform`'s
 * `isSecretKeyName` + HTTP auth header names, failing closed at `MAX_REDACT_DEPTH`.
 */
export function redactSecretsDeep<T>(value: T, depth = 0, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof value === 'string') return redactSecrets(value) as T;
  if (!value || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH) return '[REDACTED_DEPTH_LIMIT]' as T;
  if (seen.has(value)) return '[REDACTED_CIRCULAR]' as T;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactSecretsDeep(item, depth + 1, seen)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveDiagKey(k) ? '[REDACTED]' : redactSecretsDeep(v, depth + 1, seen);
  }
  return out as T;
}

interface DbHealthCachedStmts {
  globalActiveViewsFull?: StatementSync;
  globalActiveViewsLegacy?: StatementSync;
  scopedActiveViewsFull?: StatementSync;
  scopedActiveViewsLegacy?: StatementSync;
}

const dbHealthStmtsByDb = new WeakMap<object, DbHealthCachedStmts>();

function getDbHealthStmts(db: DatabaseSync): DbHealthCachedStmts {
  let entry = dbHealthStmtsByDb.get(db);
  if (!entry) dbHealthStmtsByDb.set(db, (entry = {}));
  return entry;
}

export function evaluateDbHealthOnDb(
  db: DatabaseSync,
  dbPath: string,
  scope: { actorId: string; actorKind: string },
  preloadedGlobalHeaders?: readonly MessageMetaHeaderTuple[] | null,
): SystemDiagnosticsDbHealth {
  const isGlobal = scope.actorKind === 'root';
  let oversizedMetaRowsGt32k = 0;
  if (isGlobal && preloadedGlobalHeaders !== undefined) {
    if (preloadedGlobalHeaders !== null) {
      const limit = Math.min(DB_HEALTH_META_TAIL_LIMIT, preloadedGlobalHeaders.length);
      for (let i = 0; i < limit; i += 1) {
        const row = preloadedGlobalHeaders[i]!;
        if (row[2] !== RELEASE_CANARY_ACTOR_ID && Number(row[6] ?? 0) > DB_HEALTH_OVERSIZED_META_BYTES) {
          oversizedMetaRowsGt32k += 1;
        }
      }
    }
  } else {
    try {
      const metaSql = isGlobal
        ? `SELECT COUNT(*) AS cnt
           FROM (SELECT actor_id, octet_length(meta) AS meta_bytes FROM messages_meta ORDER BY rowid DESC LIMIT ${DB_HEALTH_META_TAIL_LIMIT}) m
           WHERE m.actor_id != ? AND m.meta_bytes > ${DB_HEALTH_OVERSIZED_META_BYTES}`
        : `${DB_HEALTH_SUBTREE_CTE}
           SELECT COUNT(*) AS cnt
           FROM (
             SELECT m2.rowid AS rid
             FROM messages_meta m2
             WHERE m2.actor_id IN (SELECT id FROM subtree) AND m2.actor_id != ?
             ORDER BY m2.created_at DESC
             LIMIT ${DB_HEALTH_META_TAIL_LIMIT}
           ) top
           JOIN messages_meta m ON m.rowid = top.rid
           WHERE octet_length(m.meta) > ${DB_HEALTH_OVERSIZED_META_BYTES}`;
      const row = (
        isGlobal
          ? db.prepare(metaSql).get(RELEASE_CANARY_ACTOR_ID)
          : db.prepare(metaSql).get(scope.actorId, RELEASE_CANARY_ACTOR_ID)
      ) as { cnt?: number } | undefined;
      oversizedMetaRowsGt32k = Number(row?.cnt ?? 0);
    } catch { /* legacy/missing table guard */ }
  }

  let activeViewsGt100k = 0;
  const buildActiveViewsSql = (workerFilterSql: string): string =>
    isGlobal
      ? `SELECT COUNT(*) AS cnt
         FROM view_entries v
         CROSS JOIN actors a ON a.id = v.actor_id
         WHERE v.active = 1 AND v.token_count > ${DB_HEALTH_LARGE_VIEW_TOKENS} AND +v.actor_id != ?
           AND a.status NOT IN ('closed', 'killed', 'exited')
           ${workerFilterSql}`
      : `${DB_HEALTH_SUBTREE_CTE}
         SELECT COUNT(*) AS cnt
         FROM view_entries v
         JOIN actors a ON a.id = v.actor_id
         WHERE v.actor_id IN (SELECT id FROM subtree) AND v.active = 1
           AND v.token_count > ${DB_HEALTH_LARGE_VIEW_TOKENS} AND v.actor_id != ?
           AND a.status NOT IN ('closed', 'killed', 'exited')
           ${workerFilterSql}`;
  const healthStmts = getDbHealthStmts(db);
  const queryActiveViews = (useWorkerFilter: boolean): { cnt?: number } | undefined => {
    if (isGlobal) {
      const stmt = useWorkerFilter
        ? (healthStmts.globalActiveViewsFull ??= db.prepare(buildActiveViewsSql(IDLE_COMPLETED_WORKER_EXCLUDE_SQL)))
        : (healthStmts.globalActiveViewsLegacy ??= db.prepare(buildActiveViewsSql('')));
      return stmt.get(RELEASE_CANARY_ACTOR_ID) as { cnt?: number } | undefined;
    }
    const stmt = useWorkerFilter
      ? (healthStmts.scopedActiveViewsFull ??= db.prepare(buildActiveViewsSql(IDLE_COMPLETED_WORKER_EXCLUDE_SQL)))
      : (healthStmts.scopedActiveViewsLegacy ??= db.prepare(buildActiveViewsSql('')));
    return stmt.get(scope.actorId, RELEASE_CANARY_ACTOR_ID) as { cnt?: number } | undefined;
  };
  try {
    let row: { cnt?: number } | undefined;
    try {
      row = queryActiveViews(true);
    } catch {
      row = queryActiveViews(false);
    }
    activeViewsGt100k = Number(row?.cnt ?? 0);
  } catch { /* legacy/missing table guard */ }

  let walBytes: number | null = null;
  if (dbPath && dbPath !== ':memory:') {
    try {
      walBytes = fs.statSync(`${dbPath}-wal`).size;
    } catch (err) {
      walBytes = (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 0 : null;
    }
  }

  return { oversizedMetaRowsGt32k, activeViewsGt100k, walBytes };
}

function normalizeQuarantinedActorIds(
  raw: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (raw instanceof Set) return raw;
  return Array.isArray(raw) && raw.length > 0 ? new Set(raw) : undefined;
}

function withOptionalReadSnapshotTx<T>(
  db: DatabaseSync,
  callerAllowReadOnlySnapshotTx: boolean | undefined,
  fn: (allowReadOnlySnapshotTx: boolean) => T,
): T {
  const callerInReadSnapshotTx = callerAllowReadOnlySnapshotTx === true;
  const autoReadSnapshotTx = !callerInReadSnapshotTx && !isDbInTransaction(db) && isReadOnlyQueryOnlyDb(db);
  const allowReadOnlySnapshotTx = callerInReadSnapshotTx || autoReadSnapshotTx;
  if (autoReadSnapshotTx) db.exec('BEGIN DEFERRED');
  try {
    return fn(allowReadOnlySnapshotTx);
  } finally {
    if (autoReadSnapshotTx && isDbInTransaction(db)) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    }
  }
}

export function evaluateSelfAuditOnDb(
  db: DatabaseSync,
  dbPath: string,
  tracesDir: string | null,
  actor: DiagnosticsWorkerEvalActor,
  now: number,
  syncHint?: MessagesMetaSyncHint | null,
  onCasHydrated?: (sha256: string, record: StepFrictionRecord) => void,
  opts?: { allowReadOnlySnapshotTx?: boolean; quarantinedActorIds?: ReadonlySet<string> | readonly string[]; dataDir?: string | null },
): SystemDiagnosticsSelfAudit {
  const t0 = performance.now();
  const scope = { actorId: actor.id, actorKind: actor.kind, projectId: actor.project_id ?? null };
  const batchHint: MessagesMetaSyncHint | null = syncHint ? { ...syncHint } : null;
  const quarantinedActorIds = normalizeQuarantinedActorIds(opts?.quarantinedActorIds);

  return withOptionalReadSnapshotTx(db, opts?.allowReadOnlySnapshotTx, (allowReadOnlySnapshotTx) => {
    const invariants = evaluateConservationInvariants(db, scope, now, {
      syncHint: batchHint,
      allowReadOnlySnapshotTx,
      ...(quarantinedActorIds ? { quarantinedActorIds } : {}),
      ...(opts?.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    });
    const preloadedGlobalHeaders =
      scope.actorKind === 'root'
        ? scanGlobalMessageMetaHeaders(db, DB_HEALTH_META_TAIL_LIMIT, batchHint, allowReadOnlySnapshotTx)
        : undefined;
    const frictionDigest = evaluateFrictionDigest(db, scope, now, {
      tracesDir,
      preloadedGlobalHeaders,
      syncHint: batchHint,
      allowReadOnlySnapshotTx,
      onCasHydrated,
    });
    const dbHealth = evaluateDbHealthOnDb(db, dbPath, scope, preloadedGlobalHeaders);
    return {
      ...redactSecretsDeep({
        scopeLabel: invariants.scopeLabel,
        evaluatedAt: now,
        evalLatencyMs: roundDurationMs(performance.now() - t0),
        invariants,
        frictionDigest,
        dbHealth,
      }),
      cached: false,
    };
  });
}

interface MemoizedFileHashEntry {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly sha256: string;
}

const systemdHashMemo = new Map<string, MemoizedFileHashEntry>();
let systemdHashHits = 0;
let systemdHashMisses = 0;

export function getSystemdHashMemoStats(): { hits: number; misses: number; size: number } {
  return { hits: systemdHashHits, misses: systemdHashMisses, size: systemdHashMemo.size };
}

export function resetSystemdHashMemoCacheForTest(): void {
  systemdHashMemo.clear();
  systemdHashHits = 0;
  systemdHashMisses = 0;
}

function sha256FileHexMemoized(filePath: string): string {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch (err) {
    systemdHashMemo.delete(filePath);
    throw err;
  }
  const hit = systemdHashMemo.get(filePath);
  if (
    hit &&
    hit.dev === st.dev &&
    hit.ino === st.ino &&
    hit.size === st.size &&
    hit.mtimeMs === st.mtimeMs &&
    hit.ctimeMs === st.ctimeMs
  ) {
    systemdHashHits += 1;
    systemdHashMemo.delete(filePath);
    systemdHashMemo.set(filePath, hit);
    return hit.sha256;
  }
  try {
    const data = fs.readFileSync(filePath);
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    systemdHashMisses += 1;
    systemdHashMemo.delete(filePath);
    if (systemdHashMemo.size >= SYSTEMD_HASH_CACHE_MAX_ENTRIES) {
      const oldest = systemdHashMemo.keys().next().value;
      if (oldest !== undefined) systemdHashMemo.delete(oldest);
    }
    systemdHashMemo.set(filePath, {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      sha256,
    });
    return sha256;
  } catch (err) {
    systemdHashMemo.delete(filePath);
    throw err;
  }
}

/**
 * Read-only systemd unit drift check with `(dev, ino, size, mtimeMs, ctimeMs)` stat-fingerprint
 * memoization for SHA-256 digests so unchanged unit files avoid re-reading/re-hashing.
 */
export function checkSystemdUnitDriftMemoized(opts: CheckSystemdDriftOptions = {}): SystemdDriftReport {
  return checkSystemdUnitDrift({
    ...opts,
    hashFileHex: opts.hashFileHex ?? sha256FileHexMemoized,
  });
}

// ---------------------------------------------------------------------------
// Worker thread runtime: persistent WAL read-only DB pool + message dispatch
// ---------------------------------------------------------------------------
