import type { AcquireTurnResult, BoundaryMessageInput, BoundaryViewEntryInput } from '../../../kernel/src/index.ts';
import {
  inboxRequiredCapabilities,
  isLoopbackBaseUrl,
  isTrustedRoutingInboxRow,
  resolveCliBillingEnv,
  resolveRuntimeModelFamily,
  resolveTurnExecutionPlan,
  turnBillingMode,
} from '../../../platform/src/index.ts';
import { budgetLimits, workspaceBudgetBlockDetail, workspaceTurnReservationId } from '../../../store/src/index.ts';
import { BoundaryClient, BoundaryStale } from '../boundary-client.ts';
import { resolveNativeHarnessTarget } from '../harness-native-registry.ts';
import { readRuntimeSettings, resolveSettingsFilePath } from '../harness-turn-helpers.ts';
import { resolveDelegateExecutionOptions } from '../harness-turn-runner.ts';
import type { ToolCallSpec, ToolResultRecord } from '../pi-core/calls.ts';
import { parseF3AssistantContent } from '../pi-core/history-sanitizer.ts';
import { sealOpenBatch, type SealCallStartEvent, type SealStoreAdapter, type SealViewEntry } from '../pi-core/seal.ts';
import { readRuntimePolicy, resolveActorModel } from '../prompt-builder.ts';
import { cliCapacity, RuntimeCapacity } from '../runtime-capacity.ts';
import type { RuntimeRegistry } from '../runtime-registry.ts';
import { projectSnapshotForActor, type RuntimeSelectionContext } from '../runtime-registry-policies.ts';
import type { InboxRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import type { MakeSummaryFn, RepairBatchResult, RunnerLoopConfig, TurnSummary } from './types.ts';

export async function repairOpenBatchIfNeeded(
  store: ReadOnlyLocalStore,
  client: BoundaryClient,
  actorId: string,
  turnId: string,
  sessionId: string,
  leaseEpoch?: number,
): Promise<RepairBatchResult> {
  let lastConflictReason = 'repair_stale_conflict';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const repairPlan = store.withReadSnapshot(() => {
      const rawView = store.view.entries(actorId, true);
      if (rawView.length === 0) return null;
      const snap = store.readActorContextSnapshot(actorId);
      const sealEntries: SealViewEntry[] = rawView.map((ve) => {
        const msg = store.messages.get(ve.entryId);
        const meta = msg?.meta ?? {};
        let toolCalls = Array.isArray(meta.toolCalls) ? (meta.toolCalls as ToolCallSpec[]) : undefined;
        if ((!toolCalls || toolCalls.length === 0) && (ve.entryKind === 'assistant' || msg?.role === 'assistant')) {
          const parsedF3 = parseF3AssistantContent(meta.content ?? msg?.summary);
          if (parsedF3 && parsedF3.toolCalls.length > 0) toolCalls = parsedF3.toolCalls;
        }
        return {
          entryId: ve.entryId, entryKind: ve.entryKind, active: ve.active, toolCalls,
          failed: meta.failed === true,
          assistantId: typeof meta.assistantId === 'string' ? meta.assistantId : undefined,
          callId: typeof meta.callId === 'string' ? meta.callId : undefined,
        };
      });

      const pendingMessages: BoundaryMessageInput[] = [];
      const pendingViewEntries: BoundaryViewEntryInput[] = [];
      let nextPos = (rawView.at(-1)?.position ?? 0) + 1;

      const adapter: SealStoreAdapter = {
        getViewEntries: () => sealEntries,
        getCallStartEvents: (assistantId: string): SealCallStartEvent[] => {
          const started = store.messages.get(assistantId)?.meta?.startedCalls;
          return Array.isArray(started) ? (started as SealCallStartEvent[]) : [];
        },
        findBoundResult: (reservedName: string): ToolResultRecord | undefined => {
          const m = store.messages.get(reservedName);
          if (!m) return undefined;
          return {
            id: m.id, assistantId: String(m.meta.assistantId ?? ''), callId: String(m.meta.callId ?? ''),
            tool: String(m.meta.tool ?? ''), text: m.summary, isError: m.meta.isError === true,
            meta: m.meta as unknown as ToolResultRecord['meta'],
          };
        },
        writeToolResult: (record: ToolResultRecord) => {
          pendingMessages.push({
            id: record.id, role: 'tool', kind: 'tool', summary: record.text,
            tokenCount: Math.ceil(Buffer.byteLength(record.text, 'utf8') / 4),
            meta: { ...record.meta, isError: record.isError },
          });
        },
        appendToolViewEntry: (assistantId: string, callId: string, resultId: string) => {
          if (sealEntries.some((e) => e.entryKind === 'tool' && e.assistantId === assistantId && e.callId === callId)) return;
          pendingViewEntries.push({ entryId: resultId, entryKind: 'tool', position: nextPos++, active: true });
          sealEntries.push({ entryId: resultId, entryKind: 'tool', active: true, assistantId, callId });
        },
      };

      const sealed = sealOpenBatch(adapter);
      if (!sealed) return null;
      return { snap, sealed, pendingMessages, pendingViewEntries };
    });

    if (!repairPlan) return { status: 'ok', sealedCalls: 0 };

    try {
      await client.commitBoundary({
        actorId,
        turnId,
        ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
        idempotencyKey: `seal:${sessionId}:${repairPlan.sealed.assistantId}:g${repairPlan.snap.contextGeneration}:a${attempt}`,
        expectedSyncSeq: repairPlan.snap.actorVersion,
        expectedContextGeneration: repairPlan.snap.contextGeneration,
        expectedViewWatermark: repairPlan.snap.viewWatermarkPos,
        messages: repairPlan.pendingMessages,
        viewEntries: repairPlan.pendingViewEntries,
      });
      return {
        status: 'ok',
        sealedCalls:
          repairPlan.sealed.unknown.length + repairPlan.sealed.notRun.length + repairPlan.sealed.kept.length,
      };
    } catch (err) {
      if (err instanceof BoundaryStale) {
        if (err.conflictClass === 'actor_state_changed') {
          return { status: 'conflict', reason: 'actor_state_changed' };
        }
        lastConflictReason = `repair_stale_${err.conflictClass}`;
        // Concurrent compact or view advance invalidated proposed repair: discard and reconstruct from new active view.
        continue;
      }
      throw err;
    }
  }
  // Exhausted repair retries — NEVER return 0 and send an un-repaired tool batch to the model!
  return { status: 'conflict', reason: lastConflictReason };
}

