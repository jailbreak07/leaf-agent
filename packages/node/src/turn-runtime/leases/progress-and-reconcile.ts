import type { LiveEvent } from '../../../../kernel/src/index.ts';
import type { NodeHeartbeatFrame, TurnProgressFrame } from '../../protocol.ts';
import { isActiveLeaseState } from '../../lease-state.ts';
import type { RegisteredNodeState } from '../../wss-server.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';
import {
  clearLiveActorContextTelemetry,
  recordLiveActorContextTelemetry,
} from '../../../../store/src/index.ts';
import type { TurnRuntime } from '../runtime.ts';
import { normalizeRemotePersistedStepPath } from '../results.ts';
import { matchesTurnLease, type LeaseQueries } from './fencing-and-queries.ts';
import type { LeaseLifecycle } from './release-and-heartbeat.ts';

const MAX_REMOTE_PROGRESS_TAIL_ENTRIES = 20;
const MAX_REMOTE_PROGRESS_TAIL_BYTES = 4_096;

export function createLeaseProgressAndReconcile(
  runtime: TurnRuntime,
  queries: LeaseQueries,
  lifecycle: LeaseLifecycle,
) {
  function recordRemoteLiveContextTelemetry(
    actorId: string,
    turnId: string,
    contextTokens: number,
    contextWindowTokens: number | undefined,
    now: number,
  ): void {
    const reads = runtime.dispatchReads;
    if (!reads) return;
    const dbPath = reads.context.getDbFilePath();
    if (!dbPath) return;
    try {
      const compactBoundary = reads.context.getLatestCompactBoundaryId(actorId);
      recordLiveActorContextTelemetry({
        actorId,
        dbPath,
        contextTokens,
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
        compactBoundary,
        turnId,
        nowMs: now,
        env: runtime.env,
      });
    } catch {
      // Best-effort telemetry must never interfere with turn progress forwarding.
    }
  }

  function clearRemoteLiveContextTelemetry(actorId: string, turnId: string): void {
    const reads = runtime.dispatchReads;
    if (!reads) return;
    const dbPath = reads.context.getDbFilePath();
    if (!dbPath) return;
    try {
      clearLiveActorContextTelemetry({ actorId, dbPath, turnId, env: runtime.env });
    } catch {
      // Best-effort cleanup
    }
  }

  function emitRemoteLiveEvent(event: LiveEvent): void {
    if (runtime.onLiveEvent) {
      try {
        runtime.onLiveEvent(event);
      } catch (err) {
        runtime.log({
          event: 'gateway.node_turn_dispatcher.live_event_hook_error',
          ts: runtime.now(),
          actorId: event.actorId,
          turnId: event.turnId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (runtime.rpcFn) {
      const rpc = runtime.rpcFn;
      void Promise.resolve()
        .then(() => rpc({ op: 'live.publish', event }))
        .catch(() => { /* best-effort live event broadcast */ });
    }
  }

  function onNodeHeartbeat(node?: RegisteredNodeState, frame?: NodeHeartbeatFrame): void {
    if (node) {
      runtime.reconnect.adoptUntrackedNodeWorktreeLeases(node.nodeId, { node, wakeOnDone: true });
      const now = runtime.now();
      const reportedLeases = frame && Array.isArray(frame.activeLeases)
        ? new Map(frame.activeLeases.map((tok) => [tok.turnId, tok]))
        : null;
      // A dispatcher UDS connection can also be lost without a WS reconnect.
      // Reconcile each dispatched turn against the node's reported active lease set
      // and never let bare transport heartbeats mask a vanished or stalled zero-progress turn.
      for (const [actorId, rec] of [...runtime.dispatchedByActor.entries()]) {
        if (rec.nodeId !== node.nodeId) continue;
        const lease = runtime.nodeBridge.getTurnLease(rec.turnId);
        if (lease && !matchesTurnLease(rec, lease)) continue;
        const awaitingSpecial =
          queries.isAwaitingKernelRestartCompletion(actorId, rec, lease ?? undefined) ||
          queries.isAwaitingPostWakeNodeReconcile(actorId, rec, lease ?? undefined, undefined, now);
        if (reportedLeases && !awaitingSpecial) {
          const reported = reportedLeases.get(rec.turnId);
          const epochMismatch =
            reported !== undefined &&
            lease !== null &&
            reported.leaseEpoch !== lease.leaseEpoch;
          if (!reported || epochMismatch) {
            const pastClaimGrace = rec.ackedAt !== null || now - rec.dispatchedAt >= runtime.claimGraceMs;
            if (pastClaimGrace) {
              runtime.log({
                event: 'gateway.node_turn_dispatcher.turn_missing_from_node_heartbeat',
                ts: now, actorId, nodeId: node.nodeId, turnId: rec.turnId,
                epochMismatch,
              });
              lifecycle.cancelActorTurn(actorId, 'remote_turn_not_active_on_node', {
                expectedTurnId: rec.turnId, skipBackoff: true, wake: true,
              });
              continue;
            }
          }
          if (reported?.state === 'completing') {
            lifecycle.heartbeatRemoteTurn(actorId, rec, { progressObserved: true });
            continue;
          }
        }
        if (lease?.completing === true) {
          lifecycle.heartbeatRemoteTurn(actorId, rec, { progressObserved: true });
          continue;
        }
        const noProgressLimitMs = queries.resolveNoProgressTimeoutMs(rec);
        const quietAnchor = rec.lastProgressAt ?? rec.ackedAt ?? rec.dispatchedAt;
        if (!awaitingSpecial && noProgressLimitMs > 0 && now - quietAnchor >= noProgressLimitMs) {
          runtime.log({
            event: 'gateway.node_turn_dispatcher.turn_no_progress_timeout',
            ts: now, actorId, nodeId: node.nodeId, turnId: rec.turnId,
            quietMs: Math.max(0, now - quietAnchor), thresholdMs: noProgressLimitMs,
          });
          lifecycle.cancelActorTurn(actorId, 'remote_turn_no_progress_timeout', {
            expectedTurnId: rec.turnId, skipBackoff: true, wake: true,
          });
          continue;
        }
        lifecycle.heartbeatRemoteTurn(actorId, rec, { progressObserved: false });
      }
      for (const rt of node.runtimes) {
        const key = `${node.nodeId}\0${rt.agentType}`;
        const cd = runtime.nodeRuntimeNackCooldown.get(key);
        if (cd && node.lastSeenAt > cd.nackedAtNodeLastSeenAt && node.status !== 'draining' && rt.availableConcurrency > 0) runtime.nodeRuntimeNackCooldown.delete(key);
      }
    }
    runtime.polling.wake();
  }

  function onTurnAck(turnId: string, accepted: boolean, reason?: string): void {
    if (runtime.dispatch.deferReply(turnId, () => onTurnAck(turnId, accepted, reason))) return;
    const actorId = runtime.actorByTurnId.get(turnId);
    const rec = actorId ? runtime.dispatchedByActor.get(actorId) : undefined;
    if (!actorId || !rec || rec.turnId !== turnId) return;
    const lease = runtime.nodeBridge.getTurnLease(turnId);
    if (lease && !matchesTurnLease(rec, lease)) return;
    const now = runtime.now();
    if (accepted) { rec.ackedAt = now; return; }
    lifecycle.applyNodeNackCooldown(actorId, rec, reason ?? 'rejected', now);
  }

  function onTurnProgress(frame: TurnProgressFrame, nodeId?: string): void {
    const turnId = typeof frame?.turnId === 'string' ? frame.turnId.trim() : '';
    if (!turnId) return;
    if (runtime.dispatch.deferReply(turnId, () => onTurnProgress(frame, nodeId))) return;
    const actorId = runtime.actorByTurnId.get(turnId);
    const rec = actorId ? runtime.dispatchedByActor.get(actorId) : undefined;
    if (!actorId || !rec || rec.turnId !== turnId) return;
    const cleanNodeId = typeof nodeId === 'string' ? nodeId.trim() : '';
    if (!matchesTurnLease(rec, { turnId, nodeId: cleanNodeId || undefined, leaseEpoch: frame.leaseEpoch })) return;
    const now = runtime.now();
    if (rec.ackedAt === null) rec.ackedAt = now;
    rec.lastProgressAt = now;
    if (now - (rec.lastKernelHeartbeatAt ?? 0) >= 10_000) {
      rec.lastKernelHeartbeatAt = now;
      lifecycle.heartbeatRemoteTurn(actorId, rec, { progressObserved: true });
    }
    const liveContextTokens = frame.telemetry?.usage?.contextTokens;
    if (typeof liveContextTokens === 'number' && Number.isSafeInteger(liveContextTokens) && liveContextTokens > 0) {
      recordRemoteLiveContextTelemetry(
        actorId,
        rec.turnId,
        liveContextTokens,
        frame.telemetry?.contextWindowTokens,
        now,
      );
    }
    const cleanSummary =
      typeof frame.summary === 'string' && frame.summary.trim().length > 0
        ? redactSecrets(frame.summary.trim())
        : undefined;
    if (cleanSummary) {
      if (!rec.progressTail) {
        rec.progressTail = [];
        rec.progressTailBytes = 0;
      }
      const entryBytes = Buffer.byteLength(cleanSummary, 'utf8');
      rec.progressTail.push(cleanSummary);
      rec.progressTailBytes = (rec.progressTailBytes ?? 0) + entryBytes;
      while (
        rec.progressTail.length > MAX_REMOTE_PROGRESS_TAIL_ENTRIES ||
        ((rec.progressTailBytes ?? 0) > MAX_REMOTE_PROGRESS_TAIL_BYTES && rec.progressTail.length > 1)
      ) {
        const dropped = rec.progressTail.shift();
        if (dropped) rec.progressTailBytes = Math.max(0, (rec.progressTailBytes ?? 0) - Buffer.byteLength(dropped, 'utf8'));
      }
    }
    const ts = Number.isFinite(frame.ts) ? frame.ts : now;
    const meta: Record<string, unknown> = {
      nodeId: rec.nodeId,
      ...(rec.transportMode ? { transportMode: rec.transportMode } : {}),
      ...(rec.issueId ? { issueId: rec.issueId } : {}),
      progressStatus: frame.status,
      ...(frame.telemetry ? { telemetry: frame.telemetry } : {}),
    };
    const traceEvents = Array.isArray(frame.events) ? frame.events : [];
    if (traceEvents.length > 0) {
      for (const rawEv of traceEvents) {
        const evTs = typeof rawEv.ts === 'number' && Number.isFinite(rawEv.ts) ? rawEv.ts : ts;
        const evText =
          typeof rawEv.text === 'string' && rawEv.text.length > 0
            ? redactSecrets(normalizeRemotePersistedStepPath(rawEv.text))
            : undefined;
        const evDetail =
          typeof rawEv.detail === 'string' && rawEv.detail.trim().length > 0
            ? redactSecrets(normalizeRemotePersistedStepPath(rawEv.detail.trim()))
            : undefined;
        const evCwd =
          typeof rawEv.cwd === 'string' && rawEv.cwd.trim().length > 0
            ? normalizeRemotePersistedStepPath(rawEv.cwd.trim())
            : undefined;
        const evMeta: Record<string, unknown> = {
          ...meta,
          ...(rawEv.callId ? { callId: rawEv.callId } : {}),
          ...(evDetail ? { detail: evDetail } : {}),
          ...(evCwd ? { cwd: evCwd } : {}),
          ...(rawEv.isError === true ? { isError: true } : {}),
        };
        const liveText =
          rawEv.kind === 'tool_start'
            ? (evDetail ?? evText ?? rawEv.toolName)
            : evText;
        emitRemoteLiveEvent({
          actorId,
          turnId,
          kind: rawEv.kind,
          ts: evTs,
          ...(liveText !== undefined ? { text: liveText } : {}),
          ...(rawEv.toolName ? { toolName: rawEv.toolName } : {}),
          ...(rawEv.exitCode !== undefined ? { exitCode: rawEv.exitCode } : {}),
          meta: evMeta,
        });
      }
      return;
    }
    if (frame.status === 'streaming' && cleanSummary) {
      emitRemoteLiveEvent({
        actorId,
        turnId,
        kind: 'token',
        ts,
        text: cleanSummary,
        meta,
      });
    } else {
      emitRemoteLiveEvent({
        actorId,
        turnId,
        kind: 'status',
        ts,
        text: cleanSummary ?? 'running',
        meta,
      });
    }
  }

  function pruneDispatchedGuards(now: number): boolean {
    runtime.polling.maybeDetectSystemWake(now);
    let cancelledTerminal = false;
    for (const [actorId, entry] of [...runtime.dispatchedByActor.entries()]) {
      const lease = runtime.nodeBridge.getTurnLease(entry.turnId);
      if (lease === null || !matchesTurnLease(entry, lease)) {
        if (now - entry.dispatchedAt >= runtime.claimGraceMs) {
          runtime.dispatchedByActor.delete(actorId); runtime.resolvedCliIdByActor.delete(actorId); runtime.actorByTurnId.delete(entry.turnId);
          runtime.budget.releaseTurnBudgetReservation(entry.turnId);
          runtime.results.deletePersistedDispatchedTurn(entry.turnId);
          lifecycle.stopAndReleaseWorktreeLease(entry.turnId, entry.worktreeLease, 'claim_grace_pruned');
          void lifecycle.releaseKernelTurnLease(actorId, entry.turnId, 'interrupted', 'claim_grace_pruned');
        }
      } else if (!isActiveLeaseState(lease.state)) {
        runtime.settlement.settleGuardedTurn(
          actorId,
          entry,
          lease.outcome ?? (lease.state === 'cancelled' ? 'cancelled' : 'ok'),
          lease.cancelReason,
          now,
          false,
          {
            nodeId: lease.nodeId,
            leaseEpoch: lease.leaseEpoch,
            completedAt: lease.completedAt ?? now,
            ...(lease.outputSha256 !== undefined ? { outputSha256: lease.outputSha256 } : {}),
            ...(lease.error !== undefined ? { error: lease.error } : {}),
          },
        );
      } else {
        const lookup = queries.queryTurnAttemptStatus(actorId, entry.turnId);
        const awaitingWakeReconcile = queries.isAwaitingPostWakeNodeReconcile(
          actorId,
          entry,
          lease,
          lookup.state === 'found' ? lookup : undefined,
          now,
        );
        let awaitingKernelRestartCompletion = false;
        if (lookup.state === 'found') {
          if (lookup.status === 'running') {
            entry.observedKernelActive = true;
          } else if (awaitingWakeReconcile || queries.isAwaitingKernelRestartCompletion(actorId, entry, lease, lookup)) {
            awaitingKernelRestartCompletion = true;
          } else if (!queries.awaitingTurnReport(entry, lookup, now, lease)) {
            const reason = lookup.failureReason || `kernel_attempt_${lookup.status}`;
            if (lifecycle.cancelActorTurn(actorId, reason, { skipBackoff: true, wake: false }).cancelled) {
              cancelledTerminal = true;
            }
            continue;
          }
        }
        if (entry.worktreeLease && !awaitingWakeReconcile) {
          const lostWorktreeReason = queries.resolveLostWorktreeLeaseReason(entry.worktreeLease, now);
          if (lostWorktreeReason) {
            if (
              lifecycle.cancelActorTurn(actorId, lostWorktreeReason, {
                expectedTurnId: entry.turnId,
                skipBackoff: true,
                wake: false,
              }).cancelled
            ) {
              cancelledTerminal = true;
            }
            continue;
          }
        }
        if (
          lease.state === 'connected' &&
          entry.ackedAt === null &&
          runtime.ackTimeoutMs > 0 &&
          now - entry.dispatchedAt >= runtime.ackTimeoutMs
        ) {
          lifecycle.cancelActorTurn(actorId, 'turn_ack_timeout');
        } else {
          const effectiveMaxDurationMs = entry.maxDurationMs ?? runtime.maxTurnDurationMs;
          const timeoutAnchor =
            awaitingKernelRestartCompletion || awaitingWakeReconcile || lease.completing === true
              ? Math.max(entry.dispatchedAt, lease.createdAt, lease.updatedAt)
              : entry.dispatchedAt;
          const noProgressLimitMs = queries.resolveNoProgressTimeoutMs(entry);
          const quietAnchor = entry.lastProgressAt ?? entry.ackedAt ?? entry.dispatchedAt;
          if (effectiveMaxDurationMs > 0 && now - timeoutAnchor >= effectiveMaxDurationMs) {
            lifecycle.cancelActorTurn(actorId, 'turn_timeout');
          } else if (
            !awaitingKernelRestartCompletion &&
            !awaitingWakeReconcile &&
            lease.completing !== true &&
            noProgressLimitMs > 0 &&
            now - quietAnchor >= noProgressLimitMs
          ) {
            runtime.log({
              event: 'gateway.node_turn_dispatcher.turn_no_progress_timeout',
              ts: now, actorId, nodeId: entry.nodeId, turnId: entry.turnId,
              quietMs: Math.max(0, now - quietAnchor), thresholdMs: noProgressLimitMs,
            });
            lifecycle.cancelActorTurn(actorId, 'remote_turn_no_progress_timeout', {
              expectedTurnId: entry.turnId, skipBackoff: true, wake: false,
            });
          }
        }
      }
    }
    for (const [key, cd] of runtime.nodeRuntimeNackCooldown.entries()) {
      if (now >= cd.cooldownUntil) runtime.nodeRuntimeNackCooldown.delete(key);
    }
    const backoffExpireGraceMs = Math.max(runtime.maxBackoffMs * 4, 300_000);
    for (const [actorId, state] of runtime.actorBackoff.entries()) {
      if (runtime.dispatchedByActor.has(actorId) || runtime.drainingActors.has(actorId)) continue;
      if (now >= state.cooldownUntil + backoffExpireGraceMs) runtime.actorBackoff.delete(actorId);
    }
    return cancelledTerminal;
  }

  return {
    clearRemoteLiveContextTelemetry,
    emitRemoteLiveEvent,
    onNodeHeartbeat,
    onTurnAck,
    onTurnProgress,
    pruneDispatchedGuards,
  };
}
