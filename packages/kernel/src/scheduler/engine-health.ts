import type { StatementSync } from 'node:sqlite';
import {
  DEFAULT_CANONICAL_ENGINE_KEY,
  areEngineKeysEquivalent,
  canonicalCliEngineAliases,
  isCanonicalCliFamily,
  normalizeCanonicalEngineKey,
  resolveActorCanonicalEngineKey,
  type ResolveActorCanonicalEngineKeyOptions,
} from '../../../platform/src/index.ts';
import type { KernelDb } from '../store/db.ts';
import type { GroupCommitTx } from '../store/group-commit.ts';

export type EngineHealthState = 'healthy' | 'halted_fatal';

export interface EngineHealthRecord {
  engine: string;
  state: EngineHealthState;
  reason: string | null;
  errorCode: string | null;
  trippedAt: number | null;
  trippedByActor: string | null;
  updatedAt: number;
}

export interface EngineHaltInput {
  engine: string;
  reason: string;
  errorCode?: string;
  trippedByActor?: string | null;
  now?: number;
  tx?: GroupCommitTx;
}

export interface EngineHaltResult extends EngineHealthRecord {
  alreadyHalted: boolean;
}

export interface EngineResetResult extends EngineHealthRecord {
  previousState: EngineHealthState;
}

interface RawEngineHealthRow {
  engine: string;
  state: string;
  reason: string | null;
  error_code: string | null;
  tripped_at: number | null;
  tripped_by_actor: string | null;
  updated_at: number;
}

function rowToRecord(row: RawEngineHealthRow): EngineHealthRecord {
  return {
    engine: row.engine,
    state: row.state === 'halted_fatal' ? 'halted_fatal' : 'healthy',
    reason: row.reason ?? null,
    errorCode: row.error_code ?? null,
    trippedAt: row.tripped_at !== null && row.tripped_at !== undefined ? Number(row.tripped_at) : null,
    trippedByActor: row.tripped_by_actor ?? null,
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Normalize an explicit engine identifier (e.g. `delegate:agy`, `api:gemini`, `delegate:claude`).
 */
export function normalizeEngineId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith('pool:')) {
    const provider = trimmed.slice('pool:'.length).trim().split('/')[0]?.trim();
    return provider ? `pool:${provider}` : null;
  }
  if (trimmed.startsWith('delegate:')) {
    const provider = trimmed.slice('delegate:'.length).trim().split('/')[0]?.trim();
    return provider ? `delegate:${provider}` : null;
  }
  if (trimmed.startsWith('cli:')) {
    const provider = trimmed.slice('cli:'.length).trim().split('/')[0]?.trim();
    return provider ? `cli:${provider}` : null;
  }
  if (trimmed.startsWith('api:')) {
    const provider = trimmed.slice('api:'.length).trim().split('/')[0]?.trim();
    return provider ? `api:${provider}` : null;
  }
  return trimmed;
}

/**
 * Resolve an actor's configured `model` string to its canonical engine key.
 * - `delegate:agy` or `delegate:agy/model` -> `delegate:agy`
 * - `claude-cli/claude-opus-4-6` or `claude/claude-opus-4-6` -> `pool:claude`
 * - `api:gemini` -> `api:gemini`
 * - `anthropic/claude-sonnet-4` -> `api:anthropic`
 * - plain string -> normalized lowercase string
 */
export function resolveActorEngine(model: string | null | undefined): string | null {
  if (typeof model !== 'string') return null;
  const trimmed = model.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith('pool:')) {
    const provider = trimmed.slice('pool:'.length).trim().split('/')[0]?.trim();
    return provider ? `pool:${provider}` : null;
  }
  if (trimmed.startsWith('delegate:')) {
    const canonicalDelegate = normalizeCanonicalEngineKey(trimmed);
    if (canonicalDelegate?.startsWith('api:')) {
      return canonicalDelegate;
    }
    return normalizeEngineId(trimmed);
  }
  if (trimmed.startsWith('cli:')) {
    return normalizeCanonicalEngineKey(trimmed) ?? normalizeEngineId(trimmed);
  }
  if (trimmed.startsWith('api:')) {
    return normalizeEngineId(trimmed);
  }
  const canonicalEngine = normalizeCanonicalEngineKey(trimmed);
  if (canonicalEngine?.startsWith('pool:')) {
    return canonicalEngine;
  }
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) {
    const provider = trimmed.slice(0, slashIdx).trim();
    return provider ? `api:${provider}` : null;
  }
  return trimmed;
}

