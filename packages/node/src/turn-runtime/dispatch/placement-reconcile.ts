import {
  redactSecrets,
  type LeafRuntimePolicy,
  type ResolvedNodeDispatchPolicy,
} from '../../../../platform/src/index.ts';
import type { RegisteredNodeState } from '../../wss-server.ts';
import {
  buildRemainingConcurrencyMap,
  isRuntimeHealthy,
  isValidActorKind,
  queryActorTurnTimeoutOptionsFromDb,
  queryRunnableActorsFromDb,
  resolveActorRoutingPlan,
  resolveTargetNode,
  selectNodePlacement,
  type RunnableActorCandidate,
  type SchedulerStateSnapshot,
} from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';
import { setBoundedLru } from '../bounded.ts';
import {
  NODE_STARTUP_GRACE_MS,
  type LocalCandidate,
  type ReconcilableDispatchedItem,
} from './types.ts';

export async function fetchSchedulerState(runtime: TurnRuntime): Promise<SchedulerStateSnapshot> {
  if (runtime.customGetSchedulerState) {
    const state = await runtime.customGetSchedulerState();
    return {
      ...state,
      // Keep the inline sibling latch authoritative even when embedding
      // callers provide scheduler metrics directly instead of a Kernel RPC.
      draining: state.draining === true || runtime.env.LEAF_LOCAL_INLINE_DISPATCH_HOLD === '1',
    };
  }
  if (!runtime.rpcFn) return { draining: false, quarantinedActorIds: [] };
  const res = await runtime.rpcFn<{
    draining?: boolean; activeTurnActors?: string[];
    activeTurnDetails?: Array<{ actorId?: string; turnId?: string; isRoot?: boolean }>;
    providerCircuitOpen?: boolean;
    openProviderCircuits?: string[];
    haltedEngines?: string[]; quarantinedActors?: number; quarantinedActorIds?: string[];
  }>({ op: 'scheduler.metrics' });
  const activeTurnDetails = Array.isArray(res?.activeTurnDetails)
    ? res.activeTurnDetails
        .filter((d): d is { actorId: string; turnId: string; isRoot?: boolean } =>
          Boolean(d && typeof d.actorId === 'string' && d.actorId.trim() && typeof d.turnId === 'string' && d.turnId.trim()),
        )
        .map((d) => ({ actorId: d.actorId.trim(), turnId: d.turnId.trim(), isRoot: d.isRoot === true }))
    : undefined;
  return {
    // local-inline deliberately keeps update_drain out of the durable
    // scheduler gate so worker handoffs can settle. Its shared env object is
    // the authoritative sibling latch for the remote `/ws/node` dispatcher.
    // The same latch covers node_paused, which must freeze remote dispatch
    // even though inline execution treats that hold separately.
    draining: res?.draining === true || runtime.env.LEAF_LOCAL_INLINE_DISPATCH_HOLD === '1',
    ...(Array.isArray(res?.activeTurnActors) ? { activeTurnActors: res.activeTurnActors } : {}),
    ...(activeTurnDetails ? { activeTurnDetails } : {}),
    providerCircuitOpen: res?.providerCircuitOpen === true,
    ...(Array.isArray(res?.openProviderCircuits) ? { openProviderCircuits: res.openProviderCircuits } : {}),
    haltedEngines: Array.isArray(res?.haltedEngines) ? res.haltedEngines : [],
    quarantinedActors: typeof res?.quarantinedActors === 'number' ? res.quarantinedActors : undefined,
    quarantinedActorIds: Array.isArray(res?.quarantinedActorIds) ? res.quarantinedActorIds : [],
  };
}

export async function fetchRunnableActors(runtime: TurnRuntime, now: number): Promise<readonly RunnableActorCandidate[]> {
  if (runtime.customListRunnable) return await runtime.customListRunnable({ now, limit: runtime.batchLimit, soonWakeupMs: runtime.soonWakeupMs });
  if (runtime.dispatchReads) return queryRunnableActorsFromDb(
    runtime.dispatchReads, runtime.stmtCache, now, runtime.soonWakeupMs, runtime.batchLimit,
    (actorId, issueId) => runtime.sessions.remoteSessionForCandidate(actorId, issueId),
    runtime.runnableCursor,
  );
  return [];
}

export function workerDispatchEnabled(runtime: TurnRuntime): boolean {
  const policy = runtime.resolvePolicy();
  return policy.mode === 'active' || (policy.mode === 'canary' && policy.canaryActorKinds.includes('worker'));
}

