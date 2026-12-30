// Ledger record schema validation, session watermark normalization, LKG rollback fallback,
// and content-addressed canonical identity hashing.

import crypto from 'node:crypto';
import { apiSpendIdentity, validApiSpendUsage } from '../../../store/src/index.ts';
import type { BoundaryMessageInput, BoundaryRequest, BoundarySpendAccountingItem } from '../../../kernel/src/index.ts';
import { ProtocolError, type BoundaryClient, type BoundaryCommitReply } from '../boundary-client.ts';
import { errorMessage } from '../runner-primitives.ts';
import type { SessionCumulativeUsage } from '../usage-accounting.ts';
import type { UnconfirmedSpendLedgerEntry, UnconfirmedSpendSessionWatermark } from './storage.ts';

function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isNonNegFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

const ALLOWED_WATERMARK_USAGE_KEYS = new Set([
  'inputTokens',
  'outputTokens',
  'thinkingTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalTokens',
  'costCents',
  'costEstimated',
]);

function normalizeSessionCumulativeUsage(raw: unknown): SessionCumulativeUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return null;
  for (const key of keys) {
    if (!ALLOWED_WATERMARK_USAGE_KEYS.has(key)) return null;
    const val = obj[key];
    if (key === 'costEstimated') {
      if (val !== undefined && typeof val !== 'boolean') return null;
    } else if (val !== undefined && !isNonNegFiniteNum(val)) {
      return null;
    }
  }
  const inputTokens = isNonNegFiniteNum(obj.inputTokens) ? obj.inputTokens : 0;
  const outputTokens = isNonNegFiniteNum(obj.outputTokens) ? obj.outputTokens : 0;
  const thinkingTokens = isNonNegFiniteNum(obj.thinkingTokens) ? obj.thinkingTokens : undefined;
  const cacheReadTokens = isNonNegFiniteNum(obj.cacheReadTokens) ? obj.cacheReadTokens : 0;
  const cacheWriteTokens = isNonNegFiniteNum(obj.cacheWriteTokens) ? obj.cacheWriteTokens : 0;
  const totalTokens = isNonNegFiniteNum(obj.totalTokens)
    ? obj.totalTokens
    : inputTokens + outputTokens + (thinkingTokens ?? 0) + cacheReadTokens + cacheWriteTokens;
  const costCents = isNonNegFiniteNum(obj.costCents) ? obj.costCents : undefined;
  const costEstimated = typeof obj.costEstimated === 'boolean' ? obj.costEstimated : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    ...(costCents !== undefined ? { costCents } : {}),
    ...(costEstimated !== undefined ? { costEstimated } : {}),
  };
}

export function collectEntrySessionWatermarks(
  entry: Pick<UnconfirmedSpendLedgerEntry, 'usageOwnerSessionId' | 'sessionCumulativeUsage' | 'sessionWatermarks'>,
): UnconfirmedSpendSessionWatermark[] {
  const bySession = new Map<string, SessionCumulativeUsage>();
  const legacySid = typeof entry.usageOwnerSessionId === 'string' ? entry.usageOwnerSessionId.trim() : '';
  const legacyUsage = legacySid ? normalizeSessionCumulativeUsage(entry.sessionCumulativeUsage) : null;
  if (legacySid && legacyUsage) {
    bySession.set(legacySid, legacyUsage);
  }
  if (Array.isArray(entry.sessionWatermarks)) {
    for (const item of entry.sessionWatermarks) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const sid = typeof item.sessionId === 'string' ? item.sessionId.trim() : '';
      const usage = sid ? normalizeSessionCumulativeUsage(item.usage) : null;
      if (sid && usage) {
        bySession.set(sid, usage);
      }
    }
  }
  return Array.from(bySession.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([sessionId, usage]) => ({ sessionId, usage }));
}

/**
 * Detects mixed-version LKG rollback errors where an older Kernel rejects `messages`
 * (e.g. `usage_watermark` system messages) on `spendReconciliationOnly: true` commits.
 */
export function isSpendReconciliationWatermarkRejectedError(err: unknown): boolean {
  const code =
    err instanceof ProtocolError
      ? err.code
      : err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : undefined;
  if (
    code === 'ACTOR_NOT_FOUND' ||
    code === 'ACCOUNTING_ID_CONFLICT' ||
    code === 'IDEMPOTENCY_CONFLICT' ||
    code === 'TURN_NOT_OWNED' ||
    code === 'ATTEMPT_ALREADY_SETTLED' ||
    code === 'CLOSED'
  ) {
    return false;
  }
  const msg = errorMessage(err);
  const lower = msg.toLowerCase();
  const isInvalidParams = code === 'INVALID_PARAMS' || lower.includes('invalid_params');
  const mentionsSpendReconcile = lower.includes('spendreconciliationonly');
  const mentionsWatermarkOrMessages =
    lower.includes('execution side effects') ||
    lower.includes('messages') ||
    lower.includes('usage_watermark') ||
    lower.includes('watermark');
  return (
    (isInvalidParams && (mentionsSpendReconcile || mentionsWatermarkOrMessages)) ||
    (mentionsSpendReconcile && mentionsWatermarkOrMessages)
  );
}

