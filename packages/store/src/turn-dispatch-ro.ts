import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import path from 'node:path';
import { canonicalizeExistingRootPrefix, TRUSTED_ROUTING_INBOX_KINDS } from '../../platform/src/index.ts';
import { queryActorPostCompactMetricsLight } from './actor-watermark.ts';
import {
  getDbSchemaVersion, getTableColumns, hasTable, readDbVersionSnapshot, resolveSqliteDbFilePath, withPinnedDbSchema,
  type DbVersionSnapshot,
} from './db.ts';
import { createStoreEmbedResolver } from './embed-resolver.ts';
import type { EmbedResolver } from './embed.ts';
import { queryLiveDbEpoch } from './gateway-ops-ro.ts';
import { resolveHostDeliverablesDir } from './host-deliverables.ts';
import { inboxDeliveryReadySql, nonCancelledInboxSqlPredicate } from './owner-inbox.ts';
import { listPinnedNotesForActor, type PinnedNoteRecord, type ScopeActorDescriptor } from './pinned-notes.ts';
import { soonInboxReadySql } from './queries.ts';
import {
  getWorkspaceBudgetInFlightCents, releaseWorkspaceBudgetReservation, reserveWorkspaceBudget, workspaceBudgetBlockDetail,
  type WorkspaceBudgetBlockDetail, type WorkspaceBudgetReserveOptions, type WorkspaceBudgetReserveResult,
} from './workspace-budget.ts';

const TRUSTED_NULL_SENDER_SQL = `(
  sa.id IS NULL AND (
    LOWER(TRIM(COALESCE(i.sender_id, ''))) IN ('root', 'system', 'kernel', 'gateway', 'control_plane', 'control-plane', 'user', 'owner')
    OR (SUBSTR(LOWER(TRIM(COALESCE(i.sender_id, ''))), 1, 3) = 'im:' AND LENGTH(TRIM(COALESCE(i.sender_id, ''))) > 3)
  )
)`;

const trustedKindsSql = [...TRUSTED_ROUTING_INBOX_KINDS].map(kind => `'${kind.replaceAll("'", "''")}'`).join(', ');
const TRUSTED_ROUTING_INBOX_FILTER_SQL = `LOWER(TRIM(COALESCE(i.kind, ''))) IN (${trustedKindsSql})
  AND (LOWER(TRIM(COALESCE(sa.kind, ''))) = 'root' OR ${TRUSTED_NULL_SENDER_SQL})`;

const ROUTING_META_SQL_PREDICATE = `(
  instr(i.payload, 'requiredCapabilities') > 0
  OR instr(i.payload, 'required_capabilities') > 0
  OR instr(i.payload, 'preferredNodeId') > 0
  OR instr(i.payload, 'preferred_node_id') > 0
  OR instr(i.payload, 'blobRefs') > 0
  OR instr(i.payload, 'blob_refs') > 0
  OR instr(i.payload, 'inputManifestSha256') > 0
  OR instr(i.payload, 'input_manifest_sha256') > 0
  OR instr(i.payload, 'sandboxMode') > 0
  OR instr(i.payload, 'sandbox_mode') > 0
  OR instr(i.payload, 'effort') > 0
  OR instr(i.payload, 'subagents') > 0
  OR instr(i.payload, 'timeoutMs') > 0
  OR instr(i.payload, 'timeout_ms') > 0
  OR instr(i.payload, 'persistent') > 0
  OR LOWER(TRIM(COALESCE(i.kind, ''))) = 'remote_turn'
)`;

export interface DispatchDelegateRow {
  senderId: string | null;
  kind: string | null;
  senderActorKind: string | null;
  payload: string;
}

export interface DispatchRoutingInput extends DispatchDelegateRow {
  seq: number;
  urgency: string;
  refId: string | null;
}

export interface DispatchRunnableRow {
  actorId: string;
  kind: string;
  model: string | null;
  workDir: string | null;
  workspaceJson: string | null;
  projectId: string | null;
  readOnly: number | null;
  actorSandboxMode: string | null;
  actorRequiredCapabilities: string | null;
  actorBlobRefs: string | null;
  actorIssueId: string | null;
  firstRoutingSeq: number | null;
  hasInterrupt: number;
  oldestInboxSeq: number;
  maxInboxSeq: number;
}

