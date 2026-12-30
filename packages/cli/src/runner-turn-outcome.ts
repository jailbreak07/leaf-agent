// Per-turn guarded provider wrapper & turn-outcome / failure settlement helpers for runner-daemon.
// Extracted from packages/cli/src/runner-daemon.ts so every module stays focused and well under 800 LOC.

import { cliDispatchBlockCode, parseCliDispatchBlockCode, readCliDispatchBlockReason } from '../../node/src/index.ts';
import { isShutdownInterruption } from '../../kernel/src/index.ts';
import {
  isLoopbackBaseUrl,
  resolveTurnExecutionPlan,
  resolveCliBillingEnv,
  turnBillingMode,
  type LeafRuntimePolicy,
} from '../../platform/src/index.ts';
import {
  KeyPoolModelProvider,
  PiAiModelProvider,
  classifyError,
  isFatalActorRequestError,
  isIntentionalPreemptionInterruptReason,
  readRuntimeSettings,
  resolveActorModel,
  resolveDelegateExecutionOptions,
  resolveNativeHarnessTarget,
  type ActorRecord,
  type BoundaryClient,
  type ModelProvider,
  type ReadOnlyLocalStore,
  type TurnSummary,
} from '../../runner/src/index.ts';
import {
  budgetDay,
  workspaceBudgetBlockDetail,
} from '../../store/src/index.ts';
import {
  classifyRunnerFailureTag,
  clearActorFailureStatusLine,
  computeFailureBackoffMs,
  computeRateLimitBackoffMs,
  isActorBudgetExceededReason,
  isExecdDisconnectedReason,
  isFatalClient400Reason,
  isPermanentFailureReason,
  isProviderCircuitBreakerReason,
  isProviderHttpFailureReason,
  isRootActorIdentity,
  isSchedulerSkipReason,
  isRateLimitBackoffReason,
  isSlotAuthBackoffReason,
  MAX_RETRY_AFTER_MS,
  PERMANENT_FAILURE_BACKOFF_MS,
  quarantineActor,
  type QuarantineActorResult,
  reportActorFailureVisibility,
} from './runner-daemon-helpers.ts';

export interface TurnFailureFlags {
  quarantinedDuringTurn: boolean;
  quarantinedBackoffMs?: number;
  circuitBrokenDuringTurn: boolean;
  providerCircuitOpenDuringTurn: boolean;
}

export interface WorkspaceBudgetWaitEntry {
  reason: string;
  blockedAt: number;
  period: 'daily' | 'monthly';
  resetAt: number | null;
  limitsKey: string;
  notified: boolean;
  issueId?: string | null;
}

export interface RunnerTurnState {
  readonly actorCooldownUntil: Map<string, number>;
  readonly actorFailures: Map<string, number>;
  readonly actorErrorStatusVisible: Set<string>;
  readonly actorFastFailoverHops?: Map<string, number>;
  readonly actorBudgetBlocked?: Map<string, WorkspaceBudgetWaitEntry>;
}

const TERMINAL_ACTOR_STATUSES = new Set(['exited', 'killed', 'closed']);

/**
 * Evicts terminal or deleted actors from in-memory runner turn-state collections
 * so failed ephemeral workers never leak entries in `actorErrorStatusVisible` / failure maps.
 */
export function pruneTerminalActorTurnState(
  state: RunnerTurnState,
  store: { actors?: { get?: (actorId: string) => { status?: string | null } | null | undefined } } | undefined,
  activeActorIds: ReadonlySet<string> = new Set(),
): number {
  if (!store?.actors?.get) return 0;
  const candidateIds = new Set<string>();
  for (const id of state.actorErrorStatusVisible) candidateIds.add(id);
  for (const id of state.actorFailures.keys()) candidateIds.add(id);
  if (state.actorFastFailoverHops) {
    for (const id of state.actorFastFailoverHops.keys()) candidateIds.add(id);
  }
  if (state.actorBudgetBlocked) {
    for (const id of state.actorBudgetBlocked.keys()) candidateIds.add(id);
  }
  let pruned = 0;
  for (const actorId of candidateIds) {
    if (activeActorIds.has(actorId)) continue;
    let row: { status?: string | null } | null | undefined;
    try {
      row = store.actors.get(actorId);
    } catch {
      // Transient SQLite read error: skip pruning on this tick and retry later.
      return pruned;
    }
    const status = typeof row?.status === 'string' ? row.status.trim().toLowerCase() : '';
    if (!row || TERMINAL_ACTOR_STATUSES.has(status)) {
      const removedError = state.actorErrorStatusVisible.delete(actorId);
      const removedFailures = state.actorFailures.delete(actorId);
      const removedHops = Boolean(state.actorFastFailoverHops?.delete(actorId));
      const removedBudget = Boolean(state.actorBudgetBlocked?.delete(actorId));
      const removedCooldown = state.actorCooldownUntil.delete(actorId);
      if (removedError || removedFailures || removedHops || removedBudget || removedCooldown) pruned += 1;
    }
  }
  return pruned;
}

const FALLBACK_FAST_FAILOVER_HOPS = new WeakMap<RunnerTurnState, Map<string, number>>();
const FALLBACK_BUDGET_BLOCKED = new WeakMap<RunnerTurnState, Map<string, WorkspaceBudgetWaitEntry>>();
const MAX_FAST_FAILOVER_HOPS = 3;
const WORKSPACE_BUDGET_FALLBACK_BACKOFF_MS = 60_000;
const ISSUE_ID_RE = /^I\d+$/i;
const RUNNER_ERROR_STATUS_PREFIX_RE =
  /^\[(?:circuit_open|model_404|fatal_4xx|turn_failed(?:_exhausted)?|cooldown|at_capacity|retrying|budget_exceeded)\b/;

function clampRetryAfterMs(raw: number | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(raw))
    : 0;
}

function extractAuthRequiredCli(reason: string): string {
  const trimmed = reason.trim();
  const delMatch = /^delegate_auth_required:([a-z0-9._-]+)/i.exec(trimmed);
  if (delMatch?.[1]) return delMatch[1].toLowerCase();
  const nativeMatch = /^([a-z0-9_-]+)_cli_auth_required\b/i.exec(trimmed);
  if (nativeMatch?.[1]) return nativeMatch[1].toLowerCase();
  return 'cli';
}