/**
 * Candidate engine keys for an actor model, supporting canonical (`pool:<cli>`, `api:<provider>`),
 * same-channel cross-prefix (`delegate:<cli>`, `cli:<cli>`, `google/*` ↔ `api:gemini`, bare API models),
 * and raw provider/model keys if explicitly halted — strictly isolated by transport channel
 * (`pool:*`/`delegate:*`/`cli:*` CLI vs `api:*` HTTP API). When `model` is null/empty, falls back to
 * `defaultModel` (defaulting to `process.env.LEAF_DEFAULT_MODEL`) so actors inheriting the default
 * engine are still matched by engine-scoped halts.
 */
export function actorEngineCandidates(
  model: string | null | undefined,
  defaultModel: string | null | undefined = process.env.LEAF_DEFAULT_MODEL,
): string[] {
  const effective =
    typeof model === 'string' && model.trim().length > 0
      ? model.trim().toLowerCase()
      : typeof defaultModel === 'string' && defaultModel.trim().length > 0
        ? defaultModel.trim().toLowerCase()
        : '';
  if (!effective) return [];
  const out = new Set<string>();
  const canonicalEngine = normalizeCanonicalEngineKey(effective);
  const isCliChannel = Boolean(canonicalEngine?.startsWith('pool:'));
  const isApiChannel = Boolean(canonicalEngine?.startsWith('api:'));
  const addCandidate = (cand: string | null | undefined): void => {
    if (!cand) return;
    const clean = cand.trim().toLowerCase();
    if (!clean) return;
    if (isCliChannel) {
      if (clean.startsWith('api:')) return;
      const canon = normalizeCanonicalEngineKey(clean);
      if (canon?.startsWith('api:')) return;
    } else if (isApiChannel) {
      if (clean.startsWith('pool:') || clean.startsWith('cli:')) return;
      const canon = normalizeCanonicalEngineKey(clean);
      if (canon?.startsWith('pool:')) return;
    }
    out.add(clean);
  };
  addCandidate(resolveActorEngine(effective));
  addCandidate(canonicalEngine);
  if (!effective.startsWith('delegate:')) {
    addCandidate(effective);
    const slashIdx = effective.indexOf('/');
    if (slashIdx > 0) {
      const provider = effective.slice(0, slashIdx).trim();
      if (provider) addCandidate(provider);
    }
  }
  if (isCliChannel && canonicalEngine) {
    const family = canonicalEngine.slice('pool:'.length);
    if (family) {
      addCandidate(`pool:${family}`);
      addCandidate(`delegate:${family}`);
      addCandidate(`cli:${family}`);
      const aliases = isCanonicalCliFamily(family)
        ? canonicalCliEngineAliases(family)
        : [family, `${family}-cli`, `oar-${family}`];
      for (const alias of aliases) {
        addCandidate(alias);
      }
    }
  } else if (isApiChannel && canonicalEngine) {
    const provider = canonicalEngine.slice('api:'.length);
    if (provider) {
      addCandidate(`api:${provider}`);
      addCandidate(provider);
      if (provider === 'gemini') {
        addCandidate('api:google');
        addCandidate('api:aistudio');
        addCandidate('google');
        addCandidate('aistudio');
      }
    }
  }
  return [...out];
}

export const DEFAULT_PROVIDER_CIRCUIT_KEY = DEFAULT_CANONICAL_ENGINE_KEY;

/**
 * Normalize an explicit provider/engine identifier or model URI into a canonical,
 * strictly isolated provider circuit-breaker key (delegating to `@leaf/platform` SSoT).
 */
export function normalizeProviderCircuitKey(raw: string | null | undefined): string {
  return normalizeCanonicalEngineKey(raw) ?? DEFAULT_PROVIDER_CIRCUIT_KEY;
}