type TurnIdentity = { turn_id: string; lease_epoch: number };
type AttemptLimits = { attempt_num: number; max_attempts: number };
type Interruption = { recovery_source: string | null; failure_reason: string | null };
type PeerScope = TurnIdentity & {
  actor_id: string;
  host_scope_json: string | null;
  work_dir: string | null;
  issue_id: string | null;
};

export interface TurnDispatchEmbedResolverOptions {
  readonly viewerActorId: string;
  readonly source?: {
    readonly refId?: string | null;
    readonly senderId: string;
    readonly kind: string;
    readonly payload: Record<string, unknown>;
  };
  readonly tracesDir?: string;
}

export interface PinnedNotesReader {
  listPinnedNotes(actor: ScopeActorDescriptor, limit?: number): PinnedNoteRecord[];
}

export interface TurnDispatchBudgetCommands {
  reserve(
    settings: Record<string, unknown>,
    opts: WorkspaceBudgetReserveOptions,
  ): WorkspaceBudgetReserveResult;
  release(reservationId: string, ownerId?: string): void;
}

export interface TurnDispatchSyncAction {
  seq: number;
  entity_type?: string;
  entityType?: string;
  entity_id?: string;
  entityId?: string;
  op?: string;
  payload?: unknown;
}

export interface TurnDispatchSyncStore {
  readonly tracesDir?: string;
  getDataVersion?(): number;
  getLatestSyncSeq?(): number;
  getSettings?(): Record<string, unknown>;
  getSync?(since?: number, limit?: number): {
    seq?: number;
    hasMore?: boolean;
    actions: readonly TurnDispatchSyncAction[];
  };
}

export interface TurnDispatchStoreBindings extends TurnDispatchSyncStore {
  readonly reads?: TurnDispatchReadRepository;
  readonly budgetCommands?: TurnDispatchBudgetCommands;
}

export interface LegacyTurnDispatchDbStore extends TurnDispatchSyncStore {
  readonly db?: DatabaseSync;
}

export type TurnDispatchStoreInput<
  TExtra extends object = Record<string, never>,
> = (TurnDispatchStoreBindings & TExtra) | (LegacyTurnDispatchDbStore & Partial<TExtra>);

export type TurnDispatchReadRepository = ReturnType<typeof buildTurnDispatchReads>;
export type TurnDispatchReadSource = TurnDispatchReadRepository | DatabaseSync;
export type PinnedNotesSource = PinnedNotesReader | TurnDispatchReadRepository | DatabaseSync;

const repositories = new WeakMap<DatabaseSync, TurnDispatchReadRepository>();
const budgetCommandAdapters = new WeakMap<DatabaseSync, TurnDispatchBudgetCommands>();

/** Share statements per connection. Never cache row values or turn read errors into missing rows. */
export function createTurnDispatchReads(db: DatabaseSync): TurnDispatchReadRepository {
  let reads = repositories.get(db);
  if (!reads) {
    reads = buildTurnDispatchReads(db);
    repositories.set(db, reads);
  }
  return reads;
}

/** Separate write command adapter for local no-RPC budget fallback; never mixed into read repositories. */
export function createTurnDispatchBudgetCommands(db: DatabaseSync): TurnDispatchBudgetCommands {
  let commands = budgetCommandAdapters.get(db);
  if (!commands) {
    commands = {
      reserve(settings, opts) {
        return reserveWorkspaceBudget(db, settings, opts);
      },
      release(reservationId, ownerId) {
        releaseWorkspaceBudgetReservation(db, reservationId, ownerId);
      },
    };
    budgetCommandAdapters.set(db, commands);
  }
  return commands;
}

export function isTurnDispatchReadRepository(value: unknown): value is TurnDispatchReadRepository {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as TurnDispatchReadRepository).withPinnedSchema === 'function' &&
    typeof (value as TurnDispatchReadRepository).createEmbedResolver === 'function' &&
    Boolean((value as TurnDispatchReadRepository).routing) &&
    Boolean((value as TurnDispatchReadRepository).context)
  );
}

export function resolveTurnDispatchReads(source: TurnDispatchReadSource): TurnDispatchReadRepository {
  return isTurnDispatchReadRepository(source) ? source : createTurnDispatchReads(source);
}

