import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { chatStopScope, redactSecrets, redactSecretValue } from '../../../../../platform/src/index.ts';
import type { ActiveTurn } from '../../../scheduler/turn-scheduler.ts';
import { writeTraceBlobAtomic, type WrittenTraceBlob } from '../../../store/cas.ts';
import type { GroupCommitTx } from '../../../store/group-commit.ts';
import {
  extractInboxPayloadText,
  isCanonicalActorStatus,
  isTerminalActorStatus,
  normalizeReadUrgency,
  RUNNER_FAILURE_STATUS_LINE_RE,
  DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS,
} from '../../../store/schema.ts';
import { indexMessageMetaInTx, type PreExtractedDeliverableBody } from '../../../store/search-index-writer.ts';
import {
  apiSpendIdentity,
  batchLoadSyncOwnerReportSeqsByTurnIds,
  type ContextBlob,
  isOwnerInboxMessage,
  ownerInboxSqlPredicate,
  isReservedOwnerInboxKind,
  isTrustedOwnerSenderId,
} from '../../../../../store/src/index.ts';
import type { BoundaryMessageInput, BoundaryQuarantineInput, BoundaryRequest } from '../../types.ts';
import { FAULT_DOMAINS, type FaultDomain } from '../../../scheduler/engine-health.ts';
import { execActorQuarantine } from '../actors-state.ts';
import {
  assertMessageOwnership,
  assertTraceOwnership,
  deactivateActorViewEntriesAndUnpin,
  makeCodedError,
  makeInvalidParams,
  sanitizePersistedAttachments,
  unpinTraceIfUnreferenced,
  type KernelHandlerContext,
} from '../handler-context.ts';
import { recordApiSpend } from '../api-spend.ts';
import { execInboxPost } from '../context.ts';
import { extractStepFrictionRecord } from '../step-friction.ts';
import { execIssueMutation } from '../issues.ts';
import {
  makePermissionDeniedError,
  requirePlatformCaller,
  type KernelCallerIdentity,
} from '../subtree-authz.ts';
import {
  assertRunningTurnAttemptInTx,
  isValidExecutionIdentity,
  recordTurnAttemptBoundaryProgressInTx,
} from '../../../scheduler/turn-attempts.ts';

const boundaryCallerMap = new WeakMap<BoundaryRequest, KernelCallerIdentity>();

const SPEND_RECONCILE_EPOCH_MARKER = ':epoch:';