function getFastFailoverHopsMap(state: RunnerTurnState): Map<string, number> {
  if (state.actorFastFailoverHops) return state.actorFastFailoverHops;
  let map = FALLBACK_FAST_FAILOVER_HOPS.get(state);
  if (!map) {
    map = new Map<string, number>();
    FALLBACK_FAST_FAILOVER_HOPS.set(state, map);
  }
  return map;
}

function getBudgetBlockedMap(state: RunnerTurnState): Map<string, WorkspaceBudgetWaitEntry> {
  if (state.actorBudgetBlocked) return state.actorBudgetBlocked;
  let map = FALLBACK_BUDGET_BLOCKED.get(state);
  if (!map) {
    map = new Map<string, WorkspaceBudgetWaitEntry>();
    FALLBACK_BUDGET_BLOCKED.set(state, map);
  }
  return map;
}

function formatBeijingTimestamp(ms: number): string {
  const bj = new Date(ms + 8 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `北京时间 ${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
}

function resolveBudgetBlockedIssueId(actorId: string, store?: ReadOnlyLocalStore | null): string | null {
  try {
    const actorRow = store?.actors?.get?.(actorId);
    const direct = typeof actorRow?.issueId === 'string' ? actorRow.issueId.trim() : '';
    if (direct && ISSUE_ID_RE.test(direct)) return direct.toUpperCase();
    const pending = store?.inbox?.peek?.(actorId, 8) ?? [];
    for (const item of pending) {
      const ref = typeof item.refId === 'string' ? item.refId.trim() : '';
      if (ref && ISSUE_ID_RE.test(ref)) return ref.toUpperCase();
    }
  } catch { /* ignore read-only store lookup errors */ }
  return null;
}

function pendingTarget(actor: ActorRecord, opts: {
  store: ReadOnlyLocalStore; settingsPath?: string; dbPath?: string; policy?: LeafRuntimePolicy;
  settings: Record<string, unknown>; env: NodeJS.ProcessEnv;
}) {
  const { policy, settingsPath, dbPath, settings, env, store } = opts;
  const role = policy?.roleModels && actor.kind === 'worker' && !actor.model?.trim()
    ? resolveDelegateExecutionOptions(actor, store.inbox.peek(actor.id, 64), store).role
    : undefined;
  const resolvedModel = resolveActorModel(actor.model, env, { actor, policy, role, settingsPath, dbPath });
  const plan = resolveTurnExecutionPlan({ actor, resolvedModel, policy, role, settings, env });
  const cli = plan.transport === 'delegate-cli' ? plan.rawCli : plan.transport === 'native-cli'
    ? resolveNativeHarnessTarget({
        runtimeMode: plan.runtimeMode, resolvedModelRaw: resolvedModel, actorModel: actor.model, env,
      }).rawCli
    : null;
  return { plan, resolvedModel, cli };
}

// Every daemon sees the same status line. Recheck the live target and its grants
// without claiming another turn or imposing a timer on the original message.
export function stillDeniedCli(actor: ActorRecord, opts: {
  store: ReadOnlyLocalStore; settingsPath?: string; dbPath: string; policy: LeafRuntimePolicy; env: NodeJS.ProcessEnv;
}): boolean {
  const denial = parseCliDispatchBlockCode(actor.statusLine?.replace(/^\[turn_failed[^\]]*\]\s*/, ''));
  if (!denial) return false;
  // A superseded discovery may have been withdrawn. A new input needs its
  // own receipt before the gateway can project it as blocked.
  if (!opts.store.db.prepare(`
    SELECT 1 FROM inbox i JOIN turn_attempt_inbox a
      ON a.actor_id = i.target_actor_id AND a.inbox_seq = i.seq
    WHERE i.target_actor_id = ? AND i.drained_at IS NULL AND i.deliver_at <= ? AND i.read_urgency != 'next'
      AND a.status = 'released' AND a.failure_reason = ? LIMIT 1
  `).get(actor.id, Date.now(), denial)) return false;
  const { cli } = pendingTarget(actor, { ...opts, settings: readRuntimeSettings(opts) });
  return !!cli && denial === cliDispatchBlockCode(cli) && !!readCliDispatchBlockReason(opts.settingsPath, cli);
}

/**
 * Reconciles actors parked in the recoverable workspace-budget waiting state.
 * Recheck the current target before excluding an actor from dispatch. A model or
 * runtime change can lift the wait for just one actor without changing spend.
 */
export async function reconcileWorkspaceBudgetWaits(opts: {
  state: RunnerTurnState;
  store: ReadOnlyLocalStore;
  client: Pick<BoundaryClient, 'request'>;
  runnerId: string;
  policy?: LeafRuntimePolicy;
  isLocalProvider?: (model: string) => boolean | undefined;
  settingsPath?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  emit: (ev: Record<string, unknown>) => void;
  signalWakeup: () => void;
  now?: number;
}): Promise<string[]> {
  const budgetBlocked = getBudgetBlockedMap(opts.state);
  if (budgetBlocked.size === 0) return [];
  const now = opts.now ?? Date.now();
  const { db, actors } = opts.store;
  if (!db) return [];
  const { policy, settingsPath, dbPath = opts.store.dbPath, env = process.env } = opts;
  const settings = readRuntimeSettings({ settingsPath, dbPath, env });
  // Compute spend only once per tick, regardless of how many actors are waiting.
  const detail = workspaceBudgetBlockDetail(db, settings, undefined, now);
  const localByModel = new Map<string, boolean>();
  const isExempt = (actor: ActorRecord): boolean => {
    const { plan, resolvedModel, cli } = pendingTarget(actor, { store: opts.store, settings, settingsPath, dbPath, policy, env });
    if (plan.transport === 'native-cli' || plan.transport === 'delegate-cli') {
      const billing = turnBillingMode(cli ?? plan.modelRaw, resolveCliBillingEnv(env, { cli }));
      return billing === 'subscription_estimated' || billing === 'local_free';
    }
    // The per-step API gate uses the selected provider. Avoid reloading its
    // configuration for every actor on the same model during this poll.
    const cached = localByModel.get(resolvedModel);
    if (cached !== undefined) return cached;
    const local = opts.isLocalProvider?.(resolvedModel) ??
      (isLoopbackBaseUrl(settings.providerBaseUrl) || turnBillingMode(plan.modelRaw, env) === 'local_free');
    localByModel.set(resolvedModel, local);
    return local;
  };

  const unblocked: string[] = [];
  for (const [actorId, entry] of [...budgetBlocked]) {
    let actor: ActorRecord | undefined;
    let exempt = false;
    try {
      actor = actors.get(actorId);
      if (detail && actor) exempt = isExempt(actor);
    } catch {
      // A failed lookup cannot establish an exemption. Retry on the next tick.
    }
    if (detail && !exempt) {
      const nextUntil = detail.resetAt > now ? detail.resetAt : now + WORKSPACE_BUDGET_FALLBACK_BACKOFF_MS;
      const nextLimitsKey = `${detail.dailyBudgetCents ?? 'none'}:${detail.monthlyBudgetCents ?? 'none'}`;
      const currentUntil = opts.state.actorCooldownUntil.get(actorId) ?? 0;
      if (currentUntil < nextUntil || entry.limitsKey !== nextLimitsKey || entry.resetAt !== detail.resetAt) {
        opts.state.actorCooldownUntil.set(actorId, nextUntil);
        budgetBlocked.set(actorId, {
          ...entry,
          reason: detail.reason,
          period: detail.period,
          resetAt: detail.resetAt,
          limitsKey: nextLimitsKey,
        });
      }
      continue;
    }

    budgetBlocked.delete(actorId);
    opts.state.actorCooldownUntil.delete(actorId);
    unblocked.push(actorId);
    const currentStatusLine = actor?.statusLine;
    if (typeof currentStatusLine === 'string' && /^\[budget_exceeded\b/.test(currentStatusLine)) {
      await clearActorFailureStatusLine(opts.client, actorId, currentStatusLine);
      opts.state.actorErrorStatusVisible.delete(actorId);
    }
  }
  if (unblocked.length > 0) {
    opts.emit({
      event: 'runner.budget_unblocked',
      ts: now,
      runnerId: opts.runnerId,
      unblockedActors: unblocked,
      count: unblocked.length,
    });
    opts.signalWakeup();
  }
  return unblocked;
}

export function createGuardedModelProvider(opts: {
  actorId: string;
  effectiveProvider: ModelProvider | undefined;
  provider?: string;
  client: BoundaryClient;
  actorFailures: Map<string, number>;
  flags: TurnFailureFlags;
}): ModelProvider | undefined {
  const { actorId, effectiveProvider, client, actorFailures, flags } = opts;
  if (!effectiveProvider) return undefined;
  // The controlled proxy selects slots on the original provider. Its failures
  // arrive through turn settlement, without an in-process generate() call.
  if (effectiveProvider instanceof KeyPoolModelProvider || effectiveProvider instanceof PiAiModelProvider) {
    return effectiveProvider;
  }
  const resolvedProvider = opts.provider || (effectiveProvider.kind ? `api:${effectiveProvider.kind}` : undefined);
  return {
    kind: effectiveProvider.kind,
    get localFree() { return effectiveProvider.localFree; },
    generate: async (req, signal) => {
      try {
        return await effectiveProvider.generate(req, signal);
      } catch (err) {
        const errReason = err instanceof Error ? err.message : String(err);
        const classified = classifyError(err);
        // The API boundary settles these atomically. A transient quarantine here
        // would publish a spurious retry before the permanent hold.
        if (classified.status === 404 || classified.kind === 'auth') throw err;
        const isNonFatalKind =
          /\b(http\s*404|model_404|model_not_found)\b/i.test(errReason) ||
          classified.kind === 'context_length' ||
          classified.kind === 'throttle';
        if (
          !isNonFatalKind &&
          (isFatalActorRequestError(err) || isFatalClient400Reason(errReason))
        ) {
          flags.circuitBrokenDuringTurn = true;
          flags.quarantinedDuringTurn = true;
          const qRes = await quarantineActor(client, {
            actorId,
            reason: errReason,
            fatal: true,
            countTowardsGlobalCb: isProviderCircuitBreakerReason(errReason),
            ...(resolvedProvider ? { provider: resolvedProvider } : {}),
          });
          if (qRes?.providerCircuitOpen) flags.providerCircuitOpenDuringTurn = true;
        } else if (isProviderHttpFailureReason(errReason)) {
          flags.quarantinedDuringTurn = true;
          const retryHint = clampRetryAfterMs(classified.retryAfterMs);
          const nextBackoffMs = Math.max(computeFailureBackoffMs((actorFailures.get(actorId) ?? 0) + 1), retryHint);
          flags.quarantinedBackoffMs = nextBackoffMs;
          const qRes = await quarantineActor(client, {
            actorId,
            reason: errReason,
            fatal: false,
            backoffMs: nextBackoffMs,
            countTowardsGlobalCb: isProviderCircuitBreakerReason(errReason),
            ...(resolvedProvider ? { provider: resolvedProvider } : {}),
          });
          if (qRes?.providerCircuitOpen) flags.providerCircuitOpenDuringTurn = true;
        }
        throw err;
      }
    },
  };
}

export async function handleRunnerTurnFailure(opts: {
  client: BoundaryClient;
  store: ReadOnlyLocalStore;
  runnerId: string;
  emit: (ev: Record<string, unknown>) => void;
  state: RunnerTurnState;
  actorId: string;
  actorName?: string | null;
  actorKind?: string | null;
  parentId?: string | null;
  reason: string;
  failureDetail?: string;
  flags: TurnFailureFlags;
  isError: boolean;
  status: string;
  stepsCompleted: number;
  overrideBackoffMs?: number;
  provider?: string;
}): Promise<void> {
  const {
    client,
    store,
    runnerId,
    emit,
    state,
    actorId,
    actorName,
    actorKind,
    parentId,
    reason,
    flags,
    isError,
    status,
    stepsCompleted,
    overrideBackoffMs,
    provider,
  } = opts;
  const { actorCooldownUntil, actorFailures, actorErrorStatusVisible } = state;
  getFastFailoverHopsMap(state).delete(actorId);

  if (flags.circuitBrokenDuringTurn || isFatalClient400Reason(reason)) {
    const wasAlreadyHeld = (() => {
      try {
        return store?.actors?.get?.(actorId)?.status === 'held';
      } catch {
        return false;
      }
    })();
    let qRes: QuarantineActorResult | null = null;
    if (!flags.circuitBrokenDuringTurn) {
      qRes = await quarantineActor(client, {
        actorId,
        reason,
        fatal: true,
        countTowardsGlobalCb: isProviderCircuitBreakerReason(reason),
        ...(provider ? { provider } : {}),
      });
    }
    const tag = classifyRunnerFailureTag(reason, {
      circuitBroken: true,
      providerCircuitOpen: Boolean(flags.providerCircuitOpenDuringTurn || qRes?.providerCircuitOpen),
    });
    await reportActorFailureVisibility(client, {
      actorId,
      actorName,
      actorKind,
      parentId,
      store,
      reason: opts.failureDetail ? `${reason} — ${opts.failureDetail}` : reason,
      tag,
      held: true,
      wasAlreadyHeld: !flags.circuitBrokenDuringTurn && wasAlreadyHeld,
      provider,
    });
    actorErrorStatusVisible.add(actorId);
    actorFailures.delete(actorId);
    actorCooldownUntil.set(actorId, Date.now() + PERMANENT_FAILURE_BACKOFF_MS);
    emit({
      event: 'runner.turn',
      ts: Date.now(),
      runnerId,
      actorId,
      status: isError ? 'failed' : status,
      reason,
      circuitBroken: true,
      backoffMs: 0,
      stepsCompleted: isError ? 0 : stepsCompleted,
    });
    return;
  }

  const failures = (actorFailures.get(actorId) ?? 0) + 1;
  const permanent = isPermanentFailureReason(reason);
  if (permanent) {
    actorFailures.delete(actorId);
  } else {
    actorFailures.set(actorId, failures);
  }
  const hasOverrideBackoff =
    typeof overrideBackoffMs === 'number' && Number.isFinite(overrideBackoffMs) && overrideBackoffMs >= 0;
  const backoffMs = permanent
    ? PERMANENT_FAILURE_BACKOFF_MS
    : hasOverrideBackoff
      ? Math.min(MAX_RETRY_AFTER_MS, Math.floor(overrideBackoffMs))
      : computeFailureBackoffMs(failures);
  if (backoffMs > 0) {
    actorCooldownUntil.set(actorId, Date.now() + backoffMs);
  } else {
    actorCooldownUntil.delete(actorId);
  }

  let qRes: QuarantineActorResult | null = null;
  const needsQuarantineExtension =
    flags.quarantinedDuringTurn &&
    hasOverrideBackoff &&
    backoffMs > (flags.quarantinedBackoffMs ?? 0);
  if ((!flags.quarantinedDuringTurn || needsQuarantineExtension) && !permanent && backoffMs > 0) {
    qRes = await quarantineActor(client, {
      actorId,
      reason,
      fatal: false,
      backoffMs,
      countTowardsGlobalCb: needsQuarantineExtension ? false : isProviderCircuitBreakerReason(reason),
      ...(provider ? { provider } : {}),
    });
  }
  const providerCircuitOpen = Boolean(
    flags.providerCircuitOpenDuringTurn || qRes?.providerCircuitOpen,
  );
  const tag = classifyRunnerFailureTag(reason, { providerCircuitOpen });
  if (
    providerCircuitOpen ||
    tag === 'model_404' ||
    tag === 'circuit_open' ||
    permanent ||
    opts.failureDetail ||
    failures >= 2 ||
    isExecdDisconnectedReason(reason)
  ) {
    await reportActorFailureVisibility(client, {
      actorId,
      actorName,
      actorKind,
      parentId,
      store,
      reason: opts.failureDetail ? `${reason} — ${opts.failureDetail}` : reason,
      tag,
      failures,
      provider,
    });
    actorErrorStatusVisible.add(actorId);
  }

  if (isError) {
    emit({
      event: 'runner.turn_error',
      ts: Date.now(),
      runnerId,
      actorId,
      error: reason,
      reason,
      backoffMs,
      consecutiveFailures: failures,
    });
    return;
  }

  let deadLetteredSeqs: number[] = [];
  if (permanent && /^(actor_not_found|actor not found)\b/i.test(reason.trim())) {
    try {
      const poisoned = store.inbox.peek(actorId, 64);
      if (poisoned.length > 0) {
        const seqs = poisoned.map((item) => item.seq);
        await client.request({ op: 'inbox.drain', seqs });
        deadLetteredSeqs = seqs;
      }
    } catch {
      // Best-effort dead-letter drain; 300s cooldown still protects healthy actors
    }
  }

  emit({
    event: 'runner.turn',
    ts: Date.now(),
    runnerId,
    actorId,
    status,
    reason,
    backoffMs,
    consecutiveFailures: failures,
    ...(deadLetteredSeqs.length > 0 ? { deadLetteredSeqs } : {}),
    stepsCompleted,
  });
}

export async function settleRunnerTurnSummary(opts: {
  summary: TurnSummary;
  actorId: string;
  actorName?: string | null;
  actorKind?: string | null;
  parentId?: string | null;
  client: BoundaryClient;
  store: ReadOnlyLocalStore;
  runnerId: string;
  pollMs: number;
  busySkipCooldownMs: number;
  emit: (ev: Record<string, unknown>) => void;
  signalWakeup: () => void;
  state: RunnerTurnState;
  flags: TurnFailureFlags;
  provider?: string;
  settingsPath?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}): Promise<void> {
  const {
    summary,
    actorId,
    actorName,
    actorKind,
    parentId,
    client,
    store,
    runnerId,
    pollMs,
    busySkipCooldownMs,
    signalWakeup,
    state,
    flags,
    provider,
    settingsPath,
    dbPath,
    env,
  } = opts;
  const emit = (event: Record<string, unknown>) => opts.emit(
    summary.failureDetail ? { ...event, failureDetail: summary.failureDetail } : event,
  );
  const emitTurnEvent = (fields: Record<string, unknown>, ts: number = Date.now()) => {
    emit({
      event: 'runner.turn',
      ts,
      runnerId,
      actorId,
      ...fields,
      stepsCompleted: summary.stepsCompleted,
    });
  };
  const applyCooldownAndQuarantine = async (
    backoffMs: number,
    reason: string,
    includeProvider: boolean,
  ): Promise<number> => {
    const effectiveBackoff = summary.quarantinedAtCommit
      ? Math.max(backoffMs, summary.quarantinedBackoffMs ?? 0)
      : backoffMs;
    actorCooldownUntil.set(actorId, Date.now() + effectiveBackoff);
    if (!(summary.quarantinedAtCommit && (summary.quarantinedBackoffMs ?? 0) >= effectiveBackoff)) {
      await quarantineActor(client, {
        actorId,
        reason,
        fatal: false,
        backoffMs: effectiveBackoff,
        countTowardsGlobalCb: false,
        ...(includeProvider && provider ? { provider } : {}),
      });
    }
    return effectiveBackoff;
  };
  const tryApplyFastFailoverBackoff = async (
    explicitRetryMs: number,
    quarantineReason: string,
    emitReason: string | undefined,
  ): Promise<boolean> => {
    const isFastFailoverHint = explicitRetryMs > 0 && explicitRetryMs <= 5_000;
    const hops = actorFastFailoverHops.get(actorId) ?? 0;
    if (!isFastFailoverHint || hops >= MAX_FAST_FAILOVER_HOPS) return false;
    actorFastFailoverHops.set(actorId, hops + 1);
    const baseBackoff = Math.max(1_000, explicitRetryMs);
    const jittered = Math.round(baseBackoff * (0.8 + Math.random() * 0.4));
    await applyCooldownAndQuarantine(jittered, quarantineReason, true);
    emitTurnEvent({
      status: 'backoff',
      reason: emitReason,
      backoffMs: jittered,
      fastFailoverHop: hops + 1,
      consecutiveFailures: actorFailures.get(actorId) ?? 0,
    });
    return true;
  };
  const markRetryExhaustedStatus = async (): Promise<void> => {
    const attempts = summary.retryAttempt ?? summary.retryMaxAttempts ?? 3;
    const cleanReason = (summary.reason ?? summary.status).replace(/\s+/g, ' ').trim().slice(0, 160);
    const detail = summary.failureDetail ? ` — ${summary.failureDetail}` : '';
    const exhaustedStatusLine = `[turn_failed_exhausted x${attempts}] ${cleanReason || 'turn retry exhausted'}${detail}`.slice(0, 200);
    await client.request({ op: 'actor.patch', actorId, patch: { statusLine: exhaustedStatusLine } }).catch(() => {});
    actorErrorStatusVisible.add(actorId);
  };
  const { actorCooldownUntil, actorFailures, actorErrorStatusVisible } = state;
  const actorFastFailoverHops = getFastFailoverHopsMap(state);
  const actorBudgetBlocked = getBudgetBlockedMap(state);

  const denial = summary.status === 'blocked' && parseCliDispatchBlockCode(summary.reason);
  if (denial) {
    actorFailures.delete(actorId);
    actorFastFailoverHops.delete(actorId);
    actorCooldownUntil.delete(actorId);
    actorBudgetBlocked.delete(actorId);
    await client.request({ op: 'actor.patch', actorId, patch: { statusLine: '[turn_failed] ' + denial } }).catch(() => {});
    actorErrorStatusVisible.add(actorId);
    emitTurnEvent({ status: 'blocked', reason: denial, backoffMs: 0 });
    return;
  }

  if (summary.workspaceBudgetBlocked) {
    const now = opts.now ?? Date.now();
    const db = (store as { db?: Parameters<typeof workspaceBudgetBlockDetail>[0] } | null | undefined)?.db;
    const settings = db
      ? readRuntimeSettings({
          settingsPath,
          dbPath: dbPath ?? (store as { dbPath?: string }).dbPath,
          env: env ?? process.env,
        })
      : {};
    const detail = db ? workspaceBudgetBlockDetail(db, settings, undefined, now) : null;
    const reason =
      detail?.reason ??
      summary.reason?.trim() ??
      '工作区已达到 API 预算上限，请在设置「额度与花费」提高或清除上限，或等待预算重置后重试。';
    const period: 'daily' | 'monthly' = detail?.period ?? (reason.includes('每月') ? 'monthly' : 'daily');
    const resetAt = detail?.resetAt ?? null;
    const limitsKey = detail
      ? `${detail.dailyBudgetCents ?? 'none'}:${detail.monthlyBudgetCents ?? 'none'}`
      : 'unknown';
    const cooldownUntil = resetAt !== null && resetAt > now ? resetAt : now + WORKSPACE_BUDGET_FALLBACK_BACKOFF_MS;
    const backoffMs = Math.max(0, cooldownUntil - now);
    actorFastFailoverHops.delete(actorId);
    actorCooldownUntil.set(actorId, cooldownUntil);

    const prevEntry = actorBudgetBlocked.get(actorId);
    const issueId = resolveBudgetBlockedIssueId(actorId, store);
    const statusLine = `[budget_exceeded] ${reason}`.slice(0, 200);
    let currentStatusLine: string | null | undefined;
    try {
      currentStatusLine = store?.actors?.get?.(actorId)?.statusLine;
    } catch { /* ignore */ }
    if (currentStatusLine !== statusLine) {
      await client
        .request({
          op: 'actor.patch',
          actorId,
          patch: { statusLine },
        })
        .catch(() => {});
    }
    actorErrorStatusVisible.add(actorId);

    const alreadyNotifiedSameWindow =
      Boolean(prevEntry?.notified) &&
      prevEntry?.period === period &&
      prevEntry?.resetAt === resetAt;
    if (!alreadyNotifiedSameWindow) {
      const isRootActor = isRootActorIdentity(actorId, actorKind, store);
      const actorLabel = actorName && actorName !== actorId ? `${actorName} (${actorId})` : actorId;
      const issueSuffix = issueId ? `（工单 ${issueId}）` : '';
      const resetHint = resetAt !== null ? `（预计 ${formatBeijingTimestamp(resetAt)}）` : '';
      const text = isRootActor
        ? `【工作区预算已达上限，任务已暂停等待】${reason}\n调整预算上限或等待新周期重置${resetHint}后，任务将自动恢复继续执行。`
        : `【任务因工作区预算上限已暂停等待】${actorLabel}${issueSuffix} 已暂停执行：${reason}\n调整预算上限或等待新周期重置${resetHint}后，任务将自动恢复继续执行。`;
      const windowKey = resetAt !== null ? `${period}:${resetAt}` : `${period}:${budgetDay(now)}`;
      await client
        .request({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'system',
            kind: 'alert',
            readUrgency: 'now',
            ...(issueId ? { refId: issueId } : {}),
            dedupKey: `workspace_budget_blocked:${actorId}:${windowKey}`,
            payload: {
              event: 'runner.workspace_budget_blocked',
              priority: 'high',
              severity: 'warning',
              text,
              actorId,
              actorKind: actorKind ?? (isRootActor ? 'root' : 'worker'),
              ...(issueId ? { issueId } : {}),
              reason,
              period,
              ...(resetAt !== null ? { resetAt } : {}),
            },
          },
        })
        .catch(() => {});
    }

    actorBudgetBlocked.set(actorId, {
      reason,
      blockedAt: prevEntry?.blockedAt ?? now,
      period,
      resetAt,
      limitsKey,
      notified: true,
      issueId,
    });
    emitTurnEvent(
      {
        status: 'blocked',
        reason,
        backoffMs,
        ...(resetAt !== null ? { resetAt } : {}),
      },
      now,
    );
    return;
  }

  if (summary.status === 'blocked' && isActorBudgetExceededReason(summary.reason)) {
    const now = opts.now ?? Date.now();
    actorFastFailoverHops.delete(actorId);
    actorFailures.delete(actorId);
    actorBudgetBlocked.delete(actorId);
    actorCooldownUntil.set(actorId, now + PERMANENT_FAILURE_BACKOFF_MS);

    let actorRow: ActorRecord | null | undefined;
    try {
      actorRow = store?.actors?.get?.(actorId);
    } catch {
      actorRow = undefined;
    }
    const wasAlreadyHeld = actorRow?.status === 'held';
    const budgetCents =
      typeof actorRow?.budgetCents === 'number' && Number.isFinite(actorRow.budgetCents) && actorRow.budgetCents >= 0
        ? actorRow.budgetCents
        : null;
    const spentCents =
      typeof actorRow?.spentCents === 'number' && Number.isFinite(actorRow.spentCents) && actorRow.spentCents >= 0
        ? actorRow.spentCents
        : null;
    const budgetDetail =
      budgetCents !== null && spentCents !== null
        ? ` ($${(spentCents / 100).toFixed(2)} / $${(budgetCents / 100).toFixed(2)})`
        : budgetCents !== null
          ? ` (limit $${(budgetCents / 100).toFixed(2)})`
          : '';
    const holdReason = 'budget_exceeded';

    await quarantineActor(client, {
      actorId,
      reason: holdReason,
      fatal: true,
      countTowardsGlobalCb: false,
      ...(provider ? { provider } : {}),
    });

    const statusLine = `[budget_exceeded] Actor budget exceeded${budgetDetail}; increase budget and resume`.slice(0, 200);
    if (actorRow?.statusLine !== statusLine) {
      await client
        .request({
          op: 'actor.patch',
          actorId,
          patch: { statusLine },
        })
        .catch(() => {});
    }
    actorErrorStatusVisible.add(actorId);

    const isRootActor = isRootActorIdentity(actorId, actorKind, store);
    const resolvedParentId = parentId?.trim() || actorRow?.parentId?.trim() || '';
    let alertTarget = 'user';
    if (!isRootActor && resolvedParentId && resolvedParentId !== actorId) {
      alertTarget = resolvedParentId;
    } else if (!isRootActor) {
      try {
        const root = store.db.prepare(`
          SELECT id FROM actors WHERE kind = 'root' AND id <> ?
            AND status NOT IN ('exited', 'killed', 'closed')
          ORDER BY updated_at DESC LIMIT 1
        `).get(actorId);
        if (typeof root?.id === 'string') alertTarget = root.id;
      } catch {
        // Keep the owner fallback if the read-only store is unavailable.
      }
    }

    if (alertTarget && alertTarget !== actorId && !wasAlreadyHeld) {
      const actorLabel = actorName && actorName !== actorId ? `${actorName} (${actorId})` : actorId;
      const issueId = resolveBudgetBlockedIssueId(actorId, store);
      const isUserTarget = alertTarget === 'user';
      const budgetCapKey = budgetCents !== null ? String(budgetCents) : 'unknown';
      const issueSuffix = issueId ? `（工单 ${issueId}）` : '';
      const budgetSuffixZh =
        budgetCents !== null && spentCents !== null
          ? `（已花费 $${(spentCents / 100).toFixed(2)} / 预算上限 $${(budgetCents / 100).toFixed(2)}）`
          : budgetCents !== null
            ? `（预算上限 $${(budgetCents / 100).toFixed(2)}）`
            : '';
      const alertText = isUserTarget
        ? `【花费已达预算上限，任务已暂停】当前任务${issueSuffix}已触达你在「设置 → 额度与花费」中设定的花费上限${budgetSuffixZh}，系统已暂停后续执行。如需继续，可在「设置 → 额度与花费」调高上限，或直接发消息告诉我。`
        : `Actor ${actorLabel}${issueId ? ` (issue ${issueId})` : ''} held (${holdReason}): actor budget cap reached${budgetDetail}. Increase budget and resume this actor to continue.`;
      await client
        .request({
          op: 'inbox.post',
          message: {
            targetActorId: alertTarget,
            senderId: isUserTarget ? 'system' : actorId,
            kind: 'alert',
            readUrgency: 'now',
            ...(issueId ? { refId: issueId } : {}),
            dedupKey: `runner_budget_hold:${actorId}:${budgetCapKey}`,
            payload: {
              event: 'runner.actor.budget_held',
              priority: 'high',
              severity: 'warning',
              text: alertText,
              actorId,
              actorKind: actorKind ?? (isRootActor ? 'root' : 'worker'),
              ...(issueId ? { issueId } : {}),
              tag: 'budget_exceeded',
              holdReason,
              held: true,
              reason: holdReason,
              ...(budgetCents !== null ? { budgetCents } : {}),
              ...(spentCents !== null ? { spentCents } : {}),
            },
          },
        })
        .catch(() => {});
    }

    emitTurnEvent(
      {
        status: 'held',
        reason: holdReason,
        holdReason,
        backoffMs: 0,
        circuitBroken: true,
      },
      now,
    );
    return;
  }

  if (summary.reason && /^ENGINE_HALTED_FATAL\b/i.test(summary.reason.trim())) {
    actorFastFailoverHops.delete(actorId);
    const haltBackoffMs = Math.max(pollMs, 5_000);
    actorCooldownUntil.set(actorId, Date.now() + haltBackoffMs);
    emitTurnEvent({
      status: 'blocked',
      reason: summary.reason,
      backoffMs: haltBackoffMs,
    });
    return;
  }

  if (summary.apiConfigHeld || summary.cliAuthHeld) {
    // The kernel owns the hold and its single alert. Explicit resume should
    // work immediately on this daemon too.
    actorFailures.delete(actorId);
    actorFastFailoverHops.delete(actorId);
    actorCooldownUntil.delete(actorId);
    actorErrorStatusVisible.add(actorId);
    emitTurnEvent({ status: 'held', reason: summary.reason, ...(summary.cliAuthHeld ? { holdReason: summary.cliAuthHeld } : {}), backoffMs: 0, circuitBroken: true });
    return;
  }

  if (isSlotAuthBackoffReason(summary.reason)) {
    const authReason = summary.reason ?? 'auth_required';
    const explicitRetryMs = clampRetryAfterMs(summary.retryAfterMs);
    if (await tryApplyFastFailoverBackoff(explicitRetryMs, authReason, authReason)) return;

    // Human-login failure with no healthy authenticated failover slot available
    // (or bounded fast-failover hops exhausted): hold the actor immediately on the
    // first failure so multi-runner daemons never spin-retry an unauthenticated CLI.
    actorFastFailoverHops.delete(actorId);
    actorFailures.delete(actorId);
    actorCooldownUntil.set(actorId, Date.now() + PERMANENT_FAILURE_BACKOFF_MS);
    const cli = extractAuthRequiredCli(authReason);
    const holdReason = `auth_required:${cli}`;
    const wasAlreadyHeld = (() => {
      try {
        return store?.actors?.get?.(actorId)?.status === 'held';
      } catch {
        return false;
      }
    })();
    await quarantineActor(client, {
      actorId,
      reason: holdReason,
      fatal: true,
      countTowardsGlobalCb: false,
      ...(provider ? { provider } : {}),
    });
    const statusLine = `[turn_failed] ${holdReason}: CLI '${cli}' authentication required; log in and resume`.slice(0, 200);
    await client
      .request({
        op: 'actor.patch',
        actorId,
        patch: { statusLine },
      })
      .catch(() => {});
    const isRootActor = isRootActorIdentity(actorId, actorKind, store);
    const alertTarget = isRootActor ? 'user' : (parentId?.trim() || 'root');
    // Always post the auth-required login alert regardless of prior non-auth `actorErrorStatusVisible`;
    // duplicate auth-hold alerts are deduplicated cleanly by kernel inbox `dedupKey` and `wasAlreadyHeld`.
    if (alertTarget && alertTarget !== actorId && !(isRootActor && wasAlreadyHeld)) {
      const actorLabel = actorName && actorName !== actorId ? `${actorName} (${actorId})` : actorId;
      const isUserTarget = alertTarget === 'user';
      const normalizedProvider = provider?.trim().replace(/^(?:pool|cli):/i, '') ?? '';
      const engineLabel =
        normalizedProvider && normalizedProvider.toLowerCase() !== cli.toLowerCase()
          ? `${cli}（${normalizedProvider}）`
          : cli;
      const alertText = isUserTarget
        ? `【登录状态已过期，任务已暂停】当前使用的 ${engineLabel} 登录凭证已失效，请在「设置 → 模型与凭据」重新完成登录，恢复后即可继续对话。`
        : `Actor ${actorLabel} held (${holdReason}): CLI '${cli}' requires login (no healthy authenticated failover slot available). Please authenticate '${cli}' and resume this actor.`;
      await client
        .request({
          op: 'inbox.post',
          message: {
            targetActorId: alertTarget,
            senderId: isUserTarget ? 'system' : actorId,
            kind: 'alert',
            readUrgency: 'now',
            dedupKey: `runner_auth_hold:${actorId}:${cli}`,
            payload: {
              ...(isUserTarget
                ? {
                    event: 'runner.actor.auth_held',
                    priority: 'high',
                    severity: 'critical',
                    actorKind: 'root',
                    held: true,
                    ...(provider ? { provider } : {}),
                  }
                : {}),
              text: alertText,
              actorId,
              tag: 'auth_required',
              holdReason,
              cli,
              reason: authReason.slice(0, 500),
            },
          },
        })
        .catch(() => {});
      actorErrorStatusVisible.add(actorId);
    }
    emitTurnEvent({
      status: 'held',
      reason: authReason,
      holdReason,
      backoffMs: 0,
      circuitBroken: true,
    });
    return;
  }

  if (isRateLimitBackoffReason(summary.reason)) {
    const explicitRetryMs = clampRetryAfterMs(summary.retryAfterMs);
    if (
      await tryApplyFastFailoverBackoff(
        explicitRetryMs,
        summary.reason ?? 'rate_limited_429',
        summary.reason,
      )
    ) {
      return;
    }
    if (!(explicitRetryMs > 0 && explicitRetryMs <= 5_000)) {
      actorFastFailoverHops.delete(actorId);
    }
    const streak = (actorFailures.get(actorId) ?? 0) + 1;
    actorFailures.set(actorId, streak);
    const baseBackoff = Math.min(
      MAX_RETRY_AFTER_MS,
      Math.max(explicitRetryMs, computeRateLimitBackoffMs(streak)),
    );
    const jittered =
      explicitRetryMs > 5_000
        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(explicitRetryMs, Math.round(baseBackoff * (1 + Math.random() * 0.05))))
        : Math.round(baseBackoff * (0.8 + Math.random() * 0.4));
    await applyCooldownAndQuarantine(jittered, summary.reason ?? 'rate_limited_429', false);
    if (streak >= 5 && (!actorErrorStatusVisible.has(actorId) || streak % 5 === 0)) {
      await reportActorFailureVisibility(client, {
        actorId,
        actorName,
        actorKind,
        parentId,
        store,
        reason: summary.reason ?? 'rate_limited_429',
        tag: 'turn_failed',
        failures: streak,
        provider,
      });
      actorErrorStatusVisible.add(actorId);
    }
    emitTurnEvent({
      status: 'backoff',
      reason: summary.reason,
      backoffMs: jittered,
      consecutiveFailures: streak,
    });
    return;
  }

  if (
    summary.status === 'idle' ||
    summary.status === 'busy' ||
    isSchedulerSkipReason(summary.reason)
  ) {
    const explicitSkipRetryMs = clampRetryAfterMs(summary.retryAfterMs);
    if (
      summary.reason &&
      /^(?:provider_circuit_open|provider_circuit_half_open_busy)\b/i.test(summary.reason.trim())
    ) {
      const rawCircuitState = (summary as { circuitState?: unknown }).circuitState;
      const isHalfOpenProbeBusy =
        rawCircuitState === 'half_open' ||
        /^provider_circuit_half_open_busy\b/i.test(summary.reason.trim()) ||
        (rawCircuitState !== 'open' &&
          !flags.providerCircuitOpenDuringTurn &&
          explicitSkipRetryMs > 0 &&
          explicitSkipRetryMs <= 5_000);
      if (isHalfOpenProbeBusy) {
        const probeWaitMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(pollMs, explicitSkipRetryMs || 2_500));
        actorCooldownUntil.set(actorId, Date.now() + probeWaitMs);
        signalWakeup();
        return;
      }
      if (!actorErrorStatusVisible.has(actorId)) {
        await reportActorFailureVisibility(client, {
          actorId,
          actorName,
          actorKind,
          parentId,
          store,
          reason: summary.reason,
          tag: 'circuit_open',
          provider,
        });
        actorErrorStatusVisible.add(actorId);
      }
      const circuitCooldownMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(pollMs, 5_000, explicitSkipRetryMs));
      actorCooldownUntil.set(actorId, Date.now() + circuitCooldownMs);
      signalWakeup();
      return;
    }
    if (summary.reason && /^(actor_terminal|actor_killed|actor_closed)\b/i.test(summary.reason)) {
      actorFailures.delete(actorId);
      actorFastFailoverHops.delete(actorId);
    }
    // Respect kernel quarantine/cooldown retryAfterMs (up to MAX_RETRY_AFTER_MS) so runner never
    // hard-polls every 1s/5s during a long cooldown, while still waking the dispatcher for other actors.
    // A lost acquire race may clear within one poll. The store already filters running actors.
    const lostRace = summary.status === 'busy' && /^actor_busy(?:$|:)/.test(summary.reason ?? '');
    const skipCooldownMs = Math.max(explicitSkipRetryMs, lostRace ? Math.min(pollMs, 100) : busySkipCooldownMs);
    const retryAt = Date.now() + skipCooldownMs;
    actorCooldownUntil.set(actorId, retryAt);
    if (
      summary.status === 'busy' &&
      summary.reason &&
      /\b(runtime_at_capacity|all_at_capacity)\b/i.test(summary.reason) &&
      typeof client.publishLive === 'function'
    ) {
      const nowTs = Date.now();
      client.publishLive({
        actorId,
        kind: 'status',
        text: 'at_capacity',
        ts: nowTs,
        meta: {
          runtimeState: {
            kind: 'at_capacity',
            reason: summary.reason,
            retryAt,
            updatedAt: nowTs,
          },
        },
      });
    }
    signalWakeup();
    return;
  }

  if (summary.status === 'interrupted') {
    actorFailures.delete(actorId);
    actorFastFailoverHops.delete(actorId);
    let interruptBackoffMs = 0;
    if (isIntentionalPreemptionInterruptReason(summary.reason) || isShutdownInterruption(summary.reason)) {
      actorCooldownUntil.delete(actorId);
    } else if (
      typeof summary.retryAfterMs === 'number' &&
      Number.isFinite(summary.retryAfterMs) &&
      summary.retryAfterMs >= 0
    ) {
      interruptBackoffMs = Math.min(MAX_RETRY_AFTER_MS, Math.floor(summary.retryAfterMs));
      if (interruptBackoffMs > 0) {
        await applyCooldownAndQuarantine(interruptBackoffMs, summary.reason ?? 'interrupted', true);
      } else {
        actorCooldownUntil.delete(actorId);
      }
    } else if (summary.retryExhausted) {
      actorCooldownUntil.delete(actorId);
      await markRetryExhaustedStatus();
    } else {
      actorCooldownUntil.set(actorId, Date.now() + busySkipCooldownMs);
    }
    signalWakeup();
    emitTurnEvent({
      status: 'interrupted',
      ...(summary.reason ? { reason: summary.reason } : {}),
      backoffMs: interruptBackoffMs,
      ...(summary.retryAttempt !== undefined ? { retryAttempt: summary.retryAttempt } : {}),
      ...(summary.retryMaxAttempts !== undefined ? { retryMaxAttempts: summary.retryMaxAttempts } : {}),
      ...(summary.retryExhausted ? { retryExhausted: true } : {}),
    });
    return;
  }

  if (summary.status === 'completed') {
    actorFailures.delete(actorId);
    actorFastFailoverHops.delete(actorId);
    actorBudgetBlocked.delete(actorId);
    actorCooldownUntil.delete(actorId);
    const hadInMemoryErrorStatus = actorErrorStatusVisible.has(actorId);
    let persistedStatusLine: string | null | undefined;
    try {
      persistedStatusLine = store?.actors?.get?.(actorId)?.statusLine;
    } catch {
      persistedStatusLine = undefined;
    }
    const hasPersistedErrorStatus =
      typeof persistedStatusLine === 'string' && RUNNER_ERROR_STATUS_PREFIX_RE.test(persistedStatusLine);
    if (hasPersistedErrorStatus) {
      await clearActorFailureStatusLine(client, actorId, persistedStatusLine);
      actorErrorStatusVisible.delete(actorId);
    } else if (hadInMemoryErrorStatus) {
      if (persistedStatusLine === undefined) {
        await clearActorFailureStatusLine(client, actorId, '[turn_failed]');
      }
      actorErrorStatusVisible.delete(actorId);
    }
    signalWakeup();
    emitTurnEvent({
      status: summary.status,
      ...(summary.reason ? { reason: summary.reason } : {}),
      backoffMs: 0,
    });
    return;
  }

  if (summary.retryExhausted) {
    actorFailures.delete(actorId);
    actorFastFailoverHops.delete(actorId);
    actorCooldownUntil.delete(actorId);
    await markRetryExhaustedStatus();
    signalWakeup();
    emitTurnEvent({
      status: summary.status,
      ...(summary.reason ? { reason: summary.reason } : {}),
      backoffMs: 0,
      retryExhausted: true,
      ...(summary.retryAttempt !== undefined ? { retryAttempt: summary.retryAttempt } : {}),
      ...(summary.retryMaxAttempts !== undefined ? { retryMaxAttempts: summary.retryMaxAttempts } : {}),
    });
    return;
  }

  const effectiveFlags: TurnFailureFlags = summary.quarantinedAtCommit
    ? {
        ...flags,
        quarantinedDuringTurn: true,
        quarantinedBackoffMs: Math.max(
          flags.quarantinedBackoffMs ?? 0,
          summary.quarantinedBackoffMs ?? 0,
        ),
        providerCircuitOpenDuringTurn: Boolean(
          flags.providerCircuitOpenDuringTurn || summary.providerCircuitOpenAtCommit,
        ),
      }
    : flags;

  await handleRunnerTurnFailure({
    client,
    store,
    runnerId,
    emit,
    state,
    actorId,
    actorName,
    actorKind,
    parentId,
    reason: summary.reason || summary.status,
    failureDetail: summary.failureDetail,
    flags: effectiveFlags,
    isError: false,
    status: summary.status,
    stepsCompleted: summary.stepsCompleted,
    ...(typeof summary.retryAfterMs === 'number' && Number.isFinite(summary.retryAfterMs) && summary.retryAfterMs >= 0
      ? { overrideBackoffMs: summary.retryAfterMs }
      : {}),
    ...(provider ? { provider } : {}),
  });
}