export function readPinnedNotesFromSource(
  source: PinnedNotesSource,
  actor: ScopeActorDescriptor,
  limit?: number,
): PinnedNoteRecord[] {
  if (isTurnDispatchReadRepository(source)) {
    return source.context.listPinnedNotes(actor, limit);
  }
  if (typeof (source as PinnedNotesReader).listPinnedNotes === 'function') {
    return (source as PinnedNotesReader).listPinnedNotes(actor, limit);
  }
  return listPinnedNotesForActor(source as DatabaseSync, actor, limit);
}

/**
 * Outer-boundary compatibility adapter: accepts either a typed store binding
 * (`reads` + optional write/kernel hooks) or a legacy `{ db }` store object and
 * resolves it to narrow typed interfaces without exposing `.db` downstream.
 */
export function resolveTurnDispatchStore<
  TKernelHooks extends object = Record<string, never>,
>(
  store: TurnDispatchStoreInput<TKernelHooks> | undefined,
  bindKernelHooks?: (db: DatabaseSync) => TKernelHooks,
): (TurnDispatchStoreBindings & Partial<TKernelHooks>) | undefined {
  if (!store) return undefined;
  const legacyDb = 'db' in store ? store.db : undefined;
  const explicitReads = 'reads' in store ? store.reads : undefined;
  const explicitBudgetCommands = 'budgetCommands' in store ? store.budgetCommands : undefined;
  const reads = explicitReads ?? (legacyDb ? createTurnDispatchReads(legacyDb) : undefined);
  const budgetCommands = explicitBudgetCommands ?? (legacyDb ? createTurnDispatchBudgetCommands(legacyDb) : undefined);
  const kernelHooks = legacyDb && bindKernelHooks ? bindKernelHooks(legacyDb) : undefined;
  const { db: _omittedDb, ...rest } = store as TurnDispatchStoreBindings & Partial<TKernelHooks> & { db?: unknown };
  const resolved: Record<string, unknown> = {};
  if (kernelHooks) {
    for (const [k, v] of Object.entries(kernelHooks)) {
      if (v !== undefined) resolved[k] = v;
    }
  }
  for (const [k, v] of Object.entries(rest)) {
    if (v !== undefined) resolved[k] = v;
  }
  if (store.tracesDir !== undefined) resolved.tracesDir = store.tracesDir;
  if (reads) resolved.reads = reads;
  if (budgetCommands) resolved.budgetCommands = budgetCommands;
  // Bind sync methods to original store instance (supports class instances like GatewayRoStore).
  if (typeof store.getDataVersion === 'function') {
    resolved.getDataVersion = () => store.getDataVersion!();
  }
  if (typeof store.getLatestSyncSeq === 'function') {
    resolved.getLatestSyncSeq = () => store.getLatestSyncSeq!();
  }
  if (typeof store.getSettings === 'function') {
    resolved.getSettings = () => store.getSettings!();
  }
  if (typeof store.getSync === 'function') {
    resolved.getSync = (since?: number, limit?: number) => store.getSync!(since, limit);
  }
  return resolved as TurnDispatchStoreBindings & Partial<TKernelHooks>;
}

