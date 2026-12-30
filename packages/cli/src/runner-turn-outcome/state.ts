import {
  cliDispatchBlockCode,
  parseCliDispatchBlockCode,
  readCliDispatchBlockReason,
} from '../../../node/src/index.ts';
import {
  isLoopbackBaseUrl,
  resolveTurnExecutionPlan,
  resolveCliBillingEnv,
  turnBillingMode,
  type LeafRuntimePolicy,
} from '../../../platform/src/index.ts';
import {
  readRuntimeSettings,
  resolveActorModel,
  resolveDelegateExecutionOptions,
  resolveNativeHarnessTarget,
  type ActorRecord,
  type BoundaryClient,
  type ReadOnlyLocalStore,
  type TurnSummary,
} from '../../../runner/src/index.ts';
import { workspaceBudgetBlockDetail } from '../../../store/src/index.ts';
import { clearActorFailureStatusLine } from '../runner-daemon-helpers.ts';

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

export interface TurnSummaryOptions {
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
}

export interface TurnSettlement {
  opts: TurnSummaryOptions;
  emitTurnEvent: (fields: Record<string, unknown>, ts?: number) => void;
  actorFastFailoverHops: Map<string, number>;
  actorBudgetBlocked: Map<string, WorkspaceBudgetWaitEntry>;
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
export const WORKSPACE_BUDGET_FALLBACK_BACKOFF_MS = 60_000;

export function getFastFailoverHopsMap(state: RunnerTurnState): Map<string, number> {
  if (state.actorFastFailoverHops) return state.actorFastFailoverHops;
  let map = FALLBACK_FAST_FAILOVER_HOPS.get(state);
  if (!map) {
    map = new Map<string, number>();
    FALLBACK_FAST_FAILOVER_HOPS.set(state, map);
  }
  return map;
}

export function getBudgetBlockedMap(state: RunnerTurnState): Map<string, WorkspaceBudgetWaitEntry> {
  if (state.actorBudgetBlocked) return state.actorBudgetBlocked;
  let map = FALLBACK_BUDGET_BLOCKED.get(state);
  if (!map) {
    map = new Map<string, WorkspaceBudgetWaitEntry>();
    FALLBACK_BUDGET_BLOCKED.set(state, map);
  }
  return map;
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
