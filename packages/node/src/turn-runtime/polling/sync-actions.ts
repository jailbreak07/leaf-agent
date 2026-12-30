import { isActorEngineHalted, isDispatchRelevantSyncAction } from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';

const TERMINAL_ACTOR_STATUS_SET = new Set(['exited', 'killed', 'closed']);
const CANCELLABLE_ACTOR_STATUS_SET = new Set(['exited', 'killed', 'closed', 'held']);

export interface SyncActionLike {
  entity_type?: unknown;
  entityType?: unknown;
  entity_id?: unknown;
  entityId?: unknown;
  op?: unknown;
  payload?: unknown;
}

export interface PollingSyncActionDeps {
  hasWorkForSyncTimer: () => boolean;
  syncPollingTimers: () => void;
  maybeDetectSystemWake: (now: number) => number;
  maybeReconcileStoreEpoch: (replaySyncFromZero: boolean) => boolean;
  wake: () => void;
}

function extractPrunableActorIdFromSyncAction(action: SyncActionLike): string | null {
  const entity = typeof action.entity_type === 'string' ? action.entity_type : typeof action.entityType === 'string' ? action.entityType : '';
  if (entity !== 'actor') return null;
  const payload = action.payload && typeof action.payload === 'object' ? (action.payload as Record<string, unknown>) : null;
  const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
  const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
  if (op !== 'delete' && !TERMINAL_ACTOR_STATUS_SET.has(status)) return null;
  const rawId =
    typeof action.entity_id === 'string' ? action.entity_id
      : typeof action.entityId === 'string' ? action.entityId
        : typeof payload?.id === 'string' ? payload.id
          : '';
  const trimmed = rawId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function createPollingSyncActions(runtime: TurnRuntime, deps: PollingSyncActionDeps) {
  function pollSyncActions(): void {
    if (!runtime.running || runtime.stopping || !runtime.store?.getDataVersion || !runtime.store?.getSync) return;
    deps.maybeDetectSystemWake(runtime.now());
    if (!deps.hasWorkForSyncTimer()) {
      deps.syncPollingTimers();
      return;
    }
    const mode = runtime.resolvePolicy().mode;
    try {
      const dv = runtime.store.getDataVersion();
      const epochSwitched = deps.maybeReconcileStoreEpoch(true);
      if (!epochSwitched && dv === runtime.lastSyncDv) return;
      let shouldWake = epochSwitched;
      let hasMore = false;
      for (let pageIdx = 0; pageIdx < 5; pageIdx += 1) {
        const page = runtime.store.getSync(runtime.syncCursor, 100);
        const prevCursor = runtime.syncCursor;
        for (const action of page.actions) {
          runtime.syncCursor = Math.max(runtime.syncCursor, action.seq);
          handleCancelSyncAction(action);
          const prunableActorId = extractPrunableActorIdFromSyncAction(action);
          if (prunableActorId) runtime.sessions.forgetActor(prunableActorId);
          if (isDispatchRelevantSyncAction(action)) shouldWake = true;
        }
        if (typeof page.seq === 'number' && page.seq > runtime.syncCursor) runtime.syncCursor = page.seq;
        hasMore = page.hasMore === true && runtime.syncCursor > prevCursor;
        if (!hasMore) break;
      }
      if (!hasMore) runtime.lastSyncDv = dv;
      if (shouldWake && mode !== 'off' && mode !== 'shadow') deps.wake();
    } catch { /* ignore transient RO SQLite read error */ }
  }

  function handleCancelSyncAction(action: SyncActionLike): void {
    if (!runtime.tickInFlight && runtime.dispatchedByActor.size === 0 && runtime.blockedActorsByWorktree.size === 0) return;
    const entity = typeof action.entity_type === 'string' ? action.entity_type : typeof action.entityType === 'string' ? action.entityType : '';
    const payload = action.payload && typeof action.payload === 'object' ? (action.payload as Record<string, unknown>) : null;
    if (entity === 'worktree_lease') {
      const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
      const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
      if (op !== 'delete' && status !== 'expired' && status !== 'released') return;
      const rawLeaseId =
        typeof action.entity_id === 'string' ? action.entity_id
          : typeof action.entityId === 'string' ? action.entityId
            : typeof payload?.leaseId === 'string' ? payload.leaseId
              : '';
      const leaseId = rawLeaseId.trim();
      const payloadActorId = typeof payload?.actorId === 'string' ? payload.actorId.trim() : '';
      const payloadTurnId = typeof payload?.turnId === 'string' ? payload.turnId.trim() : '';
      const payloadWorktreePath = typeof payload?.worktreePath === 'string' ? payload.worktreePath.trim() : '';
      const rawEpoch = payload?.leaseEpoch;
      const payloadLeaseEpoch =
        typeof rawEpoch === 'number' && Number.isInteger(rawEpoch) && rawEpoch > 0 ? rawEpoch : undefined;
      const reasonSuffix =
        typeof payload?.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim()
          : status || op || 'lost';
      const reason = `worktree_lease_${reasonSuffix}`;

      let matchedAny = false;
      for (const [actorId, rec] of [...runtime.dispatchedByActor.entries()]) {
        if (!rec.worktreeLease) continue;
        const matchesLeaseId = Boolean(leaseId && rec.worktreeLease.leaseId === leaseId);
        const matchesTurn = Boolean(payloadTurnId && rec.turnId === payloadTurnId);
        if (!matchesLeaseId && !matchesTurn) continue;
        if (payloadActorId && payloadActorId !== actorId) continue;
        if (payloadLeaseEpoch !== undefined && payloadLeaseEpoch < rec.worktreeLease.leaseEpoch) {
          continue;
        }
        if (payloadLeaseEpoch === undefined || payloadLeaseEpoch === rec.worktreeLease.leaseEpoch) {
          // Guard against delayed or pre-revival sync actions when the exact lease epoch is active/waiting in DB.
          const current = runtime.leases.queryWorktreeLeaseStatus(rec.worktreeLease.leaseId);
          if (
            current.state === 'found' &&
            current.leaseEpoch === rec.worktreeLease.leaseEpoch &&
            (current.status === 'active' ||
              (current.status === 'waiting_node' && (current.expiresAt <= 0 || runtime.now() < current.expiresAt)))
          ) {
            continue;
          }
        }
        if (runtime.leases.isAwaitingPostWakeNodeReconcile(actorId, rec)) {
          continue;
        }
        matchedAny = true;
        runtime.leases.cancelActorTurn(actorId, reason, { expectedTurnId: rec.turnId, skipBackoff: true, wake: true });
      }
      if (!matchedAny && payloadWorktreePath) {
        runtime.leases.unblockWorktreeWaiters(payloadWorktreePath);
      }
      return;
    }
    if (!runtime.tickInFlight && runtime.dispatchedByActor.size === 0) return;
    if (entity === 'actor') {
      const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
      const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
      const isIdleReset = op !== 'delete' && status === 'idle';
      if (op !== 'delete' && !isIdleReset && !CANCELLABLE_ACTOR_STATUS_SET.has(status)) return;
      const rawId =
        typeof action.entity_id === 'string' ? action.entity_id
          : typeof action.entityId === 'string' ? action.entityId
            : typeof payload?.id === 'string' ? payload.id
              : '';
      const actorId = rawId.trim();
      if (!actorId) return;
      const rec = runtime.dispatchedByActor.get(actorId);
      if (!rec) {
        if (!isIdleReset) runtime.dispatch.cancelPreparation(actorId);
        return;
      }
      if (isIdleReset) {
        const eventTurnId =
          typeof payload?.turnId === 'string' && payload.turnId.trim() ? payload.turnId.trim() : null;
        const recoverySource =
          typeof payload?.recoverySource === 'string' && payload.recoverySource.trim()
            ? payload.recoverySource.trim()
            : null;
        // Never let a delayed idle event for a different turnId cancel a newly dispatched turn.
        if (eventTurnId !== null && eventTurnId !== rec.turnId) return;

        const lookup = runtime.leases.queryTurnAttemptStatus(actorId, rec.turnId);
        if (lookup.state === 'error') {
          // Transient SQLite read error: fail-safe keep guard and retry on subsequent ticks.
          return;
        }
        if (lookup.state === 'found') {
          if (lookup.status === 'running') {
            rec.observedKernelActive = true;
            return;
          }
          // Normal completion in flight: wait for the node's WSS turn.complete frame.
          if (lookup.status === 'completed' || lookup.status === 'committed' || lookup.status === 'released') {
            return;
          }
          // Completed remote-cas checkpoint recovering across a Kernel restart or sleep/wake window:
          // let the node finish uploading and deliver its original turn.complete frame.
          if (
            runtime.leases.isAwaitingKernelRestartCompletion(actorId, rec, undefined, lookup) ||
            runtime.leases.isAwaitingPostWakeNodeReconcile(actorId, rec, undefined, lookup)
          ) {
            return;
          }
          // Confirmed DB terminal-aborted state (interrupted/failed/exhausted/superseded) for this exact turnId.
          const reason =
            typeof payload?.reason === 'string' && payload.reason.trim()
              ? payload.reason.trim()
              : lookup.failureReason
                ? lookup.failureReason
                : `turn_attempt_${lookup.status}`;
          runtime.leases.cancelActorTurn(actorId, reason, { skipBackoff: true, wake: true });
          return;
        }

        // Fail-safe when no DB attempt row exists (e.g. remote-cas or pre-claim window):
        // ONLY cancel when the recovery event explicitly identifies THIS exact dispatched turnId.
        if (eventTurnId !== null && eventTurnId === rec.turnId && recoverySource !== null) {
          if (runtime.leases.isAwaitingPostWakeNodeReconcile(actorId, rec)) return;
          const reason =
            typeof payload?.reason === 'string' && payload.reason.trim()
              ? payload.reason.trim()
              : `actor_idle:${recoverySource}`;
          runtime.leases.cancelActorTurn(actorId, reason, { skipBackoff: true, wake: true });
        }
        return;
      }
      const reason =
        typeof payload?.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim()
          : typeof payload?.holdReason === 'string' && payload.holdReason.trim()
            ? `actor_held:${payload.holdReason.trim()}`
            : `actor_${status || op}`;
      runtime.leases.cancelActorTurn(actorId, reason);
      return;
    }
    if (entity === 'inbox' && payload) {
      const urgency = typeof payload.read_urgency === 'string'
        ? payload.read_urgency
        : typeof payload.readUrgency === 'string'
          ? payload.readUrgency
          : '';
      if (urgency !== 'interrupt') return;
      const targetRaw = typeof payload.target_actor_id === 'string'
        ? payload.target_actor_id
        : typeof payload.targetActorId === 'string'
          ? payload.targetActorId
          : '';
      const actorId = targetRaw.trim();
      if (!actorId) return;
      const rec = runtime.dispatchedByActor.get(actorId);
      const rawSeq = payload.seq ?? action.entity_id ?? action.entityId;
      const seqNum = typeof rawSeq === 'number' ? rawSeq : typeof rawSeq === 'string' ? Number.parseInt(rawSeq, 10) : NaN;
      if (!rec) {
        runtime.dispatch.cancelPreparation(actorId, undefined, seqNum);
        return;
      }
      if (Number.isFinite(seqNum) && seqNum > 0) {
        if (rec.oldestInboxSeq === seqNum || rec.dispatchedInboxSeqs?.includes(seqNum)) return;
      }
      runtime.leases.cancelActorTurn(actorId, 'inbox_interrupt');
      return;
    }
    if (entity === 'engine_health' && payload && (payload.state === 'halted' || payload.state === 'halted_fatal')) {
      const engine = typeof payload.engine === 'string' ? payload.engine.trim() : '';
      const siblings = Array.isArray(payload.siblingActorIds)
        ? new Set(payload.siblingActorIds.filter((s): s is string => typeof s === 'string'))
        : null;
      const reason = engine ? `engine_halted:${engine}` : 'engine_halted';
      for (const [actorId, rec] of [...runtime.dispatchedByActor.entries()]) {
        const matchesSibling = siblings?.has(actorId) === true;
        const matchesEngine = Boolean(engine && isActorEngineHalted([rec.agentType], [engine]));
        if (matchesSibling || matchesEngine) {
          runtime.leases.cancelActorTurn(actorId, reason);
        }
      }
    }
  }

  function onKernelLiveEvent(event: unknown): void {
    if (runtime.stopping || !event || typeof event !== 'object') return;
    const ev = event as {
      kind?: unknown;
      actorId?: unknown;
      turnId?: unknown;
      text?: unknown;
      meta?: unknown;
    };
    if (ev.kind !== 'status') return;
    const meta = ev.meta && typeof ev.meta === 'object' ? (ev.meta as Record<string, unknown>) : null;
    if (meta?.interrupt === true && typeof ev.actorId === 'string' && ev.actorId.trim()) {
      const actorId = ev.actorId.trim();
      const rec = runtime.dispatchedByActor.get(actorId);
      const eventTurnId = typeof ev.turnId === 'string' && ev.turnId.trim() ? ev.turnId.trim() : undefined;
      const inboxSeq = typeof meta.inboxSeq === 'number' && Number.isFinite(meta.inboxSeq) ? meta.inboxSeq : undefined;
      if (!rec) runtime.dispatch.cancelPreparation(actorId, eventTurnId, inboxSeq);
      if (rec) {
        if (eventTurnId && rec.turnId !== eventTurnId) return;
        if (inboxSeq !== undefined && (rec.oldestInboxSeq === inboxSeq || rec.dispatchedInboxSeqs?.includes(inboxSeq))) {
          return;
        }
        const reason =
          typeof meta.reason === 'string' && meta.reason.trim()
            ? meta.reason.trim()
            : typeof ev.text === 'string' && ev.text.trim()
              ? ev.text.trim()
              : 'interrupted';
        runtime.leases.cancelActorTurn(actorId, reason);
      }
      return;
    }
    if (runtime.running) deps.wake();
  }

  return {
    pollSyncActions,
    handleCancelSyncAction,
    onKernelLiveEvent,
  };
}
