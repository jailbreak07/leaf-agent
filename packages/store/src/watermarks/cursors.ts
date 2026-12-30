export const INBOX_SEQ_BASE = 1_000_000_000;
/** Upper bound for valid raw or composite (`INBOX_SEQ_BASE + rawSeq`) inbox seqs; rejects ms timestamps. */
export const INBOX_SEQ_MAX_VALID = INBOX_SEQ_BASE * 2;
/**
 * Tag & stride for monotonic composite feed cursors (`2^52 + maxInboxSeq * 2^26 + delayedRank`)
 * used when delayed inbox rows (`deliver_at > created_at`) become due after a larger `inbox.seq`
 * was already visible. Fits losslessly within IEEE-754 safe integers (`<= 2^53 - 1`).
 */
export const DELAYED_FEED_CURSOR_TAG = 4_503_599_627_370_496; // 2 ** 52
export const DELAYED_FEED_CURSOR_STRIDE = 67_108_864; // 2 ** 26
export const UNREAD_CUTOVER_KEY = 'i3573_unread_cutover_at';

export interface DecodedFeedCursor {
  readonly kind: 'hist' | 'inbox';
  readonly rowid: number;
  readonly inboxSeq: number;
  readonly delayedRank: number;
  readonly seqPart: number;
}

export function encodeFeedInboxCursor(rawInboxSeq: number, delayedRank = 0): number {
  const seq = Number.isFinite(rawInboxSeq) && rawInboxSeq > 0 ? Math.trunc(rawInboxSeq) : 0;
  if (seq <= 0) return 0;
  const rank = Number.isFinite(delayedRank) && delayedRank > 0 ? Math.trunc(delayedRank) : 0;
  if (rank <= 0 || seq >= DELAYED_FEED_CURSOR_STRIDE || rank >= DELAYED_FEED_CURSOR_STRIDE) {
    return INBOX_SEQ_BASE + seq;
  }
  return DELAYED_FEED_CURSOR_TAG + seq * DELAYED_FEED_CURSOR_STRIDE + rank;
}

export function decodeFeedCursor(cursor: number): DecodedFeedCursor {
  if (!Number.isFinite(cursor) || cursor <= 0) {
    return { kind: 'hist', rowid: 0, inboxSeq: 0, delayedRank: 0, seqPart: 0 };
  }
  const c = Math.floor(cursor);
  if (c >= DELAYED_FEED_CURSOR_TAG) {
    const payload = c - DELAYED_FEED_CURSOR_TAG;
    const inboxSeq = Math.floor(payload / DELAYED_FEED_CURSOR_STRIDE);
    const delayedRank = payload % DELAYED_FEED_CURSOR_STRIDE;
    return {
      kind: 'inbox',
      rowid: INBOX_SEQ_BASE,
      inboxSeq,
      delayedRank,
      seqPart: INBOX_SEQ_BASE + inboxSeq,
    };
  }
  if (c >= INBOX_SEQ_BASE) {
    const inboxSeq = c - INBOX_SEQ_BASE;
    return {
      kind: 'inbox',
      rowid: INBOX_SEQ_BASE,
      inboxSeq,
      delayedRank: 0,
      seqPart: c,
    };
  }
  return { kind: 'hist', rowid: c, inboxSeq: 0, delayedRank: 0, seqPart: c };
}

/**
 * Normalizes a raw or composite feed inbox seq (`INBOX_SEQ_BASE + rawSeq`) back to raw `inbox.seq`.
 * Rejects non-positive values and out-of-range values (such as millisecond timestamps >= 2e9) as `0`.
 */
export function normalizeInboxSeq(seq: number): number {
  if (!Number.isFinite(seq) || seq <= 0) return 0;
  const n = Math.trunc(seq);
  if (n >= INBOX_SEQ_MAX_VALID) return 0;
  return n >= INBOX_SEQ_BASE ? n - INBOX_SEQ_BASE : n;
}
