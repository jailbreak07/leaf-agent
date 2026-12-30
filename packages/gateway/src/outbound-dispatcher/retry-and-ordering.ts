import type { RetryState } from './payload.ts';

const MAX_RETRY_AFTER_CAP_MS = 300_000;

export function computeRetryBackoff(
  prevAttempts: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
  retryable: boolean,
  retryAfterMs?: number,
): { attempts: number; delayMs: number } {
  const attempts = prevAttempts + 1;
  const backoffMs = retryable
    ? Math.min(baseBackoffMs * 2 ** Math.min(attempts - 1, 10), maxBackoffMs)
    : maxBackoffMs;
  const delayMs =
    retryable && typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
      ? Math.max(backoffMs, Math.min(Math.ceil(retryAfterMs), Math.max(maxBackoffMs, MAX_RETRY_AFTER_CAP_MS)))
      : backoffMs;
  return { attempts, delayMs };
}

export function recordRetryFailure(
  retryStates: Map<number, RetryState>,
  seq: number,
  now: number,
  opts: {
    baseBackoffMs: number;
    maxBackoffMs: number;
    maxRetryStates: number;
    retryable: boolean;
    retryAfterMs?: number;
    orderingKeys?: string[];
    waitingForConversation?: boolean;
  },
): { attempts: number; delayMs: number } {
  const prevRetry = retryStates.get(seq);
  const { attempts, delayMs } = computeRetryBackoff(
    prevRetry?.attempts ?? 0,
    opts.baseBackoffMs,
    opts.maxBackoffMs,
    opts.retryable,
    opts.retryAfterMs,
  );
  const orderingKeys =
    opts.orderingKeys !== undefined
      ? (opts.orderingKeys.length > 0 ? opts.orderingKeys : undefined)
      : prevRetry?.orderingKeys;
  retryStates.delete(seq);
  retryStates.set(seq, {
    attempts,
    nextAttemptAt: now + delayMs,
    ...(orderingKeys ? { orderingKeys } : {}),
    ...(opts.waitingForConversation ? { waitingForConversation: true } : {}),
  });
  while (retryStates.size > opts.maxRetryStates) {
    const oldest = retryStates.keys().next().value;
    if (oldest === undefined) break;
    retryStates.delete(oldest);
  }
  return { attempts, delayMs };
}

export function pruneRetryStatesInRange(
  retryStates: Map<number, RetryState>,
  startExclusive: number,
  endInclusive: number,
  seenPendingSeqs: ReadonlySet<number>,
  maxRetryStates: number,
): void {
  // A resumed scan says nothing about pending retries outside its own range.
  for (const seq of retryStates.keys()) {
    if (seq > startExclusive && seq <= endInclusive && !seenPendingSeqs.has(seq)) {
      retryStates.delete(seq);
    }
  }
  while (retryStates.size > maxRetryStates) {
    const oldest = retryStates.keys().next().value;
    if (oldest === undefined) break;
    retryStates.delete(oldest);
  }
}

export function clearChannelRetryStates(retryStates: Map<number, RetryState>, cleanChannel: string): void {
  for (const [seq, state] of retryStates.entries()) {
    if (state.orderingKeys?.some((k) => k === `waiting:${cleanChannel}` || k.startsWith(`${cleanChannel}:`))) {
      retryStates.delete(seq);
    }
  }
}

export function computeEarliestRetryDelayMs(
  retryStates: ReadonlyMap<number, RetryState>,
  now: number,
): number {
  let earliestDelayMs = Infinity;
  for (const state of retryStates.values()) {
    if (state.waitingForConversation) continue;
    const delayMs = Math.max(20, state.nextAttemptAt - now);
    if (delayMs < earliestDelayMs) earliestDelayMs = delayMs;
  }
  return earliestDelayMs;
}

export interface OrderingTracker {
  markBlockedKeys: (keys: readonly string[], seq: number) => void;
  isBlockedByEarlierSeq: (keys: readonly string[], seq: number) => boolean;
  clearBlockedSeqForRow: (seq: number, keys?: readonly string[]) => void;
  hasKey: (key: string) => boolean;
}

/**
 * Tracks earliest undrained/backed-off seq per (channel, conversation) and (channel, issue)
 * so a newer message never overtakes an older message waiting in retry backoff (e.g. HTTP 429).
 */
export function createOrderingTracker(retryStates: ReadonlyMap<number, RetryState>): OrderingTracker {
  const blockedSeqByKey = new Map<string, number>();

  const markBlockedKeys = (keys: readonly string[], seq: number): void => {
    for (const key of keys) {
      const prev = blockedSeqByKey.get(key);
      if (prev === undefined || seq < prev) {
        blockedSeqByKey.set(key, seq);
      }
    }
  };

  const isBlockedByEarlierSeq = (keys: readonly string[], seq: number): boolean => {
    for (const key of keys) {
      const blockedSeq = blockedSeqByKey.get(key);
      if (blockedSeq !== undefined && blockedSeq < seq) return true;
    }
    return false;
  };

  const clearBlockedSeqForRow = (seq: number, keys?: readonly string[]): void => {
    const candidateKeys = keys && keys.length > 0 ? keys : [...blockedSeqByKey.keys()];
    for (const key of candidateKeys) {
      if (blockedSeqByKey.get(key) !== seq) continue;
      blockedSeqByKey.delete(key);
      for (const [retrySeq, retryState] of retryStates.entries()) {
        if (retrySeq === seq || !retryState.orderingKeys?.includes(key)) continue;
        const cur = blockedSeqByKey.get(key);
        if (cur === undefined || retrySeq < cur) {
          blockedSeqByKey.set(key, retrySeq);
        }
      }
    }
  };

  for (const [retrySeq, retryState] of retryStates.entries()) {
    if (retryState.orderingKeys && retryState.orderingKeys.length > 0) {
      markBlockedKeys(retryState.orderingKeys, retrySeq);
    }
  }

  return {
    markBlockedKeys,
    isBlockedByEarlierSeq,
    clearBlockedSeqForRow,
    hasKey: (key: string) => blockedSeqByKey.has(key),
  };
}