export async function holdPlacement(
  runtime: TurnRuntime,
  actorId: string,
  placementInboxSeq: number | null,
  detail: string,
): Promise<void> {
  if (!runtime.rpcFn || runtime.stopping) return;
  const reason = redactSecrets(detail).slice(0, 500);
  try {
    await runtime.rpcFn({ op: 'actor.hold', actorId, holdReason: 'recovery_gate', reason, placementInboxSeq });
    runtime.placementGrace.delete(actorId);
    runtime.lastError = reason;
    runtime.log({ event: 'gateway.node_turn_dispatcher.placement_held', actorId, reason, ts: runtime.now() });
  } catch (error) {
    runtime.log({ event: 'gateway.node_turn_dispatcher.placement_hold_failed', actorId, reason,
      error: error instanceof Error ? error.message : String(error), ts: runtime.now() });
  }
}

export function holdIdleWorkersOnRevokedNode(runtime: TurnRuntime, nodeId: string): void {
  // A revoked pin blocks both queued workers and workers between turns.
  // Match the Kernel's placement guard without waiting for a dispatch tick.
  const reads = runtime.dispatchReads;
  if (!reads || !runtime.rpcFn || !workerDispatchEnabled(runtime)) return;
  const now = runtime.now();
  for (const actorId of reads.actors.listIdleWorkerIds()) {
    const opts = queryActorTurnTimeoutOptionsFromDb(reads, runtime.stmtCache, actorId, now, runtime.soonWakeupMs);
    if (opts.preferredNodeId === nodeId) {
      const head = reads.inbox.findReadyHead(actorId, now);
      runtime.leases.trackLeaseOp(holdPlacement(runtime, actorId, head ?? null, `credential_revoked: ${nodeId}`));
    }
  }
}

export function placementFailure(
  runtime: TurnRuntime,
  candidate: RunnableActorCandidate,
  routing: ReturnType<typeof resolveActorRoutingPlan>,
  eligible: readonly RegisteredNodeState[],
  nodes: readonly RegisteredNodeState[],
  now: number,
): string | undefined {
  const pin = candidate.strictNodePin || !candidate.preferRemoteCas ? candidate.preferredNodeId : undefined;
  const { actorId, oldestInboxSeq: seq } = candidate;
  if (!runtime.rpcFn || candidate.kind !== 'worker' || !seq || (!pin && !candidate.requiredCapabilities?.length)) return;
  if (pin && runtime.revokedNodes.has(pin)) return `credential_revoked: ${pin}`;

  // Probe the *same* model, sandbox and capability checks with free slots
  // and no NACK cooldown. A busy match always stays queued, even if another
  // runtime or node in the same pool produced an explicit rejection.
  let rejection: string | undefined;
  const capacity = new Map<string, number>();
  for (const node of nodes) {
    for (const rt of node.runtimes) capacity.set(`${node.nodeId}\0${rt.agentType}`, rt.maxConcurrency);
  }
  const possible = selectNodePlacement(candidate, routing, eligible, capacity, runtime.stickyNodeByActor,
    new Map(), now, reason => { rejection = reason; });
  if (possible) {
    runtime.placementGrace.delete(actorId);
    return;
  }
  if (rejection?.startsWith('ambiguous_node_label:')) {
    return rejection;
  }

  const resolvedAllPin = pin ? resolveTargetNode(nodes, pin) : null;
  if (resolvedAllPin?.kind === 'ambiguous') {
    return `ambiguous_node_label: ${pin} matches multiple nodes (${resolvedAllPin.nodeIds.join(', ')})`;
  }
  const targets = pin ? (resolvedAllPin?.kind === 'matched' ? [resolvedAllPin.node] : []) : nodes;
  let reconnecting = targets.some(n => !eligible.includes(n) || n.runtimes.some(rt => !isRuntimeHealthy(rt)));
  if (runtime.dispatchReads && (!pin || !targets.length)) {
    // The WSS cache starts empty and can evict disconnected nodes. Count
    // paired nodes even before hello and legacy nodes without credentials.
    const registered = runtime.dispatchReads.nodes.listRegisteredPresence(pin);
    if (pin) {
      const exact = registered.filter(row => row.node_id === pin);
      const byLabel = exact.length === 0 ? registered.filter(row => row.device_label?.trim() === pin) : [];
      const activeByLabel = byLabel.filter(row => !row.revoked);
      if (exact.length === 0 && activeByLabel.length > 1) {
        const ids = activeByLabel.map(row => row.node_id).sort((a, b) => a.localeCompare(b));
        return `ambiguous_node_label: ${pin} matches multiple nodes (${ids.join(', ')})`;
      }
      const matched = exact.length > 0 ? exact : byLabel;
      if (matched.length > 0 && matched.every(row => row.revoked)) return `credential_revoked: ${pin}`;
      reconnecting ||= matched.some(row => !row.revoked && !nodes.some(n => n.nodeId === row.node_id));
    } else {
      reconnecting ||= registered.some(row => !row.revoked && !nodes.some(n => n.nodeId === row.node_id));
    }
  }
  if (reconnecting || !targets.length) {
    // A new delegation may arrive before first hello. Once paired, allow
    // the full lease reconnect interval even if the first check was earlier.
    const previous = runtime.placementGrace.get(actorId);
    const since = previous?.seq === seq ? previous.since : now;
    const grace = reconnecting
      ? runtime.leaseView.graceDisconnectMs
      : NODE_STARTUP_GRACE_MS;
    setBoundedLru(runtime.placementGrace, actorId, { seq, since }, runtime.maxTrackedActors);
    if (now < Math.max(since + grace, runtime.wakeGraceUntil)) return;
    if (pin && !reconnecting) return `pinned_node_unknown: ${pin}`;
  }
  return rejection ?? `no_matching_node: ${candidate.requiredCapabilities?.join(', ')}`;
}