function buildTurnDispatchReads(db: DatabaseSync) {
  const statements = new Map<string, StatementSync>();
  function statement(sql: string): StatementSync {
    let stmt = statements.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      statements.set(sql, stmt);
    }
    return stmt;
  }
  function get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return statement(sql).get(...params) as T | undefined;
  }
  function all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return statement(sql).all(...params) as T[];
  }

  const actors = {
    listIds() {
      return all<{ id: string }>('SELECT id FROM actors').map(row => row.id);
    },
    getKind(actorId: string) {
      return get<{ kind: string }>('SELECT kind FROM actors WHERE id = ?', actorId)?.kind;
    },
    getRouting(actorId: string) {
      return get<{ kind: string; model: string | null }>('SELECT kind, model FROM actors WHERE id = ?', actorId);
    },
    getParent(actorId: string) {
      return get<{ parent_id: string | null; kind: string }>('SELECT parent_id, kind FROM actors WHERE id=?', actorId);
    },
    getRootId() {
      return get<{ id: string }>("SELECT id FROM actors WHERE kind='root' LIMIT 1")?.id;
    },
    getWorkspace(actorId: string, withBinding: boolean) {
      return get<{ work_dir: string | null; workspace_json?: string | null }>(withBinding
        ? 'SELECT work_dir, workspace_json FROM actors WHERE id = ?'
        : 'SELECT work_dir FROM actors WHERE id = ?', actorId);
    },
    listIdleWorkerIds() {
      return all<{ id: string }>("SELECT id FROM actors WHERE kind = 'worker' AND status = 'idle'").map(row => row.id);
    },
  };

  const inbox = {
    isUndrained(seq: number) {
      return get('SELECT 1 AS ok FROM inbox WHERE seq = ? AND drained_at IS NULL LIMIT 1', seq) !== undefined;
    },
    getUndrainedInput(actorId: string, seq: number) {
      return get<{ kind: string; payload: string; sender_id: string | null; created_at: number; read_urgency: string }>(
        `SELECT kind, payload, sender_id, created_at, read_urgency FROM inbox
         WHERE target_actor_id=? AND seq=? AND drained_at IS NULL`, actorId, seq);
    },
    findPriorInterrupted(actorId: string, seq: number, issueId?: string) {
      return get<{ seq: number }>(`SELECT i.seq FROM turn_attempt_inbox tai
        JOIN inbox i ON i.target_actor_id=tai.actor_id AND i.seq=tai.inbox_seq
        WHERE tai.actor_id=? AND tai.status='interrupted' AND i.drained_at IS NULL
          AND i.seq < ? AND (i.ref_id IS NULL OR i.ref_id=? OR ? IS NULL)
        ORDER BY i.seq LIMIT 1`, actorId, seq, issueId ?? null, issueId ?? null)?.seq;
    },
    findReadyHead(actorId: string, now: number) {
      return get<{ seq: number }>(`SELECT i.seq FROM inbox i WHERE i.target_actor_id = ? AND i.drained_at IS NULL
        AND i.deliver_at <= ? AND ${inboxDeliveryReadySql('i')} AND ${nonCancelledInboxSqlPredicate('i')}
        AND i.read_urgency != 'next' ORDER BY i.seq LIMIT 1`, actorId, now)?.seq;
    },
  };

  const worktreeLeases = {
    getStatus(leaseId: string) {
      return get<{ status: string; lease_epoch: number; expires_at: number }>(
        'SELECT status, lease_epoch, expires_at FROM worktree_leases WHERE lease_id = ? LIMIT 1', leaseId);
    },
    getLatestForPath(root: string) {
      const key = path.isAbsolute(root) ? canonicalizeExistingRootPrefix(root) : root;
      return get<TurnIdentity>(`SELECT turn_id, lease_epoch FROM worktree_leases
        WHERE worktree_path = ? ORDER BY lease_epoch DESC LIMIT 1`, key);
    },
    findLiveForTurn(turnId: string, nodeId: string) {
      return get<{ lease_id: string; lease_epoch: number; worktree_path: string }>(
        `SELECT lease_id, lease_epoch, worktree_path FROM worktree_leases
         WHERE turn_id = ? AND node_id = ? AND status IN ('active', 'waiting_node')
         ORDER BY lease_epoch DESC LIMIT 1`, turnId, nodeId);
    },
  };

  const turnAttempts = {
    getStatus(actorId: string, turnId: string) {
      return get<Interruption & { status: string; settled_at: number | null }>(
        `SELECT status, failure_reason, recovery_source, settled_at FROM turn_attempts
         WHERE actor_id = ? AND turn_id = ? ORDER BY lease_epoch DESC LIMIT 1`, actorId, turnId);
    },
    getLatest(actorId: string, filter: 'running' | 'all') {
      return get<TurnIdentity>(`SELECT turn_id, lease_epoch FROM turn_attempts
        WHERE actor_id = ?${filter === 'running' ? " AND status = 'running'" : ''}
        ORDER BY lease_epoch DESC LIMIT 1`, actorId);
    },
    getLatestOwner(actorId: string) {
      return get<TurnIdentity & { status: string }>(`SELECT turn_id, lease_epoch, status FROM turn_attempts
        WHERE actor_id = ? ORDER BY lease_epoch DESC LIMIT 1`, actorId);
    },
    getRunningByTurn(turnId: string) {
      return get<{ actor_id: string; lease_epoch: number; started_at: number }>(
        `SELECT actor_id, lease_epoch, started_at FROM turn_attempts
         WHERE turn_id = ? AND status = 'running' ORDER BY lease_epoch DESC LIMIT 1`, turnId);
    },
    getInterruption(actorId: string, turnId: string, epoch: number) {
      return get<Interruption>(`SELECT recovery_source, failure_reason FROM turn_attempts
        WHERE actor_id=? AND turn_id=? AND lease_epoch=? AND status='interrupted'`, actorId, turnId, epoch);
    },
    getLimitsByTurn(actorId: string, turnId: string) {
      return get<AttemptLimits>(`SELECT attempt_num, max_attempts FROM turn_attempts
        WHERE actor_id = ? AND turn_id = ? ORDER BY lease_epoch DESC LIMIT 1`, actorId, turnId);
    },
    getLimitsByInboxSeq(actorId: string, seq: number) {
      return get<AttemptLimits>(`SELECT tai.attempt_num, ta.max_attempts FROM turn_attempt_inbox tai
        JOIN turn_attempts ta ON ta.actor_id = tai.actor_id AND ta.attempt_id = tai.attempt_id
        WHERE tai.actor_id = ? AND tai.inbox_seq = ?
        ORDER BY ta.lease_epoch DESC, tai.attempt_num DESC LIMIT 1`, actorId, seq);
    },
    listRunningPeerScopes(actorId: string) {
      return all<PeerScope>(`SELECT t.actor_id, t.turn_id, t.lease_epoch, t.host_scope_json, a.work_dir, a.issue_id
        FROM turn_attempts t LEFT JOIN actors a ON a.id = t.actor_id
        WHERE t.status = 'running' AND t.actor_id <> ?`, actorId);
    },
    hasReceiptEpoch(actorId: string, turnId: string, committedEpoch: number, receiptEpoch: number) {
      return !!get(`SELECT 1 FROM turn_attempts
        WHERE actor_id=? AND turn_id=? AND lease_epoch=? AND remote_receipt_epoch=?`,
        actorId, turnId, committedEpoch, receiptEpoch);
    },
  };

  const boundaries = {
    getResponse(actorId: string, key: string) {
      return get<{ response_json: string }>(
        'SELECT response_json FROM boundary_batches WHERE actor_id = ? AND idempotency_key = ?', actorId, key)?.response_json;
    },
  };

  const nodes = {
    listRegisteredPresence(pin?: string | null) {
      const hasDeviceLabel = getTableColumns(db, 'node_credentials').has('device_label');
      if (hasDeviceLabel) {
        return all<{ node_id: string; revoked: number; device_label: string | null }>(
          `SELECT node_id, status = 'revoked' AS revoked, device_label FROM node_credentials WHERE (? IS NULL OR node_id = ? OR device_label = ?)
           UNION ALL SELECT node_id, 0, NULL FROM nodes WHERE (? IS NULL OR node_id = ?)
           AND node_id NOT IN (SELECT node_id FROM node_credentials)`, pin ?? null, pin ?? null, pin ?? null, pin ?? null, pin ?? null);
      }
      return all<{ node_id: string; revoked: number; device_label: string | null }>(
        `SELECT node_id, status = 'revoked' AS revoked, NULL AS device_label FROM node_credentials WHERE (? IS NULL OR node_id = ?)
         UNION ALL SELECT node_id, 0, NULL FROM nodes WHERE (? IS NULL OR node_id = ?)
         AND node_id NOT IN (SELECT node_id FROM node_credentials)`, pin ?? null, pin ?? null, pin ?? null, pin ?? null);
    },
  };

  // Read optional columns only when routing is used. The queue, retry head
  // and claimed batch must agree about scheduled delivery and cancellation.
  function inspectSchema() {
    return withPinnedDbSchema(db, () => {
      const version = getDbSchemaVersion(db);
      const actors = getTableColumns(db, 'actors');
      const inbox = getTableColumns(db, 'inbox');
      const canReadMeta = inbox.has('payload') && inbox.has('sender_id') && inbox.has('kind');
      const delivery = inboxDeliveryReadySql('i', inbox.has('delivered_at'));
      const ref = inbox.has('ref_id') ? 'i.ref_id' : 'NULL';
      const actor = (column: string, fallback = 'NULL') => actors.has(column) ? `a.${column}` : fallback;
      const input = `SELECT i.seq, i.read_urgency AS urgency, i.sender_id AS senderId, i.kind, ${ref} AS refId,
          sa.kind AS senderActorKind, i.payload FROM inbox i LEFT JOIN actors sa ON sa.id = i.sender_id`;
      return {
        version,
        canReadMeta,
        hasAttempts: hasTable(db, 'turn_attempts') && hasTable(db, 'turn_attempt_inbox'),
        ready: `${delivery} AND ${nonCancelledInboxSqlPredicate('i')}`,
        input,
        runnable: `SELECT a.id AS actorId, a.kind, a.model, a.work_dir AS workDir,
            ${actor('project_id')} AS projectId, ${actor('workspace_json')} AS workspaceJson,
            ${actor('read_only', '0')} AS readOnly, ${actor('sandbox_mode')} AS actorSandboxMode,
            ${actor('required_capabilities')} AS actorRequiredCapabilities, ${actor('blob_refs')} AS actorBlobRefs,
            ${actor('issue_id')} AS actorIssueId,
            ${canReadMeta ? `MIN(CASE WHEN ${ROUTING_META_SQL_PREDICATE} THEN i.seq END)` : 'NULL'} AS firstRoutingSeq,
            MIN(i.seq) AS oldestInboxSeq, MAX(i.read_urgency = 'interrupt') AS hasInterrupt,
            (SELECT MAX(seq) FROM inbox) AS maxInboxSeq
          FROM inbox i INNER JOIN actors a ON a.id = i.target_actor_id
          WHERE i.drained_at IS NULL AND i.target_actor_id != 'user' AND i.deliver_at <= ?
            AND ${delivery} AND ${nonCancelledInboxSqlPredicate('i')} AND i.read_urgency != 'next'
            AND ${soonInboxReadySql('i')} AND a.status NOT IN ('running', 'held', 'exited', 'killed', 'closed')
          GROUP BY a.id HAVING MIN(i.seq) > ? AND MIN(i.seq) <= ?
          ORDER BY MIN(i.seq) ASC LIMIT ?`,
      };
    });
  }
  let schema: ReturnType<typeof inspectSchema> | undefined;
  function routingSchema() {
    // A previously missing column or ledger can appear on the same read-only handle.
    if (!schema || schema.version === null || schema.version !== getDbSchemaVersion(db)) {
      schema = inspectSchema();
    }
    return schema;
  }

  const routing = {
    listAuthoritativeDelegates(actorId: string, now: number, soonCutoff: number) {
      const { canReadMeta, ready } = routingSchema();
      if (!canReadMeta) return [];
      return all<DispatchDelegateRow>(`SELECT i.sender_id AS senderId, i.kind, sa.kind AS senderActorKind, i.payload
        FROM inbox i LEFT JOIN actors sa ON sa.id = i.sender_id
        WHERE i.target_actor_id = ? AND LOWER(TRIM(COALESCE(i.kind, ''))) IN ('delegate', 'goal')
          AND i.sender_id IS NOT NULL AND TRIM(i.sender_id) != ?
          AND ${ready}
          AND (i.drained_at >= i.deliver_at OR (
            i.drained_at IS NULL AND i.deliver_at <= ? AND i.read_urgency != 'next' AND ${soonInboxReadySql('i')}
          ))
          AND (LOWER(TRIM(COALESCE(sa.kind, ''))) = 'root' OR ${TRUSTED_NULL_SENDER_SQL})
        ORDER BY i.seq DESC LIMIT 20`, actorId, actorId, now, soonCutoff);
    },
    listRunnablePage(now: number, soonCutoff: number, afterSeq: number, throughSeq: number, limit: number) {
      // The caller includes a lookahead row for its continuation cursor.
      return all<DispatchRunnableRow>(routingSchema().runnable, now, soonCutoff, afterSeq, throughSeq, limit);
    },
    listRoutingInputs(actorId: string, fromSeq: number, now: number, soonCutoff: number, preferredSeq = fromSeq) {
      const { canReadMeta, input, ready } = routingSchema();
      if (!canReadMeta) return [];
      return all<DispatchRoutingInput>(`${input}
        WHERE i.target_actor_id = ? AND i.seq >= ? AND i.drained_at IS NULL AND i.deliver_at <= ?
          AND ${ready} AND i.read_urgency != 'next' AND ${soonInboxReadySql('i')}
          AND ${TRUSTED_ROUTING_INBOX_FILTER_SQL}
        ORDER BY (i.seq = ?) DESC, (i.read_urgency = 'interrupt') DESC,
                 CASE WHEN i.read_urgency = 'interrupt' THEN -i.seq ELSE i.seq END
        LIMIT 64`, actorId, fromSeq, now, soonCutoff, preferredSeq);
    },
    getLatestInterruptedHead(actorId: string) {
      const { hasAttempts, ready } = routingSchema();
      if (!hasAttempts) return undefined;
      return get<{ seq: number | null }>(`SELECT MIN(tai.inbox_seq) AS seq
        FROM (SELECT actor_id, attempt_id, status FROM turn_attempts
              WHERE actor_id = ? ORDER BY lease_epoch DESC LIMIT 1) ta
        JOIN turn_attempt_inbox tai USING (actor_id, attempt_id)
        JOIN inbox i ON i.target_actor_id = tai.actor_id AND i.seq = tai.inbox_seq
        WHERE ta.status = 'interrupted' AND i.drained_at IS NULL AND ${ready}`, actorId)?.seq;
    },
    listClaimedInputs(actorId: string, seqs: readonly number[]) {
      const { canReadMeta, input, ready } = routingSchema();
      if (!canReadMeta || !seqs.length) return [];
      return all<DispatchRoutingInput>(`${input}
        WHERE i.target_actor_id = ? AND i.seq IN (SELECT value FROM json_each(?))
          AND i.drained_at IS NULL AND ${ready} AND ${TRUSTED_ROUTING_INBOX_FILTER_SQL}
        ORDER BY i.seq ASC`, actorId, JSON.stringify(seqs));
    },
    getAdoptedSeqs(actorId: string, turnId: string, leaseEpoch?: number) {
      const epoch = leaseEpoch ?? null;
      const rows = all<{ inbox_seq: number | null }>(`SELECT tai.inbox_seq
        FROM (SELECT actor_id, attempt_id FROM turn_attempts WHERE actor_id = ? AND turn_id = ?
                AND (? IS NULL OR lease_epoch = ?)
              ORDER BY lease_epoch DESC LIMIT 1) ta
        LEFT JOIN turn_attempt_inbox tai USING (actor_id, attempt_id)
        ORDER BY tai.inbox_seq`, actorId, turnId, epoch, epoch);
      // A matching attempt without members explicitly overrides stale dispatch metadata.
      if (rows.length) return rows.flatMap(row => row.inbox_seq == null ? [] : [Number(row.inbox_seq)]);
      return undefined;
    },
  };
  const context = {
    listPinnedNotes(actor: ScopeActorDescriptor, limit?: number): PinnedNoteRecord[] {
      return listPinnedNotesForActor(db, actor, limit);
    },
    resolveHostDeliverablesDir(
      actorId: string,
      env?: NodeJS.ProcessEnv,
      purpose?: 'remote' | 'grant' | 'publish',
    ): { readonly issueId: string; readonly hostDir: string } | null {
      return resolveHostDeliverablesDir(db, actorId, env, purpose);
    },
    getLatestCompactBoundaryId(actorId: string): string {
      return queryActorPostCompactMetricsLight(db, actorId).latestCompactBoundaryId;
    },
    getDbFilePath(): string | null {
      return resolveSqliteDbFilePath(db);
    },
  };

  const state = {
    getLiveDbEpoch(): string | null {
      return queryLiveDbEpoch(db);
    },
    readVersionSnapshot(): DbVersionSnapshot | null {
      return readDbVersionSnapshot(db);
    },
  };

  const budget = {
    getInFlightCents(now?: number): number {
      return getWorkspaceBudgetInFlightCents(db, now);
    },
    getBlockDetail(
      settings: Record<string, unknown>,
      billingMode?: 'local_free' | 'subscription_estimated' | 'billed',
      now?: number,
    ): WorkspaceBudgetBlockDetail | null {
      return workspaceBudgetBlockDetail(db, settings, billingMode, now);
    },
  };

  function withPinnedSchema<T>(fn: () => T): T {
    return withPinnedDbSchema(db, fn);
  }

  function createEmbedResolver(opts: TurnDispatchEmbedResolverOptions): EmbedResolver {
    return createStoreEmbedResolver(
      { db, tracesDir: opts.tracesDir },
      { viewerActorId: opts.viewerActorId, source: opts.source },
    );
  }

  return {
    actors,
    inbox,
    worktreeLeases,
    turnAttempts,
    boundaries,
    nodes,
    routing,
    context,
    state,
    budget,
    withPinnedSchema,
    createEmbedResolver,
  };
}