function readKernelDbEpoch(db: DatabaseSync): string | undefined {
  try {
    const row = db
      .prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch' LIMIT 1")
      .get() as { val?: unknown } | undefined;
    const epoch = typeof row?.val === 'string' ? row.val.trim() : '';
    return epoch || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Replay idempotency keys carry the ledger record's workspace epoch.  Checking
 * that marker in the same serialized Kernel transaction closes the reset-vs-
 * replay race that a runner-side file probe alone cannot fence.
 */
export function assertSpendReconciliationEpoch(db: DatabaseSync, boundary: BoundaryRequest): void {
  if (boundary.spendReconciliationOnly !== true || typeof boundary.idempotencyKey !== 'string') return;
  if (
    !boundary.idempotencyKey.startsWith('spend-reconcile:') &&
    !boundary.idempotencyKey.startsWith('acct-fallback:')
  ) return;
  const marker = boundary.idempotencyKey.indexOf(SPEND_RECONCILE_EPOCH_MARKER);
  if (marker < 0) return;
  const expected = boundary.idempotencyKey.slice(marker + SPEND_RECONCILE_EPOCH_MARKER.length).split(':', 1)[0]?.trim();
  if (!expected) return;
  const current = readKernelDbEpoch(db);
  if (current && current !== expected) {
    throw makeCodedError(
      'DB_EPOCH_MISMATCH',
      `Spend reconciliation record belongs to db_epoch=${expected}, current workspace is db_epoch=${current}`,
      { expectedDbEpoch: expected, currentDbEpoch: current },
    );
  }
}

export function attachBoundaryCaller(
  boundary: BoundaryRequest,
  caller: KernelCallerIdentity,
): BoundaryRequest {
  const scoped: BoundaryRequest = { ...boundary };
  boundaryCallerMap.set(scoped, caller);
  return scoped;
}

export function computeCanonicalSpendPayloadHash(
  boundary: Pick<BoundaryRequest, 'actorId' | 'reservationId' | 'spendItems'>,
): string | null {
  if (!Array.isArray(boundary.spendItems) || boundary.spendItems.length === 0) return null;
  const canonicalItems = boundary.spendItems
    .map((item) => {
      const accountingId = typeof item?.accountingId === 'string' ? item.accountingId.trim() : '';
      const kind = item?.kind === 'discarded_stale' || item?.kind === 'auto_compact' ? item.kind : 'main';
      const costCents = toStrictNonNegInt(item?.costCents);
      const inputTokens = item?.inputTokens !== undefined ? toStrictNonNegInt(item.inputTokens) : null;
      const outputTokens = item?.outputTokens !== undefined ? toStrictNonNegInt(item.outputTokens) : null;
      return [accountingId, kind, costCents, inputTokens, outputTokens, ...apiSpendIdentity(item?.apiUsage)] as const;
    })
    .sort((a, b) => {
      const sa = JSON.stringify(a);
      const sb = JSON.stringify(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([boundary.actorId.trim(), boundary.reservationId ?? null, canonicalItems]))
    .digest('hex');
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ALLOWED_TRACE_CODECS = new Set<'raw' | 'zstd'>(['raw', 'zstd']);

interface ValidatedBoundaryQuarantine {
  reason: string;
  fatal: boolean;
  effectiveBackoffMs: number | undefined;
  countTowardsGlobalCb?: boolean;
  faultDomain?: FaultDomain;
  provider?: string;
}

export function validateBoundaryQuarantine(raw: unknown, now: number): ValidatedBoundaryQuarantine {
  if (!isPlainBoundaryObj(raw)) {
    throw makeInvalidParams('boundary.commit requires "boundary.quarantine" to be a plain object');
  }
  const q = raw as Partial<BoundaryQuarantineInput>;
  const reason = typeof q.reason === 'string' ? q.reason.trim() : '';
  if (!reason) {
    throw makeInvalidParams('boundary.commit quarantine requires non-empty string "reason"');
  }
  if (q.fatal !== undefined && typeof q.fatal !== 'boolean') {
    throw makeInvalidParams('boundary.commit quarantine "fatal" must be a boolean');
  }
  if (q.backoffMs !== undefined && (typeof q.backoffMs !== 'number' || !Number.isFinite(q.backoffMs) || q.backoffMs < 0)) {
    throw makeInvalidParams('boundary.commit quarantine "backoffMs" must be a finite non-negative number');
  }
  if (
    q.quarantineUntil !== undefined &&
    (typeof q.quarantineUntil !== 'number' || !Number.isFinite(q.quarantineUntil) || q.quarantineUntil <= 0)
  ) {
    throw makeInvalidParams('boundary.commit quarantine "quarantineUntil" must be a finite positive epoch ms');
  }
  if (q.countTowardsGlobalCb !== undefined && typeof q.countTowardsGlobalCb !== 'boolean') {
    throw makeInvalidParams('boundary.commit quarantine "countTowardsGlobalCb" must be a boolean');
  }
  // Legacy actor_error must stay local and never trip the provider circuit breaker.
  const faultDomain = raw.faultDomain === 'actor_error' ? 'local_infra' : q.faultDomain;
  if (faultDomain !== undefined && !FAULT_DOMAINS.includes(faultDomain)) {
    throw makeInvalidParams(`boundary.commit quarantine "faultDomain" must be one of ${FAULT_DOMAINS.join(', ')}`);
  }
  if (q.provider !== undefined && typeof q.provider !== 'string') {
    throw makeInvalidParams('boundary.commit quarantine "provider" must be a string');
  }
  const fatal = Boolean(q.fatal);
  let effectiveBackoffMs: number | undefined;
  if (fatal) {
    effectiveBackoffMs = 0;
  } else {
    const fromDuration = q.backoffMs !== undefined ? Math.floor(q.backoffMs) : undefined;
    const fromUntil = q.quarantineUntil !== undefined ? Math.max(0, Math.ceil(q.quarantineUntil - now)) : undefined;
    if (fromDuration !== undefined && fromUntil !== undefined) {
      effectiveBackoffMs = Math.max(fromDuration, fromUntil);
    } else if (fromUntil !== undefined) {
      effectiveBackoffMs = fromUntil;
    } else if (fromDuration !== undefined) {
      effectiveBackoffMs = fromDuration;
    }
  }
  return {
    reason,
    fatal,
    effectiveBackoffMs,
    ...(q.countTowardsGlobalCb !== undefined ? { countTowardsGlobalCb: q.countTowardsGlobalCb } : {}),
    ...(faultDomain !== undefined ? { faultDomain } : {}),
    ...(q.provider !== undefined ? { provider: q.provider } : {}),
  };
}

type ValidatedBoundaryTrace = NonNullable<BoundaryRequest['traces']>[number] & {
  id: string;
  sha256: string;
  codec: 'raw' | 'zstd';
};

// Only the small digest list crosses the boundary. Register it in the same
// transaction as the assistant row so a failed commit cannot leak index rows.
// Context manifests are diagnostic detail. They remain authorized by
// trace_context_refs, while the CAS byte quota is allowed to reclaim their
// blobs. A user can explicitly pin a context trace through the normal trace
// pin operation, which updates `pinned` after this insert.
export function indexContextBlobs(ctx: KernelHandlerContext, msg: BoundaryMessageInput, now: number): void {
  const blobs = msg.contextBlobs;
  if (blobs === undefined) return;
  if (msg.role !== 'assistant' || !Array.isArray(blobs) ||
      !blobs.some(blob => blob?.sha256 === msg.meta?.contextManifestCasSha256)) {
    throw makeInvalidParams('Invalid turn context manifest');
  }
  const db = ctx.db.raw;
  const unique = new Map<string, ContextBlob>();
  for (const blob of blobs) {
    if (!blob || typeof blob.sha256 !== 'string' || !SHA256_HEX_RE.test(blob.sha256)) {
      throw makeInvalidParams('Invalid turn context digest');
    }
    // Preserve the prior last-write-wins behavior if an untrusted caller sends
    // duplicate digests with different size metadata.
    unique.set(blob.sha256, blob);
  }
  // Validate and deduplicate first, then issue bounded multi-row statements.
  // The previous loop invoked two SQLite statements per historical blob. A
  // long API step still retains the same reference rows for trace reads and GC,
  // but the single-writer transaction now crosses the boundary in O(batches)
  // statements instead of O(blobs).
  db.prepare('DELETE FROM trace_context_refs WHERE message_id = ?').run(msg.id);
  const entries = [...unique.values()];
  const batchSize = 256;
  for (let offset = 0; offset < entries.length; offset += batchSize) {
    const batch = entries.slice(offset, offset + batchSize);
    const values = batch.map(() => '(?, ?, ?, ?, \'zstd\', ?, ?, 0)').join(', ');
    const params: Array<string | number> = [];
    for (const blob of batch) {
      params.push(
        `context:${blob.sha256}`,
        blob.sha256,
        toStrictNonNegInt(blob.bytes),
        toStrictNonNegInt(blob.compressedBytes),
        now,
        now + DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS,
      );
    }
    db.prepare(`INSERT INTO trace_index
      (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
      VALUES ${values}
      ON CONFLICT(id) DO UPDATE SET
        sha256 = excluded.sha256,
        bytes = excluded.bytes,
        compressed_bytes = excluded.compressed_bytes,
        codec = excluded.codec,
        expires_at = CASE WHEN trace_index.pinned = 1 THEN NULL ELSE excluded.expires_at END`).run(...params);
  }
  for (let offset = 0; offset < entries.length; offset += batchSize) {
    const batch = entries.slice(offset, offset + batchSize);
    const values = batch.map(() => '(?, ?)').join(', ');
    const params: string[] = [];
    for (const blob of batch) params.push(msg.id, blob.sha256);
    db.prepare(`INSERT OR IGNORE INTO trace_context_refs (message_id, sha256) VALUES ${values}`).run(...params);
  }
}

export function validateBoundaryTrace(tr: unknown): ValidatedBoundaryTrace {
  if (!isPlainBoundaryObj(tr)) {
    throw makeInvalidParams('boundary.commit requires each trace entry to be a plain object');
  }
  const id = typeof tr.id === 'string' ? tr.id.trim() : '';
  if (!id) {
    throw makeInvalidParams('boundary.commit trace entry requires non-empty string "id"');
  }
  if (typeof tr.sha256 !== 'string' || !SHA256_HEX_RE.test(tr.sha256)) {
    throw makeInvalidParams(
      `boundary.commit trace "${id}" has invalid sha256 (must be 64 lowercase hex characters)`,
    );
  }
  const rawCodec = tr.codec === undefined ? 'zstd' : tr.codec;
  if (typeof rawCodec !== 'string' || !ALLOWED_TRACE_CODECS.has(rawCodec as 'raw' | 'zstd')) {
    throw makeInvalidParams(
      `boundary.commit trace "${id}" has invalid codec ${JSON.stringify(tr.codec)} (must be "raw" or "zstd")`,
    );
  }
  return {
    id,
    sha256: tr.sha256,
    bytes: tr.bytes as number,
    ...(tr.compressedBytes !== undefined ? { compressedBytes: tr.compressedBytes as number } : {}),
    codec: rawCodec as 'raw' | 'zstd',
    ...(tr.expiresAt !== undefined ? { expiresAt: tr.expiresAt as number | null } : {}),
    ...(tr.pinned !== undefined ? { pinned: Boolean(tr.pinned) } : {}),
  };
}

export function isPlainBoundaryObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Defense-in-depth integer coercion for SQLite `STRICT` `INTEGER` columns
 * (`actors.spent_cents`, `messages_meta.cost_cents`, `messages_meta.token_count`,
 * `view_entries.token_count`, `trace_index.bytes`, `trace_index.compressed_bytes`, etc.)
 * so floats, NaN, Infinity, or negative numbers can never abort a boundary commit.
 */
export function toStrictNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(value)));
}

export function toOptionalStrictNonNegInt(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  return toStrictNonNegInt(value);
}

export function toPositiveSafeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

export function hasReservedBgTaskKind(msg: { kind?: unknown; payload?: unknown }): boolean {
  if (typeof msg.kind === 'string' && msg.kind.trim().toLowerCase().startsWith('bg_task.')) return true;
  if (isPlainBoundaryObj(msg.payload)) {
    const pk = msg.payload.kind;
    if (typeof pk === 'string' && pk.trim().toLowerCase().startsWith('bg_task.')) return true;
  } else if (typeof msg.payload === 'string' && msg.payload.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(msg.payload) as unknown;
      if (isPlainBoundaryObj(parsed) && typeof parsed.kind === 'string' && parsed.kind.trim().toLowerCase().startsWith('bg_task.')) {
        return true;
      }
    } catch {
      // Ignore non-JSON payloads
    }
  }
  return false;
}

export function assertBoundaryCommitAuthorized(
  db: DatabaseSync,
  boundary: BoundaryRequest,
  caller?: KernelCallerIdentity,
): void {
  const resolvedCaller = requirePlatformCaller(db, caller, 'boundary.commit');
  if (!resolvedCaller) return;
  if (!isPlainBoundaryObj(boundary)) {
    throw makePermissionDeniedError('PERMISSION_DENIED: invalid boundary.commit payload');
  }

  if (Array.isArray(boundary.outboundInbox) && boundary.outboundInbox.length > 0) {
    for (const msg of boundary.outboundInbox) {
      if (!isPlainBoundaryObj(msg)) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" sent invalid outboundInbox entry via boundary.commit`,
        );
      }
      const senderId = typeof msg.senderId === 'string' ? msg.senderId.trim() : '';
      if (isReservedOwnerInboxKind(msg.kind) || isTrustedOwnerSenderId(senderId)) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot post owner inbox message (sender="${senderId}", kind="${String(msg.kind ?? '')}") via boundary.commit`,
        );
      }
      if (hasReservedBgTaskKind(msg)) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot post reserved bg_task kind "${String(msg.kind ?? '')}" via boundary.commit`,
        );
      }
    }
  }
}

export function getBoundaryCaller(boundary: BoundaryRequest): KernelCallerIdentity | undefined { return boundaryCallerMap.get(boundary); }