/**
 * Resolve an actor's configured model (falling back to `defaultModel`) to its isolated
 * per-provider circuit breaker key.
 */
export function resolveProviderCircuitKey(
  model: string | null | undefined,
  defaultModel: string | null | undefined = process.env.LEAF_DEFAULT_MODEL,
): string {
  const effective =
    typeof model === 'string' && model.trim().length > 0
      ? model.trim()
      : typeof defaultModel === 'string' && defaultModel.trim().length > 0
        ? defaultModel.trim()
        : '';
  return normalizeProviderCircuitKey(effective);
}

/**
 * Resolve an actor's canonical provider/engine key using the platform `resolveTurnExecutionPlan` SSoT
 * so bare-model actors configured to run on a CLI runtime mode (`settings.json` / env runtime overrides)
 * map to the exact same `pool:<cli>` key as `delegate:<cli>` and `<cli>-cli/*` actors.
 */
export function resolveActorProviderCircuitKey(
  actor: { id: string; kind: string; model?: string | null },
  opts: ResolveActorCanonicalEngineKeyOptions = {},
): string {
  return resolveActorCanonicalEngineKey(actor, opts);
}

export const FAULT_DOMAINS = ['local_infra', 'account_auth', 'session_client', 'provider_outage'] as const;
export type FaultDomain = typeof FAULT_DOMAINS[number];

// Strictly unambiguous user-abort / tool-error identifiers ONLY (never loose free-text "aborted"/"cancelled"
// that can appear inside real upstream errors like "HTTP 503: upstream connection aborted").
const EXPLICIT_BENIGN_ABORT_OR_TOOL_RE =
  /\b(?:user_abort|abort_signal|user_input_interrupt|inbox_interrupt|turn_cancelled|turn_canceled|turn_interrupted|runner_sig[a-z]+|node_sigterm|node_sigint|drain_timeout|abort_err|err_canceled|logical_tool_error|tool_error|tool_failed|tool_execution_error|tool_timeout|step_boundary_interrupt)\b/i;

const FREE_TEXT_BENIGN_ABORT_RE =
  /\b(?:cancelled|canceled|aborted)\b/i;

const LOCAL_NON_PROVIDER_FAILURE_RE =
  /\b(?:WORKTREE_REJECTED|WRITE_SCOPE_VIOLATION|SANDBOX_ERROR|INVALID_PARAMS|METHOD_NOT_FOUND|FRAME_TOO_LARGE|delegate_sandbox_required|execd_disconnected|acquire_failed|ENOENT|EACCES|EPERM|EROFS|ENOTDIR|EISDIR|execd|sandbox)\b|worktreeRoot\s+(?:is\s+read-only|not\s+writable|does\s+not\s+exist|is\s+not\s+a\s+directory|must\s+be)|Refusing\s+read-only\s+deployment\s+path|Write\s+scope\s+violation|writeScope\s+is\s+empty|escapes\s+worktree\s+root|Tool\s+"[^"]+"\s+is\s+forbidden\s+when\s+writeScope\s+is\s+empty|Invalid\s+or\s+missing\s+execd\s+auth|Failed\s+to\s+connect\s+to\s+leaf-execd|Cannot\s+resolve\s+@earendil-works\/pi-ai|workDir\s+must\s+be|missing\s+work(?:dir|tree)|no\s+work_dir\s+configured|^(?:delegate_exit_code:|actor_not_found|actor_killed|actor_closed|actor_terminal)\b/i;

