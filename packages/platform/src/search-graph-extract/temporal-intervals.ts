/**
 * Bitemporal valid-time `[validAt, invalidAt)` interval extraction and point-in-time
 * invalidation checks for notes and issues (zero static `isSuperseded` booleans).
 */

export interface BitemporalInterval {
  readonly validAt: number;
  readonly invalidAt: number | null;
  readonly supersededBy: string | null;
}

const SUPERSEDED_REASON_RE = /supersed|replac|obsolete|deprecat|outdated|取代|废弃|覆盖|替代/i;

function finitePositiveInt(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return null;
  return Math.trunc(val);
}

/**
 * Computes a bitemporal validity interval `[validAt, invalidAt)` for a `messages_meta` note row
 * without ever collapsing supersession into a static boolean flag.
 */
export function extractNoteTemporalInterval(
  createdAt: number,
  meta: Record<string, unknown> | null | undefined,
): BitemporalInterval {
  const validAt = finitePositiveInt(meta?.validAt) ?? Math.max(0, Math.trunc(createdAt || 0));

  // If the note is currently actively pinned in L0 (`systemPin === true`), ignore any stale
  // `invalidAt`/`supersededBy` metadata (e.g. left behind after an LKG rollback + re-pin).
  if (meta?.systemPin === true) {
    return { validAt, invalidAt: null, supersededBy: null };
  }

  const rawSupersededStr =
    typeof meta?.supersededBy === 'string' && meta.supersededBy.trim()
      ? meta.supersededBy.trim()
      : typeof meta?.replacedBy === 'string' && meta.replacedBy.trim()
        ? meta.replacedBy.trim()
        : null;
  const rawSupersededBy = rawSupersededStr
    ? /^I\d+$/i.test(rawSupersededStr)
      ? `I${rawSupersededStr.slice(1)}`
      : /^note\d+$/i.test(rawSupersededStr)
        ? `note${rawSupersededStr.slice(4)}`
        : rawSupersededStr
    : null;

  let invalidAt =
    finitePositiveInt(meta?.invalidAt) ??
    finitePositiveInt(meta?.supersededAt) ??
    finitePositiveInt(meta?.replacedAt);

  if (invalidAt === null && meta?.systemPin === false) {
    const unpinnedAt = finitePositiveInt(meta.unpinnedAt);
    const reason = typeof meta.unpinReason === 'string' ? meta.unpinReason : '';
    if (unpinnedAt !== null && (rawSupersededBy !== null || SUPERSEDED_REASON_RE.test(reason))) {
      invalidAt = unpinnedAt;
    }
  }

  return {
    validAt,
    invalidAt,
    supersededBy: rawSupersededBy,
  };
}

/**
 * Computes a bitemporal validity interval `[validAt, invalidAt)` for an `issues` row.
 * Active/done issues keep `invalidAt = null`; cancelled issues record their cancellation timestamp
 * so historical point-in-time queries (`asOfTs < invalidAt`) still see them as active!
 */
export function extractIssueTemporalInterval(
  createdAt: number,
  updatedAt: number,
  status: string,
  meta?: Record<string, unknown> | null,
): BitemporalInterval {
  const validAt = finitePositiveInt(meta?.validAt) ?? Math.max(0, Math.trunc(createdAt || 0));
  const explicitInvalid = finitePositiveInt(meta?.invalidAt);
  if (explicitInvalid !== null) {
    return { validAt, invalidAt: explicitInvalid, supersededBy: null };
  }
  if (status === 'cancelled') {
    const cancelledAt =
      finitePositiveInt(meta?.cancelledAt) ??
      finitePositiveInt(meta?.closedAt) ??
      Math.max(validAt, Math.trunc(updatedAt || 0));
    return { validAt, invalidAt: cancelledAt > 0 ? cancelledAt : null, supersededBy: null };
  }
  return { validAt, invalidAt: null, supersededBy: null };
}

/**
 * Returns true iff the entity/edge was already invalidated (superseded/cancelled) at or before `asOfTs`.
 */
export function isInvalidatedAtTimestamp(
  interval: { readonly validAt: number; readonly invalidAt: number | null },
  asOfTs: number,
): boolean {
  return interval.invalidAt !== null && interval.invalidAt <= asOfTs;
}