export function mapAcquireLockRejection(
  lock: Extract<AcquireTurnResult, { ok: false }>,
  actorId: string,
): { status: TurnSummary['status']; extra: Partial<TurnSummary> } {
  const lockReason = (lock as { reason?: string }).reason;
  if (lockReason === 'actor_not_found') return { status: 'failed', extra: { reason: `actor_not_found: ${actorId}` } };
  if (lockReason === 'engine_halted_fatal') {
    const halted = lock as { engine?: string; haltReason?: string };
    return { status: 'blocked', extra: { reason: `ENGINE_HALTED_FATAL:${halted.engine ?? 'unknown'}:${halted.haltReason ?? 'halted'}` } };
  }
  if (
    lockReason === 'actor_held' || lockReason === 'scheduler_draining' ||
    lockReason === 'actor_terminal' || lockReason === 'actor_quarantined' || lockReason === 'provider_circuit_open'
  ) {
    const retryAfterMs =
      'retryAfterMs' in lock && typeof lock.retryAfterMs === 'number' && Number.isFinite(lock.retryAfterMs) && lock.retryAfterMs > 0
        ? lock.retryAfterMs : undefined;
    return { status: 'idle', extra: { reason: lockReason, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) } };
  }
  if (lockReason === 'connection_closed') {
    return { status: 'interrupted', extra: { reason: 'connection_closed' } };
  }
  return { status: 'busy', extra: { reason: `actor_busy:${(lock as { activeTurnId?: string }).activeTurnId ?? 'unknown'}` } };
}