const ACCOUNT_AUTH_FAILURE_RE =
  /\b(?:account_fatal(?:_\d+)?|delegate_rate_limited_429|rate_limited_429|[a-z0-9_]+_cli_rate_limited_429|[a-z0-9_]+_cli_auth_required|delegate_auth_required|slot_auth_required|slot_at_capacity|all_slots_cooldown|slot_start_interval|all_slots_halted|http\s*(?:401|403|429)|rate[_ -]?limit(?:ed)?(?:_error)?|too[_ ]+many[_ ]+requests|resource[_ ]+exhausted|quota[_ -]?exceeded|unauthorized|forbidden|unauthenticated|authentication[_ ](?:error|required|failed)|auth_error|auth_required|auth_expired|permission_error|permission_denied|invalid[_ ]api[_ ]key|api[_ ]key[_ ](?:invalid|expired)|access_token_expired|token_expired)\b|run\s+['"]?agy['"]?\s+to\s+log\s+in/i;

const SESSION_CLIENT_FAILURE_RE =
  /\b(?:http\s*4(?:00|04|05|06|09|10|13|14|15|22)|invalid_request_error|client_400_non_retryable|context_length(?:_exceeded)?|model_404|model_not_found|tool_history_incomplete)\b|incomplete\s+tool\s+history|unexpected\s+tool_use_id|tool_use\s+ids\s+were\s+found\s+without\s+tool_result/i;

const PROVIDER_OUTAGE_FAILURE_RE =
  /\b(?:http\s*5\d\d|server_error|internal[_ ]server[_ ]error|service[_ ]unavailable|bad[_ ]gateway|gateway[_ ]timeout|overloaded(?:_error)?|upstream\s+(?:failure|error|timeout|overloaded|unavailable)|upstream_unavailable|provider_unavailable|cli_launch_failed|transport_error|provider_launch_failed|econnreset|econnrefused|econnaborted|etimedout|eai_again|enotfound|enetunreach|ehostunreach|und_err_|socket\s+hang\s+up|connection\s+(?:reset|refused|aborted|closed)|read\s+aborted|stream\s+aborted|fetch\s+failed|network\s+error|stream\s+truncated|premature\s+close|provider_error)\b/i;

/**
 * Classifies a failure reason into one of four isolated fault domains:
 * - `local_infra`: host/sandbox/worktree/execd/validation/benign-abort/tool/unknown errors (safe default)
 * - `account_auth`: 401/403/429, rate-limit, quota, auth/permission, account_fatal
 * - `session_client`: 400/404, invalid_request_error, context_length, tool history errors
 * - `provider_outage`: upstream 5xx / transport / launch / stream outage eligible for per-provider CB
 */
export function classifyFaultDomain(reason: string | null | undefined): FaultDomain {
  if (!reason) return 'local_infra';
  const trimmed = reason.trim();
  if (!trimmed) return 'local_infra';
  if (EXPLICIT_BENIGN_ABORT_OR_TOOL_RE.test(trimmed)) return 'local_infra';
  if (LOCAL_NON_PROVIDER_FAILURE_RE.test(trimmed)) return 'local_infra';
  if (ACCOUNT_AUTH_FAILURE_RE.test(trimmed)) return 'account_auth';
  if (SESSION_CLIENT_FAILURE_RE.test(trimmed)) return 'session_client';
  if (PROVIDER_OUTAGE_FAILURE_RE.test(trimmed)) return 'provider_outage';
  if (FREE_TEXT_BENIGN_ABORT_RE.test(trimmed)) return 'local_infra';
  return 'local_infra';
}

/**
 * Returns true when `reason` describes a local host/sandbox/worktree/execd/validation or benign abort
 * failure that must NEVER count toward a provider circuit breaker.
 */
export function isLocalNonProviderFailureReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  const trimmed = reason.trim();
  if (!trimmed) return false;
  if (EXPLICIT_BENIGN_ABORT_OR_TOOL_RE.test(trimmed) || LOCAL_NON_PROVIDER_FAILURE_RE.test(trimmed)) {
    return true;
  }
  if (
    ACCOUNT_AUTH_FAILURE_RE.test(trimmed) ||
    SESSION_CLIENT_FAILURE_RE.test(trimmed) ||
    PROVIDER_OUTAGE_FAILURE_RE.test(trimmed)
  ) {
    return false;
  }
  return FREE_TEXT_BENIGN_ABORT_RE.test(trimmed);
}

/**
 * Returns true ONLY for genuine upstream `provider_outage` (5xx / network / stream / launch failures)
 * eligible to increment that provider's circuit breaker failure window.
 */