/** Builds system `usage_watermark` boundary messages for one or more session watermarks. */
export function buildUsageWatermarkMessages(opts: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly leaseEpoch?: number;
  readonly watermarks: readonly UnconfirmedSpendSessionWatermark[];
}): BoundaryMessageInput[] {
  const scopePrefix = `msg:${opts.sessionId || 'replay'}:t${opts.turnId}:e${opts.leaseEpoch ?? 0}:watermark`;
  return opts.watermarks.map((wm, idx) => ({
    id: idx === 0 ? scopePrefix : `${scopePrefix}:${idx}`,
    role: 'system' as const,
    kind: 'usage_watermark',
    summary: '',
    tokenCount: 0,
    costCents: 0,
    meta: {
      usageOwnerSessionId: wm.sessionId,
      sessionCumulativeUsage: wm.usage,
    },
  }));
}

/**
 * Single SSOT for LKG rollback resilience on `spendReconciliationOnly: true` commits:
 * attempts commit with watermark messages first, and automatically retries once with
 * `messages: []` when an older Kernel rejects watermark-bearing messages.
 */
export async function commitSpendReconciliationWithLkgFallback(opts: {
  readonly client: Pick<BoundaryClient, 'commitBoundary'>;
  readonly payload: BoundaryRequest;
  readonly watermarkMessages?: readonly BoundaryMessageInput[];
  readonly forceEmptyMessages?: boolean;
  readonly onWatermarkStripped?: () => void;
}): Promise<BoundaryCommitReply> {
  const { client, payload, watermarkMessages, forceEmptyMessages = false, onWatermarkStripped } = opts;
  const hasWatermarks = Boolean(!forceEmptyMessages && watermarkMessages && watermarkMessages.length > 0);
  try {
    return await client.commitBoundary({
      ...payload,
      ...(forceEmptyMessages
        ? { messages: [] }
        : hasWatermarks
          ? { messages: [...watermarkMessages!] }
          : {}),
    });
  } catch (err) {
    if (hasWatermarks && isSpendReconciliationWatermarkRejectedError(err)) {
      onWatermarkStripped?.();
      return await client.commitBoundary({
        ...payload,
        messages: [],
      });
    }
    throw err;
  }
}

export function isValidLedgerEntry(parsed: unknown): parsed is UnconfirmedSpendLedgerEntry {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return false;
  if (obj.dbEpoch !== undefined && (typeof obj.dbEpoch !== 'string' || !obj.dbEpoch.trim())) return false;
  if (typeof obj.actorId !== 'string' || !obj.actorId.trim()) return false;
  if (typeof obj.turnId !== 'string' || !obj.turnId.trim()) return false;
  if (obj.leaseEpoch !== undefined && (!isNonNegSafeInt(obj.leaseEpoch) || obj.leaseEpoch <= 0)) {
    return false;
  }
  if (!isNonNegSafeInt(obj.totalCostCents)) return false;
  if (!Array.isArray(obj.spendItems) || obj.spendItems.length === 0) return false;
  const seenAccountingIds = new Set<string>();
  let sumCostCents = 0;
  for (const item of obj.spendItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const rec = item as Record<string, unknown>;
    if (typeof rec.accountingId !== 'string' || !rec.accountingId.trim()) return false;
    const trimmedId = rec.accountingId.trim();
    if (seenAccountingIds.has(trimmedId)) return false;
    seenAccountingIds.add(trimmedId);
    if (!isNonNegSafeInt(rec.costCents)) return false;
    if (rec.apiUsage !== undefined && !validApiSpendUsage(rec.apiUsage, rec.costCents)) return false;
    if (rec.inputTokens !== undefined && !isNonNegSafeInt(rec.inputTokens)) return false;
    if (rec.outputTokens !== undefined && !isNonNegSafeInt(rec.outputTokens)) return false;
    sumCostCents += rec.costCents;
  }
  if (sumCostCents !== obj.totalCostCents) return false;
  if (obj.sessionWatermarks !== undefined) {
    if (!Array.isArray(obj.sessionWatermarks)) return false;
    for (const wm of obj.sessionWatermarks) {
      if (!wm || typeof wm !== 'object' || Array.isArray(wm)) return false;
      const rec = wm as Record<string, unknown>;
      if (typeof rec.sessionId !== 'string' || !rec.sessionId.trim()) return false;
      if (normalizeSessionCumulativeUsage(rec.usage) === null) return false;
    }
  }
  return true;
}

