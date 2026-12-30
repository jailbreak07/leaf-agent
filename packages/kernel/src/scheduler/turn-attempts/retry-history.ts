import type { DatabaseSync } from 'node:sqlite';
import { cachedStmt } from './statement-cache.ts';
import {
  DEFAULT_TURN_ATTEMPT_MAX_ATTEMPTS,
  isShutdownInterruption,
  type KernelPriorTurnRetry,
  type KernelSeqPriorRetry,
  type TurnAttemptStatus,
} from './types.ts';

/**
 * Authoritative Kernel lookup of prior failed/interrupted/exhausted attempts for a set of inbox seqs.
 * Reads EXCLUSIVELY from `turn_attempt_inbox` + `turn_attempts` (`messages_meta.meta.turnRetry` is
 * strictly a write-only audit projection and is NEVER scanned on claim or recovery).
 * Errors propagate to fail closed and roll back any enclosing transaction.
 */
export function findPriorAttemptsBySeqInDb(
  raw: DatabaseSync,
  actorId: string,
  seqs: readonly number[],
  excludeAttemptId?: string,
): { priorBySeq: Map<number, number>; priorRetry: KernelPriorTurnRetry | null } {
  const cleanSeqs = [...new Set(seqs.filter((s) => Number.isInteger(s) && s > 0))];
  const priorBySeq = new Map<number, number>();
  if (cleanSeqs.length === 0) return { priorBySeq, priorRetry: null };

  const seqsJson = JSON.stringify(cleanSeqs);
  const perSeqRows = (excludeAttemptId
    ? cachedStmt(
        raw,
        'findPriorAttemptsExcluding',
        `SELECT tai.inbox_seq, tai.attempt_num, tai.status AS seq_status,
                tai.error_signature AS seq_error_signature,
                tai.consecutive_same_error AS seq_consecutive_same_error,
                tai.had_progress AS seq_had_progress,
                tai.failure_reason AS seq_failure_reason,
                ta.attempt_id, ta.max_attempts, ta.status AS parent_status,
                ta.had_progress AS parent_had_progress,
                ta.failure_reason AS parent_failure_reason,
                ta.error_signature AS parent_error_signature,
                ta.consecutive_same_error AS parent_consecutive_same_error,
                ta.recovery_source, ta.settled_at, ta.updated_at
         FROM turn_attempt_inbox tai
         INNER JOIN turn_attempts ta
           ON ta.actor_id = tai.actor_id AND ta.attempt_id = tai.attempt_id
         WHERE tai.actor_id = ?
           AND tai.inbox_seq IN (SELECT value FROM json_each(?))
           AND tai.status IN ('failed', 'interrupted', 'exhausted')
           AND tai.attempt_id != ?
         ORDER BY ta.lease_epoch ASC, ta.updated_at ASC`,
      ).all(actorId, seqsJson, excludeAttemptId)
    : cachedStmt(
        raw,
        'findPriorAttempts',
        `SELECT tai.inbox_seq, tai.attempt_num, tai.status AS seq_status,
                tai.error_signature AS seq_error_signature,
                tai.consecutive_same_error AS seq_consecutive_same_error,
                tai.had_progress AS seq_had_progress,
                tai.failure_reason AS seq_failure_reason,
                ta.attempt_id, ta.max_attempts, ta.status AS parent_status,
                ta.had_progress AS parent_had_progress,
                ta.failure_reason AS parent_failure_reason,
                ta.error_signature AS parent_error_signature,
                ta.consecutive_same_error AS parent_consecutive_same_error,
                ta.recovery_source, ta.settled_at, ta.updated_at
         FROM turn_attempt_inbox tai
         INNER JOIN turn_attempts ta
           ON ta.actor_id = tai.actor_id AND ta.attempt_id = tai.attempt_id
         WHERE tai.actor_id = ?
           AND tai.inbox_seq IN (SELECT value FROM json_each(?))
           AND tai.status IN ('failed', 'interrupted', 'exhausted')
         ORDER BY ta.lease_epoch ASC, ta.updated_at ASC`,
      ).all(actorId, seqsJson)) as Array<{
    inbox_seq: number;
    attempt_num: number;
    seq_status: TurnAttemptStatus;
    seq_error_signature: string | null;
    seq_consecutive_same_error: number;
    seq_had_progress: number;
    seq_failure_reason: string | null;
    attempt_id: string;
    max_attempts: number;
    parent_status: TurnAttemptStatus;
    parent_had_progress: number;
    parent_failure_reason: string | null;
    parent_error_signature: string | null;
    parent_consecutive_same_error: number;
    recovery_source: string | null;
    settled_at: number | null;
    updated_at: number;
  }>;

  if (perSeqRows.length === 0) {
    return { priorBySeq, priorRetry: null };
  }

  // Walk oldest first. Old kernels included shutdowns in later attempt_num
  // values. After the first shutdown, count actual dispositions instead (GC
  // retains all attempts for pending inbox rows). Preserve sparse legacy
  // ordinals before that point. Never let shutdown overwrite breaker history.
  const interruptedByShutdown = new Set<number>();
  const history = new Map<number, typeof perSeqRows[number]>();
  let latestAttempt = perSeqRows[0]!;
  for (const row of perSeqRows) {
    const seq = Number(row.inbox_seq);
    if (row.seq_status === 'interrupted' &&
        isShutdownInterruption(row.seq_failure_reason ?? row.parent_failure_reason)) {
      interruptedByShutdown.add(seq);
      // Keep a recovery notice even with zero charged failures.
      if (priorBySeq.has(seq)) continue;
    } else {
      const count = (priorBySeq.get(seq) ?? 0) + 1;
      priorBySeq.set(seq, interruptedByShutdown.has(seq) ? count : Math.max(count, Number(row.attempt_num)));
    }
    latestAttempt = row;
    history.set(seq, row);
  }

  const perSeqPrior: Record<string, KernelSeqPriorRetry> = {};
  for (const r of history.values()) {
    const seq = Number(r.inbox_seq);
    const key = String(seq);
    const errSig = r.seq_error_signature ?? r.parent_error_signature;
    // Distinguish legacy NULL child columns from explicit 0/false per-seq values.
    const hasExplicitSeqConsec =
      r.seq_consecutive_same_error !== null && r.seq_consecutive_same_error !== undefined;
    const consec = hasExplicitSeqConsec
      ? Number(r.seq_consecutive_same_error)
      : Number(r.parent_consecutive_same_error ?? 0);
    const hasExplicitSeqProg = r.seq_had_progress !== null && r.seq_had_progress !== undefined;
    const hadProg = hasExplicitSeqProg
      ? Number(r.seq_had_progress) !== 0
      : Number(r.parent_had_progress ?? 0) !== 0;
    const reason = (r.seq_failure_reason ?? r.parent_failure_reason)?.trim() || 'previous_attempt_failed';
    perSeqPrior[key] = {
      attempt: priorBySeq.get(seq) ?? 0,
      reason,
      interrupted: r.seq_status === 'interrupted',
      exhausted: r.seq_status === 'exhausted',
      ...(errSig ? { errorSignature: errSig } : {}),
      ...(hasExplicitSeqConsec || consec > 0 ? { consecutiveSameErrorCount: consec } : {}),
      hadProgress: hadProg,
      ts: Number(r.settled_at ?? r.updated_at ?? 0),
    };
  }

  const matchedSeqs = [...history.keys()].sort((a, b) => a - b);
  const seqAttempts = Object.fromEntries(matchedSeqs.map(seq => [seq, priorBySeq.get(seq) ?? 0]));
  const latest = perSeqPrior[String(latestAttempt.inbox_seq)]!;
  const priorRetry: KernelPriorTurnRetry = {
    attempt: Math.max(0, ...priorBySeq.values()),
    maxAttempts: Math.max(1, Number(latestAttempt.max_attempts ?? DEFAULT_TURN_ATTEMPT_MAX_ATTEMPTS)),
    inboxSeqs: matchedSeqs,
    seqAttempts,
    perSeqPrior,
    reason: latest.reason,
    interrupted: latestAttempt.parent_status === 'interrupted',
    exhausted: latestAttempt.parent_status === 'exhausted',
    ...(latest.errorSignature ? { errorSignature: latest.errorSignature } : {}),
    ...(latest.consecutiveSameErrorCount !== undefined
      ? { consecutiveSameErrorCount: latest.consecutiveSameErrorCount } : {}),
    hadProgress: latest.hadProgress,
    ...(latestAttempt.recovery_source ? { recoverySource: latestAttempt.recovery_source } : {}),
    ts: latest.ts,
  };

  return { priorBySeq, priorRetry };
}