/**
 * Read-only runtime admission guard used before the Kernel turn claim.
 *
 * RuntimeRegistry.isSaturatedAtCapacity intentionally ignores zero-in-flight
 * cooldown/auth-quarantine snapshots so its polling hint does not hide an
 * actor from the normal settlement path. A runner turn has a stronger
 * requirement: when every enabled, non-fatal slot is unavailable and at least
 * one slot has a known recovery time, claiming a Kernel lease only to release
 * it creates a running/idle broadcast storm. Return a bounded retry hint while
 * preserving all-auth-required and all-halted-fatal settlement for cases that
 * have no temporary recovery timestamp.
 */
export async function classifyRuntimePreAcquireGate(
  registry: Pick<RuntimeRegistry, 'hasRuntimesFor' | 'getSnapshotsAsync'>,
  cli: string,
  modelFamily?: string,
  now: number = Date.now(),
  actorKind?: RuntimeSelectionContext['actorKind'],
): Promise<{ reason: 'all_cooldown' | 'runtime_at_capacity'; retryAfterMs?: number } | null> {
  if (!registry.hasRuntimesFor(cli)) return null;

  let snapshots: ReturnType<RuntimeRegistry['getSnapshots']>;
  try {
    // getSnapshotsAsync refreshes local and cross-process state before projecting
    // availability, including model-family cooldowns.
    snapshots = await registry.getSnapshotsAsync(cli, now, modelFamily);
  } catch {
    // Admission must remain fail-open here. The harness can report the storage
    // failure through its existing settlement path instead of inventing a hold.
    return null;
  }
  const roleSnapshots = actorKind === undefined
    ? snapshots
    : snapshots.map((snapshot) => projectSnapshotForActor(snapshot, { actorKind }));
  const eligible = roleSnapshots.filter(
    (snapshot) => snapshot.profile.enabled && snapshot.state !== 'halted_fatal',
  );
  if (eligible.length === 0 || eligible.some((snapshot) => snapshot.available > 0)) return null;

  const recoveryAt = eligible
    .flatMap((snapshot) => [snapshot.cooldownUntil, snapshot.authQuarantinedUntil ?? null])
    .filter((until): until is number => typeof until === 'number' && Number.isFinite(until) && until > now);

  // A cooldown or temporary auth quarantine mixed with full active slots is
  // still a temporary pool outage. Sleeping until the earliest recovery avoids
  // repeatedly taking and releasing a Kernel lease while peers are full.
  if (recoveryAt.length > 0) {
    const earliest = Math.min(...recoveryAt);
    return {
      reason: 'all_cooldown',
      retryAfterMs: Math.max(1, Math.ceil(earliest - now)),
    };
  }

  // `available === 0` with active snapshots can be caused by a full slot or a
  // stale cross-process capacity projection whose inFlight count is zero. Both
  // cases are safe to classify as transient capacity pressure. Leave pools made
  // solely of auth_required/halted_fatal snapshots to their existing settlement
  // path so they can emit the appropriate operator-facing guidance.
  if (eligible.some((snapshot) => snapshot.state === 'active')) {
    return { reason: 'runtime_at_capacity' };
  }
  return null;
}