export function isProviderCircuitBreakerReason(reason: string | null | undefined): boolean {
  return classifyFaultDomain(reason) === 'provider_outage';
}

interface StagedEngineChange {
  /** `EngineHealthRecord` when staged as `halted_fatal`; `null` when staged as `healthy` (reset). */
  readonly record: EngineHealthRecord | null;
  readonly updatedAt: number;
  readonly stagedInTx: boolean;
  readonly hasRollbackHook: boolean;
}

/**
 * SQLite-persisted engine-scoped health store backing threshold-1 fatal circuit breaks.
 * Hydrates all `halted_fatal` entries on construction so halts survive kernel restarts,
 * and exposes intra-transaction staged halts/resets so same-GroupCommit-batch operations
 * see consistent state while rolling back cleanly if the SQLite transaction aborts.
 */
export class EngineHealthStore {
  private readonly db: KernelDb;
  private readonly stmtGet: StatementSync;
  private readonly stmtListAll: StatementSync;
  private readonly stmtListHalted: StatementSync;
  private readonly stmtHalt: StatementSync;
  private readonly stmtReset: StatementSync;
  private readonly haltedCache = new Map<string, EngineHealthRecord>();
  private readonly stagedTxChanges = new Map<string, StagedEngineChange>();

  constructor(db: KernelDb) {
    this.db = db;
    this.stmtGet = db.raw.prepare(
      `SELECT engine, state, reason, error_code, tripped_at, tripped_by_actor, updated_at
       FROM engine_health WHERE engine = ?`,
    );
    this.stmtListAll = db.raw.prepare(
      `SELECT engine, state, reason, error_code, tripped_at, tripped_by_actor, updated_at
       FROM engine_health ORDER BY engine ASC`,
    );
    this.stmtListHalted = db.raw.prepare(
      `SELECT engine, state, reason, error_code, tripped_at, tripped_by_actor, updated_at
       FROM engine_health WHERE state = 'halted_fatal' ORDER BY engine ASC`,
    );
    this.stmtHalt = db.raw.prepare(
      `INSERT INTO engine_health (engine, state, reason, error_code, tripped_at, tripped_by_actor, updated_at)
       VALUES (?, 'halted_fatal', ?, ?, ?, ?, ?)
       ON CONFLICT(engine) DO UPDATE SET
         state = 'halted_fatal',
         reason = excluded.reason,
         error_code = excluded.error_code,
         tripped_at = COALESCE(engine_health.tripped_at, excluded.tripped_at),
         tripped_by_actor = COALESCE(engine_health.tripped_by_actor, excluded.tripped_by_actor),
         updated_at = excluded.updated_at`,
    );
    this.stmtReset = db.raw.prepare(
      `INSERT INTO engine_health (engine, state, reason, error_code, tripped_at, tripped_by_actor, updated_at)
       VALUES (?, 'healthy', NULL, NULL, NULL, NULL, ?)
       ON CONFLICT(engine) DO UPDATE SET
         state = 'healthy',
         reason = NULL,
         error_code = NULL,
         tripped_at = NULL,
         tripped_by_actor = NULL,
         updated_at = excluded.updated_at`,
    );
    this.hydrateFromDb();
  }

  hydrateFromDb(): void {
    this.stagedTxChanges.clear();
    this.haltedCache.clear();
    const rows = this.stmtListHalted.all() as unknown as RawEngineHealthRow[];
    for (const row of rows) {
      const rec = rowToRecord(row);
      this.haltedCache.set(rec.engine, rec);
    }
  }

  private isDbInTransaction(): boolean {
    return Boolean(this.db.isInTransaction || this.db.raw.isTransaction);
  }

