import type { DatabaseSync } from 'node:sqlite';
import { inboxDueSql } from '../../../../store/src/owner-inbox.ts';
import { cachedStmt } from './statement-cache.ts';
import {
  isValidLeaseEpoch,
  type RecoverableKernelRestartRemoteAttempt,
} from './types.ts';

const RECOVERABLE_REMOTE_COMPLETION_RECOVERY_SOURCES = new Set([
  'kernel_restart',
  'turn_lease_expired',
  'runner_disconnect',
  'runner_drain',
]);

const RECOVERABLE_REMOTE_COMPLETION_FAILURE_REASONS = new Set([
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

export function isRecoverableRemoteCompletionInterruption(
  recoverySource: string | null | undefined,
  failureReason: string | null | undefined,
): boolean {
  const src = typeof recoverySource === 'string' ? recoverySource.trim() : '';
  if (src !== '' && !RECOVERABLE_REMOTE_COMPLETION_RECOVERY_SOURCES.has(src)) {
    return false;
  }
  const reason = typeof failureReason === 'string' ? failureReason.trim() : '';
  if (!reason) return false;
  if (RECOVERABLE_REMOTE_COMPLETION_FAILURE_REASONS.has(reason)) return true;
  if (reason.startsWith('worktree_lease_')) return true;
  return false;
}

// Compare and claim in the same transaction. A later execution can reuse the
// turn ID, but only a delivery of this receipt can inherit its original epoch.
export function remoteReceiptClaimInTx(
  raw: DatabaseSync,
  input: { actorId: string; turnId: string; receiptEpoch: number; remoteNodeId: string; inboxSeqs: number[] },
  now: number,
): { maxAttempts: number; activeEpoch?: number } | null {
  if (!isValidLeaseEpoch(input.receiptEpoch) || !input.remoteNodeId ||
      !Array.isArray(input.inboxSeqs) || !input.inboxSeqs.length || input.inboxSeqs.length > 256) return null;
  const latest = cachedStmt(
    raw,
    'remoteReceiptLatest',
    `SELECT t.attempt_id, t.turn_id, t.lease_epoch, t.remote_node_id, t.remote_receipt_epoch,
      t.status, t.recovery_source, t.failure_reason, t.max_attempts, a.status AS actor_status
    FROM turn_attempts t JOIN actors a ON a.id=t.actor_id WHERE t.actor_id=?
    ORDER BY t.lease_epoch DESC LIMIT 1`,
  ).get(input.actorId);
  if (!latest || latest.turn_id !== input.turnId || latest.remote_node_id !== input.remoteNodeId ||
      (latest.remote_receipt_epoch ?? latest.lease_epoch) !== input.receiptEpoch) return null;
  const active = latest.status === 'running';
  if (active) {
    if (!latest.remote_receipt_epoch || latest.actor_status !== 'running') return null;
  } else if (
    latest.status !== 'interrupted' ||
    !isRecoverableRemoteCompletionInterruption(
      latest.recovery_source as string | null | undefined,
      latest.failure_reason as string | null | undefined,
    ) ||
    latest.actor_status !== 'idle'
  ) {
    return null;
  }

  // Never deliver a partial batch, consume a follow-up, or revive stopped inputs.
  const rows = cachedStmt(
    raw,
    'remoteReceiptInbox',
    `SELECT tai.inbox_seq, tai.status, i.seq FROM turn_attempt_inbox tai
    LEFT JOIN inbox i ON i.target_actor_id=tai.actor_id AND i.seq=tai.inbox_seq
      AND i.drained_at IS NULL AND ${inboxDueSql('i')}
    WHERE tai.actor_id=? AND tai.attempt_id=? ORDER BY tai.inbox_seq`,
  ).all(now, input.actorId, latest.attempt_id);
  if (rows.length !== input.inboxSeqs.length ||
      rows.some((r, i) => r.status !== latest.status || r.seq !== input.inboxSeqs[i])) return null;
  return { maxAttempts: Number(latest.max_attempts), ...(active ? { activeEpoch: Number(latest.lease_epoch) } : {}) };
}

/**
 * Checks whether a remote-cas turn interrupted by `kernel_restart_mid_turn` is still inside a valid
 * recovery window (same remote node, latest attempt for an idle actor, and every claimed inbox seq
 * is still interrupted, undrained, and delivery-ready). Mirrors `remoteReceiptClaimInTx` so
 * `worktree_lease.reconcile_node`, Gateway recovery guards, and `turn.recover_remote_receipt`
 * enforce the exact same boundary.
 */
export function findRecoverableKernelRestartRemoteAttemptInDb(
  raw: DatabaseSync,
  input: { turnId: string; remoteNodeId: string; actorId?: string },
  now: number,
): RecoverableKernelRestartRemoteAttempt | null {
  const turnId = input.turnId.trim();
  const remoteNodeId = input.remoteNodeId.trim();
  if (!turnId || !remoteNodeId) return null;

  let actorId = input.actorId?.trim() || '';
  if (!actorId) {
    const candidate = cachedStmt(
      raw,
      'findRecoverableActor',
      `SELECT actor_id
       FROM turn_attempts
       WHERE turn_id = ? AND remote_node_id = ?
       ORDER BY lease_epoch DESC
       LIMIT 1`,
    ).get(turnId, remoteNodeId) as { actor_id?: unknown } | undefined;
    if (!candidate || typeof candidate.actor_id !== 'string' || !candidate.actor_id.trim()) return null;
    actorId = candidate.actor_id.trim();
  }

  const latest = cachedStmt(
    raw,
    'findRecoverableLatest',
    `SELECT t.attempt_id, t.turn_id, t.lease_epoch, t.remote_node_id, t.remote_receipt_epoch,
            t.status, t.recovery_source, t.failure_reason, t.started_at, a.status AS actor_status
     FROM turn_attempts t
     JOIN actors a ON a.id = t.actor_id
     WHERE t.actor_id = ?
     ORDER BY t.lease_epoch DESC
     LIMIT 1`,
  ).get(actorId) as {
    attempt_id: string;
    turn_id: string;
    lease_epoch: number;
    remote_node_id: string | null;
    remote_receipt_epoch: number | null;
    status: string;
    recovery_source: string | null;
    failure_reason: string | null;
    started_at: number;
    actor_status: string;
  } | undefined;

  if (
    !latest ||
    latest.turn_id !== turnId ||
    latest.remote_node_id !== remoteNodeId ||
    latest.status !== 'interrupted' ||
    !isRecoverableRemoteCompletionInterruption(latest.recovery_source, latest.failure_reason) ||
    latest.actor_status !== 'idle'
  ) {
    return null;
  }

  const rows = cachedStmt(
    raw,
    'findRecoverableInbox',
    `SELECT tai.inbox_seq, tai.status, i.seq
     FROM turn_attempt_inbox tai
     LEFT JOIN inbox i
       ON i.target_actor_id = tai.actor_id
      AND i.seq = tai.inbox_seq
      AND i.drained_at IS NULL
      AND ${inboxDueSql('i')}
     WHERE tai.actor_id = ? AND tai.attempt_id = ?
     ORDER BY tai.inbox_seq`,
  ).all(now, actorId, latest.attempt_id) as Array<{
    inbox_seq: number;
    status: string;
    seq: number | null;
  }>;

  if (rows.length === 0 || rows.length > 256) return null;
  if (rows.some((r) => r.status !== 'interrupted' || r.seq === null || Number(r.seq) !== Number(r.inbox_seq))) {
    return null;
  }

  const leaseEpoch = Number(latest.lease_epoch);
  const receiptEpoch = Number(latest.remote_receipt_epoch ?? latest.lease_epoch);
  if (!isValidLeaseEpoch(leaseEpoch) || !isValidLeaseEpoch(receiptEpoch)) return null;
  return {
    actorId,
    attemptId: latest.attempt_id,
    leaseEpoch,
    receiptEpoch,
    startedAt: Number(latest.started_at),
    inboxSeqs: rows.map((r) => Number(r.inbox_seq)),
  };
}
