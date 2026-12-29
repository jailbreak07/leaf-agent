// Off-thread read-only worker & shared pure evaluators for `system.diagnostics` and
// `compact.commit` Dream precomputation.
// - Runs SQLite WAL read-only `selfAudit` (`evaluateDreamConservationInvariants`,
//   `scanGlobalMessageMetaHeaders`, `evaluateDreamFrictionDigest`, `evaluateDbHealthOnDb`,
//   `redactSecretsDeep`), stat-memoized `systemd` unit drift hashing, and full Dream precomputation
//   (`readGitHeadInfo`, `evaluateUnattendedDreamLoopGuard`, `conservationBlock`, `frictionDigestBlock`)
//   off the Kernel main event loop.
// - Reused directly by `system-diagnostics.ts` and `dream.ts` for `:memory:` / fallback paths
//   so there is zero duplicated logic and zero orphan modules.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import {
  checkSystemdUnitDrift,
  isSecretKeyName,
  redactSecrets,
  RELEASE_CANARY_ACTOR_ID,
  resolveLeafRuntimeRoot,
  roundDurationMs,
  type CheckSystemdDriftOptions,
  type SystemdDriftReport,
} from '../../../../platform/src/index.ts';
import { openReadOnlyDb, ownerInboxSqlPredicate } from '../../../../store/src/index.ts';
import {
  hasGitEvolutionSinceLastDream,
  readDreamLastAttemptHeadSha,
  readDreamLastHeadSha,
  readGitHeadInfo,
  resolveDreamCodebaseWorkDir,
  type GitHeadInfo,
} from './dream-git-state.ts';
import {
  evaluateDreamFrictionDigest,
  formatFrictionDigestBlock,
  hasDreamFrictionDigestSignals,
  IDLE_COMPLETED_WORKER_EXCLUDE_SQL,
  type FrictionDigestReport,
  type StepFrictionRecord,
} from './dream-friction-digest.ts';
import {
  evaluateDreamConservationInvariants,
  formatConservationInvariantsBlock,
  hasDreamConservationViolations,
  type ConservationReport,
} from './dream-invariants.ts';
import {
  hasFrictionNotesSince,
  hasPinnedNoteChangesSince,
  hasSkillFileChangesSince,
} from './dream-hygiene-gate.ts';
import {
  isDbInTransaction,
  isReadOnlyQueryOnlyDb,
  scanGlobalMessageMetaHeaders,
  type MessageMetaHeaderTuple,
  type MessagesMetaSyncHint,
} from './dream-invariants-cache.ts';

export const MAX_REDACT_DEPTH = 16;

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
const MAX_WORKER_OPEN_DBS = 4;
const WORKER_DB_IDLE_MS = 30_000;
const WORKER_EVAL_TIMEOUT_MS = 15_000;
const WORKER_DREAM_PRECOMPUTE_TIMEOUT_MS = 5_000;
const WORKER_IDLE_SHUTDOWN_MS = 30_000;
const DREAM_INBOX_TAIL_LIMIT = 5_000;

export interface SystemDiagnosticsDbHealth {
  oversizedMetaRowsGt32k: number;
  activeViewsGt100k: number;
  walBytes: number | null;
}

export interface SystemDiagnosticsSelfAudit {
  scopeLabel: string;
  evaluatedAt: number;
  evalLatencyMs: number;
  cached?: boolean;
  invariants: ConservationReport;
  frictionDigest: FrictionDigestReport;
  dbHealth: SystemDiagnosticsDbHealth;
}

export interface DiagnosticsWorkerEvalActor {
  readonly id: string;
  readonly kind: string;
  readonly project_id?: string | null;
}

export interface DiagnosticsWorkerSystemdOptions {
  readonly releaseDir?: string;
  readonly installedDir?: string;
  readonly platform?: NodeJS.Platform;
}

export interface DreamPrecomputeActorInput {
  readonly id: string;
  readonly kind: string;
  readonly project_id: string | null;
  readonly work_dir: string | null;
}

export interface UnattendedDreamGuardResult {
  suppressed: boolean;
  reason?: string;
  lastDreamAt: number | null;
  lastReviewedHeadSha?: string | null;
  hasOwnerInput?: boolean;
  hasGitEvolution?: boolean;
}

export interface DreamPrecomputeOutput {
  readonly actorId: string;
  readonly actorKind: string;
  readonly projectId: string | null;
  readonly actorWorkDir: string | null;
  readonly effectiveWorkDir: string | null;
  readonly headInfo: GitHeadInfo | null;
  readonly previousReviewedHeadSha: string | null;
  readonly lastDreamAt?: number | null;
  readonly conservationBlock: string | null;
  readonly frictionDigestBlock: string | null;
  readonly hasInvariantViolations?: boolean;
  readonly hasFrictionSignals?: boolean;
  readonly hasPinnedNoteChanges?: boolean;
  readonly hasFrictionNotes?: boolean;
  readonly hasSkillFileChanges?: boolean;
  readonly hygieneGateComputed?: boolean;
  readonly digestComputed: boolean;
  readonly selfAuditComputed: boolean;
  readonly computedAt: number;
}

export interface DreamPrecomputeWorkerOutput {
  readonly precompute: DreamPrecomputeOutput;
  readonly hydratedCas?: ReadonlyArray<readonly [string, StepFrictionRecord]>;
}