  /**
   * Reconciles uncommitted staged entries if an outer SQLite transaction aborted without
   * firing `tx.onRollback` (e.g. direct `db.inTransaction` callers passing `{ onCommit }` only).
   * Zero-cost no-op in steady state (`stagedTxChanges.size === 0`) and zero SQLite round-trips
   * inside active `GroupCommitQueue` batches (`inTx && staged.hasRollbackHook`).
   */
  private reconcileStagedTxChanges(): void {
    if (this.stagedTxChanges.size === 0) return;
    const inTx = this.isDbInTransaction();
    for (const [eng, staged] of [...this.stagedTxChanges.entries()]) {
      if (staged.stagedInTx && !inTx) {
        this.stagedTxChanges.delete(eng);
        continue;
      }
      if (inTx && staged.hasRollbackHook) {
        continue;
      }
      const row = this.stmtGet.get(eng) as RawEngineHealthRow | undefined;
      if (staged.record !== null) {
        const stillHalted =
          row !== undefined &&
          row.state === 'halted_fatal' &&
          Number(row.updated_at) === staged.updatedAt &&
          (row.reason ?? null) === staged.record.reason &&
          (row.error_code ?? null) === staged.record.errorCode;
        if (!stillHalted) {
          this.stagedTxChanges.delete(eng);
        }
      } else {
        const stillHealthy =
          row !== undefined &&
          row.state === 'healthy' &&
          Number(row.updated_at) === staged.updatedAt;
        if (!stillHealthy) {
          this.stagedTxChanges.delete(eng);
        }
      }
    }
  }

  private getEffectiveHalted(engineKey: string): EngineHealthRecord | null {
    const staged = this.stagedTxChanges.get(engineKey);
    if (staged !== undefined) {
      return staged.record && staged.record.state === 'halted_fatal' ? staged.record : null;
    }
    const committed = this.haltedCache.get(engineKey);
    return committed && committed.state === 'halted_fatal' ? committed : null;
  }

  getStatus(rawEngine: string): EngineHealthRecord {
    const engine = normalizeEngineId(rawEngine);
    if (!engine) {
      const err = new Error('engine must be a non-empty string') as Error & { code?: string };
      err.code = 'INVALID_ENGINE';
      throw err;
    }
    const row = this.stmtGet.get(engine) as RawEngineHealthRow | undefined;
    if (row && row.state === 'halted_fatal') {
      return rowToRecord(row);
    }
    const haltedRows = this.stmtListHalted.all() as unknown as RawEngineHealthRow[];
    for (const haltedRow of haltedRows) {
      if (areEngineKeysEquivalent(haltedRow.engine, engine)) {
        return rowToRecord(haltedRow);
      }
    }
    if (!row) {
      return {
        engine,
        state: 'healthy',
        reason: null,
        errorCode: null,
        trippedAt: null,
        trippedByActor: null,
        updatedAt: 0,
      };
    }
    return rowToRecord(row);
  }

  listAll(): EngineHealthRecord[] {
    const rows = this.stmtListAll.all() as unknown as RawEngineHealthRow[];
    return rows.map(rowToRecord);
  }

  listHaltedEngines(): string[] {
    if (this.stagedTxChanges.size > 0) {
      this.reconcileStagedTxChanges();
    }
    if (this.stagedTxChanges.size === 0) {
      return [...this.haltedCache.keys()];
    }
    const keys = new Set<string>(this.haltedCache.keys());
    for (const [eng, staged] of this.stagedTxChanges) {
      if (staged.record && staged.record.state === 'halted_fatal') {
        keys.add(eng);
      } else {
        keys.delete(eng);
      }
    }
    return [...keys];
  }

  /**
   * Fast in-memory check (hydrated from SQLite + intra-tx staged changes) whether any engine
   * canonically equivalent to `rawEngine` (e.g. `pool:claude` ↔ `delegate:claude`,
   * `api:gemini` ↔ `api:google`) is `halted_fatal`.
   */
  findHaltedForEngine(rawEngine: string | null | undefined): EngineHealthRecord | null {
    if (this.stagedTxChanges.size > 0) {
      this.reconcileStagedTxChanges();
    }
    if (this.haltedCache.size === 0 && this.stagedTxChanges.size === 0) return null;
    const normalized = normalizeEngineId(rawEngine);
    if (normalized) {
      const exact = this.getEffectiveHalted(normalized);
      if (exact) return exact;
    }
    const targetCanonical = normalizeCanonicalEngineKey(rawEngine);
    if (!targetCanonical) return null;
    if (this.stagedTxChanges.size === 0) {
      for (const rec of this.haltedCache.values()) {
        if (rec.state === 'halted_fatal' && areEngineKeysEquivalent(rec.engine, targetCanonical)) {
          return rec;
        }
      }
      return null;
    }
    for (const staged of this.stagedTxChanges.values()) {
      const rec = staged.record;
      if (rec && rec.state === 'halted_fatal' && areEngineKeysEquivalent(rec.engine, targetCanonical)) {
        return rec;
      }
    }
    for (const [eng, rec] of this.haltedCache) {
      if (this.stagedTxChanges.has(eng)) continue;
      if (rec.state === 'halted_fatal' && areEngineKeysEquivalent(rec.engine, targetCanonical)) {
        return rec;
      }
    }
    return null;
  }