export async function screenRunnableCandidates(
  runtime: TurnRuntime,
  input: {
    readonly runnable: readonly RunnableActorCandidate[];
    readonly policy: ResolvedNodeDispatchPolicy;
    readonly policyDoc: LeafRuntimePolicy | null;
    readonly settings: Record<string, unknown> | null;
    readonly nodes: readonly RegisteredNodeState[];
    readonly eligibleNodes: readonly RegisteredNodeState[];
    readonly remaining: Map<string, number>;
    readonly now: number;
  },
): Promise<{
  readonly stopped: boolean;
  readonly localCandidates: LocalCandidate[];
  readonly reconcilableDispatched: ReconcilableDispatchedItem[];
  readonly preSkipped: number;
}> {
  const { runnable, policy, policyDoc, settings, nodes, eligibleNodes, remaining, now } = input;
  const canaryKinds = new Set<string>(policy.canaryActorKinds.map((k) => k.toLowerCase()));
  const seenActors = new Set<string>();
  for (const receipt of runtime.pendingDrains.values()) if (receipt.actorId) seenActors.add(receipt.actorId);
  const localCandidates: LocalCandidate[] = [];
  const reconcilableDispatched: ReconcilableDispatchedItem[] = [];
  let preSkipped = 0;

  for (const candidate of runnable) {
    if (runtime.stopping) return { stopped: true, localCandidates, reconcilableDispatched, preSkipped };
    const actorId = candidate.actorId?.trim();
    if (!actorId || seenActors.has(actorId)) continue;
    seenActors.add(actorId);
    const kind = (candidate.kind ?? '').trim().toLowerCase();
    if (policy.mode === 'canary' ? !canaryKinds.has(kind) : !isValidActorKind(kind)) { preSkipped += 1; continue; }
    if (runtime.drainingActors.has(actorId)) { preSkipped += 1; continue; }
    const dispatchedRec = runtime.dispatchedByActor.get(actorId);
    if (dispatchedRec) {
      if (
        dispatchedRec.transportMode !== 'remote-cas' &&
        dispatchedRec.ackedAt !== null &&
        now - dispatchedRec.ackedAt >= runtime.claimGraceMs &&
        (dispatchedRec.observedKernelActive === true || !runtime.dispatchReads)
      ) {
        const candidateSeq = candidate.inboxSeqs?.[0] ?? candidate.oldestInboxSeq ?? null;
        reconcilableDispatched.push({ candidate, actorId, candidateSeq });
      } else {
        preSkipped += 1;
      }
      continue;
    }

    const candidateSeq = candidate.inboxSeqs?.[0] ?? candidate.oldestInboxSeq ?? null;
    const busyUntil = runtime.busyUntil.get(actorId);
    if (busyUntil !== undefined) {
      if (now < busyUntil) { preSkipped += 1; continue; }
      runtime.busyUntil.delete(actorId);
    }
    const lastOkSeq = runtime.lastOkSeqByActor.get(actorId);
    if (lastOkSeq !== undefined) {
      runtime.lastOkSeqByActor.delete(actorId);
      if (candidateSeq !== null && candidateSeq === lastOkSeq) {
        runtime.polling.recordActorBackoff(actorId, now, candidateSeq, runtime.running);
        preSkipped += 1;
        continue;
      }
      runtime.actorBackoff.delete(actorId);
    }
    const backoff = runtime.actorBackoff.get(actorId);
    if (backoff) {
      if (candidateSeq !== null && backoff.lastOldestInboxSeq !== null && candidateSeq !== backoff.lastOldestInboxSeq) runtime.actorBackoff.delete(actorId);
      else if (now < backoff.cooldownUntil) { preSkipped += 1; continue; }
    }

    const effectiveCandidate = runtime.sessions.applyCandidateExecutionDefaults(
      runtime.sessions.hydrateRemoteCandidate(candidate, actorId, now),
      policyDoc,
      settings,
    );

    const routing = resolveActorRoutingPlan(effectiveCandidate, { policy: policyDoc, settings, env: runtime.env });
    let rejection: string | undefined;
    const placement = selectNodePlacement(effectiveCandidate, routing, eligibleNodes, remaining,
      runtime.stickyNodeByActor, runtime.nodeRuntimeNackCooldown, now, (reason) => { rejection = reason; });
    if (!placement) {
      if (rejection) runtime.lastError = rejection;
      const failure = placementFailure(runtime, effectiveCandidate, routing, eligibleNodes, nodes, now);
      if (failure && effectiveCandidate.oldestInboxSeq) {
        await holdPlacement(runtime, actorId, effectiveCandidate.oldestInboxSeq, failure);
      }
      preSkipped += 1;
      continue;
    }
    runtime.placementGrace.delete(actorId);
    localCandidates.push({ candidate: effectiveCandidate, actorId, candidateSeq: effectiveCandidate.inboxSeqs?.[0] ?? candidateSeq, routing });
  }

  return { stopped: false, localCandidates, reconcilableDispatched, preSkipped };
}

