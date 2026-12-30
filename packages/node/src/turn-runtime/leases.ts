import fs from 'node:fs';
import path from 'node:path';
import {
  findRecoverableKernelRestartRemoteAttemptInDb, type LiveEvent, type RecoverableKernelRestartRemoteAttempt,
  type WorktreeLeaseHeartbeatResponse,
} from '../../../kernel/src/index.ts';
import type { NodeHeartbeatFrame, TurnProgressFrame } from '../protocol.ts';
import { isActiveLeaseState, type TurnLeaseRecord } from '../lease-state.ts';
import { extractInputManifestBlobRefs, extractOutputBlobRefs, touchCasBlob } from '../remote-cas-workspace.ts';
import type { RegisteredNodeState } from '../wss-server.ts';
import { redactSecrets } from '../../../platform/src/index.ts';
import {
  clearLiveActorContextTelemetry, queryActorPostCompactMetricsLight, recordLiveActorContextTelemetry,
  resolveSqliteDbFilePath,
} from '../../../store/src/index.ts';
import {
  isValidSha256Hex, type DispatchedActorRecord, type DispatchedWorktreeLease, type NodeTurnResultRecord,
} from '../node-turn-routing.ts';
import type { TurnRuntime, PendingTurnRelease } from './runtime.ts';
import { setBoundedLru, addBoundedSetFifo } from './bounded.ts';
import { normalizeRemotePersistedStepPath } from './results.ts';

const MAX_CAS_REF_CACHE_ENTRIES = 512;

const MAX_REMOTE_PROGRESS_TAIL_ENTRIES = 20;
const MAX_REMOTE_PROGRESS_TAIL_BYTES = 4_096;

const RECOVERABLE_REMOTE_COMPLETION_SOURCES = new Set([
  'kernel_restart',
  'turn_lease_expired',
  'runner_disconnect',
  'runner_drain',
]);

const RECOVERABLE_REMOTE_COMPLETION_REASONS = new Set([
  'kernel_restart_mid_turn',
  'kernel_restart_orphan_sweep',
  'turn_lease_expired_mid_turn',
  'runner_disconnected_mid_turn',
  'runner_disconnected_during_drain',
  'node_disconnected',
  'turn_timeout',
  'turn_ack_timeout',
  'claim_grace_pruned',
  'adopted_lease_missing',
  'adopted_already_cancelled',
  'kernel_attempt_interrupted',
  'turn_attempt_interrupted',
  'kernel_turn_inactive',
  'kernel_turn_not_owned',
  'kernel_turn_turn_not_owned',
  'kernel_turn_lease_expired',
  'kernel_turn_attempt_already_settled',
  'kernel_reconcile:lease_expired',
  'kernel_reconcile:already_cancelled',
  'kernel_reconcile:unknown_turn',
  'actor_idle:kernel_restart',
  'actor_idle:turn_lease_expired',
  'actor_idle:runner_disconnect',
  'actor_idle:runner_drain',
]);

export function isRecoverableRemoteAttemptInterruption(recoverySource: unknown, failureReason: unknown): boolean {
  const src = typeof recoverySource === 'string' ? recoverySource.trim() : '';
  if (src !== '' && !RECOVERABLE_REMOTE_COMPLETION_SOURCES.has(src)) return false;
  const reason = typeof failureReason === 'string' ? failureReason.trim() : '';
  if (!reason) return false;
  return RECOVERABLE_REMOTE_COMPLETION_REASONS.has(reason) || reason.startsWith('worktree_lease_');
}

export const canonicalWorktreeKey = (raw: string): string => {
  const abs = path.resolve(raw);
  try { return fs.realpathSync.native(abs); } catch { return abs; }
};

interface TurnAttemptStatus {
  readonly state: 'found';
  readonly status: string;
  readonly failureReason: string | null;
  readonly recoverySource: string | null;
  readonly settledAt: number | null;
}

// Kernel groups plain releases, interruptions and superseded attempts
// under already_cancelled. Stops and recovery are terminal fences too.
function isPlainLocalRelease(
  dispatch: Pick<DispatchedActorRecord, 'transportMode' | 'worktreeLease'>,
  attempt: TurnAttemptStatus,
): boolean {
  return dispatch.transportMode !== 'remote-cas' && !dispatch.worktreeLease &&
    attempt.status === 'released' && !attempt.failureReason && !attempt.recoverySource;
}

function withinDisconnectGrace(lease: TurnLeaseRecord, now: number): boolean {
  return lease.state === 'grace_disconnected' && lease.graceExpiresAt !== null && now < lease.graceExpiresAt;
}

/** The transport epoch fences reused turn IDs, including local-fs turns
 * without a worktree lease. Never compare it to the Kernel attempt epoch. */
export function matchesTurnLease(
  owner: { turnId: string; nodeId: string; leaseEpoch?: number },
  report: { turnId: string; nodeId?: string; leaseEpoch?: number },
): boolean {
  return owner.turnId === report.turnId &&
    (report.nodeId === undefined || owner.nodeId === report.nodeId) &&
    (owner.leaseEpoch === undefined || report.leaseEpoch === undefined || owner.leaseEpoch === report.leaseEpoch);
}