export type DiagnosticsWorkerRequest =
  | {
      readonly type: 'eval';
      readonly id: number;
      readonly dbPath: string;
      readonly dbInstanceId: number;
      readonly dataDir?: string | null;
      readonly tracesDir: string | null;
      readonly actor: DiagnosticsWorkerEvalActor;
      readonly now: number;
      readonly syncHint: MessagesMetaSyncHint | null;
      readonly systemdOpts?: DiagnosticsWorkerSystemdOptions | null;
      readonly quarantinedActorIds?: readonly string[];
    }
  | {
      readonly type: 'dream_precompute';
      readonly id: number;
      readonly dbPath: string;
      readonly dbInstanceId: number;
      readonly dataDir?: string | null;
      readonly tracesDir: string | null;
      readonly actor: DreamPrecomputeActorInput;
      readonly now: number;
      readonly cooldownMs: number;
      readonly syncHint: MessagesMetaSyncHint | null;
      readonly quarantinedActorIds?: readonly string[];
      readonly extraSkillDirs?: readonly string[];
    }
  | {
      readonly type: 'close_db';
      readonly id?: number;
      readonly dbPath: string;
    }
  | {
      readonly type: 'shutdown';
    };

export type DiagnosticsWorkerResponse =
  | {
      readonly type?: 'eval_result';
      readonly id: number;
      readonly ok: true;
      readonly selfAudit: SystemDiagnosticsSelfAudit;
      readonly systemdDrift?: SystemdDriftReport;
      readonly hydratedCas?: ReadonlyArray<readonly [string, StepFrictionRecord]>;
    }
  | {
      readonly type?: 'eval_result';
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: 'dream_precompute_result';
      readonly id: number;
      readonly ok: true;
      readonly precompute: DreamPrecomputeOutput;
      readonly hydratedCas?: ReadonlyArray<readonly [string, StepFrictionRecord]>;
    }
  | {
      readonly type: 'dream_precompute_result';
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: 'close_db_ack';
      readonly id: number;
    };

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
  const queryActiveViews = (workerFilterSql: string): { cnt?: number } | undefined =>
    (isGlobal
      ? db.prepare(buildActiveViewsSql(workerFilterSql)).get(RELEASE_CANARY_ACTOR_ID)
      : db.prepare(buildActiveViewsSql(workerFilterSql)).get(scope.actorId, RELEASE_CANARY_ACTOR_ID)) as
      | { cnt?: number }
      | undefined;
  try {
    let row: { cnt?: number } | undefined;
    try {
      row = queryActiveViews(IDLE_COMPLETED_WORKER_EXCLUDE_SQL);
    } catch {
      row = queryActiveViews('');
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
    const invariants = evaluateDreamConservationInvariants(db, scope, now, {
      syncHint: batchHint,
      allowReadOnlySnapshotTx,
      ...(quarantinedActorIds ? { quarantinedActorIds } : {}),
      ...(opts?.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    });
    const preloadedGlobalHeaders =
      scope.actorKind === 'root'
        ? scanGlobalMessageMetaHeaders(db, DB_HEALTH_META_TAIL_LIMIT, batchHint, allowReadOnlySnapshotTx)
        : undefined;
    const frictionDigest = evaluateDreamFrictionDigest(db, scope, now, {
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

function readLastDreamRow(
  db: DatabaseSync,
  actorId: string,
): { created_at: number; drained_at: number | null } | undefined {
  return db
    .prepare(
      `SELECT i.created_at, i.drained_at
       FROM (
         SELECT seq, sender_id, kind, created_at, drained_at
         FROM inbox
         ORDER BY seq DESC
         LIMIT ${DREAM_INBOX_TAIL_LIMIT}
       ) i
       WHERE i.kind = 'dream' AND i.sender_id = ?
       ORDER BY i.created_at DESC, i.seq DESC
       LIMIT 1`,
    )
    .get(actorId) as { created_at: number; drained_at: number | null } | undefined;
}

export function evaluateUnattendedDreamLoopGuard(
  db: DatabaseSync,
  actorId: string,
  now: number,
  cooldownMs: number,
  codebaseWorkDir?: string | null,
  precomputedHead?: GitHeadInfo | null,
): UnattendedDreamGuardResult {
  try {
    const lastDream = readLastDreamRow(db, actorId);
    if (!lastDream) return { suppressed: false, lastDreamAt: null };
    const lastDreamAt = Number(lastDream.created_at ?? 0);
    if (lastDream.drained_at === null) {
      return { suppressed: true, reason: 'previous_dream_pending', lastDreamAt };
    }
    let isRootActor = false;
    let hasActorsTable = false;
    try {
      const actorRow = db.prepare(`SELECT kind FROM actors WHERE id = ? LIMIT 1`).get(actorId) as
        | { kind?: string }
        | undefined;
      hasActorsTable = true;
      isRootActor = actorRow?.kind === 'root';
    } catch {
      hasActorsTable = false;
    }

    const hasOwnerInbox = (
      isRootActor
        ? db
            .prepare(
              `SELECT 1 AS hit
               FROM (
                 SELECT seq, sender_id, kind, created_at
                 FROM inbox
                 ORDER BY seq DESC
                 LIMIT ${DREAM_INBOX_TAIL_LIMIT}
               ) i
               WHERE i.created_at > ?
                 AND ${ownerInboxSqlPredicate('i')}
               LIMIT 1`,
            )
            .get(lastDreamAt)
        : hasActorsTable
          ? db
              .prepare(
                `${DB_HEALTH_SUBTREE_CTE}
                 SELECT 1 AS hit
                 FROM (
                   SELECT seq, target_actor_id, sender_id, kind, created_at
                   FROM inbox
                   ORDER BY seq DESC
                   LIMIT ${DREAM_INBOX_TAIL_LIMIT}
                 ) i
                 WHERE i.created_at > ?
                   AND i.target_actor_id IN (SELECT id FROM subtree)
                   AND ${ownerInboxSqlPredicate('i')}
                 LIMIT 1`,
              )
              .get(actorId, lastDreamAt)
          : db
              .prepare(
                `SELECT 1 AS hit
                 FROM (
                   SELECT seq, target_actor_id, sender_id, kind, created_at
                   FROM inbox
                   ORDER BY seq DESC
                   LIMIT ${DREAM_INBOX_TAIL_LIMIT}
                 ) i
                 WHERE i.created_at > ?
                   AND i.target_actor_id = ?
                   AND ${ownerInboxSqlPredicate('i')}
                 LIMIT 1`,
              )
              .get(lastDreamAt, actorId)
    ) as { hit: number } | undefined;
    if (hasOwnerInbox) return { suppressed: false, lastDreamAt, hasOwnerInput: true };

    const hasOwnerMsg = db
      .prepare(
        `SELECT 1 AS hit FROM messages_meta
         WHERE actor_id = ?
           AND created_at > ?
           AND role = 'user'
           AND kind IN ('input', 'say')
         LIMIT 1`,
      )
      .get(actorId, lastDreamAt) as { hit: number } | undefined;
    if (hasOwnerMsg) return { suppressed: false, lastDreamAt, hasOwnerInput: true };

    let hasGitEvolution = false;
    let lastReviewedHeadSha: string | null | undefined;
    if (codebaseWorkDir) {
      lastReviewedHeadSha = readDreamLastHeadSha(db, actorId, codebaseWorkDir);
      const lastAttemptHead = readDreamLastAttemptHeadSha(db, actorId, codebaseWorkDir);
      hasGitEvolution = hasGitEvolutionSinceLastDream(db, actorId, codebaseWorkDir, lastDreamAt, precomputedHead, {
        lastReviewedHead: lastReviewedHeadSha,
        lastAttemptHead,
      });
    }

    if (now - lastDreamAt >= cooldownMs) {
      return {
        suppressed: false,
        lastDreamAt,
        hasOwnerInput: false,
        hasGitEvolution,
        ...(lastReviewedHeadSha !== undefined ? { lastReviewedHeadSha } : {}),
      };
    }

    if (hasGitEvolution) {
      return {
        suppressed: false,
        lastDreamAt,
        hasOwnerInput: false,
        hasGitEvolution: true,
        lastReviewedHeadSha,
      };
    }

    return { suppressed: true, reason: 'unattended_cooldown_no_owner_input', lastDreamAt };
  } catch {
    return { suppressed: false, lastDreamAt: null };
  }
}

/**
 * Pure read-only Dream precomputation shared between the off-thread WAL worker (file-backed DBs)
 * and out-of-transaction in-process fallback (`:memory:` DBs).
 * Keeps `BEGIN DEFERRED` strictly scoped to SQLite snapshot reads so git/FS scans never pin WAL frames.
 */
export function evaluateDreamPrecomputeOnDb(
  db: DatabaseSync,
  tracesDir: string | null,
  actor: DreamPrecomputeActorInput,
  now: number,
  cooldownMs: number,
  syncHint?: MessagesMetaSyncHint | null,
  onCasHydrated?: (sha256: string, record: StepFrictionRecord) => void,
  opts?: {
    allowReadOnlySnapshotTx?: boolean;
    quarantinedActorIds?: ReadonlySet<string> | readonly string[];
    extraSkillDirs?: readonly string[];
    dataDir?: string | null;
  },
): DreamPrecomputeOutput {
  const projectId = actor.project_id ?? null;
  const effectiveWorkDir = resolveDreamCodebaseWorkDir(actor);
  const headInfo = readGitHeadInfo(effectiveWorkDir);

  const batchHint: MessagesMetaSyncHint | null = syncHint ? { ...syncHint } : null;
  const quarantinedActorIds = normalizeQuarantinedActorIds(opts?.quarantinedActorIds);

  let suppressed = false;
  let lastDreamAt: number | null = null;
  let previousReviewedHead: string | null = null;
  let conservationBlock: string | null = null;
  let frictionDigestBlock: string | null = null;
  let hasInvariantViolations = false;
  let hasFrictionSignals = false;
  let hasPinnedNoteChanges = false;
  let hasFrictionNotes = false;

  withOptionalReadSnapshotTx(db, opts?.allowReadOnlySnapshotTx, (allowReadOnlySnapshotTx) => {
    const guard = evaluateUnattendedDreamLoopGuard(
      db,
      actor.id,
      now,
      cooldownMs,
      effectiveWorkDir,
      headInfo,
    );
    lastDreamAt = guard.lastDreamAt;
    if (guard.suppressed) {
      suppressed = true;
    } else {
      previousReviewedHead =
        guard.lastReviewedHeadSha !== undefined
          ? guard.lastReviewedHeadSha
          : readDreamLastHeadSha(db, actor.id, effectiveWorkDir);
      const scope = {
        actorId: actor.id,
        actorKind: actor.kind,
        projectId,
      };
      const conservationReport = evaluateDreamConservationInvariants(db, scope, now, {
        syncHint: batchHint,
        allowReadOnlySnapshotTx,
        ...(quarantinedActorIds ? { quarantinedActorIds } : {}),
        ...(opts?.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
      });
      const preloadedGlobalHeaders =
        scope.actorKind === 'root'
          ? scanGlobalMessageMetaHeaders(db, DB_HEALTH_META_TAIL_LIMIT, batchHint, allowReadOnlySnapshotTx)
          : undefined;
      const frictionReport = evaluateDreamFrictionDigest(db, scope, now, {
        tracesDir,
        preloadedGlobalHeaders,
        syncHint: batchHint,
        allowReadOnlySnapshotTx,
        onCasHydrated,
        signalSinceMs: lastDreamAt,
      });
      conservationBlock = formatConservationInvariantsBlock(conservationReport);
      frictionDigestBlock = formatFrictionDigestBlock(frictionReport);
      hasInvariantViolations = hasDreamConservationViolations(conservationReport);
      hasFrictionSignals = hasDreamFrictionDigestSignals(frictionReport);
      if (lastDreamAt !== null) {
        hasPinnedNoteChanges = hasPinnedNoteChangesSince(db, scope, lastDreamAt);
        hasFrictionNotes = hasFrictionNotesSince(db, scope, lastDreamAt);
      }
    }
  });

  if (suppressed) {
    return {
      actorId: actor.id,
      actorKind: actor.kind,
      projectId,
      actorWorkDir: actor.work_dir,
      effectiveWorkDir,
      headInfo,
      previousReviewedHeadSha: null,
      lastDreamAt,
      conservationBlock: null,
      frictionDigestBlock: null,
      hygieneGateComputed: false,
      digestComputed: false,
      selfAuditComputed: false,
      computedAt: now,
    };
  }

  // Evaluate skill FS mtime strictly OUTSIDE any SQLite transaction so FS I/O never pins WAL frames.
  const hasSkillFileChanges =
    lastDreamAt !== null
      ? hasSkillFileChangesSince(lastDreamAt, effectiveWorkDir, opts?.extraSkillDirs)
      : false;

  return {
    actorId: actor.id,
    actorKind: actor.kind,
    projectId,
    actorWorkDir: actor.work_dir,
    effectiveWorkDir,
    headInfo,
    previousReviewedHeadSha: previousReviewedHead,
    lastDreamAt,
    conservationBlock,
    frictionDigestBlock,
    hasInvariantViolations,
    hasFrictionSignals,
    hasPinnedNoteChanges,
    hasFrictionNotes,
    hasSkillFileChanges,
    hygieneGateComputed: true,
    digestComputed: true,
    selfAuditComputed: true,
    computedAt: now,
  };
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

interface CachedWorkerDb {
  readonly db: DatabaseSync;
  readonly dbInstanceId: number;
  readonly ino: number;
  readonly dev: number;
  lastUsedAt: number;
}

if (!isMainThread && parentPort) {
  const port = parentPort;
  const openDbs = new Map<string, CachedWorkerDb>();

  const closeWorkerDb = (dbPath: string): void => {
    const entry = openDbs.get(dbPath);
    if (!entry) return;
    openDbs.delete(dbPath);
    try { entry.db.close(); } catch { /* ignore */ }
  };

  const closeAllWorkerDbs = (): void => {
    for (const key of [...openDbs.keys()]) closeWorkerDb(key);
  };

  const acquireWorkerDb = (dbPath: string, dbInstanceId: number): DatabaseSync => {
    const st = fs.statSync(dbPath);
    const existing = openDbs.get(dbPath);
    if (
      existing &&
      existing.dbInstanceId === dbInstanceId &&
      existing.ino === st.ino &&
      existing.dev === st.dev
    ) {
      existing.lastUsedAt = Date.now();
      openDbs.delete(dbPath);
      openDbs.set(dbPath, existing);
      return existing.db;
    }
    if (existing) closeWorkerDb(dbPath);
    while (openDbs.size >= MAX_WORKER_OPEN_DBS) {
      const oldestKey = openDbs.keys().next().value;
      if (oldestKey === undefined) break;
      closeWorkerDb(oldestKey);
    }
    const db = openReadOnlyDb(dbPath, { busyTimeoutMs: 5000, cacheSizeKb: 32768 });
    openDbs.set(dbPath, {
      db,
      dbInstanceId,
      ino: st.ino,
      dev: st.dev,
      lastUsedAt: Date.now(),
    });
    return db;
  };

  const idleTimer = setInterval(() => {
    const cutoff = Date.now() - WORKER_DB_IDLE_MS;
    for (const [key, entry] of openDbs.entries()) {
      if (entry.lastUsedAt < cutoff) closeWorkerDb(key);
    }
  }, WORKER_DB_IDLE_MS);
  idleTimer.unref();

  port.on('message', (msg: DiagnosticsWorkerRequest) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'close_db') {
      closeWorkerDb(msg.dbPath);
      if (typeof msg.id === 'number') {
        const ack: DiagnosticsWorkerResponse = { type: 'close_db_ack', id: msg.id };
        port.postMessage(ack);
      }
      return;
    }
    if (msg.type === 'shutdown') {
      clearInterval(idleTimer);
      closeAllWorkerDbs();
      port.close();
      return;
    }
    if (msg.type === 'eval') {
      try {
        const db = acquireWorkerDb(msg.dbPath, msg.dbInstanceId);
        const hydratedCas: Array<readonly [string, StepFrictionRecord]> = [];
        const startedSnapshotTx = !isDbInTransaction(db);
        if (startedSnapshotTx) db.exec('BEGIN DEFERRED');
        let selfAudit: SystemDiagnosticsSelfAudit;
        try {
          selfAudit = evaluateSelfAuditOnDb(
            db,
            msg.dbPath,
            msg.tracesDir,
            msg.actor,
            msg.now,
            msg.syncHint,
            (sha, rec) => {
              hydratedCas.push([sha, rec]);
            },
            { allowReadOnlySnapshotTx: true, quarantinedActorIds: msg.quarantinedActorIds, dataDir: msg.dataDir },
          );
        } finally {
          if (startedSnapshotTx && isDbInTransaction(db)) {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          }
        }
        const systemdDrift = msg.systemdOpts
          ? checkSystemdUnitDriftMemoized({
              releaseDir: msg.systemdOpts.releaseDir,
              installedDir: msg.systemdOpts.installedDir,
              platform: msg.systemdOpts.platform,
              env: {},
            })
          : undefined;
        const response: DiagnosticsWorkerResponse = {
          type: 'eval_result',
          id: msg.id,
          ok: true,
          selfAudit,
          ...(systemdDrift ? { systemdDrift } : {}),
          ...(hydratedCas.length > 0 ? { hydratedCas } : {}),
        };
        port.postMessage(response);
      } catch (err) {
        closeWorkerDb(msg.dbPath);
        const response: DiagnosticsWorkerResponse = {
          type: 'eval_result',
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        port.postMessage(response);
      }
      return;
    }
    if (msg.type === 'dream_precompute') {
      try {
        const db = acquireWorkerDb(msg.dbPath, msg.dbInstanceId);
        const hydratedCas: Array<readonly [string, StepFrictionRecord]> = [];
        const precompute = evaluateDreamPrecomputeOnDb(
          db,
          msg.tracesDir,
          msg.actor,
          msg.now,
          msg.cooldownMs,
          msg.syncHint,
          (sha, rec) => {
            hydratedCas.push([sha, rec]);
          },
          {
            quarantinedActorIds: msg.quarantinedActorIds,
            extraSkillDirs: msg.extraSkillDirs,
            dataDir: msg.dataDir,
          },
        );
        const response: DiagnosticsWorkerResponse = {
          type: 'dream_precompute_result',
          id: msg.id,
          ok: true,
          precompute,
          ...(hydratedCas.length > 0 ? { hydratedCas } : {}),
        };
        port.postMessage(response);
      } catch (err) {
        closeWorkerDb(msg.dbPath);
        const response: DiagnosticsWorkerResponse = {
          type: 'dream_precompute_result',
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        port.postMessage(response);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Main-thread reusable worker client pool (per-instance job isolation & cleanup)
// ---------------------------------------------------------------------------

export interface SelfAuditEvalOutput {
  readonly selfAudit: SystemDiagnosticsSelfAudit;
  readonly systemdDrift?: SystemdDriftReport;
  readonly hydratedCas?: ReadonlyArray<readonly [string, StepFrictionRecord]>;
}

export type DiagnosticsWorkerError = Error & { code: string; allowInProcessFallback: boolean };

interface QueueEntryBase {
  readonly id: number;
  readonly timeoutMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
}

interface PendingEvalJob extends QueueEntryBase {
  readonly kind: 'eval';
  readonly req: Extract<DiagnosticsWorkerRequest, { type: 'eval' }>;
  readonly resolve: (value: SelfAuditEvalOutput) => void;
  readonly reject: (err: Error) => void;
}

interface PendingDreamWorkerJob extends QueueEntryBase {
  readonly kind: 'dream_precompute';
  readonly req: Extract<DiagnosticsWorkerRequest, { type: 'dream_precompute' }>;
  readonly resolve: (value: DreamPrecomputeWorkerOutput) => void;
  readonly reject: (err: Error) => void;
}

interface PendingCloseDbJob extends QueueEntryBase {
  readonly kind: 'close_db';
  readonly req: Extract<DiagnosticsWorkerRequest, { type: 'close_db' }>;
  readonly resolve: () => void;
}

type WorkerQueueEntry = PendingEvalJob | PendingDreamWorkerJob | PendingCloseDbJob;

interface ActiveDiagnosticsWorker {
  readonly worker: Worker;
  activeJob: WorkerQueueEntry | null;
  online: boolean;
  detached: boolean;
}

const dbInstanceIdByRaw = new WeakMap<object, number>();
let nextDbInstanceId = 1;

/** Stable per-connection ID shared across `system.diagnostics` and Dream precompute worker tasks. */
export function getDbInstanceId(rawDb: object): number {
  let id = dbInstanceIdByRaw.get(rawDb);
  if (id === undefined) {
    id = nextDbInstanceId++;
    dbInstanceIdByRaw.set(rawDb, id);
  }
  return id;
}

function makeWorkerError(code: string, message: string, allowInProcessFallback: boolean): DiagnosticsWorkerError {
  return Object.assign(new Error(message), { code, allowInProcessFallback });
}

let diagWorker: ActiveDiagnosticsWorker | null = null;
let diagWorkerIdleTimer: ReturnType<typeof setTimeout> | null = null;
// Host-side FIFO queue ensures at most 1 active head-of-line message is executing on `diagWorker`
// at a time, so a queued waiter timing out behind a healthy active job never terminates the worker.
const pendingQueue: WorkerQueueEntry[] = [];
const terminatingWorkers = new Set<Promise<void>>();
let nextWorkerJobId = 1;
let workerEvalTimeoutMsOverride: number | null = null;
let workerDreamPrecomputeTimeoutMsOverride: number | null = null;
let workerUrlOverride: URL | null = null;

function terminateWorkerTracked(worker: Worker): Promise<void> {
  const p = worker.terminate().then(
    () => undefined,
    () => undefined,
  );
  terminatingWorkers.add(p);
  void p.finally(() => {
    terminatingWorkers.delete(p);
  });
  return p;
}

async function awaitTerminatingWorkers(): Promise<void> {
  if (terminatingWorkers.size === 0) return;
  await Promise.allSettled([...terminatingWorkers]);
}

export function setDiagnosticsWorkerTestConfigForTest(
  cfg: { evalTimeoutMs?: number | null; dreamPrecomputeTimeoutMs?: number | null; workerUrl?: URL | null } | null,
): void {
  workerEvalTimeoutMsOverride = cfg?.evalTimeoutMs ?? null;
  workerDreamPrecomputeTimeoutMsOverride = cfg?.dreamPrecomputeTimeoutMs ?? null;
  workerUrlOverride = cfg?.workerUrl ?? null;
}

/**
 * Resolves the sibling `system-diagnostics-worker` module URL in both `.ts` source
 * execution (Node 24 strip-types) and compiled `packages/kernel/dist/*.js` execution.
 */
export function resolveDiagnosticsWorkerUrl(metaUrl: string = import.meta.url): URL {
  const ext = new URL(metaUrl).pathname.endsWith('.ts') ? '.ts' : '.js';
  const sibling = new URL(`./system-diagnostics-worker${ext}`, metaUrl);
  try {
    if (fs.existsSync(fileURLToPath(sibling))) return sibling;
    const runtimeRoot = resolveLeafRuntimeRoot(metaUrl, '../../../..');
    const codeSubdir = ext === '.ts' ? 'src' : 'dist';
    const fallbackPath = path.join(
      runtimeRoot,
      'packages',
      'kernel',
      codeSubdir,
      'protocol',
      'handlers',
      `system-diagnostics-worker${ext}`,
    );
    if (fs.existsSync(fallbackPath)) return pathToFileURL(fallbackPath);
  } catch {
    // Preserve sibling URL for synthetic/non-file test URLs
  }
  return sibling;
}

function buildWorkerExecArgv(): string[] {
  return process.execArgv.filter(
    (arg) => arg === '--experimental-strip-types' || arg === '--no-experimental-strip-types',
  );
}

export function isOnDiskSqlitePath(dbPath: string | undefined): dbPath is string {
  return Boolean(dbPath && dbPath !== ':memory:' && !dbPath.startsWith('file::memory:'));
}

function hasPendingJobs(instance: ActiveDiagnosticsWorker): boolean {
  return instance.activeJob !== null || pendingQueue.length > 0;
}

function clearWorkerIdleTimer(): void {
  if (diagWorkerIdleTimer) {
    clearTimeout(diagWorkerIdleTimer);
    diagWorkerIdleTimer = null;
  }
}

function scheduleWorkerIdleShutdown(instance: ActiveDiagnosticsWorker): void {
  if (diagWorker !== instance || instance.detached || hasPendingJobs(instance)) return;
  clearWorkerIdleTimer();
  instance.worker.unref();
  diagWorkerIdleTimer = setTimeout(() => {
    diagWorkerIdleTimer = null;
    if (diagWorker === instance && !hasPendingJobs(instance)) void shutdownSystemDiagnosticsWorker();
  }, WORKER_IDLE_SHUTDOWN_MS);
  diagWorkerIdleTimer.unref();
}

function clearEntryTimer(entry: WorkerQueueEntry): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

function settleEntryAsFailed(
  entry: WorkerQueueEntry,
  err: Error,
  waitBeforeCloseResolve?: Promise<void>,
): void {
  if (entry.settled) return;
  entry.settled = true;
  clearEntryTimer(entry);
  if (entry.kind === 'close_db') {
    if (waitBeforeCloseResolve) {
      void waitBeforeCloseResolve.finally(() => entry.resolve());
    } else {
      entry.resolve();
    }
  } else {
    entry.reject(err);
  }
}

function resolveLeadingCloseDbJobs(waitBeforeResolve?: Promise<void>): void {
  while (pendingQueue.length > 0 && pendingQueue[0]!.kind === 'close_db') {
    const closeEntry = pendingQueue.shift()! as PendingCloseDbJob;
    if (closeEntry.settled) continue;
    closeEntry.settled = true;
    clearEntryTimer(closeEntry);
    if (waitBeforeResolve) {
      void waitBeforeResolve.finally(() => closeEntry.resolve());
    } else {
      closeEntry.resolve();
    }
  }
}

function failQueuedJobs(err: Error, waitBeforeCloseResolve?: Promise<void>): void {
  while (pendingQueue.length > 0) {
    const entry = pendingQueue.shift()!;
    settleEntryAsFailed(entry, err, waitBeforeCloseResolve);
  }
}

function detachWorkerInstance(
  instance: ActiveDiagnosticsWorker,
  failErr?: Error,
  waitBeforeCloseResolve?: Promise<void>,
): void {
  if (diagWorker === instance) {
    diagWorker = null;
    clearWorkerIdleTimer();
  }
  instance.detached = true;
  if (failErr && instance.activeJob) {
    const active = instance.activeJob;
    instance.activeJob = null;
    settleEntryAsFailed(active, failErr, waitBeforeCloseResolve);
  }
}

function failWorkerCrash(instance: ActiveDiagnosticsWorker, err: Error, waitBeforeCloseResolve?: Promise<void>): void {
  const wasCurrent = diagWorker === instance && !instance.detached;
  detachWorkerInstance(instance, err, waitBeforeCloseResolve);
  if (wasCurrent) {
    failQueuedJobs(err, waitBeforeCloseResolve);
  }
}

function makeJobTimeoutError(kind: 'eval' | 'dream_precompute', timeoutMs: number): DiagnosticsWorkerError {
  return kind === 'dream_precompute'
    ? makeWorkerError('dream_precompute_worker_timeout', `dream_precompute_worker_timeout_${timeoutMs}ms`, false)
    : makeWorkerError('diagnostics_worker_timeout', `diagnostics_worker_timeout_${timeoutMs}ms`, false);
}

function armQueueWaitTimer(entry: PendingEvalJob | PendingDreamWorkerJob): void {
  clearEntryTimer(entry);
  entry.timer = setTimeout(() => {
    if (entry.settled) return;
    const idx = pendingQueue.indexOf(entry);
    if (idx === -1) return; // already promoted to active head-of-line job or removed
    pendingQueue.splice(idx, 1);
    entry.settled = true;
    entry.timer = null;
    // Queued waiter exceeded wait budget behind a healthy active job: reject ONLY this waiter
    // without terminating `diagWorker` or disrupting the in-flight head-of-line job.
    entry.reject(makeJobTimeoutError(entry.kind, entry.timeoutMs));
  }, entry.timeoutMs);
  entry.timer.unref();
}

function pumpWorkerQueue(): void {
  while (true) {
    if (pendingQueue.length === 0) {
      if (diagWorker && !diagWorker.detached && diagWorker.activeJob === null) {
        scheduleWorkerIdleShutdown(diagWorker);
      }
      return;
    }
    if (diagWorker && !diagWorker.detached && diagWorker.activeJob !== null) {
      return;
    }
    if (!diagWorker || diagWorker.detached) {
      resolveLeadingCloseDbJobs();
      if (pendingQueue.length === 0) return;
    }
    const instance = getOrSpawnDiagnosticsWorker();
    if (!instance) {
      failQueuedJobs(makeWorkerError('diagnostics_worker_unavailable', 'diagnostics_worker_unavailable', true));
      return;
    }
    if (instance.activeJob !== null) return;

    const entry = pendingQueue.shift()!;
    if (entry.settled) continue;

    clearWorkerIdleTimer();
    instance.worker.ref();
    instance.activeJob = entry;

    if (entry.kind === 'eval' || entry.kind === 'dream_precompute') {
      // Replace any queue-wait timer with an active head-of-line execution timer now that the
      // request is actually executing on `diagWorker`. Only an active execution timeout terminates
      // and respawns the worker.
      clearEntryTimer(entry);
      entry.timer = setTimeout(() => {
        if (entry.settled || instance.activeJob !== entry) return;
        entry.settled = true;
        entry.timer = null;
        instance.activeJob = null;
        const err = makeJobTimeoutError(entry.kind, entry.timeoutMs);
        detachWorkerInstance(instance);
        const termPromise = terminateWorkerTracked(instance.worker);
        resolveLeadingCloseDbJobs(termPromise);
        entry.reject(err);
        pumpWorkerQueue();
      }, entry.timeoutMs);
      entry.timer.unref();
    }

    try {
      instance.worker.postMessage(entry.req);
      return;
    } catch (err) {
      clearEntryTimer(entry);
      entry.settled = true;
      instance.activeJob = null;
      if (entry.kind === 'close_db') {
        detachWorkerInstance(instance);
        const termPromise = terminateWorkerTracked(instance.worker);
        resolveLeadingCloseDbJobs(termPromise);
        void termPromise.finally(() => entry.resolve());
      } else {
        entry.reject(
          makeWorkerError(
            entry.kind === 'dream_precompute' ? 'dream_precompute_worker_post_failed' : 'diagnostics_worker_post_failed',
            err instanceof Error ? err.message : String(err),
            !instance.online,
          ),
        );
      }
    }
  }
}

function getOrSpawnDiagnosticsWorker(): ActiveDiagnosticsWorker | null {
  if (diagWorker && !diagWorker.detached) return diagWorker;
  const workerUrl = workerUrlOverride ?? resolveDiagnosticsWorkerUrl();
  try {
    if (!fs.existsSync(fileURLToPath(workerUrl))) return null;
    const worker = new Worker(workerUrl, { execArgv: buildWorkerExecArgv() });
    worker.unref();
    const instance: ActiveDiagnosticsWorker = {
      worker,
      activeJob: null,
      online: false,
      detached: false,
    };
    worker.on('online', () => { instance.online = true; });
    worker.on('message', (msg: DiagnosticsWorkerResponse) => {
      if (!msg || typeof msg !== 'object') return;
      const active = instance.activeJob;
      if (!active || active.id !== msg.id) return;

      if (msg.type === 'close_db_ack') {
        if (active.kind !== 'close_db') return;
        instance.activeJob = null;
        active.settled = true;
        clearEntryTimer(active);
        active.resolve();
        if (diagWorker === instance && !instance.detached) pumpWorkerQueue();
        return;
      }
      if (msg.type === 'dream_precompute_result') {
        if (active.kind !== 'dream_precompute') return;
        instance.activeJob = null;
        active.settled = true;
        clearEntryTimer(active);
        if (msg.ok) {
          active.resolve({
            precompute: msg.precompute,
            ...(msg.hydratedCas ? { hydratedCas: msg.hydratedCas } : {}),
          });
        } else {
          active.reject(
            makeWorkerError('dream_precompute_worker_failed', msg.error || 'dream_precompute_worker_failed', false),
          );
        }
        if (diagWorker === instance && !instance.detached) pumpWorkerQueue();
        return;
      }
      if (active.kind !== 'eval') return;
      instance.activeJob = null;
      active.settled = true;
      clearEntryTimer(active);
      if (msg.ok) {
        active.resolve({
          selfAudit: msg.selfAudit,
          ...(msg.systemdDrift ? { systemdDrift: msg.systemdDrift } : {}),
          ...(msg.hydratedCas ? { hydratedCas: msg.hydratedCas } : {}),
        });
      } else {
        active.reject(makeWorkerError('diagnostics_worker_eval_failed', msg.error || 'diagnostics_worker_eval_failed', false));
      }
      if (diagWorker === instance && !instance.detached) pumpWorkerQueue();
    });
    worker.on('messageerror', (err) => {
      const termPromise = terminateWorkerTracked(worker);
      failWorkerCrash(
        instance,
        makeWorkerError('diagnostics_worker_messageerror', `diagnostics_worker_messageerror:${err instanceof Error ? err.message : String(err)}`, false),
        termPromise,
      );
    });
    worker.on('error', (err) => {
      failWorkerCrash(
        instance,
        makeWorkerError('diagnostics_worker_error', `diagnostics_worker_error:${err instanceof Error ? err.message : String(err)}`, !instance.online),
      );
    });
    worker.on('exit', (code) => {
      failWorkerCrash(
        instance,
        makeWorkerError('diagnostics_worker_exited', `diagnostics_worker_exited:${code}`, !instance.online),
      );
    });
    diagWorker = instance;
    return instance;
  } catch {
    return null;
  }
}

/**
 * Releases the worker's cached read-only SQLite handle for `dbPath` (awaiting worker ack
 * or a short bounded timeout) so `-wal`/`-shm` files are unpinned on `KernelServer.close()`.
 */
export async function closeSystemDiagnosticsWorkerDb(dbPath: string, timeoutMs = 2000): Promise<void> {
  if (!isOnDiskSqlitePath(dbPath)) return;
  const instance = diagWorker;
  if ((!instance || instance.detached) && pendingQueue.length === 0) {
    await awaitTerminatingWorkers();
    return;
  }
  const id = nextWorkerJobId++;
  await new Promise<void>((resolve) => {
    const entry: PendingCloseDbJob = {
      kind: 'close_db',
      id,
      timeoutMs,
      req: { type: 'close_db', id, dbPath },
      resolve,
      timer: null,
      settled: false,
    };
    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      entry.settled = true;
      entry.timer = null;
      const idx = pendingQueue.indexOf(entry);
      if (idx !== -1) pendingQueue.splice(idx, 1);

      const current = diagWorker;
      const err = makeWorkerError('diagnostics_worker_close_timeout', `diagnostics_worker_close_timeout_${timeoutMs}ms`, false);
      if (current && !current.detached) {
        if (current.activeJob === entry) current.activeJob = null;
        // Worker failed to ack close_db within timeout (e.g. wedged job): terminate to guarantee FD release.
        const termPromise = terminateWorkerTracked(current.worker);
        detachWorkerInstance(current, err, termPromise);
        // Reject any queued eval/dream jobs targeting the closing DB so they cannot reopen it after close.
        for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
          const queued = pendingQueue[i]!;
          if (queued.kind !== 'close_db' && queued.req.dbPath === dbPath) {
            pendingQueue.splice(i, 1);
            settleEntryAsFailed(queued, err, termPromise);
          }
        }
        resolveLeadingCloseDbJobs(termPromise);
        void termPromise.finally(() => resolve());
        pumpWorkerQueue();
      } else {
        void awaitTerminatingWorkers().finally(() => resolve());
      }
    }, timeoutMs);
    entry.timer.unref();
    pendingQueue.push(entry);
    pumpWorkerQueue();
  });
  await awaitTerminatingWorkers();
}

/**
 * Cleanly shuts down the reusable off-thread diagnostics worker (if spawned),
 * closing its read-only SQLite handles without hanging tests or `KernelServer.close()`.
 */
export async function shutdownSystemDiagnosticsWorker(): Promise<void> {
  const err = makeWorkerError('diagnostics_worker_shutdown', 'diagnostics_worker_shutdown', false);
  const instance = diagWorker;
  clearWorkerIdleTimer();
  if (instance) {
    detachWorkerInstance(instance, err);
    try {
      const req: DiagnosticsWorkerRequest = { type: 'shutdown' };
      instance.worker.postMessage(req);
    } catch { /* ignore if already exiting */ }
    const termPromise = terminateWorkerTracked(instance.worker);
    failQueuedJobs(err, termPromise);
    await termPromise;
  } else {
    failQueuedJobs(err);
  }
  await awaitTerminatingWorkers();
}

export function runInDiagnosticsWorker(params: {
  dbPath: string;
  dbInstanceId: number;
  dataDir?: string | null;
  tracesDir: string | null;
  actor: DiagnosticsWorkerEvalActor;
  now: number;
  syncHint: MessagesMetaSyncHint | null;
  systemdOpts: DiagnosticsWorkerSystemdOptions | null;
  quarantinedActorIds?: readonly string[];
}): Promise<SelfAuditEvalOutput> {
  const instance = getOrSpawnDiagnosticsWorker();
  if (!instance) {
    return Promise.reject(makeWorkerError('diagnostics_worker_unavailable', 'diagnostics_worker_unavailable', true));
  }
  const id = nextWorkerJobId++;
  const evalTimeoutMs = workerEvalTimeoutMsOverride ?? WORKER_EVAL_TIMEOUT_MS;
  return new Promise<SelfAuditEvalOutput>((resolve, reject) => {
    const entry: PendingEvalJob = {
      kind: 'eval',
      id,
      timeoutMs: evalTimeoutMs,
      req: {
        type: 'eval',
        id,
        dbPath: params.dbPath,
        dbInstanceId: params.dbInstanceId,
        ...(params.dataDir !== undefined ? { dataDir: params.dataDir } : {}),
        tracesDir: params.tracesDir,
        actor: params.actor,
        now: params.now,
        syncHint: params.syncHint,
        systemdOpts: params.systemdOpts,
        ...(params.quarantinedActorIds && params.quarantinedActorIds.length > 0
          ? { quarantinedActorIds: [...params.quarantinedActorIds] }
          : {}),
      },
      resolve,
      reject,
      timer: null,
      settled: false,
    };
    pendingQueue.push(entry);
    pumpWorkerQueue();
    if (!entry.settled && pendingQueue.includes(entry)) {
      armQueueWaitTimer(entry);
    }
  });
}

export function runDreamPrecomputeInWorker(params: {
  dbPath: string;
  dbInstanceId: number;
  dataDir?: string | null;
  tracesDir: string | null;
  actor: DreamPrecomputeActorInput;
  now: number;
  cooldownMs: number;
  syncHint: MessagesMetaSyncHint | null;
  quarantinedActorIds?: readonly string[];
  extraSkillDirs?: readonly string[];
}): Promise<DreamPrecomputeWorkerOutput> {
  const instance = getOrSpawnDiagnosticsWorker();
  if (!instance) {
    return Promise.reject(makeWorkerError('diagnostics_worker_unavailable', 'diagnostics_worker_unavailable', true));
  }
  const id = nextWorkerJobId++;
  const dreamTimeoutMs =
    workerDreamPrecomputeTimeoutMsOverride ?? workerEvalTimeoutMsOverride ?? WORKER_DREAM_PRECOMPUTE_TIMEOUT_MS;
  return new Promise<DreamPrecomputeWorkerOutput>((resolve, reject) => {
    const entry: PendingDreamWorkerJob = {
      kind: 'dream_precompute',
      id,
      timeoutMs: dreamTimeoutMs,
      req: {
        type: 'dream_precompute',
        id,
        dbPath: params.dbPath,
        dbInstanceId: params.dbInstanceId,
        ...(params.dataDir !== undefined ? { dataDir: params.dataDir } : {}),
        tracesDir: params.tracesDir,
        actor: params.actor,
        now: params.now,
        cooldownMs: params.cooldownMs,
        syncHint: params.syncHint,
        ...(params.quarantinedActorIds && params.quarantinedActorIds.length > 0
          ? { quarantinedActorIds: [...params.quarantinedActorIds] }
          : {}),
        ...(params.extraSkillDirs && params.extraSkillDirs.length > 0
          ? { extraSkillDirs: [...params.extraSkillDirs] }
          : {}),
      },
      resolve,
      reject,
      timer: null,
      settled: false,
    };
    pendingQueue.push(entry);
    pumpWorkerQueue();
    if (!entry.settled && pendingQueue.includes(entry)) {
      armQueueWaitTimer(entry);
    }
  });
}