export function normalizeAndValidateLedgerRecord(
  record: UnconfirmedSpendLedgerEntry,
): { ok: true; normalized: UnconfirmedSpendLedgerEntry } | { ok: false; error: string } {
  const dbEpoch = typeof record.dbEpoch === 'string' ? record.dbEpoch.trim() : undefined;
  if (record.dbEpoch !== undefined && !dbEpoch) {
    return { ok: false, error: 'Invalid ledger entry: dbEpoch must be a non-empty string' };
  }
  const actorId = typeof record.actorId === 'string' ? record.actorId.trim() : '';
  const turnId = typeof record.turnId === 'string' ? record.turnId.trim() : '';
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : '';
  if (!actorId) return { ok: false, error: 'Invalid ledger entry: actorId must be a non-empty string' };
  if (!turnId) return { ok: false, error: 'Invalid ledger entry: turnId must be a non-empty string' };
  if (record.leaseEpoch !== undefined && (!isNonNegSafeInt(record.leaseEpoch) || record.leaseEpoch <= 0)) {
    return { ok: false, error: 'Invalid ledger entry: leaseEpoch must be a positive safe integer' };
  }
  if (!isNonNegSafeInt(record.totalCostCents)) {
    return { ok: false, error: 'Invalid ledger entry: totalCostCents must be a non-negative safe integer' };
  }
  if (!Array.isArray(record.spendItems) || record.spendItems.length === 0) {
    return { ok: false, error: 'Invalid ledger entry: spendItems must be a non-empty array' };
  }
  const seenAccountingIds = new Set<string>();
  const normalizedItems: BoundarySpendAccountingItem[] = [];
  let sumCostCents = 0;
  for (const item of record.spendItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'Invalid ledger entry: spendItem must be an object' };
    }
    const accountingId = typeof item.accountingId === 'string' ? item.accountingId.trim() : '';
    if (!accountingId) {
      return { ok: false, error: 'Invalid ledger entry: spendItem accountingId must be non-empty' };
    }
    if (seenAccountingIds.has(accountingId)) {
      return { ok: false, error: `Invalid ledger entry: duplicate accountingId "${accountingId}"` };
    }
    seenAccountingIds.add(accountingId);
    if (!isNonNegSafeInt(item.costCents)) {
      return { ok: false, error: `Invalid ledger entry: costCents for "${accountingId}" must be a non-negative safe integer` };
    }
    if (item.apiUsage !== undefined && !validApiSpendUsage(item.apiUsage, item.costCents)) {
      return { ok: false, error: `Invalid ledger entry: invalid API usage for "${accountingId}"` };
    }
    if (item.inputTokens !== undefined && !isNonNegSafeInt(item.inputTokens)) {
      return { ok: false, error: `Invalid ledger entry: inputTokens for "${accountingId}" must be a non-negative safe integer` };
    }
    if (item.outputTokens !== undefined && !isNonNegSafeInt(item.outputTokens)) {
      return { ok: false, error: `Invalid ledger entry: outputTokens for "${accountingId}" must be a non-negative safe integer` };
    }
    sumCostCents += item.costCents;
    const kind = item.kind === 'discarded_stale' || item.kind === 'auto_compact' ? item.kind : 'main';
    normalizedItems.push({
      accountingId,
      kind,
      costCents: item.costCents,
      ...(item.apiUsage ? { apiUsage: item.apiUsage } : {}),
      ...(item.inputTokens !== undefined ? { inputTokens: item.inputTokens } : {}),
      ...(item.outputTokens !== undefined ? { outputTokens: item.outputTokens } : {}),
    });
  }
  if (sumCostCents !== record.totalCostCents) {
    return {
      ok: false,
      error: `Invalid ledger entry: totalCostCents (${record.totalCostCents}) !== sum(spendItems.costCents) (${sumCostCents})`,
    };
  }
  const reservationId = typeof record.reservationId === 'string' && record.reservationId.trim()
    ? record.reservationId.trim()
    : undefined;
  const usageOwnerSessionId = typeof record.usageOwnerSessionId === 'string' && record.usageOwnerSessionId.trim()
    ? record.usageOwnerSessionId.trim()
    : undefined;
  const normalizedSingleUsage =
    usageOwnerSessionId && record.sessionCumulativeUsage !== undefined
      ? normalizeSessionCumulativeUsage(record.sessionCumulativeUsage)
      : null;
  if (usageOwnerSessionId && record.sessionCumulativeUsage !== undefined && normalizedSingleUsage === null) {
    return {
      ok: false,
      error: `Invalid ledger entry: sessionCumulativeUsage for "${usageOwnerSessionId}" is invalid`,
    };
  }
  let normalizedWatermarks: UnconfirmedSpendSessionWatermark[] | undefined;
  if (record.sessionWatermarks !== undefined) {
    if (!Array.isArray(record.sessionWatermarks)) {
      return { ok: false, error: 'Invalid ledger entry: sessionWatermarks must be an array' };
    }
    const bySession = new Map<string, SessionCumulativeUsage>();
    if (usageOwnerSessionId && normalizedSingleUsage) {
      bySession.set(usageOwnerSessionId, normalizedSingleUsage);
    }
    for (const wm of record.sessionWatermarks) {
      if (!wm || typeof wm !== 'object' || Array.isArray(wm)) {
        return { ok: false, error: 'Invalid ledger entry: sessionWatermark entry must be an object' };
      }
      const sid = typeof wm.sessionId === 'string' ? wm.sessionId.trim() : '';
      if (!sid) {
        return { ok: false, error: 'Invalid ledger entry: sessionWatermark sessionId must be non-empty' };
      }
      const usage = normalizeSessionCumulativeUsage(wm.usage);
      if (usage === null) {
        return { ok: false, error: `Invalid ledger entry: sessionWatermark usage for "${sid}" is invalid` };
      }
      bySession.set(sid, usage);
    }
    if (bySession.size > 0) {
      normalizedWatermarks = Array.from(bySession.entries())
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([sid, usage]) => ({ sessionId: sid, usage }));
    }
  }
  return {
    ok: true,
    normalized: {
      version: 1,
      recordedAt: record.recordedAt,
      source: record.source,
      ...(dbEpoch ? { dbEpoch } : {}),
      actorId,
      sessionId,
      turnId,
      ...(record.leaseEpoch !== undefined ? { leaseEpoch: record.leaseEpoch } : {}),
      ...(reservationId ? { reservationId } : {}),
      totalCostCents: record.totalCostCents,
      spendItems: normalizedItems,
      ...(usageOwnerSessionId && normalizedSingleUsage
        ? { usageOwnerSessionId, sessionCumulativeUsage: normalizedSingleUsage }
        : {}),
      ...(normalizedWatermarks && normalizedWatermarks.length > 0
        ? { sessionWatermarks: normalizedWatermarks }
        : {}),
      error: record.error,
    },
  };
}