export async function reconcileDispatchedWithScheduler(
  runtime: TurnRuntime,
  input: {
    readonly schedulerState: SchedulerStateSnapshot;
    readonly activeTurnActors: ReadonlySet<string>;
    readonly reconcilableDispatched: readonly ReconcilableDispatchedItem[];
    readonly localCandidates: LocalCandidate[];
    readonly eligibleNodes: readonly RegisteredNodeState[];
    readonly policyDoc: LeafRuntimePolicy | null;
    readonly settings: Record<string, unknown> | null;
    readonly now: number;
    readonly recomputeWorkspaceRemaining: () => number;
    readonly recomputeCliInFlight: () => void;
  },
): Promise<{
  readonly stopped: boolean;
  readonly cancelledReconciled: boolean;
  readonly remaining?: Map<string, number>;
  readonly workspaceRemaining?: number;
  readonly addedPreSkipped: number;
}> {
  const {
    schedulerState,
    activeTurnActors,
    reconcilableDispatched,
    localCandidates,
    eligibleNodes,
    policyDoc,
    settings,
    now,
    recomputeWorkspaceRemaining,
    recomputeCliInFlight,
  } = input;

  const activeTurnIdByActor = new Map<string, string>();
  if (Array.isArray(schedulerState.activeTurnDetails)) {
    for (const detail of schedulerState.activeTurnDetails) {
      if (detail.actorId && detail.turnId) activeTurnIdByActor.set(detail.actorId, detail.turnId);
    }
  }

  // Reconcile dispatched turns against Kernel scheduler state:
  // 1. Observe active Kernel liveness for dispatched turns so slow-starting turns that have not
  //    claimed yet are never mistaken for zombies.
  // 2. If Kernel reports a different active turnId for an actor, the older dispatched turn is superseded.
  // 3. Only if a local-fs turn was previously observed active in Kernel, is now runnable (idle) and
  //    absent from Kernel's explicit activeTurnActors list, AND is not a normal completion within
  //    its settledAt grace window, cancel the zombie turn and unblock Attempt 2.
  let cancelledReconciled = false;
  let addedPreSkipped = 0;
  const hasExplicitActiveTurnActors = Array.isArray(schedulerState.activeTurnActors);
  const reconciledCandidates: ReconcilableDispatchedItem[] = [];

  for (const [actorId, rec] of [...runtime.dispatchedByActor.entries()]) {
    const kernelTurnId = activeTurnIdByActor.get(actorId);
    if (kernelTurnId) {
      if (kernelTurnId === rec.turnId) {
        rec.observedKernelActive = true;
      } else {
        // Only cancel as superseded when we have positive proof rec.turnId was actually superseded
        // (either rec was previously observed active in Kernel, or DB confirms rec.turnId is terminal).
        // Stale metrics still reporting a prior turnId must never cancel a newly dispatched turn.
        const lookup = rec.observedKernelActive === true
          ? null
          : runtime.leases.queryTurnAttemptStatus(actorId, rec.turnId);
        const confirmedSuperseded =
          rec.observedKernelActive === true ||
          (lookup !== null && lookup.state === 'found' && lookup.status !== 'running');
        if (
          confirmedSuperseded &&
          runtime.leases.cancelActorTurn(actorId, 'kernel_turn_superseded', { skipBackoff: true, wake: false }).cancelled
        ) {
          cancelledReconciled = true;
        }
      }
    } else if (hasExplicitActiveTurnActors && activeTurnActors.has(actorId)) {
      rec.observedKernelActive = true;
    }
  }

  for (const item of reconcilableDispatched) {
    const rec = runtime.dispatchedByActor.get(item.actorId);
    if (!rec) {
      reconciledCandidates.push(item);
      continue;
    }
    if (hasExplicitActiveTurnActors && !activeTurnActors.has(item.actorId) && rec.observedKernelActive === true) {
      const lookup = runtime.leases.queryTurnAttemptStatus(item.actorId, rec.turnId);
      if (lookup.state === 'error') {
        // Transient SQLite read error: fail-safe keep guard and retry on subsequent ticks.
        addedPreSkipped += 1;
        continue;
      }
      if (lookup.state === 'found') {
        if (lookup.status === 'running') {
          addedPreSkipped += 1;
          continue;
        }
        if (
          runtime.leases.awaitingTurnReport(rec, lookup, now) ||
          runtime.leases.isAwaitingKernelRestartCompletion(item.actorId, rec, undefined, lookup)
        ) {
          addedPreSkipped += 1;
          continue;
        }
      }
      if (runtime.leases.cancelActorTurn(item.actorId, 'kernel_turn_inactive', { skipBackoff: true, wake: false }).cancelled) {
        cancelledReconciled = true;
        reconciledCandidates.push(item);
      } else {
        addedPreSkipped += 1;
      }
    } else {
      addedPreSkipped += 1;
    }
  }

  if (!cancelledReconciled) {
    return { stopped: false, cancelledReconciled: false, addedPreSkipped };
  }

  if (runtime.inFlightLeaseOps.size > 0) {
    await Promise.allSettled([...runtime.inFlightLeaseOps]);
    if (runtime.stopping) return { stopped: true, cancelledReconciled: true, addedPreSkipped };
  }
  const remaining = buildRemainingConcurrencyMap(
    eligibleNodes,
    runtime.dispatchedByActor.values(),
    runtime.crossingHbAckMarginMs,
    runtime.crossingHbUnackedMarginMs,
  );
  const workspaceRemaining = recomputeWorkspaceRemaining();
  recomputeCliInFlight();
  for (const { candidate, actorId, candidateSeq } of reconciledCandidates) {
    if (runtime.dispatchedByActor.has(actorId) || runtime.drainingActors.has(actorId)) continue;
    const effectiveCandidate = runtime.sessions.applyCandidateExecutionDefaults(candidate, policyDoc, settings);
    const routing = resolveActorRoutingPlan(effectiveCandidate, { policy: policyDoc, settings, env: runtime.env });
    let rejection: string | undefined;
    const placement = selectNodePlacement(effectiveCandidate, routing, eligibleNodes, remaining,
      runtime.stickyNodeByActor, runtime.nodeRuntimeNackCooldown, now, (reason) => { rejection = reason; });
    if (!placement) {
      if (rejection) runtime.lastError = rejection;
      addedPreSkipped += 1;
      continue;
    }
    localCandidates.push({ candidate: effectiveCandidate, actorId, candidateSeq, routing });
  }
  return {
    stopped: false,
    cancelledReconciled: true,
    remaining,
    workspaceRemaining,
    addedPreSkipped,
  };
}