export async function checkPreAcquireAdmission(opts: {
  config: RunnerLoopConfig;
  store: ReadOnlyLocalStore;
  env: NodeJS.ProcessEnv;
  turnId: string;
  explicitAcquireInboxSeqs: number[] | undefined;
  makeSummary: MakeSummaryFn;
}): Promise<TurnSummary | null> {
  const { config, store, env, turnId, explicitAcquireInboxSeqs, makeSummary } = opts;
  // 0. Pre-acquire workspace budget gate: check locally via read-only SQLite BEFORE
  // acquiring the Kernel turn lock so an over-budget workspace never churns acquireTurn/releaseTurn,
  // turn_attempts, sync_actions, or Console running/idle status.
  const preActor = store.actors.get(config.actorId);
  if (!preActor || preActor.status === 'killed' || preActor.status === 'closed') return null;

  const preSettings = readRuntimeSettings({
    settingsPath: config.settingsPath,
    dbPath: config.dbPath ?? store.dbPath,
    env,
  });
  const preLimits = budgetLimits(preSettings);
  const preInbox =
    explicitAcquireInboxSeqs !== undefined
      ? store.inbox.getBySeqs(config.actorId, explicitAcquireInboxSeqs.slice(0, 1))
      : store.inbox.peek(config.actorId, 1);
  if (preInbox.length === 0) return null;

  const policy = readRuntimePolicy(env, {
    dbPath: config.dbPath,
    policyFilePath: config.policyFilePath,
  });
  const override = config.model?.trim() || undefined;
  const actor = override ? { ...preActor, model: override } : preActor;
  const role = config.role ?? (policy?.roleModels && actor.kind === 'worker' && !actor.model?.trim()
    ? resolveDelegateExecutionOptions(
        actor,
        explicitAcquireInboxSeqs !== undefined
          ? store.inbox.getBySeqs(actor.id, explicitAcquireInboxSeqs.slice(0, 64))
          : store.inbox.peek(actor.id, 64),
        store,
      ).role
    : undefined);
  const resolvedModel = override ?? resolveActorModel(actor.model, env, {
    dbPath: config.dbPath, policyFilePath: config.policyFilePath, settingsPath: config.settingsPath,
    actor, role, policy,
  });
  const plan = resolveTurnExecutionPlan({
    actor, resolvedModel, explicitRuntimeMode: config.runtimeMode, settings: preSettings, env, policy, role,
  });
  let preBillingMode: ReturnType<typeof turnBillingMode>;
  if (plan.transport === 'native-cli' || plan.transport === 'delegate-cli') {
    // Bare models and the unset-model sentinel do not identify the CLI.
    // Match the harness's driver selection and child credential inheritance.
    const cli = plan.transport === 'delegate-cli' ? plan.rawCli : resolveNativeHarnessTarget({
      runtimeMode: plan.runtimeMode, harnessDriverId: config.harnessDriverId, harnessRegistry: config.harnessRegistry,
      resolvedModelRaw: resolvedModel, actorModel: actor.model, env,
    }).rawCli;
    // Avoid opening a kernel turn for a saturated CLI. The harness
    // reserves under the shared lock after resolving the final driver.
    const cap = cli && cliCapacity(preSettings, cli, actor.kind);
    if (cap) {
      const file = resolveSettingsFilePath({ settingsPath: config.settingsPath, dbPath: config.dbPath ?? store.dbPath, env });
      if (file && await RuntimeCapacity.forCli(file).cliFullAsync(cap.id, cap.limit, actor.kind)) {
        return makeSummary('busy', { reason: 'runtime_at_capacity' });
      }
    }
    if (cli && config.runtimeRegistry) {
      const runtimeGate = await classifyRuntimePreAcquireGate(
        config.runtimeRegistry,
        cli,
        resolveRuntimeModelFamily({ rawCli: cli, effectiveModel: resolvedModel, hasEffectiveModel: true }),
        config.runtimeRegistry.nowMs(),
        actor.kind,
      );
      if (runtimeGate) {
        return makeSummary('busy', {
          reason: runtimeGate.reason,
          ...(runtimeGate.retryAfterMs !== undefined ? { retryAfterMs: runtimeGate.retryAfterMs } : {}),
        });
      }
    }
    const cliBillingEnv = resolveCliBillingEnv(env, {
      cli,
      sandboxed:
        plan.transport === 'delegate-cli' &&
        Boolean(config.delegateExecutor || config.requireSandboxedDelegate),
      isolated: Boolean(cli && config.runtimeRegistry?.hasRuntimesFor(cli)),
    });
    preBillingMode = turnBillingMode(cli ?? plan.modelRaw, cliBillingEnv);
  } else {
    const local = config.provider?.localFree || isLoopbackBaseUrl(preSettings.providerBaseUrl) ||
      turnBillingMode(resolvedModel, env) === 'local_free';
    preBillingMode = local ? 'local_free' : 'billed';
  }
  if (preLimits.dailyBudgetCents || preLimits.monthlyBudgetCents || preSettings.cliMaxConcurrent) {
    const block = workspaceBudgetBlockDetail(
      store.db, preSettings, preBillingMode, Date.now(), workspaceTurnReservationId(actor.id, turnId),
    );
    if (block) {
      return makeSummary('blocked', { reason: block.reason, workspaceBudgetBlocked: true });
    }
  }
  return null;
}