export function isValidQuarantinedPayload(parsed: unknown): parsed is {
  version: 1;
  quarantinedAt: number;
  quarantineReason: string;
  entry: UnconfirmedSpendLedgerEntry;
} {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return false;
  if (typeof obj.quarantinedAt !== 'number' || !Number.isFinite(obj.quarantinedAt)) return false;
  if (typeof obj.quarantineReason !== 'string' || !obj.quarantineReason.trim()) return false;
  return isValidLedgerEntry(obj.entry);
}

function canonicalizeSpendItemForHash(
  item: BoundarySpendAccountingItem,
) {
  const accountingId = item.accountingId.trim();
  const kind = item.kind === 'discarded_stale' || item.kind === 'auto_compact' ? item.kind : 'main';
  const costCents = isNonNegSafeInt(item.costCents) ? item.costCents : 0;
  const inputTokens = isNonNegSafeInt(item.inputTokens) ? item.inputTokens : null;
  const outputTokens = isNonNegSafeInt(item.outputTokens) ? item.outputTokens : null;
  return [accountingId, kind, costCents, inputTokens, outputTokens, ...apiSpendIdentity(item?.apiUsage)];
}

export function buildEntryIdentityKey(
  entry: Pick<
    UnconfirmedSpendLedgerEntry,
    'actorId' | 'turnId' | 'leaseEpoch' | 'reservationId' | 'totalCostCents' | 'spendItems' | 'dbEpoch'
  >,
): string {
  const canonicalItems = entry.spendItems
    .map(canonicalizeSpendItemForHash)
    .sort((a, b) => {
      const sa = JSON.stringify(a);
      const sb = JSON.stringify(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
  const totalCostCents = isNonNegSafeInt(entry.totalCostCents) ? entry.totalCostCents : 0;
  return JSON.stringify([
    entry.actorId.trim(),
    entry.turnId.trim(),
    entry.leaseEpoch ?? null,
    entry.reservationId?.trim() || null,
    entry.dbEpoch?.trim() || null,
    totalCostCents,
    canonicalItems,
  ]);
}

export function computeEntryHash(identityKey: string): string {
  return crypto.createHash('sha256').update(identityKey).digest('hex');
}

export function buildReplayIdempotencyKey(entry: UnconfirmedSpendLedgerEntry): string {
  const hash = computeEntryHash(buildEntryIdentityKey(entry));
  const safeActor = entry.actorId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  const epochSuffix = entry.dbEpoch?.trim() ? `:epoch:${entry.dbEpoch.trim()}` : '';
  return `spend-reconcile:${safeActor}:${hash}${epochSuffix}`;
}