  /**
   * Fast in-memory check (hydrated from SQLite + intra-tx staged changes) whether any engine
   * bound to `model` is `halted_fatal`.
   */
  findHaltedForModel(
    model: string | null | undefined,
    defaultModel?: string | null,
  ): EngineHealthRecord | null {
    if (this.stagedTxChanges.size > 0) {
      this.reconcileStagedTxChanges();
    }
    if (this.haltedCache.size === 0 && this.stagedTxChanges.size === 0) return null;
    const canonical = resolveProviderCircuitKey(model, defaultModel);
    if (canonical && canonical !== DEFAULT_PROVIDER_CIRCUIT_KEY) {
      const hit = this.findHaltedForEngine(canonical);
      if (hit) return hit;
    }
    for (const candidate of actorEngineCandidates(model, defaultModel)) {
      const hit = this.getEffectiveHalted(candidate);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Persist threshold-1 fatal halt for an engine. Zero retry, zero rotation.
   * When `tx` is provided, stages the halt immediately for intra-transaction visibility
   * (`turn.acquire` in the same `GroupCommitQueue` batch) while deferring permanent
   * `haltedCache` mutation to `tx.onCommit(...)` and reverting cleanly on rollback.
   */
  haltEngine(input: EngineHaltInput, tx?: GroupCommitTx): EngineHaltResult {
    if (this.stagedTxChanges.size > 0) {
      this.reconcileStagedTxChanges();
    }
    const engine = normalizeEngineId(input.engine);
    if (!engine) {
      const err = new Error('engine must be a non-empty string') as Error & { code?: string };
      err.code = 'INVALID_ENGINE';
      throw err;
    }
    const now = input.now ?? Date.now();
    const reason = input.reason.trim() || 'account_fatal';
    const errorCode = input.errorCode?.trim() || 'ENGINE_HALTED_FATAL';
    const trippedByActor = input.trippedByActor?.trim() || null;

    const existing = this.stmtGet.get(engine) as RawEngineHealthRow | undefined;
    const alreadyHalted =
      existing?.state === 'halted_fatal' ||
      (this.stmtListHalted.all() as unknown as RawEngineHealthRow[]).some((row) =>
        areEngineKeysEquivalent(row.engine, engine),
      );

    this.stmtHalt.run(engine, reason, errorCode, now, trippedByActor, now);
    const updatedRow = this.stmtGet.get(engine) as RawEngineHealthRow | undefined;
    if (!updatedRow) throw new Error('Missing RawEngineHealthRow after write');
    const rec = rowToRecord(updatedRow);
    const effectiveTx = tx ?? input.tx;
    if (effectiveTx) {
      const prevStaged = this.stagedTxChanges.get(rec.engine);
      const stagedEntry: StagedEngineChange = {
        record: rec,
        updatedAt: rec.updatedAt,
        stagedInTx: this.isDbInTransaction(),
        hasRollbackHook: typeof effectiveTx.onRollback === 'function',
      };
      this.stagedTxChanges.set(rec.engine, stagedEntry);
      effectiveTx.onRollback?.(() => {
        if (this.stagedTxChanges.get(rec.engine) === stagedEntry) {
          if (prevStaged !== undefined) {
            this.stagedTxChanges.set(rec.engine, prevStaged);
          } else {
            this.stagedTxChanges.delete(rec.engine);
          }
        }
      });
      effectiveTx.onCommit(() => {
        if (this.stagedTxChanges.get(rec.engine) === stagedEntry) {
          this.stagedTxChanges.delete(rec.engine);
        }
        this.haltedCache.set(rec.engine, rec);
      });
    } else {
      this.stagedTxChanges.delete(rec.engine);
      this.haltedCache.set(rec.engine, rec);
    }
    return { ...rec, alreadyHalted };
  }

  /**
   * Explicit operator recovery: transition an engine (and any canonically equivalent halted aliases,
   * e.g. `pool:claude` ↔ `delegate:claude`, `api:gemini` ↔ `api:google`) back to `healthy`.
   * When `tx` is provided, stages the reset for intra-transaction visibility while deferring
   * permanent `haltedCache` deletion to `tx.onCommit(...)` and reverting cleanly on rollback.
   */
  resetEngine(rawEngine: string, now: number = Date.now(), tx?: GroupCommitTx): EngineResetResult {
    if (this.stagedTxChanges.size > 0) {
      this.reconcileStagedTxChanges();
    }
    const engine = normalizeEngineId(rawEngine);
    if (!engine) {
      const err = new Error('engine must be a non-empty string') as Error & { code?: string };
      err.code = 'INVALID_ENGINE';
      throw err;
    }
    const existing = this.stmtGet.get(engine) as RawEngineHealthRow | undefined;
    const haltedRows = this.stmtListHalted.all() as unknown as RawEngineHealthRow[];
    const matchingHalted = haltedRows.filter((row) => areEngineKeysEquivalent(row.engine, engine));
    const previousState: EngineHealthState =
      existing?.state === 'halted_fatal' || matchingHalted.length > 0 ? 'halted_fatal' : 'healthy';

    const enginesToReset = new Set<string>();
    for (const row of matchingHalted) {
      enginesToReset.add(row.engine);
    }
    if (existing || enginesToReset.size === 0) {
      enginesToReset.add(engine);
    }
    for (const target of enginesToReset) {
      this.stmtReset.run(target, now);
    }

    const primaryEngine =
      existing?.state === 'halted_fatal'
        ? engine
        : (matchingHalted[0]?.engine ?? engine);
    const updatedRow = this.stmtGet.get(primaryEngine) as RawEngineHealthRow | undefined;
    if (!updatedRow) throw new Error('Missing RawEngineHealthRow after write');
    const rec = rowToRecord(updatedRow);
    const stagedResetKeys = [...enginesToReset];
    const clearedKeys = [...new Set([...enginesToReset, engine])];
    if (tx) {
      const prevStagedByKey = new Map<string, StagedEngineChange | undefined>();
      const stagedEntriesByKey = new Map<string, StagedEngineChange>();
      const stagedInTx = this.isDbInTransaction();
      const hasRollbackHook = typeof tx.onRollback === 'function';
      for (const key of stagedResetKeys) {
        prevStagedByKey.set(key, this.stagedTxChanges.get(key));
        const stagedEntry: StagedEngineChange = {
          record: null,
          updatedAt: now,
          stagedInTx,
          hasRollbackHook,
        };
        stagedEntriesByKey.set(key, stagedEntry);
        this.stagedTxChanges.set(key, stagedEntry);
      }
      tx.onRollback?.(() => {
        for (const [key, stagedEntry] of stagedEntriesByKey) {
          if (this.stagedTxChanges.get(key) === stagedEntry) {
            const prev = prevStagedByKey.get(key);
            if (prev !== undefined) {
              this.stagedTxChanges.set(key, prev);
            } else {
              this.stagedTxChanges.delete(key);
            }
          }
        }
      });
      tx.onCommit(() => {
        for (const [key, stagedEntry] of stagedEntriesByKey) {
          if (this.stagedTxChanges.get(key) === stagedEntry) {
            this.stagedTxChanges.delete(key);
          }
        }
        for (const key of clearedKeys) {
          this.haltedCache.delete(key);
        }
      });
    } else {
      for (const key of clearedKeys) {
        this.stagedTxChanges.delete(key);
        this.haltedCache.delete(key);
      }
    }
    return { ...rec, previousState };
  }
}