export function resolveAcquireTurnOptions(
  config: RunnerLoopConfig,
  env: NodeJS.ProcessEnv,
  explicitAcquireInboxSeqs: number[] | undefined,
): { inboxSeqs?: number[]; maxAttempts?: number; timeoutMs?: number } | undefined {
  const envAcquireTimeoutRaw = env.LEAF_ACQUIRE_TURN_TIMEOUT_MS?.trim();
  const envAcquireTimeoutMs =
    envAcquireTimeoutRaw && Number.isFinite(Number(envAcquireTimeoutRaw)) && Number(envAcquireTimeoutRaw) > 0
      ? Math.max(1, Math.floor(Number(envAcquireTimeoutRaw)))
      : undefined;
  const acquireTurnTimeoutMs =
    config.acquireTurnTimeoutMs !== undefined &&
    Number.isFinite(config.acquireTurnTimeoutMs) &&
    config.acquireTurnTimeoutMs > 0
      ? Math.max(1, Math.floor(config.acquireTurnTimeoutMs))
      : envAcquireTimeoutMs;
  const acquireOpts = {
    ...(explicitAcquireInboxSeqs !== undefined ? { inboxSeqs: explicitAcquireInboxSeqs } : {}),
    ...(config.retryMaxAttempts !== undefined ? { maxAttempts: config.retryMaxAttempts } : {}),
    ...(acquireTurnTimeoutMs !== undefined ? { timeoutMs: acquireTurnTimeoutMs } : {}),
  };
  return Object.keys(acquireOpts).length > 0 ? acquireOpts : undefined;
}

export function resolveClaimedInboxBatch(opts: {
  config: RunnerLoopConfig;
  store: ReadOnlyLocalStore;
  lock: Extract<AcquireTurnResult, { ok: true }>;
  explicitAcquireInboxSeqs: number[] | undefined;
}): { ok: true; peekedInbox: InboxRecord[] } | { ok: false; idleReason: 'inbox_empty' | 'node_capabilities_required' } {
  const { config, store, lock, explicitAcquireInboxSeqs } = opts;
  let peekedInbox: InboxRecord[];
  if (Array.isArray(lock.claimedInboxSeqs)) {
    if (lock.claimedInboxSeqs.length === 0) return { ok: false, idleReason: 'inbox_empty' };
    peekedInbox = store.inbox.getBySeqs(config.actorId, lock.claimedInboxSeqs);
  } else if (explicitAcquireInboxSeqs !== undefined) {
    peekedInbox = store.inbox.getBySeqs(config.actorId, explicitAcquireInboxSeqs);
  } else {
    peekedInbox = store.inbox.peek(config.actorId, 64);
  }
  if (peekedInbox.length === 0) return { ok: false, idleReason: 'inbox_empty' };
  if (peekedInbox.every((m) => m.readUrgency === 'next')) {
    if (explicitAcquireInboxSeqs !== undefined) return { ok: false, idleReason: 'inbox_empty' };
    // Unbounded check past any >=64 readUrgency='next' prefix so a trailing waking row
    // can never be starved into an infinite dispatch -> idle livelock.
    const wakingTail = store.inbox.peekWaking(config.actorId, 64);
    if (wakingTail.length === 0) return { ok: false, idleReason: 'inbox_empty' };
    const seenSeqs = new Set(peekedInbox.map((m) => m.seq));
    for (const item of wakingTail) {
      if (!seenSeqs.has(item.seq)) {
        seenSeqs.add(item.seq);
        peekedInbox.push(item);
      }
    }
    peekedInbox.sort((a, b) => a.seq - b.seq);
  }
  // A new constrained row can arrive between polling and the Kernel claim.
  for (const item of peekedInbox) {
    const required = inboxRequiredCapabilities(item.payload);
    if (required.some((cap) => !config.assignedCapabilities?.includes(cap)) &&
        isTrustedRoutingInboxRow(item.senderId, item.kind, store.actors.get(item.senderId)?.kind)) {
      return { ok: false, idleReason: 'node_capabilities_required' };
    }
  }
  return { ok: true, peekedInbox };
}