export function createTurnLeases(runtime: TurnRuntime) {
  function getActiveActorTurn(
    actorId: string,
    includeInputs = false,
  ): { turnId: string; nodeId: string; issueId?: string; startedAt?: number; inboxSeqs?: number[] } | null {
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return null;
    const rec = runtime.dispatchedByActor.get(cleanActorId);
    if (!rec) return null;
    const seqs = includeInputs && rec.transportMode === 'remote-cas'
      ? rec.dispatchedInboxSeqs ?? (rec.oldestInboxSeq !== null ? [rec.oldestInboxSeq] : []) : [];
    return {
      turnId: rec.turnId,
      nodeId: rec.nodeId,
      ...(rec.issueId ? { issueId: rec.issueId } : {}),
      startedAt: rec.dispatchedAt,
      ...(seqs.length ? { inboxSeqs: [...seqs] } : {}),
    };
  }

  function getDispatchedTurnSummary(
    turnId: string,
  ): { actorId: string; nodeId: string; issueId?: string; startedAt: number } | null {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return null;
    const actorId = runtime.actorByTurnId.get(cleanTurnId);
    const rec = actorId ? runtime.dispatchedByActor.get(actorId) : undefined;
    if (actorId && rec && rec.turnId === cleanTurnId) {
      return {
        actorId,
        nodeId: rec.nodeId,
        ...(rec.issueId ? { issueId: rec.issueId } : {}),
        startedAt: rec.dispatchedAt,
      };
    }
    const persisted = runtime.results.getPersistedDispatchedTurn(cleanTurnId);
    if (persisted?.actorId && persisted.nodeId) {
      return {
        actorId: persisted.actorId,
        nodeId: persisted.nodeId,
        ...(persisted.issueId ? { issueId: persisted.issueId } : {}),
        startedAt: persisted.dispatchedAt,
      };
    }
    return null;
  }

  function getDispatchedTurnOwnership(turnId: string): { nodeId?: string; leaseEpoch?: number; releasedLocally?: boolean } | null {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return null;
    const actorId = runtime.actorByTurnId.get(cleanTurnId);
    const rec = actorId ? runtime.dispatchedByActor.get(actorId) : undefined;
    const active = rec?.turnId === cleanTurnId ? rec : undefined;
    const persisted = active
      ? undefined
      : (runtime.results.getPersistedDispatchedTurn(cleanTurnId) ?? runtime.reconnect.recoverCancelledRemoteTurnMeta(cleanTurnId) ?? undefined);
    const dispatch = active ?? persisted;
    const dispatchActorId = active ? actorId : persisted?.actorId;
    if (!dispatch || !dispatchActorId) return null;
    const lease = runtime.nodeBridge.getTurnLease(cleanTurnId);
    const leaseEpoch = active ? active.leaseEpoch ?? active.worktreeLease?.leaseEpoch ?? lease?.leaseEpoch : persisted?.leaseEpoch;
    const attempt = dispatch.transportMode !== 'remote-cas' && !active?.worktreeLease
      ? queryTurnAttemptStatus(dispatchActorId, cleanTurnId) : undefined;
    return {
      ...(dispatch.nodeId ? { nodeId: dispatch.nodeId } : {}),
      ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
      ...(attempt?.state === 'found' && isPlainLocalRelease(dispatch, attempt) &&
        (!lease || lease.state === 'connected' || withinDisconnectGrace(lease, runtime.now()))
        ? { releasedLocally: true } : {}),
    };
  }

  function cancelActorTurn(
    actorId: string,
    reason = 'cancelled',
    opts?: { skipBackoff?: boolean; wake?: boolean; expectedTurnId?: string },
  ): { cancelled: boolean; turnId?: string; nodeId?: string; reason?: string } {
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return { cancelled: false, reason: 'invalid_actor_id' };
    const rec = runtime.dispatchedByActor.get(cleanActorId);
    if (!rec) return runtime.dispatch.cancelPreparation(cleanActorId, opts?.expectedTurnId) ??
      { cancelled: false, reason: 'no_active_node_turn' };
    if (opts?.expectedTurnId && rec.turnId !== opts.expectedTurnId) {
      return { cancelled: false, reason: 'turn_changed' };
    }
    const lease = runtime.nodeBridge.getTurnLease(rec.turnId);
    if (lease && !matchesTurnLease(rec, lease)) {
      const reason = lease.nodeId !== rec.nodeId ? 'node_mismatch' : 'stale_epoch';
      return { cancelled: false, turnId: rec.turnId, nodeId: rec.nodeId, reason };
    }
    const cleanReason = reason.trim() || 'cancelled';
    if (opts?.skipBackoff === true) runtime.skipBackoffCancelTurns.add(rec.turnId);
    let bridgeResult: { cancelled?: boolean; reason?: string } | undefined;
    try {
      bridgeResult =
        typeof runtime.nodeBridge.cancelTurn === 'function'
          ? (runtime.nodeBridge.cancelTurn(rec.nodeId, rec.turnId, cleanReason, rec.leaseEpoch) as
              | { cancelled?: boolean; reason?: string }
              | undefined)
          : undefined;
    } finally {
      if (opts?.skipBackoff === true) runtime.skipBackoffCancelTurns.delete(rec.turnId);
    }
    if (bridgeResult?.cancelled === false &&
        (bridgeResult.reason === 'node_mismatch' || bridgeResult.reason === 'stale_epoch')) {
      return { cancelled: false, turnId: rec.turnId, nodeId: rec.nodeId, reason: bridgeResult.reason };
    }
    if (runtime.dispatchedByActor.get(cleanActorId)?.turnId === rec.turnId) {
      runtime.settlement.settleGuardedTurn(
        cleanActorId,
        rec,
        'cancelled',
        cleanReason,
        runtime.now(),
        opts?.wake === true,
        undefined,
        opts?.skipBackoff === true,
      );
    }
    runtime.log({
      event: 'gateway.node_turn_dispatcher.turn_cancelled',
      ts: runtime.now(),
      actorId: cleanActorId,
      nodeId: rec.nodeId,
      turnId: rec.turnId,
      reason: cleanReason,
    });
    return { cancelled: true, turnId: rec.turnId, nodeId: rec.nodeId };
  }

  function cancelNodeTurns(
    nodeId: string,
    reason = 'node_cancelled',
  ): Array<{ actorId?: string; turnId: string; cancelled: boolean }> {
    const cleanNodeId = nodeId.trim();
    if (!cleanNodeId) return [];
    const cleanReason = reason.trim() || 'node_cancelled';
    runtime.dispatch.invalidatePreparations(cleanNodeId);
    // This is the authenticated revoke route, including revocation of an
    // already disconnected node. Never trust a peer-supplied close reason.
    const revoked = cleanReason === 'credential_revoked';
    if (revoked) addBoundedSetFifo(runtime.revokedNodes, cleanNodeId, runtime.maxTrackedActors);
    const results: Array<{ actorId?: string; turnId: string; cancelled: boolean }> = [];
    const handledTurnIds = new Set<string>();
    for (const [actorId, rec] of [...runtime.dispatchedByActor.entries()]) {
      if (rec.nodeId !== cleanNodeId) continue;
      handledTurnIds.add(rec.turnId);
      const res = cancelActorTurn(actorId, cleanReason, { expectedTurnId: rec.turnId, skipBackoff: revoked });
      results.push({ actorId, turnId: rec.turnId, cancelled: res.cancelled });
    }
    if (typeof runtime.nodeBridge.cancelTurn === 'function') {
      for (const lease of runtime.leaseView.listActive(cleanNodeId)) {
        if (handledTurnIds.has(lease.turnId)) continue;
        handledTurnIds.add(lease.turnId);
        const res = runtime.nodeBridge.cancelTurn(cleanNodeId, lease.turnId, cleanReason, lease.leaseEpoch) as
          | { cancelled?: boolean }
          | undefined;
        results.push({ turnId: lease.turnId, cancelled: res?.cancelled !== false });
      }
    }
    if (revoked) {
      runtime.dispatch.holdIdleWorkersOnRevokedNode(cleanNodeId);
      runtime.polling.wake();
    }
    return results;
  }

  function resolveNoProgressTimeoutMs(rec: DispatchedActorRecord): number {
    // Local-fs turns have a direct process lifecycle and their own TurnWatchdog.
    // This lease heartbeat timeout is exclusively a remote WebSocket safeguard.
    if (rec.transportMode !== 'remote-cas') return 0;
    if (runtime.remoteNoProgressTimeoutMs <= 0) return 0;
    const base =
      rec.effort === 'persistent'
        ? Math.max(runtime.remoteNoProgressTimeoutMs, 40 * 60_000)
        : runtime.remoteNoProgressTimeoutMs;
    const effectiveMax = rec.maxDurationMs ?? runtime.maxTurnDurationMs;
    return effectiveMax > 0 ? Math.min(base, effectiveMax) : base;
  }

  function recordRemoteLiveContextTelemetry(
    actorId: string,
    turnId: string,
    contextTokens: number,
    contextWindowTokens: number | undefined,
    now: number,
  ): void {
    const db = runtime.store?.db;
    if (!db) return;
    const dbPath = resolveSqliteDbFilePath(db);
    if (!dbPath) return;
    try {
      const compactBoundary = queryActorPostCompactMetricsLight(db, actorId).latestCompactBoundaryId;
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
    const db = runtime.store?.db;
    if (!db) return;
    const dbPath = resolveSqliteDbFilePath(db);
    if (!dbPath) return;
    try {
      clearLiveActorContextTelemetry({ actorId, dbPath, turnId, env: runtime.env });
    } catch {
      // Best-effort cleanup
    }
  }

  function heartbeatRemoteTurn(
    actorId: string,
    rec: DispatchedActorRecord,
    opts?: { progressObserved?: boolean },
  ): void {
    if (rec.transportMode !== 'remote-cas' || !rec.kernelTurnLeaseEpoch || !runtime.rpcFn || runtime.stopping) return;
    if (isAwaitingKernelRestartCompletion(actorId, rec) || isAwaitingPostWakeNodeReconcile(actorId, rec)) return;
    const progressObserved = opts?.progressObserved !== false;
    trackLeaseOp(runtime.rpcFn<{ ok: boolean; reason?: string }>({
      op: 'turn.heartbeat', actorId, turnId: rec.turnId,
      leaseEpoch: rec.kernelTurnLeaseEpoch, remoteNodeId: rec.nodeId,
      progressObserved,
    }).then(res => {
      if (res?.ok !== false || runtime.stopping || runtime.dispatchedByActor.get(actorId) !== rec) return;
      if (isAwaitingKernelRestartCompletion(actorId, rec) || isAwaitingPostWakeNodeReconcile(actorId, rec)) return;
      runtime.log({ event: 'gateway.node_turn_dispatcher.turn_heartbeat_rejected',
        ts: runtime.now(), actorId, turnId: rec.turnId, reason: res.reason });
      cancelActorTurn(actorId, 'kernel_turn_' + (res.reason ?? 'not_owned'), {
        expectedTurnId: rec.turnId, skipBackoff: true, wake: true,
      });
    }, err => runtime.log({
      event: 'gateway.node_turn_dispatcher.turn_heartbeat_error',
      ts: runtime.now(), actorId, turnId: rec.turnId, error: String(err),
    })));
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
          isAwaitingKernelRestartCompletion(actorId, rec, lease ?? undefined) ||
          isAwaitingPostWakeNodeReconcile(actorId, rec, lease ?? undefined, undefined, now);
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
              cancelActorTurn(actorId, 'remote_turn_not_active_on_node', {
                expectedTurnId: rec.turnId, skipBackoff: true, wake: true,
              });
              continue;
            }
          }
          if (reported?.state === 'completing') {
            heartbeatRemoteTurn(actorId, rec, { progressObserved: true });
            continue;
          }
        }
        if (lease?.completing === true) {
          heartbeatRemoteTurn(actorId, rec, { progressObserved: true });
          continue;
        }
        const noProgressLimitMs = resolveNoProgressTimeoutMs(rec);
        const quietAnchor = rec.lastProgressAt ?? rec.ackedAt ?? rec.dispatchedAt;
        if (!awaitingSpecial && noProgressLimitMs > 0 && now - quietAnchor >= noProgressLimitMs) {
          runtime.log({
            event: 'gateway.node_turn_dispatcher.turn_no_progress_timeout',
            ts: now, actorId, nodeId: node.nodeId, turnId: rec.turnId,
            quietMs: Math.max(0, now - quietAnchor), thresholdMs: noProgressLimitMs,
          });
          cancelActorTurn(actorId, 'remote_turn_no_progress_timeout', {
            expectedTurnId: rec.turnId, skipBackoff: true, wake: true,
          });
          continue;
        }
        heartbeatRemoteTurn(actorId, rec, { progressObserved: false });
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
    applyNodeNackCooldown(actorId, rec, reason ?? 'rejected', now);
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
      heartbeatRemoteTurn(actorId, rec, { progressObserved: true });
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

  function releaseKernelTurnLease(
    actorId: string,
    turnId: string,
    outcome: 'released' | 'failed' | 'interrupted',
    failureReason?: string,
  ): Promise<void> {
    const lease = runtime.kernelTurnLeases.get(turnId);
    if (!lease || !runtime.rpcFn) return Promise.resolve();
    // Retiring leases must not authorize writeback. Keep their exact epochs
    // separately, since recovery can grant a new epoch for the same turnId.
    runtime.kernelTurnLeases.delete(turnId);
    const key = `${turnId}:${lease.leaseEpoch}`;
    const existing = runtime.pendingTurnReleases.get(key);
    if (existing) return existing.inFlight ?? Promise.resolve();
    const cleanReason =
      typeof failureReason === 'string' && failureReason.trim().length > 0
        ? redactSecrets(failureReason.trim()).slice(0, 500)
        : undefined;
    const pending: PendingTurnRelease = {
      request: {
        op: 'turn.release', actorId: lease.actorId || actorId, turnId, leaseEpoch: lease.leaseEpoch, outcome,
        ...(cleanReason ? { failureReason: cleanReason } : {}),
      },
      inFlight: null, failures: 0, retryAt: 0,
    };
    runtime.pendingTurnReleases.set(key, pending);
    return sendTurnRelease(key, pending);
  }

  function sendTurnRelease(key: string, pending: PendingTurnRelease): Promise<void> {
    const rpc = runtime.rpcFn!;
    const task = Promise.resolve()
      .then(() => rpc(pending.request))
      .then(
        () => {
          // A definitive not_active/not_owned also settles a lost reply.
          runtime.pendingTurnReleases.delete(key);
          if (pending.request.failureReason === 'credential_revoked') runtime.polling.wake();
        },
        (err) => {
          pending.inFlight = null;
          pending.failures++;
          const delay = runtime.baseBackoffMs * 2 ** Math.min(pending.failures - 1, 10);
          pending.retryAt = runtime.now() + Math.min(runtime.maxBackoffMs, delay);
          runtime.polling.syncPollingTimers();
          const { actorId, turnId, leaseEpoch, outcome } = pending.request;
          runtime.log({
            event: 'gateway.node_turn_dispatcher.turn_release_error',
            ts: runtime.now(), actorId, turnId, leaseEpoch, outcome,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      );
    pending.inFlight = task;
    trackLeaseOp(task);
    return task;
  }

  function onTurnReleased(turnId: string): void {
    const actorId = runtime.actorByTurnId.get(turnId);
    if (!actorId) {
      runtime.budget.releaseTurnBudgetReservation(turnId);
      return;
    }
    runtime.actorByTurnId.delete(turnId);
    const rec = runtime.dispatchedByActor.get(actorId);
    if (rec?.turnId === turnId) {
      runtime.dispatchedByActor.delete(actorId);
      runtime.resolvedCliIdByActor.delete(actorId);
      runtime.budget.releaseTurnBudgetReservation(turnId);
      stopAndReleaseWorktreeLease(turnId, rec.worktreeLease, 'turn_released');
      void releaseKernelTurnLease(actorId, turnId, 'released', 'turn_released');
    }
  }

  function trackLeaseOp(task: Promise<void>): void {
    runtime.inFlightLeaseOps.add(task);
    void task.finally(() => { runtime.inFlightLeaseOps.delete(task); });
  }

  function stopWorktreeLeaseHeartbeat(turnId: string): void {
    const timer = runtime.leaseHeartbeatTimers.get(turnId);
    if (timer) { clearInterval(timer); runtime.leaseHeartbeatTimers.delete(turnId); }
    runtime.leaseHeartbeatInFlight.delete(turnId);
  }

  function unblockWorktreeWaiters(worktreePath: string): void {
    const wtKey = canonicalWorktreeKey(worktreePath);
    const waiters = runtime.blockedActorsByWorktree.get(wtKey);
    if (!waiters || waiters.size === 0) return;
    runtime.blockedActorsByWorktree.delete(wtKey);
    for (const waiterActorId of waiters) {
      runtime.actorBackoff.delete(waiterActorId);
    }
    if (runtime.running && !runtime.stopping) runtime.polling.wake();
  }

  function stopAndReleaseWorktreeLease(
    turnId: string,
    lease: DispatchedWorktreeLease | undefined,
    reason: string,
  ): void {
    stopWorktreeLeaseHeartbeat(turnId);
    if (!lease || !runtime.rpcFn) return;
    const rpc = runtime.rpcFn;
    const wtKey = canonicalWorktreeKey(lease.worktreePath);
    let pendingSet = runtime.pendingWorktreeReleases.get(wtKey);
    if (!pendingSet) {
      pendingSet = new Set();
      runtime.pendingWorktreeReleases.set(wtKey, pendingSet);
    }
    const task: Promise<void> = Promise.resolve()
      .then(() =>
        rpc({
          op: 'worktree_lease.release',
          leaseId: lease.leaseId,
          leaseEpoch: lease.leaseEpoch,
        }),
      )
      .then(
        () => undefined,
        (err) => {
          runtime.log({
            event: 'gateway.node_turn_dispatcher.worktree_lease_release_error',
            ts: runtime.now(), turnId, leaseId: lease.leaseId, leaseEpoch: lease.leaseEpoch, reason,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      )
      .finally(() => {
        const current = runtime.pendingWorktreeReleases.get(wtKey);
        if (current) {
          current.delete(task);
          if (current.size === 0) runtime.pendingWorktreeReleases.delete(wtKey);
        }
        unblockWorktreeWaiters(lease.worktreePath);
      });
    pendingSet.add(task);
    trackLeaseOp(task);
  }

  function startWorktreeLeaseHeartbeat(
    actorId: string,
    turnId: string,
    nodeId: string,
    lease: DispatchedWorktreeLease,
  ): void {
    if (!runtime.rpcFn) return;
    stopWorktreeLeaseHeartbeat(turnId);
    const rpc = runtime.rpcFn;
    const timer = setInterval(() => {
      if (runtime.stopping || runtime.dispatchedByActor.get(actorId)?.turnId !== turnId) {
        stopWorktreeLeaseHeartbeat(turnId);
        return;
      }
      // Keep active Remote-CAS blobs fresh even if the node is temporarily disconnected.
      maybeRefreshActiveRemoteCasBlobs(runtime.now());
      if (runtime.leaseHeartbeatInFlight.has(turnId)) return;
      // Preserve Kernel `waiting_node` while disconnected; resume once node reconnects and reconciles.
      const wssLease = runtime.nodeBridge.getTurnLease(turnId);
      if (wssLease && wssLease.state !== 'connected') return;
      if (!runtime.nodeBridge.connectedNodeIds().includes(nodeId)) return;

      runtime.leaseHeartbeatInFlight.add(turnId);
      const task = (async () => {
        try {
          const hbRes = await rpc<WorktreeLeaseHeartbeatResponse>({
            op: 'worktree_lease.heartbeat',
            leaseId: lease.leaseId,
            leaseEpoch: lease.leaseEpoch,
            ttlMs: lease.ttlMs,
          });
          if (hbRes && hbRes.ok === false) {
            const activeRec = runtime.dispatchedByActor.get(actorId);
            if (activeRec?.turnId !== turnId || activeRec.nodeId !== nodeId ||
                activeRec.worktreeLease?.leaseId !== lease.leaseId ||
                activeRec.worktreeLease.leaseEpoch !== lease.leaseEpoch ||
                isAwaitingPostWakeNodeReconcile(actorId, activeRec)) {
              return;
            }
            stopWorktreeLeaseHeartbeat(turnId);
            runtime.log({
              event: 'gateway.node_turn_dispatcher.worktree_lease_lost',
              ts: runtime.now(), actorId, nodeId, turnId,
              leaseId: lease.leaseId, leaseEpoch: lease.leaseEpoch, reason: hbRes.reason,
            });
            if (runtime.dispatchedByActor.get(actorId)?.turnId === turnId) {
              cancelActorTurn(actorId, `worktree_lease_${hbRes.reason}`, {
                expectedTurnId: turnId,
                skipBackoff: true,
                wake: true,
              });
            }
          }
        } catch (err) {
          runtime.log({
            event: 'gateway.node_turn_dispatcher.worktree_lease_heartbeat_error',
            ts: runtime.now(), actorId, nodeId, turnId, leaseId: lease.leaseId,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          runtime.leaseHeartbeatInFlight.delete(turnId);
        }
      })();
      trackLeaseOp(task);
    }, runtime.worktreeLeaseHeartbeatMs);
    timer.unref?.();
    runtime.leaseHeartbeatTimers.set(turnId, timer);
  }

  function touchInputManifestBlobs(
    manifestSha: string | undefined,
    nowMs: number,
    seen: Set<string>,
  ): number {
    const cas = runtime.workspaceStore?.cas;
    if (!cas || !isValidSha256Hex(manifestSha)) return 0;
    let touched = 0;
    if (!seen.has(manifestSha)) {
      seen.add(manifestSha);
      if (touchCasBlob(cas, manifestSha, nowMs)) touched += 1;
    }
    let refs = runtime.casManifestRefsCache.get(manifestSha);
    if (!refs) {
      refs = extractInputManifestBlobRefs(cas, manifestSha);
      setBoundedLru(runtime.casManifestRefsCache, manifestSha, refs, MAX_CAS_REF_CACHE_ENTRIES);
    }
    for (const refSha of refs) {
      if (seen.has(refSha)) continue;
      seen.add(refSha);
      if (touchCasBlob(cas, refSha, nowMs)) touched += 1;
    }
    return touched;
  }

  function touchTurnCasBlobs(
    rec: Pick<DispatchedActorRecord, 'inputManifestSha256' | 'blobRefs' | 'workspaceBinding' | 'deliverablesBinding'>,
    nowMs: number,
    seen = new Set<string>(),
  ): number {
    const cas = runtime.workspaceStore?.cas;
    if (!cas) return 0;
    const manifests = new Set<string>();
    if (isValidSha256Hex(rec.inputManifestSha256)) manifests.add(rec.inputManifestSha256);
    if (isValidSha256Hex(rec.workspaceBinding?.manifest)) manifests.add(rec.workspaceBinding.manifest);
    if (isValidSha256Hex(rec.deliverablesBinding?.manifest)) manifests.add(rec.deliverablesBinding.manifest);
    let touched = 0;
    for (const manifestSha of manifests) {
      touched += touchInputManifestBlobs(manifestSha, nowMs, seen);
    }
    for (const sha of rec.blobRefs ?? []) {
      if (!isValidSha256Hex(sha) || seen.has(sha)) continue;
      seen.add(sha);
      if (touchCasBlob(cas, sha, nowMs)) touched += 1;
    }
    return touched;
  }

  function touchOutputReceiptBlobs(
    receipt: Pick<NodeTurnResultRecord, 'workspaceBinding' | 'deliverablesBinding' | 'outputSha256'>,
    nowMs: number,
    seen?: Set<string>,
  ): number {
    const cas = runtime.workspaceStore?.cas;
    if (!cas) return 0;
    let touched = 0;
    for (const manifestSha of [receipt.workspaceBinding?.manifest, receipt.deliverablesBinding?.manifest]) {
      if (!isValidSha256Hex(manifestSha) || seen?.has(manifestSha)) continue;
      seen?.add(manifestSha);
      if (touchCasBlob(cas, manifestSha, nowMs)) touched += 1;
    }
    const outputSha = receipt.outputSha256;
    if (isValidSha256Hex(outputSha)) {
      if (!seen || !seen.has(outputSha)) {
        seen?.add(outputSha);
        if (touchCasBlob(cas, outputSha, nowMs)) touched += 1;
      }
      let outRefs = runtime.casOutputRefsCache.get(outputSha);
      if (!outRefs) {
        outRefs = extractOutputBlobRefs(cas, outputSha);
        setBoundedLru(runtime.casOutputRefsCache, outputSha, outRefs, MAX_CAS_REF_CACHE_ENTRIES);
      }
      for (const refSha of outRefs) {
        if (seen?.has(refSha)) continue;
        seen?.add(refSha);
        if (touchCasBlob(cas, refSha, nowMs)) touched += 1;
      }
    }
    return touched;
  }

  /**
   * Refreshes `mtime` on all CAS blobs pinned by currently active Remote-CAS turns
   * and pending-drain receipts so Kernel's 30m unreferenced-blob GC never reclaims them.
   */
  function touchActiveRemoteCasBlobs(nowMs = runtime.now()): number {
    if (!runtime.workspaceStore?.cas) return 0;
    const seen = new Set<string>();
    let touched = 0;
    for (const rec of runtime.dispatchedByActor.values()) {
      touched += touchTurnCasBlobs(rec, nowMs, seen);
    }
    for (const receipt of runtime.pendingDrains.values()) {
      touched += touchOutputReceiptBlobs(receipt, nowMs, seen);
    }
    runtime.lastCasKeepaliveAt = nowMs;
    return touched;
  }

  function maybeRefreshActiveRemoteCasBlobs(nowMs: number): void {
    if (!runtime.workspaceStore?.cas) return;
    if (runtime.dispatchedByActor.size === 0 && runtime.pendingDrains.size === 0) return;
    if (nowMs - runtime.lastCasKeepaliveAt < runtime.casKeepaliveMs) return;
    touchActiveRemoteCasBlobs(nowMs);
  }

  function applyNodeNackCooldown(actorId: string, rec: DispatchedActorRecord, _reason: string, now: number): void {
    if (runtime.dispatchedByActor.get(actorId)?.turnId === rec.turnId) {
      runtime.dispatchedByActor.delete(actorId);
      runtime.resolvedCliIdByActor.delete(actorId);
    }
    runtime.actorByTurnId.delete(rec.turnId);
    runtime.budget.releaseTurnBudgetReservation(rec.turnId);
    runtime.results.deletePersistedDispatchedTurn(rec.turnId);
    stopAndReleaseWorktreeLease(rec.turnId, rec.worktreeLease, 'node_nack');
    void releaseKernelTurnLease(actorId, rec.turnId, 'released', `node_nack:${_reason}`);
    const currentNode = runtime.nodeBridge.getNode?.(rec.nodeId) ?? runtime.nodeBridge.listNodes().find((n) => n.nodeId === rec.nodeId);
    const nackedAtNodeLastSeenAt = Math.max(rec.nodeLastSeenAt, currentNode?.lastSeenAt ?? 0, now);
    runtime.nodeRuntimeNackCooldown.set(`${rec.nodeId}\0${rec.agentType}`, { cooldownUntil: now + runtime.nackCooldownMs, nackedAtNodeLastSeenAt });
    if (runtime.nodeBridge.connectedNodeIds().some((id) => id !== rec.nodeId)) runtime.polling.wake();
    else runtime.polling.scheduleDelayedWake(runtime.nackCooldownMs);
  }

  function queryWorktreeLeaseStatus(
    leaseId: string,
  ):
    | {
        readonly state: 'found';
        readonly status: string;
        readonly leaseEpoch: number;
        readonly expiresAt: number;
      }
    | { readonly state: 'missing' }
    | { readonly state: 'unavailable' }
    | { readonly state: 'error' } {
    if (!runtime.dispatchReads) return { state: 'unavailable' };
    try {
      const row = runtime.dispatchReads.worktreeLeases.getStatus(leaseId);
      if (!row || typeof row.status !== 'string' || !row.status.trim()) return { state: 'missing' };
      const leaseEpoch = Number(row.lease_epoch);
      const expiresAt = Number(row.expires_at);
      return {
        state: 'found',
        status: row.status.trim().toLowerCase(),
        leaseEpoch: Number.isFinite(leaseEpoch) ? leaseEpoch : 0,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
      };
    } catch {
      return { state: 'error' };
    }
  }

  function resolveLostWorktreeLeaseReason(
    worktreeLease: DispatchedWorktreeLease,
    now: number,
  ): string | null {
    const lookup = queryWorktreeLeaseStatus(worktreeLease.leaseId);
    if (lookup.state !== 'found') return null;
    if (lookup.status === 'expired') return 'worktree_lease_expired';
    if (lookup.status === 'released') return 'worktree_lease_released';
    if (lookup.leaseEpoch > worktreeLease.leaseEpoch) return 'worktree_lease_stale_epoch';
    // Once a disconnected `waiting_node` worktree lease passes its Kernel expires_at,
    // any concurrent acquire can inline-expire and reuse the worktree immediately.
    if (lookup.status === 'waiting_node' && lookup.expiresAt > 0 && now >= lookup.expiresAt) {
      return 'worktree_lease_expired';
    }
    return null;
  }

  function queryTurnAttemptStatus(
    actorId: string,
    turnId: string,
  ):
    | TurnAttemptStatus
    | { readonly state: 'missing' }
    | { readonly state: 'unavailable' }
    | { readonly state: 'error' } {
    if (!runtime.dispatchReads) return { state: 'unavailable' };
    try {
      const row = runtime.dispatchReads.turnAttempts.getStatus(actorId, turnId);
      if (!row || typeof row.status !== 'string' || !row.status.trim()) return { state: 'missing' };
      return {
        state: 'found',
        status: row.status.trim().toLowerCase(),
        failureReason: typeof row.failure_reason === 'string' && row.failure_reason.trim() ? row.failure_reason.trim() : null,
        recoverySource: typeof row.recovery_source === 'string' && row.recovery_source.trim() ? row.recovery_source.trim() : null,
        settledAt: typeof row.settled_at === 'number' && Number.isFinite(row.settled_at) ? row.settled_at : null,
      };
    } catch {
      return { state: 'error' };
    }
  }

  function queryTurnAttemptId(
    actorId: string,
    onlyRunning: boolean,
  ):
    | { readonly state: 'found'; readonly turnId: string; readonly leaseEpoch: number }
    | { readonly state: 'missing' }
    | { readonly state: 'unavailable' }
    | { readonly state: 'error' } {
    if (!runtime.dispatchReads) return { state: 'unavailable' };
    try {
      const row = runtime.dispatchReads.turnAttempts.getLatest(actorId, onlyRunning ? 'running' : 'all');
      if (!row || typeof row.turn_id !== 'string' || !row.turn_id.trim()) return { state: 'missing' };
      const leaseEpoch = Number(row.lease_epoch);
      return {
        state: 'found',
        turnId: row.turn_id.trim(),
        leaseEpoch: Number.isFinite(leaseEpoch) && leaseEpoch > 0 ? Math.trunc(leaseEpoch) : 0,
      };
    } catch {
      return { state: 'error' };
    }
  }

  function queryActiveTurnAttemptId(actorId: string) {
    return queryTurnAttemptId(actorId, true);
  }

  function queryLatestTurnAttemptId(actorId: string) {
    return queryTurnAttemptId(actorId, false);
  }

  function queryRunningTurnAttemptByTurnId(
    turnId: string,
  ): { readonly actorId: string; readonly leaseEpoch: number; readonly startedAt: number } | null {
    if (!runtime.dispatchReads) return null;
    try {
      const row = runtime.dispatchReads.turnAttempts.getRunningByTurn(turnId);
      if (!row || typeof row.actor_id !== 'string' || !row.actor_id.trim()) return null;
      const leaseEpoch = Number(row.lease_epoch);
      if (!Number.isInteger(leaseEpoch) || leaseEpoch <= 0) return null;
      const startedAt = Number(row.started_at);
      return {
        actorId: row.actor_id.trim(),
        leaseEpoch,
        startedAt: Number.isFinite(startedAt) && startedAt > 0 ? Math.floor(startedAt) : runtime.now(),
      };
    } catch {
      return null;
    }
  }

  function queryRecoverableKernelRestartAttemptByTurnId(
    turnId: string,
    nodeId: string,
    actorId?: string,
  ): RecoverableKernelRestartRemoteAttempt | null {
    if (!runtime.store?.db) return null;
    try {
      return findRecoverableKernelRestartRemoteAttemptInDb(
        runtime.store.db,
        { turnId, remoteNodeId: nodeId, ...(actorId ? { actorId } : {}) },
        runtime.now(),
      );
    } catch {
      return null;
    }
  }

  function isAwaitingKernelRestartCompletion(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'turnId' | 'nodeId' | 'transportMode'>,
    lease = runtime.nodeBridge.getTurnLease(rec.turnId),
    lookup?: TurnAttemptStatus,
  ): boolean {
    if (rec.transportMode !== 'remote-cas') return false;
    if (!lease || !isActiveLeaseState(lease.state) || lease.completing !== true || lease.nodeId !== rec.nodeId) {
      return false;
    }
    if (lookup && lookup.status !== 'interrupted') {
      return false;
    }
    return queryRecoverableKernelRestartAttemptByTurnId(rec.turnId, rec.nodeId, actorId) !== null;
  }

  function isAwaitingPostWakeNodeReconcile(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'turnId' | 'nodeId' | 'transportMode'>,
    lease = runtime.nodeBridge.getTurnLease(rec.turnId),
    lookup?: TurnAttemptStatus,
    now = runtime.now(),
  ): boolean {
    if (rec.transportMode !== 'remote-cas') return false;
    if (runtime.wakeEpoch <= 0 || now >= runtime.wakeGraceUntil) return false;
    if ((runtime.reconciledNodeWakeEpoch.get(rec.nodeId) ?? 0) >= runtime.wakeEpoch) return false;
    if (!lease || !isActiveLeaseState(lease.state) || lease.nodeId !== rec.nodeId) return false;
    if (lookup) {
      if (lookup.status === 'running' || lookup.status === 'completed' || lookup.status === 'committed') return true;
      if (lookup.status !== 'interrupted') return false;
      if (!isRecoverableRemoteAttemptInterruption(lookup.recoverySource, lookup.failureReason)) return false;
    }
    if (queryRunningTurnAttemptByTurnId(rec.turnId)?.actorId === actorId) return true;
    return queryRecoverableKernelRestartAttemptByTurnId(rec.turnId, rec.nodeId, actorId) !== null;
  }

  function ensureKernelTurnLeaseTracked(
    actorId: string,
    turnId: string,
    preferredLeaseEpoch?: number,
    remoteNodeId?: string,
  ): { actorId: string; leaseEpoch: number } | undefined {
    const existing = runtime.kernelTurnLeases.get(turnId);
    if (existing) return existing;
    let leaseEpoch =
      typeof preferredLeaseEpoch === 'number' && Number.isInteger(preferredLeaseEpoch) && preferredLeaseEpoch > 0
        ? preferredLeaseEpoch
        : undefined;
    let resolvedActorId = actorId.trim();
    if (leaseEpoch === undefined || !resolvedActorId) {
      const running = queryRunningTurnAttemptByTurnId(turnId);
      if (running) {
        if (!resolvedActorId) resolvedActorId = running.actorId;
        if (leaseEpoch === undefined) leaseEpoch = running.leaseEpoch;
      } else if (remoteNodeId) {
        const restart = queryRecoverableKernelRestartAttemptByTurnId(turnId, remoteNodeId, resolvedActorId || undefined);
        if (restart) {
          if (!resolvedActorId) resolvedActorId = restart.actorId;
          if (leaseEpoch === undefined) leaseEpoch = restart.receiptEpoch;
        }
      }
    }
    if (!resolvedActorId || leaseEpoch === undefined) return undefined;
    const entry = { actorId: resolvedActorId, leaseEpoch };
    runtime.kernelTurnLeases.set(turnId, entry);
    return entry;
  }

  function awaitingTurnReport(
    entry: DispatchedActorRecord, attempt: TurnAttemptStatus, now: number,
    lease = runtime.nodeBridge.getTurnLease(entry.turnId),
  ): boolean {
    if (attempt.status !== 'completed' && attempt.status !== 'committed' && attempt.status !== 'released') return false;
    if (now - (attempt.settledAt ?? entry.dispatchedAt) < runtime.claimGraceMs) return true;
    if (!lease || lease.nodeId !== entry.nodeId || !isPlainLocalRelease(entry, attempt)) return false;
    // Local release precedes the node's report. Keep its transport lease
    // through disconnect grace, then allow one claim window for replay.
    // A connected lease's updatedAt tracks handshake, not heartbeat.
    return withinDisconnectGrace(lease, now) ||
      (lease.state === 'connected' && now - lease.updatedAt < runtime.claimGraceMs);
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
          stopAndReleaseWorktreeLease(entry.turnId, entry.worktreeLease, 'claim_grace_pruned');
          void releaseKernelTurnLease(actorId, entry.turnId, 'interrupted', 'claim_grace_pruned');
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
        const lookup = queryTurnAttemptStatus(actorId, entry.turnId);
        const awaitingWakeReconcile = isAwaitingPostWakeNodeReconcile(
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
          } else if (awaitingWakeReconcile || isAwaitingKernelRestartCompletion(actorId, entry, lease, lookup)) {
            awaitingKernelRestartCompletion = true;
          } else if (!awaitingTurnReport(entry, lookup, now, lease)) {
            const reason = lookup.failureReason || `kernel_attempt_${lookup.status}`;
            if (cancelActorTurn(actorId, reason, { skipBackoff: true, wake: false }).cancelled) {
              cancelledTerminal = true;
            }
            continue;
          }
        }
        if (entry.worktreeLease && !awaitingWakeReconcile) {
          const lostWorktreeReason = resolveLostWorktreeLeaseReason(entry.worktreeLease, now);
          if (lostWorktreeReason) {
            if (
              cancelActorTurn(actorId, lostWorktreeReason, {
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
          cancelActorTurn(actorId, 'turn_ack_timeout');
        } else {
          const effectiveMaxDurationMs = entry.maxDurationMs ?? runtime.maxTurnDurationMs;
          const timeoutAnchor =
            awaitingKernelRestartCompletion || awaitingWakeReconcile || lease.completing === true
              ? Math.max(entry.dispatchedAt, lease.createdAt, lease.updatedAt)
              : entry.dispatchedAt;
          const noProgressLimitMs = resolveNoProgressTimeoutMs(entry);
          const quietAnchor = entry.lastProgressAt ?? entry.ackedAt ?? entry.dispatchedAt;
          if (effectiveMaxDurationMs > 0 && now - timeoutAnchor >= effectiveMaxDurationMs) {
            cancelActorTurn(actorId, 'turn_timeout');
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
            cancelActorTurn(actorId, 'remote_turn_no_progress_timeout', {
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
    getActiveActorTurn, getDispatchedTurnSummary, getDispatchedTurnOwnership, cancelActorTurn, cancelNodeTurns,
    onNodeHeartbeat, onTurnAck, onTurnProgress, onTurnReleased, touchActiveRemoteCasBlobs,
    resolveNoProgressTimeoutMs, pruneDispatchedGuards, stopAndReleaseWorktreeLease, releaseKernelTurnLease,
    queryRunningTurnAttemptByTurnId, queryRecoverableKernelRestartAttemptByTurnId, ensureKernelTurnLeaseTracked,
    stopWorktreeLeaseHeartbeat, heartbeatRemoteTurn, touchTurnCasBlobs, startWorktreeLeaseHeartbeat,
    trackLeaseOp, applyNodeNackCooldown, clearRemoteLiveContextTelemetry, emitRemoteLiveEvent,
    resolveLostWorktreeLeaseReason, queryWorktreeLeaseStatus, queryTurnAttemptStatus, queryActiveTurnAttemptId,
    queryLatestTurnAttemptId, touchOutputReceiptBlobs, maybeRefreshActiveRemoteCasBlobs,
    isAwaitingPostWakeNodeReconcile, unblockWorktreeWaiters, isAwaitingKernelRestartCompletion, sendTurnRelease,
    awaitingTurnReport,
  };
}
