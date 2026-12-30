import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { chatStopScope, redactSecrets, redactSecretValue } from '../../../../platform/src/index.ts';
import type { ActiveTurn } from '../../scheduler/turn-scheduler.ts';
import { writeTraceBlobAtomic, type WrittenTraceBlob } from '../../store/cas.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import {
  extractInboxPayloadText,
  isCanonicalActorStatus,
  isTerminalActorStatus,
  normalizeReadUrgency,
  RUNNER_FAILURE_STATUS_LINE_RE,
  DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS,
} from '../../store/schema.ts';
import { indexMessageMetaInTx, type PreExtractedDeliverableBody } from '../../store/search-index-writer.ts';
import {
  apiSpendIdentity,
  batchLoadSyncOwnerReportSeqsByTurnIds,
  type ContextBlob,
  isOwnerInboxMessage,
  ownerInboxSqlPredicate,
  isReservedOwnerInboxKind,
  isTrustedOwnerSenderId,
} from '../../../../store/src/index.ts';
import type { BoundaryMessageInput, BoundaryQuarantineInput, BoundaryRequest } from '../types.ts';
import { FAULT_DOMAINS, type FaultDomain } from '../../scheduler/engine-health.ts';
import { execActorQuarantine } from './actors-state.ts';
import {
  assertMessageOwnership,
  assertTraceOwnership,
  deactivateActorViewEntriesAndUnpin,
  makeCodedError,
  makeInvalidParams,
  sanitizePersistedAttachments,
  unpinTraceIfUnreferenced,
  type KernelHandlerContext,
} from './handler-context.ts';
import { recordApiSpend } from './api-spend.ts';
import { execInboxPost } from './context.ts';
import { extractStepFrictionRecord } from './step-friction.ts';
import { execIssueMutation } from './issues.ts';
import {
  makePermissionDeniedError,
  requirePlatformCaller,
  type KernelCallerIdentity,
} from './subtree-authz.ts';
import {
  assertRunningTurnAttemptInTx,
  isValidExecutionIdentity,
  recordTurnAttemptBoundaryProgressInTx,
} from '../../scheduler/turn-attempts.ts';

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
function assertSpendReconciliationEpoch(db: DatabaseSync, boundary: BoundaryRequest): void {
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

function computeCanonicalSpendPayloadHash(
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

function validateBoundaryQuarantine(raw: unknown, now: number): ValidatedBoundaryQuarantine {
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
function indexContextBlobs(ctx: KernelHandlerContext, msg: BoundaryMessageInput, now: number): void {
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

function validateBoundaryTrace(tr: unknown): ValidatedBoundaryTrace {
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

function isPlainBoundaryObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Defense-in-depth integer coercion for SQLite `STRICT` `INTEGER` columns
 * (`actors.spent_cents`, `messages_meta.cost_cents`, `messages_meta.token_count`,
 * `view_entries.token_count`, `trace_index.bytes`, `trace_index.compressed_bytes`, etc.)
 * so floats, NaN, Infinity, or negative numbers can never abort a boundary commit.
 */
function toStrictNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(value)));
}

function toOptionalStrictNonNegInt(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  return toStrictNonNegInt(value);
}

function toPositiveSafeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

function hasReservedBgTaskKind(msg: { kind?: unknown; payload?: unknown }): boolean {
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

const ALLOWED_WATERMARK_META_KEYS = new Set(['usageOwnerSessionId', 'sessionCumulativeUsage']);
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

function isNonNegFiniteNumber(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isPureUsageWatermarkMessage(msg: BoundaryMessageInput | null | undefined): boolean {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role !== 'system' || msg.kind !== 'usage_watermark') return false;
  if (msg.traceId !== undefined && msg.traceId !== null) return false;
  if (typeof msg.summary === 'string' && msg.summary.length > 0) return false;
  if (msg.summary !== undefined && typeof msg.summary !== 'string') return false;
  if (msg.tokenCount !== undefined && msg.tokenCount !== 0) return false;
  if (msg.costCents !== undefined && msg.costCents !== 0) return false;
  if (!isPlainBoundaryObj(msg.meta)) return false;
  const metaKeys = Object.keys(msg.meta);
  if (metaKeys.length === 0) return false;
  for (const key of metaKeys) {
    if (!ALLOWED_WATERMARK_META_KEYS.has(key)) return false;
  }
  const ownerSid = msg.meta.usageOwnerSessionId;
  if (typeof ownerSid !== 'string' || ownerSid.trim().length === 0) return false;
  const cumulative = msg.meta.sessionCumulativeUsage;
  if (!isPlainBoundaryObj(cumulative)) return false;
  const usageKeys = Object.keys(cumulative);
  if (usageKeys.length === 0) return false;
  for (const key of usageKeys) {
    if (!ALLOWED_WATERMARK_USAGE_KEYS.has(key)) return false;
    const val = cumulative[key];
    if (key === 'costEstimated') {
      if (typeof val !== 'boolean') return false;
    } else if (val !== undefined && !isNonNegFiniteNumber(val)) {
      return false;
    }
  }
  return true;
}

function isFailureBoundaryMessage(msg: BoundaryMessageInput): boolean {
  if (msg.kind === 'error' || msg.kind === 'turn_interrupted') return true;
  const meta = msg.meta;
  if (!meta) return false;
  if (meta.failed === true || meta.aborted === true || meta.timedOut === true) return true;
  if (meta.accountFatal !== undefined && meta.accountFatal !== null) return true;
  return false;
}

function shouldClearRunnerFailureStatusLine(
  boundary: BoundaryRequest,
  effectiveActorStatus: string | undefined,
): boolean {
  const status = effectiveActorStatus ?? boundary.actorStatus;
  if (isTerminalActorStatus(status)) {
    return true;
  }
  if (status !== 'idle') {
    return false;
  }
  if (boundary.messages?.some(isFailureBoundaryMessage)) {
    return false;
  }
  return Boolean(
    (boundary.messages && boundary.messages.some((m) => !isPureUsageWatermarkMessage(m))) ||
      (boundary.viewEntries && boundary.viewEntries.length > 0) ||
      (boundary.drainInboxSeqs && boundary.drainInboxSeqs.length > 0) ||
      (boundary.outboundInbox && boundary.outboundInbox.length > 0) ||
      (boundary.issueMutations && boundary.issueMutations.length > 0) ||
      (boundary.waits && boundary.waits.length > 0),
  );
}

function nonNegFinite(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

export interface PreExternalizedMessageSteps {
  readonly blob: WrittenTraceBlob;
  readonly stepsCount: number;
  readonly stepFriction: ReturnType<typeof extractStepFrictionRecord>;
}

/**
 * Performs JSON serialization, zstd compression, atomic CAS writes, and step-friction
 * extraction strictly OUTSIDE SQLite `BEGIN IMMEDIATE` so boundary commits never block
 * the single-writer lock on CPU compression or disk I/O.
 */
export function preExternalizeBoundarySteps(
  ctx: KernelHandlerContext,
  boundary: BoundaryRequest,
  now: number = Date.now(),
): Map<string, PreExternalizedMessageSteps> {
  const out = new Map<string, PreExternalizedMessageSteps>();
  if (!ctx.tracesDir || !Array.isArray(boundary.messages) || boundary.messages.length === 0) {
    return out;
  }
  if (boundary.idempotencyKey) {
    try {
      if (ctx.stmts.stmtSelectBatchIdem.get(boundary.idempotencyKey)) {
        return out;
      }
    } catch {
      // Fall through safely if DB is unavailable
    }
  }
  for (const msg of boundary.messages) {
    if (!msg || typeof msg.id !== 'string' || !msg.meta || !Array.isArray(msg.meta.steps) || msg.meta.steps.length === 0) {
      continue;
    }
    try {
      const steps = redactSecretValue(msg.meta.steps);
      const serialized = JSON.stringify(steps);
      const blob = writeTraceBlobAtomic(ctx.tracesDir, serialized, now);
      out.set(msg.id, {
        blob,
        stepsCount: steps.length,
        stepFriction: extractStepFrictionRecord(steps),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(
        `[leaf-kernel] preExternalizeBoundarySteps failed for ${msg.id}; will fallback inline: ${reason}`,
      );
    }
  }
  return out;
}

function externalizeMessageSteps(
  ctx: KernelHandlerContext,
  msgId: string,
  meta: Record<string, unknown>,
  now: number,
  preExternalized?: ReadonlyMap<string, PreExternalizedMessageSteps>,
): Record<string, unknown> {
  if (!ctx.tracesDir || !Array.isArray(meta.steps) || meta.steps.length === 0) {
    return meta;
  }
  const steps = meta.steps;
  try {
    const pre = preExternalized?.get(msgId);
    const redactedSteps = pre ? null : redactSecretValue(steps);
    const blob = pre ? pre.blob : writeTraceBlobAtomic(ctx.tracesDir, JSON.stringify(redactedSteps), now);
    const stepsCount = pre ? pre.stepsCount : redactedSteps!.length;
    const stepFriction = pre ? pre.stepFriction : extractStepFrictionRecord(redactedSteps!);
    ctx.stmts.stmtUpsertTrace.run(
      `steps:${msgId}`,
      blob.sha256,
      toStrictNonNegInt(blob.bytes),
      toStrictNonNegInt(blob.compressedBytes),
      blob.codec,
      now,
      ctx.traceRetentionMs > 0 ? now + ctx.traceRetentionMs : null,
      0,
    );
    const nextMeta: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(meta)) {
      if (k === 'steps') continue;
      nextMeta[k] = v;
    }
    nextMeta.stepsCasSha256 = blob.sha256;
    nextMeta.stepsCount = stepsCount;
    nextMeta.stepFriction = stepFriction;
    return nextMeta;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `[leaf-kernel] externalizeMessageSteps failed for ${msgId}; keeping inline steps: ${reason}`,
    );
    return meta;
  }
}

function normalizeMessageMeta(
  role: string,
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  let nextMeta: Record<string, unknown> = meta;
  if (Array.isArray(meta.attachments) && meta.attachments.length > 0) {
    nextMeta = { ...nextMeta, attachments: sanitizePersistedAttachments(meta.attachments) };
  }
  if (Array.isArray(meta.images) && meta.images.length > 0) {
    nextMeta = { ...nextMeta, images: sanitizePersistedAttachments(meta.images) };
  }
  if (role !== 'assistant') return nextMeta;
  const existingUsage =
    nextMeta.usage && typeof nextMeta.usage === 'object' && !Array.isArray(nextMeta.usage)
      ? (nextMeta.usage as Record<string, unknown>)
      : undefined;
  const inputTokens = nonNegFinite(existingUsage?.inputTokens ?? nextMeta.inputTokens);
  const outputTokens = nonNegFinite(existingUsage?.outputTokens ?? nextMeta.outputTokens);
  const cacheReadTokens = nonNegFinite(existingUsage?.cacheReadTokens ?? nextMeta.cacheReadTokens);
  const cacheWriteTokens = nonNegFinite(existingUsage?.cacheWriteTokens ?? nextMeta.cacheWriteTokens);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return nextMeta;
  }
  const inTok = inputTokens ?? 0;
  const outTok = outputTokens ?? 0;
  const crTok = cacheReadTokens ?? 0;
  const cwTok = cacheWriteTokens ?? 0;
  const totalTokens = nonNegFinite(existingUsage?.totalTokens) ?? inTok + outTok;
  const usageContextTokens = nonNegFinite(existingUsage?.contextTokens);
  const topContextTokens = nonNegFinite(nextMeta.contextTokens);
  const resolvedContextTokens =
    usageContextTokens !== undefined && usageContextTokens > 0
      ? usageContextTokens
      : topContextTokens !== undefined && topContextTokens > 0
        ? topContextTokens
        : undefined;
  const hasPositiveContext = resolvedContextTokens !== undefined && resolvedContextTokens > 0;
  const { contextTokens: _rawTopCtx, ...restNextMeta } = nextMeta;
  const { contextTokens: _rawUsageCtx, ...restExistingUsage } = existingUsage ?? {};
  return {
    ...restNextMeta,
    ...(hasPositiveContext ? { contextTokens: resolvedContextTokens } : {}),
    usage: {
      ...restExistingUsage,
      inputTokens: inTok,
      outputTokens: outTok,
      cacheReadTokens: crTok,
      cacheWriteTokens: cwTok,
      totalTokens,
      ...(hasPositiveContext ? { contextTokens: resolvedContextTokens } : {}),
    },
  };
}

function extractInboxMirrorSeqForActor(actorId: string, entryId: string): number | null {
  const prefix = `inbox:${actorId}:`;
  if (!entryId.startsWith(prefix)) return null;
  const raw = entryId.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const seq = Number(raw);
  return Number.isSafeInteger(seq) ? seq : null;
}

function extractMessageInboxSeq(actorId: string, msg: BoundaryMessageInput): number | null {
  if (msg.role !== 'user') return null;
  const metaSeq = msg.meta?.inboxSeq;
  if (typeof metaSeq === 'number' && Number.isSafeInteger(metaSeq) && metaSeq > 0) {
    return metaSeq;
  }
  return extractInboxMirrorSeqForActor(actorId, msg.id);
}

function extractMidTurnUpdateInboxSeq(actorId: string, update: unknown): number | null {
  if (!isPlainBoundaryObj(update)) return null;
  const seq = update.seq;
  if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0) {
    return seq;
  }
  if (typeof update.id === 'string') {
    return extractInboxMirrorSeqForActor(actorId, update.id);
  }
  return null;
}

/**
 * R71 #1: Suppress inbox-mirror messages, view entries, and mid-turn injected snippets
 * whose backing `inbox` row was deleted by `history.delete` while the turn was in flight.
 * Runs inside the single-writer SQLite transaction so deletion and commit are strictly atomic.
 */
function filterDeletedInboxBoundaryEntries(
  db: DatabaseSync,
  boundary: BoundaryRequest,
): {
  messages: BoundaryMessageInput[];
  viewEntries: NonNullable<BoundaryRequest['viewEntries']>;
  suppressedTraceIds: Set<string>;
} {
  const rawMessages = boundary.messages ?? [];
  const rawViewEntries = boundary.viewEntries ?? [];
  if (rawMessages.length === 0 && rawViewEntries.length === 0) {
    return { messages: rawMessages, viewEntries: rawViewEntries, suppressedTraceIds: new Set() };
  }

  const candidateSeqs = new Set<number>();
  for (const msg of rawMessages) {
    const seq = extractMessageInboxSeq(boundary.actorId, msg);
    if (seq !== null) candidateSeqs.add(seq);
    if (Array.isArray(msg.meta?.midTurnUserUpdates)) {
      for (const update of msg.meta.midTurnUserUpdates) {
        const uSeq = extractMidTurnUpdateInboxSeq(boundary.actorId, update);
        if (uSeq !== null) candidateSeqs.add(uSeq);
      }
    }
  }
  for (const ve of rawViewEntries) {
    if (ve.entryKind === 'user') {
      const seq = extractInboxMirrorSeqForActor(boundary.actorId, ve.entryId);
      if (seq !== null) candidateSeqs.add(seq);
    }
  }

  if (candidateSeqs.size === 0) {
    return { messages: rawMessages, viewEntries: rawViewEntries, suppressedTraceIds: new Set() };
  }

  const drainSeqSet = new Set<number>(
    (boundary.drainInboxSeqs ?? []).filter(
      (s): s is number => typeof s === 'number' && Number.isSafeInteger(s) && s > 0,
    ),
  );
  const stmtHasInboxRow = db.prepare(
    `SELECT 1 AS found FROM inbox WHERE seq = ? AND target_actor_id = ? LIMIT 1`,
  );
  const stmtHasInboxDeleteTombstone = db.prepare(
    `SELECT 1 AS found FROM sync_actions WHERE entity_type = 'inbox' AND entity_id = ? AND op = 'delete' LIMIT 1`,
  );

  const deletedInboxSeqs = new Set<number>();
  for (const seq of candidateSeqs) {
    if (stmtHasInboxRow.get(seq, boundary.actorId)) continue;
    if (stmtHasInboxDeleteTombstone.get(String(seq)) || drainSeqSet.has(seq)) {
      deletedInboxSeqs.add(seq);
    }
  }

  if (deletedInboxSeqs.size === 0) {
    return { messages: rawMessages, viewEntries: rawViewEntries, suppressedTraceIds: new Set() };
  }

  const suppressedMessageIds = new Set<string>();
  const suppressedTraceCandidates = new Set<string>();
  const keptTraceIds = new Set<string>();
  const messages: BoundaryMessageInput[] = [];

  for (const msg of rawMessages) {
    const seq = extractMessageInboxSeq(boundary.actorId, msg);
    if (seq !== null && deletedInboxSeqs.has(seq)) {
      suppressedMessageIds.add(msg.id);
      if (msg.traceId) suppressedTraceCandidates.add(msg.traceId);
      continue;
    }

    let effectiveMsg = msg;
    if (Array.isArray(msg.meta?.midTurnUserUpdates) && msg.meta.midTurnUserUpdates.length > 0) {
      let summary = msg.summary ?? '';
      let redacted = false;
      const keptUpdates: unknown[] = [];
      for (const update of msg.meta.midTurnUserUpdates) {
        const uSeq = extractMidTurnUpdateInboxSeq(boundary.actorId, update);
        if (uSeq !== null && deletedInboxSeqs.has(uSeq)) {
          redacted = true;
          if (isPlainBoundaryObj(update) && typeof update.text === 'string' && update.text.length > 0) {
            const at = summary.lastIndexOf(update.text);
            if (at >= 0) {
              summary = summary.slice(0, at) + '[deleted]' + summary.slice(at + update.text.length);
            }
          }
          continue;
        }
        keptUpdates.push(update);
      }
      if (redacted) {
        effectiveMsg = {
          ...msg,
          summary,
          meta: {
            ...msg.meta,
            midTurnUserUpdates: keptUpdates,
          },
        };
      }
    }

    messages.push(effectiveMsg);
    if (effectiveMsg.traceId) keptTraceIds.add(effectiveMsg.traceId);
  }

  const viewEntries: NonNullable<BoundaryRequest['viewEntries']> = [];
  for (const ve of rawViewEntries) {
    if (suppressedMessageIds.has(ve.entryId)) {
      if (ve.traceId) suppressedTraceCandidates.add(ve.traceId);
      continue;
    }
    if (ve.entryKind === 'user') {
      const seq = extractInboxMirrorSeqForActor(boundary.actorId, ve.entryId);
      if (seq !== null && deletedInboxSeqs.has(seq)) {
        if (ve.traceId) suppressedTraceCandidates.add(ve.traceId);
        continue;
      }
    }
    viewEntries.push(ve);
    if (ve.traceId) keptTraceIds.add(ve.traceId);
  }

  const suppressedTraceIds = new Set<string>();
  for (const tid of suppressedTraceCandidates) {
    if (!keptTraceIds.has(tid)) suppressedTraceIds.add(tid);
  }

  return { messages, viewEntries, suppressedTraceIds };
}

/** A scoped stop is already terminal. Append only its own history on lease release,
 * without accepting a late execution boundary or replaying a compacted/deleted input. */
export function appendStoppedApiHistoryInTx(
  ctx: KernelHandlerContext, turn: ActiveTurn,
  history: Required<Pick<BoundaryRequest, 'expectedContextGeneration' | 'messages'>>, now: number,
) {
  const { actorId, turnId, attemptId } = turn;
  if (!Array.isArray(history.messages) || !history.messages.length) return;
  const db = ctx.db.raw;
  const selected = db.prepare(`
    SELECT t.inbox_seq, t.failure_reason, a.status, i.created_at AS inbox_created_at, i.drained_at AS inbox_drained_at FROM turn_attempt_inbox t
    JOIN actors a ON a.id = t.actor_id
    JOIN inbox i ON i.seq = t.inbox_seq AND i.target_actor_id = t.actor_id
    WHERE t.actor_id = ? AND t.attempt_id = ? AND t.status = 'released'
      AND i.drained_at IS NOT NULL AND a.context_generation = ?
  `).all(actorId, attemptId, history.expectedContextGeneration);
  const inboxTimestampsById = new Map<string, { createdAt?: number; drainedAt?: number }>();
  for (const row of selected) {
    if (chatStopScope(String(row.failure_reason)) === 'conversation' && !isTerminalActorStatus(String(row.status))) {
      inboxTimestampsById.set(`inbox:${actorId}:${row.inbox_seq}`, {
        createdAt: toPositiveSafeInt(Number(row.inbox_created_at)),
        drainedAt: toPositiveSafeInt(Number(row.inbox_drained_at)),
      });
    }
  }
  if (!inboxTimestampsById.size) return;
  let pos = Number(ctx.stmts.stmtMaxViewPosition.get(actorId)?.max_pos ?? 0);
  let count = 0;
  for (const msg of history.messages) {
    const inboxTs = msg.role === 'user' && msg.kind === 'user' ? inboxTimestampsById.get(msg.id) : undefined;
    const user = inboxTs !== undefined;
    const partial = msg.role === 'assistant' && msg.kind === 'assistant' && msg.meta?.aborted === true
      && msg.id === `msg:${turnId}:partial`;
    if ((!user && !partial) || ctx.stmts.stmtSelectMessageOwner.get(msg.id)
        || ctx.stmts.stmtSelectViewEntryExists.get(actorId, msg.id)) continue;
    let rawMeta = msg.meta;
    if (inboxTs) {
      const nextMeta: Record<string, unknown> = { ...(rawMeta ?? {}) };
      if (inboxTs.createdAt !== undefined && toPositiveSafeInt(nextMeta.inboxCreatedAt) === undefined) {
        nextMeta.inboxCreatedAt = inboxTs.createdAt;
      }
      if (inboxTs.drainedAt !== undefined && toPositiveSafeInt(nextMeta.consumedAt) === undefined) {
        nextMeta.consumedAt = inboxTs.drainedAt;
      }
      rawMeta = nextMeta;
    }
    const normalizedMeta = normalizeMessageMeta(msg.role, rawMeta);
    const redactedSummary = redactSecrets(msg.summary ?? '');
    const meta = JSON.stringify(normalizedMeta ? redactSecretValue(normalizedMeta) : {});
    const tokens = toStrictNonNegInt(msg.tokenCount);
    ctx.stmts.stmtInsertMessage.run(msg.id, actorId, turnId, msg.role, msg.kind, redactedSummary, null, tokens, 0, now, meta);
    indexContextBlobs(ctx, msg, now);
    indexMessageMetaInTx(db, { id: msg.id, actorId, role: msg.role, kind: msg.kind, summary: redactedSummary, meta, isNew: true });
    ctx.stmts.stmtInsertViewEntry.run(actorId, msg.id, msg.role, ++pos, 1, tokens, null, now, now);
    count++;
  }
  if (count) ctx.db.appendSyncAction('actor', actorId, 'event', { turnId, messages: count, viewEntries: count }, now);
}

export function execBoundaryCommit(
  ctx: KernelHandlerContext,
  boundary: BoundaryRequest,
  tx: GroupCommitTx,
  caller?: KernelCallerIdentity,
  preExternalizedSteps?: ReadonlyMap<string, PreExternalizedMessageSteps>,
  preExtractedDeliverables?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>,
): {
  seq: number;
  committedAt: number;
  spentCents: number;
  drained: number;
  activeWatermarkPos?: number;
  quarantinedUntil?: number | null;
  providerCircuitOpen?: boolean;
  idempotent?: boolean;
} {
  const effectiveCaller = caller ?? boundaryCallerMap.get(boundary);
  assertBoundaryCommitAuthorized(ctx.db.raw, boundary, effectiveCaller);
  if (typeof boundary.actorId === 'string' && boundary.actorId.trim() && boundary.actorId.trim() !== boundary.actorId) {
    boundary = { ...boundary, actorId: boundary.actorId.trim() };
  }

  assertSpendReconciliationEpoch(ctx.db.raw, boundary);

  // 0a. Idempotency check (P2-2): verify actor, operation kind, and execution identity match
  // before returning a cached reply so unrelated actors or stale/wrong executions cannot spoof a hit.
  if (boundary.idempotencyKey) {
    const existing = ctx.stmts.stmtSelectBatchIdem.get(boundary.idempotencyKey) as
      | { actor_id: string; response_json: string }
      | undefined;
    if (existing) {
      const parsed = JSON.parse(existing.response_json) as {
        seq: number;
        committedAt: number;
        spentCents: number;
        drained: number;
        activeWatermarkPos?: number;
        _idemMeta?: {
          op?: string;
          turnId?: string | null;
          leaseEpoch?: number | null;
          spendReconciliationOnly?: boolean;
          spendPayloadHash?: string | null;
        };
      };
      const meta = parsed._idemMeta;
      const actorMatches = existing.actor_id === boundary.actorId;
      const opMatches = meta ? meta.op === 'boundary.commit' : true;
      const cachedTurnId = typeof meta?.turnId === 'string' && meta.turnId.trim().length > 0 ? meta.turnId.trim() : null;
      const incomingHasTurnId = typeof boundary.turnId === 'string' && boundary.turnId.trim().length > 0;
      const incomingHasLeaseEpoch =
        typeof boundary.leaseEpoch === 'number' &&
        Number.isInteger(boundary.leaseEpoch) &&
        boundary.leaseEpoch > 0;
      const incomingHasAnyExecField = boundary.turnId !== undefined || boundary.leaseEpoch !== undefined;
      // R5-P2-N1: Strict idempotency validation contract:
      // - Turn-bound cached entries (`cachedTurnId !== null`) REQUIRE valid incoming `(turnId, leaseEpoch)`
      //   with matching `turnId` (allowing same-turn transport reconnect `(T1, E1) -> (T1, E2)`, while
      //   rejecting fieldless calls, missing epoch, or cross-turnId collisions).
      // - Non-turn-bound cached entries (`cachedTurnId === null`) reject execution-fenced collisions.
      const isSpendReconciliationReplay = boundary.spendReconciliationOnly === true;
      const cachedSpendReconciliationOnly = meta?.spendReconciliationOnly === true;
      const modeMatches = cachedSpendReconciliationOnly === isSpendReconciliationReplay;
      const identityMatches =
        cachedTurnId !== null
          ? isSpendReconciliationReplay
            ? incomingHasTurnId && boundary.turnId!.trim() === cachedTurnId
            : incomingHasTurnId && incomingHasLeaseEpoch && boundary.turnId!.trim() === cachedTurnId
          : !incomingHasAnyExecField || isSpendReconciliationReplay;
      if (!actorMatches || !opMatches || !modeMatches || !identityMatches) {
        throw makeCodedError(
          'IDEMPOTENCY_CONFLICT',
          `Idempotency key conflict for key=${boundary.idempotencyKey} on actor=${boundary.actorId}`,
          {
            idempotencyKey: boundary.idempotencyKey,
            expectedActorId: existing.actor_id,
            actorId: boundary.actorId,
            expectedTurnId: meta?.turnId ?? null,
            turnId: boundary.turnId ?? null,
            expectedLeaseEpoch: meta?.leaseEpoch ?? null,
            leaseEpoch: boundary.leaseEpoch ?? null,
            expectedSpendReconciliationOnly: cachedSpendReconciliationOnly,
            spendReconciliationOnly: isSpendReconciliationReplay,
          },
        );
      }
      // R8-P1 (P1-R7-4): Cached spendReconciliationOnly hits MUST verify canonical financial
      // payload consistency so conflicting amounts/tokens reusing an idempotencyKey cannot
      // bypass provider_spend_accounting ACCOUNTING_ID_CONFLICT enforcement.
      if (isSpendReconciliationReplay) {
        const incomingSpendPayloadHash = computeCanonicalSpendPayloadHash(boundary);
        const cachedSpendPayloadHash =
          typeof meta?.spendPayloadHash === 'string' && meta.spendPayloadHash.length > 0
            ? meta.spendPayloadHash
            : null;
        if (
          !incomingSpendPayloadHash ||
          !cachedSpendPayloadHash ||
          incomingSpendPayloadHash !== cachedSpendPayloadHash
        ) {
          throw makeCodedError(
            'ACCOUNTING_ID_CONFLICT',
            `Conflicting spendReconciliationOnly payload for cached idempotencyKey=${boundary.idempotencyKey} on actor=${boundary.actorId}`,
            {
              idempotencyKey: boundary.idempotencyKey,
              actorId: boundary.actorId,
              expectedSpendPayloadHash: cachedSpendPayloadHash,
              incomingSpendPayloadHash,
            },
          );
        }
      }
      const { _idemMeta: _ignoredMeta, ...cached } = parsed;
      return { ...cached, idempotent: true };
    }
  }

  const targetActorRow = ctx.stmts.stmtSelectActorStatus.get(boundary.actorId) as
    | { status: string; kind?: string }
    | undefined;

  // 0b. Liveness & hold guard:
  //   - Refuse to resurrect exited/killed/closed actors to idle/running.
  //   - Never overwrite held status to idle/running/closed via a turn boundary.
  let effectiveActorStatus: string | undefined = boundary.actorStatus;
  if (effectiveActorStatus !== undefined) {
    if (!isCanonicalActorStatus(effectiveActorStatus)) {
      throw makeCodedError('INVALID_ARGUMENT', `Unsupported boundary.actorStatus: ${String(effectiveActorStatus)}`);
    }
    const currentActor = targetActorRow;
    if (currentActor) {
      const isTerminal = isTerminalActorStatus(currentActor.status);
      const isRequestedTerminal = isTerminalActorStatus(effectiveActorStatus);
      if (isTerminal && !isRequestedTerminal) {
        throw makeCodedError(
          'ACTOR_TERMINATED',
          `Cannot transition terminated actor ${boundary.actorId} (${currentActor.status}) to ${effectiveActorStatus}`,
          {
            actorId: boundary.actorId,
            currentStatus: currentActor.status,
            requestedStatus: effectiveActorStatus,
          },
        );
      }
      if (
        currentActor.status === 'held' &&
        (effectiveActorStatus === 'idle' ||
          effectiveActorStatus === 'running' ||
          effectiveActorStatus === 'closed')
      ) {
        effectiveActorStatus = undefined;
      }
      if (effectiveActorStatus === 'running' && !ctx.scheduler.getActiveTurn(boundary.actorId)) {
        effectiveActorStatus = undefined;
      }
    }
  }

  // 0c. Unified Execution Write Gate (R2-P0-3 + R2-P0-4):
  // Any execution-scoped boundary (carrying turnId/leaseEpoch/settlement/reservation/generation/watermark/spendItems)
  // OR any boundary targeting an actor that currently holds an active execution lease MUST present BOTH
  // a non-empty `turnId` AND a valid integer `leaseEpoch` matching the active lease, AND the exact durable
  // `turn_attempts` row MUST exist in `status = 'running'` BEFORE any spend/message/view/drain/outbound side effect.
  const isSpendReconciliationOnly = boundary.spendReconciliationOnly === true;
  let spendReconciliationTombstone: { actor_id: string } | undefined;
  if (isSpendReconciliationOnly) {
    const hasForbiddenExecutionSideEffects =
      !Array.isArray(boundary.spendItems) ||
      boundary.spendItems.length === 0 ||
      boundary.actorStatus !== undefined ||
      boundary.turnAttemptSettlement !== undefined ||
      boundary.expectedSyncSeq !== undefined ||
      boundary.expectedContextGeneration !== undefined ||
      boundary.expectedViewWatermark !== undefined ||
      (Array.isArray(boundary.messages) && boundary.messages.some((m) => !isPureUsageWatermarkMessage(m))) ||
      (Array.isArray(boundary.viewEntries) && boundary.viewEntries.length > 0) ||
      (Array.isArray(boundary.deactivateViewEntryIds) && boundary.deactivateViewEntryIds.length > 0) ||
      (Array.isArray(boundary.traces) && boundary.traces.length > 0) ||
      (Array.isArray(boundary.drainInboxSeqs) && boundary.drainInboxSeqs.length > 0) ||
      (Array.isArray(boundary.outboundInbox) && boundary.outboundInbox.length > 0) ||
      (Array.isArray(boundary.issueMutations) && boundary.issueMutations.length > 0) ||
      (Array.isArray(boundary.waits) && boundary.waits.length > 0) ||
      boundary.quarantine !== undefined;
    if (hasForbiddenExecutionSideEffects) {
      throw makeInvalidParams(
        `Invalid spendReconciliationOnly boundary.commit for actor ${boundary.actorId}: must carry non-empty spendItems and zero execution side effects`,
      );
    }
    const existingActor = ctx.stmts.stmtSelectActorStatus.get(boundary.actorId) as
      | { status: string }
      | undefined;
    if (!existingActor) {
      try {
        spendReconciliationTombstone = ctx.db.raw
          .prepare('SELECT actor_id FROM actor_spend_tombstones WHERE actor_id = ? LIMIT 1')
          .get(boundary.actorId) as { actor_id: string } | undefined;
      } catch {
        // Minimal/legacy databases may not have the tombstone table yet.
        spendReconciliationTombstone = undefined;
      }
      if (!spendReconciliationTombstone) {
        throw makeCodedError('ACTOR_NOT_FOUND', `Actor ${boundary.actorId} not found for spend reconciliation`);
      }
    }
  }

  const nowForLeaseCheck = Date.now();
  const activeTurn = ctx.scheduler.getActiveTurn(boundary.actorId);
  const activeTurnExpired = activeTurn !== undefined && ctx.scheduler.isTurnLeaseExpired(activeTurn, nowForLeaseCheck);
  const hasExecutionFields =
    boundary.turnId !== undefined ||
    boundary.leaseEpoch !== undefined ||
    boundary.turnAttemptSettlement !== undefined ||
    boundary.reservationId !== undefined ||
    boundary.expectedContextGeneration !== undefined ||
    boundary.expectedViewWatermark !== undefined ||
    (Array.isArray(boundary.spendItems) && boundary.spendItems.length > 0);
  const isExecutionBoundary = !isSpendReconciliationOnly && (hasExecutionFields || activeTurn !== undefined);
  let verifiedTurnId: string | undefined;
  let verifiedLeaseEpoch: number | undefined;
  if (isExecutionBoundary) {
    const turnMatches =
      activeTurn !== undefined &&
      !activeTurnExpired &&
      isValidExecutionIdentity(boundary.turnId, boundary.leaseEpoch) &&
      activeTurn.turnId === boundary.turnId &&
      activeTurn.leaseEpoch === boundary.leaseEpoch;
    if (!turnMatches) {
      throw makeCodedError(
        'TURN_NOT_OWNED',
        activeTurnExpired
          ? `Turn ${boundary.turnId ?? '(missing)'} (epoch=${boundary.leaseEpoch ?? 'missing'}) lease expired for actor ${boundary.actorId} (expiredAt=${activeTurn!.expiresAt})`
          : `Turn ${boundary.turnId ?? '(missing)'} (epoch=${boundary.leaseEpoch ?? 'missing'}) is not the active lease for actor ${boundary.actorId} (active: ${activeTurn?.turnId ?? 'none'} epoch=${activeTurn?.leaseEpoch ?? 'none'})`,
        {
          actorId: boundary.actorId,
          turnId: boundary.turnId ?? null,
          leaseEpoch: boundary.leaseEpoch ?? null,
          activeTurnId: activeTurnExpired ? null : (activeTurn?.turnId ?? null),
          activeLeaseEpoch: activeTurnExpired ? null : (activeTurn?.leaseEpoch ?? null),
          ...(activeTurnExpired ? { expired: true, leaseExpiresAt: activeTurn!.expiresAt } : {}),
        },
      );
    }
    verifiedTurnId = boundary.turnId!;
    verifiedLeaseEpoch = boundary.leaseEpoch!;
    // Pre-side-effect durable running guard: rejects any post-terminal commit with a new idempotencyKey
    // before spend, messages, view entries, inbox drain, outbound, or waits can execute.
    assertRunningTurnAttemptInTx(ctx.db.raw, boundary.actorId, verifiedTurnId, verifiedLeaseEpoch);
  }

  // 0d. Optimistic concurrency guard with explicit conflict classes:
  //   0. actor_state_changed: terminal/missing actor state checked FIRST (never masked by retryable conflicts;
  //      mid-turn 'held' is NOT fatal here so completed turn output & spend still commit while preserving 'held')
  //   1. context_generation_changed: actor compacted since request snapshot (NEVER blindly replay old viewEntries)
  //   2. view_watermark_changed: active view advanced without compaction (caller must re-index positions)
  //   3. actor_version_changed: non-context actor mutation (safe to refresh expectedSyncSeq)
  if (
    boundary.expectedContextGeneration !== undefined ||
    boundary.expectedViewWatermark !== undefined ||
    boundary.expectedSyncSeq !== undefined
  ) {
    const syncRow = ctx.stmts.stmtLatestActorSyncSeq.get(boundary.actorId) as { seq: number };
    const latestSyncSeq = Number(syncRow.seq);
    const genRow = ctx.stmts.stmtSelectActorContextGeneration.get(boundary.actorId) as
      | { context_generation: number }
      | undefined;
    const latestContextGeneration = Number(genRow?.context_generation ?? 0);
    const latestCompactRow = ctx.stmts.stmtSelectLatestCompactId.get(boundary.actorId) as
      | { id: string }
      | undefined;
    const latestCompactId = latestCompactRow?.id ?? 'genesis';
    const wmRow = ctx.stmts.stmtMaxActiveViewPosition.get(boundary.actorId) as { max_pos: number };
    const latestViewWatermark = Number(wmRow.max_pos ?? 0);

    const throwStale = (
      message: string,
      conflictClass:
        | 'context_generation_changed'
        | 'view_watermark_changed'
        | 'actor_state_changed'
        | 'actor_version_changed',
      overrides?: {
        expectedContextGeneration?: number;
        expectedViewWatermark?: number | null;
        expectedSyncSeq?: number;
      },
    ): never => {
      throw makeCodedError('STALE', message, {
        actorId: boundary.actorId,
        conflictClass,
        expectedContextGeneration:
          overrides?.expectedContextGeneration ?? boundary.expectedContextGeneration ?? latestContextGeneration,
        latestContextGeneration,
        expectedViewWatermark:
          overrides && 'expectedViewWatermark' in overrides
            ? overrides.expectedViewWatermark
            : (boundary.expectedViewWatermark ?? latestViewWatermark),
        latestViewWatermark,
        expectedSyncSeq: overrides?.expectedSyncSeq ?? boundary.expectedSyncSeq ?? latestSyncSeq,
        latestSyncSeq,
        latestCompactId,
      });
    };

    const actorRow = ctx.stmts.stmtSelectActorStatus.get(boundary.actorId) as
      | { status: string }
      | undefined;
    if (!actorRow || isTerminalActorStatus(actorRow.status)) {
      throwStale(
        `Stale boundary commit for ${boundary.actorId}: actor is ${actorRow ? actorRow.status : 'missing'} (actor_state_changed)`,
        'actor_state_changed',
      );
    }

    if (
      boundary.expectedContextGeneration !== undefined &&
      latestContextGeneration !== boundary.expectedContextGeneration
    ) {
      throwStale(
        `Stale boundary commit for ${boundary.actorId}: contextGeneration expected ${boundary.expectedContextGeneration}, latest is ${latestContextGeneration}`,
        'context_generation_changed',
        {
          expectedContextGeneration: boundary.expectedContextGeneration,
          expectedViewWatermark: boundary.expectedViewWatermark ?? null,
        },
      );
    }

    if (
      boundary.expectedViewWatermark !== undefined &&
      Array.isArray(boundary.viewEntries) &&
      boundary.viewEntries.length > 0 &&
      latestViewWatermark !== boundary.expectedViewWatermark
    ) {
      throwStale(
        `Stale boundary commit for ${boundary.actorId}: viewWatermark expected ${boundary.expectedViewWatermark}, latest is ${latestViewWatermark}`,
        'view_watermark_changed',
        { expectedViewWatermark: boundary.expectedViewWatermark },
      );
    }

    if (boundary.expectedSyncSeq !== undefined && latestSyncSeq > boundary.expectedSyncSeq) {
      const compactEventRow = ctx.db.raw
        .prepare(
          `SELECT 1 AS found FROM sync_actions
           WHERE entity_type = 'view_entry' AND entity_id = ? AND seq > ?
             AND instr(payload, 'compactNoteId') > 0
           LIMIT 1`,
        )
        .get(boundary.actorId, boundary.expectedSyncSeq) as { found: number } | undefined;
      const conflictClass = compactEventRow ? 'context_generation_changed' : 'actor_version_changed';
      throwStale(
        `Stale boundary commit for ${boundary.actorId}: expected <= ${boundary.expectedSyncSeq}, latest is ${latestSyncSeq} (${conflictClass})`,
        conflictClass,
        { expectedSyncSeq: boundary.expectedSyncSeq },
      );
    }
  }

  const now = Date.now();
  let costCents = toStrictNonNegInt(boundary.actualCostCents);
  let apiMessageCost: number | undefined;
  let lastSeq = 0;

  // 0d. Pre-validate trace metadata format, quarantine input & cross-actor ownership before mutating state
  const validatedQuarantine =
    boundary.quarantine !== undefined ? validateBoundaryQuarantine(boundary.quarantine, now) : undefined;
  if (boundary.traces !== undefined && !Array.isArray(boundary.traces)) {
    throw makeInvalidParams('boundary.commit requires "boundary.traces" to be an array');
  }
  const validatedTraces =
    boundary.traces && boundary.traces.length > 0
      ? boundary.traces.map((tr) => validateBoundaryTrace(tr))
      : undefined;
  if (validatedTraces) {
    for (const tr of validatedTraces) {
      assertTraceOwnership(ctx.stmts, tr.id, boundary.actorId);
    }
  }
  if (boundary.messages && boundary.messages.length > 0) {
    for (const msg of boundary.messages) {
      assertMessageOwnership(ctx.stmts, msg.id, boundary.actorId);
      if (Array.isArray(msg.meta?.steps) && msg.meta.steps.length > 0) {
        assertTraceOwnership(ctx.stmts, `steps:${msg.id}`, boundary.actorId);
      }
    }
  }

  // 0e. Exactly-once provider spend accounting deduplication:
  // When `spendItems` are supplied, reject empty/invalid `accountingId` cleanly, deduplicate each
  // billable provider invocation in `provider_spend_accounting`, and verify conflict consistency
  // on `(actor_id, cost_cents, input_tokens, output_tokens)` instead of silently ignoring mismatches.
  if (Array.isArray(boundary.spendItems) && boundary.spendItems.length > 0) {
    const stmtSelectSpend = ctx.db.raw.prepare(
      `SELECT actor_id, kind, cost_cents, input_tokens, output_tokens
       FROM provider_spend_accounting
       WHERE accounting_id = ?`,
    );
    const stmtInsSpend = ctx.db.raw.prepare(
      `INSERT OR IGNORE INTO provider_spend_accounting (
         accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, input_tokens, output_tokens, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let dedupedCostCents = 0;
    for (const item of boundary.spendItems) {
      if (!item || typeof item.accountingId !== 'string' || !item.accountingId.trim()) {
        throw makeCodedError(
          'INVALID_SPEND_ITEM',
          `Invalid spendItem in boundary.commit for ${boundary.actorId}: accountingId must be a non-empty string`,
        );
      }
      const acctId = item.accountingId.trim();
      const itemInputTokens = toStrictNonNegInt(item.inputTokens);
      const itemOutputTokens = toStrictNonNegInt(item.outputTokens);
      const recordedAt = isSpendReconciliationOnly ? boundary.apiRecordedAt : undefined;
      const api = item.apiUsage !== undefined || recordedAt !== undefined
        ? recordApiSpend(ctx.db.raw, boundary.actorId, item, now, itemInputTokens, itemOutputTokens, recordedAt)
        : undefined;
      const itemCost = api?.cents ?? toStrictNonNegInt(item.costCents);
      if (api) apiMessageCost = (apiMessageCost ?? 0) + itemCost;
      const itemKind =
        item.kind === 'discarded_stale' || item.kind === 'auto_compact' ? item.kind : 'main';
      const ins = stmtInsSpend.run(
        acctId,
        boundary.actorId,
        verifiedTurnId ?? boundary.turnId ?? '',
        verifiedLeaseEpoch ?? boundary.leaseEpoch ?? 0,
        itemKind,
        itemCost,
        itemInputTokens,
        itemOutputTokens,
        now,
      );
      if (Number(ins.changes) > 0) {
        if (!api?.replay) dedupedCostCents += itemCost;
      } else {
        const prev = stmtSelectSpend.get(acctId) as
          | {
              actor_id: string;
              kind: string;
              cost_cents: number;
              input_tokens: number;
              output_tokens: number;
            }
          | undefined;
        if (
          !prev || api?.replay === false ||
          prev.actor_id !== boundary.actorId ||
          Number(prev.cost_cents) !== itemCost ||
          (item.inputTokens !== undefined && Number(prev.input_tokens) !== itemInputTokens) ||
          (item.outputTokens !== undefined && Number(prev.output_tokens) !== itemOutputTokens)
        ) {
          throw makeCodedError(
            'ACCOUNTING_ID_CONFLICT',
            `Conflicting provider_spend_accounting record for accountingId=${acctId} (actor=${boundary.actorId})`,
            {
              accountingId: acctId,
              actorId: boundary.actorId,
              existing: prev ?? null,
              incoming: {
                actorId: boundary.actorId,
                kind: itemKind,
                costCents: itemCost,
                inputTokens: itemInputTokens,
                outputTokens: itemOutputTokens,
              },
            },
          );
        }
      }
    }
    costCents = dedupedCostCents;
  }

  // 1. Atomic spend debit + optional actor status update + post-commit reservation release
  if (spendReconciliationTombstone && costCents > 0) {
    // Normal worker teardown deletes the actor after the trigger snapshots its
    // spend in actor_spend_tombstones.  Reconciliation is still authoritative
    // for the provider charge, so settle the same cents into that tombstone
    // instead of quarantining an otherwise valid late ledger record.
    ctx.db.raw
      .prepare(
        `UPDATE actor_spend_tombstones
         SET spent_cents = spent_cents + ?
         WHERE actor_id = ?`,
      )
      .run(costCents, boundary.actorId);
  } else if (costCents > 0 && effectiveActorStatus !== undefined) {
    ctx.stmts.stmtUpdateActorSpendAndStatus.run(
      costCents,
      effectiveActorStatus,
      now,
      boundary.actorId,
    );
  } else if (costCents > 0) {
    ctx.stmts.stmtUpdateActorSpend.run(costCents, now, boundary.actorId);
  } else if (effectiveActorStatus !== undefined) {
    ctx.stmts.stmtUpdateActorStatus.run(effectiveActorStatus, now, boundary.actorId);
  }

  if (costCents > 0 || boundary.reservationId) {
    tx.onCommit(() => {
      ctx.ledger.applyCommittedSpend(boundary.actorId, costCents, boundary.reservationId);
    });
  }
  if (effectiveActorStatus !== undefined && isTerminalActorStatus(effectiveActorStatus)) {
    ctx.db.raw
      .prepare(`UPDATE actors SET hold_reason = NULL WHERE id = ? AND hold_reason IS NOT NULL`)
      .run(boundary.actorId);
  }

  // 1b. Clear stale runner failure tag from actors.status_line on normal turn completion,
  // strictly preserving any user/coordinator custom status_line text.
  if (shouldClearRunnerFailureStatusLine(boundary, effectiveActorStatus)) {
    const statusLineRow = ctx.stmts.stmtSelectActorStatusLine.get(boundary.actorId) as
      | { status_line: string | null }
      | undefined;
    if (statusLineRow?.status_line && RUNNER_FAILURE_STATUS_LINE_RE.test(statusLineRow.status_line)) {
      ctx.stmts.stmtClearActorStatusLine.run(now, boundary.actorId);
    }
  }

  // Filter out inbox mirrors / mid-turn injected snippets whose inbox row was deleted mid-turn (R71 #1)
  const {
    messages: effectiveMessages,
    viewEntries: effectiveViewEntries,
    suppressedTraceIds,
  } = filterDeletedInboxBoundaryEntries(ctx.db.raw, boundary);

  // 2. Register trace metadata
  if (validatedTraces && validatedTraces.length > 0) {
    for (const tr of validatedTraces) {
      if (suppressedTraceIds.has(tr.id)) continue;
      ctx.stmts.stmtUpsertTrace.run(
        tr.id,
        tr.sha256,
        toStrictNonNegInt(tr.bytes),
        toStrictNonNegInt(tr.compressedBytes),
        tr.codec,
        now,
        toOptionalStrictNonNegInt(tr.expiresAt),
        tr.pinned ? 1 : 0,
      );
    }
  }

  // 3. Insert messages metadata
  const insertedUserMsgIdsBySeq = new Map<number, string[]>();
  if (effectiveMessages.length > 0) {
    for (const msg of effectiveMessages) {
      // The reply mirrors the whole step for transcript readers. Spend reports
      // count the individual calls instead, including any earlier checkpoints.
      const replyCost = msg.kind === 'assistant' ? apiMessageCost : undefined;
      let meta = msg.meta;
      if (replyCost !== undefined || meta?.apiSpend !== undefined) {
        meta = { ...meta, apiSpend: replyCost !== undefined || undefined };
      }
      const userInboxSeq = extractMessageInboxSeq(boundary.actorId, msg);
      if (userInboxSeq !== null) {
        const list = insertedUserMsgIdsBySeq.get(userInboxSeq);
        if (list) list.push(msg.id);
        else insertedUserMsgIdsBySeq.set(userInboxSeq, [msg.id]);
        const inboxRow = ctx.stmts.stmtSelectInboxTimestampsForTarget.get(userInboxSeq, boundary.actorId) as
          | { created_at: number; drained_at: number | null }
          | undefined;
        if (inboxRow) {
          const inboxCreatedAt = toPositiveSafeInt(Number(inboxRow.created_at));
          const inboxDrainedAt = inboxRow.drained_at != null ? toPositiveSafeInt(Number(inboxRow.drained_at)) : undefined;
          const needInboxCreatedAt =
            inboxCreatedAt !== undefined && toPositiveSafeInt(meta?.inboxCreatedAt) === undefined;
          const needConsumedAt =
            inboxDrainedAt !== undefined && toPositiveSafeInt(meta?.consumedAt) === undefined;
          if (needInboxCreatedAt || needConsumedAt) {
            meta = {
              ...(meta ?? {}),
              ...(needInboxCreatedAt ? { inboxCreatedAt } : {}),
              ...(needConsumedAt ? { consumedAt: inboxDrainedAt } : {}),
            };
          }
        }
      }
      const normalized = normalizeMessageMeta(msg.role, meta);
      const externalizedMeta = normalized
        ? externalizeMessageSteps(ctx, msg.id, normalized, now, preExternalizedSteps)
        : undefined;
      const persistedMeta = externalizedMeta ? redactSecretValue(externalizedMeta) : undefined;
      const persistedMetaStr = persistedMeta ? JSON.stringify(persistedMeta) : '{}';
      // Externalized turn steps already have a durable trace_index row under
      // this message's stable steps key. Link the assistant metadata row to it
      // even when the runner did not spill the textual response itself, so
      // every finalized traced assistant turn can be correlated by SQL.
      const effectiveTraceId = msg.traceId ?? (
        msg.role === 'assistant' && externalizedMeta && typeof externalizedMeta.stepsCasSha256 === 'string'
          ? `steps:${msg.id}`
          : null
      );
      const redactedSummary = redactSecrets(msg.summary ?? '');
      const existed = Boolean(ctx.stmts.stmtSelectMessageOwner.get(msg.id));
      ctx.stmts.stmtInsertMessage.run(
        msg.id,
        boundary.actorId,
        boundary.turnId ?? null,
        msg.role,
        msg.kind,
        redactedSummary,
        effectiveTraceId,
        toStrictNonNegInt(msg.tokenCount),
        replyCost ?? toStrictNonNegInt(msg.costCents),
        now,
        persistedMetaStr,
      );
      indexContextBlobs(ctx, msg, now);
      indexMessageMetaInTx(ctx.db.raw, {
        id: msg.id,
        role: msg.role,
        kind: msg.kind,
        actorId: boundary.actorId,
        summary: redactedSummary,
        meta: persistedMetaStr,
        isNew: !existed,
      });
    }
  }

  // A native CLI can post an Owner report before this boundary commits its
  // `messages_meta` rows. Re-emit the report's inbox entity now that the turn
  // trace is durable so already-open sync/SSE clients hydrate `meta.steps`.
  if (verifiedTurnId && targetActorRow?.kind?.trim().toLowerCase() === 'root' && effectiveMessages.some((msg) =>
    msg.role === 'assistant' && (msg.kind === 'assistant' || msg.kind === 'delegate'),
  )) {
    const sinceCreatedAt = Math.max(0, Math.min(activeTurn?.startedAt ?? now, now) - 6 * 3_600_000);
    for (const seq of batchLoadSyncOwnerReportSeqsByTurnIds(ctx.db.raw, [verifiedTurnId], {
      senderId: boundary.actorId,
      sinceCreatedAt,
    })) {
      ctx.db.appendSyncAction('inbox', String(seq), 'upsert', { seq, turnId: verifiedTurnId }, now);
    }
  }

  // 4a. Deactivate superseded view entries (e.g. compaction)
  const deactivatedTraceIds = new Set<string>();
  if (boundary.deactivateViewEntryIds && boundary.deactivateViewEntryIds.length > 0) {
    for (const entryId of boundary.deactivateViewEntryIds) {
      const traceRows = ctx.stmts.stmtSelectActiveTraceIdByEntry.all(
        boundary.actorId,
        entryId,
      ) as Array<{ trace_id: string }>;
      for (const row of traceRows) {
        deactivatedTraceIds.add(row.trace_id);
      }
      ctx.stmts.stmtDeactivateViewEntry.run(now, boundary.actorId, entryId);
    }
  }

  // 4b. Insert view entries with server-authoritative monotonic positions and pin active traces
  if (effectiveViewEntries.length > 0) {
    const maxRow = ctx.stmts.stmtMaxViewPositionNullable.get(boundary.actorId) as {
      max_pos: number | null;
    };
    let lastPos: number | null = maxRow.max_pos !== null ? Number(maxRow.max_pos) : null;
    for (const ve of effectiveViewEntries) {
      const isActive = ve.active === false ? 0 : 1;
      const clientPosValid =
        typeof ve.position === 'number' &&
        Number.isInteger(ve.position) &&
        (lastPos === null ? ve.position >= 0 : ve.position > lastPos);
      const assignedPos = clientPosValid ? ve.position! : (lastPos ?? 0) + 1;
      lastPos = assignedPos;
      ctx.stmts.stmtInsertViewEntry.run(
        boundary.actorId,
        ve.entryId,
        ve.entryKind,
        assignedPos,
        isActive,
        toStrictNonNegInt(ve.tokenCount),
        ve.traceId ?? null,
        now,
        now,
      );
      if (isActive === 1 && ve.traceId) {
        ctx.stmts.stmtPinTrace.run(ve.traceId);
      }
    }
  }

  // 4c. Unpin any traces deactivated in 4a that are no longer referenced by any active view_entry
  for (const traceId of deactivatedTraceIds) {
    unpinTraceIfUnreferenced(ctx.stmts, traceId, ctx.traceRetentionMs);
  }

  // 4d. Terminal actor cleanup: deactivate active view_entries and unpin unreferenced traces
  if (isTerminalActorStatus(effectiveActorStatus)) {
    deactivateActorViewEntriesAndUnpin(ctx, boundary.actorId, now);
  }

  // 5. Drain consumed inbox items (strictly scoped to boundary.actorId, at-most-once via drained_at IS NULL)
  let drained = 0;
  const drainedSeqs: number[] = [];
  if (boundary.drainInboxSeqs && boundary.drainInboxSeqs.length > 0) {
    // Only the immutable acquire batch was read at turn start. Late arrivals
    // and non-chat deliveries keep their drain time (including mid-turn takes).
    const claimedChat = new Map<number, number>();
    if (verifiedTurnId && activeTurn) {
      for (const route of activeTurn.claimedRoutes ?? []) {
        if (route.main_chat) claimedChat.set(route.seq, Math.max(route.created_at, activeTurn.startedAt));
      }
    }
    for (const seq of boundary.drainInboxSeqs) {
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) continue;
      const res = ctx.stmts.stmtDrainInboxForTarget.run(claimedChat.get(seq) ?? now, seq, boundary.actorId, now);
      const changes = Number(res.changes);
      drained += changes;
      if (changes > 0) drainedSeqs.push(seq);
    }
  }
  if (drainedSeqs.length > 0) {
    for (const seq of drainedSeqs) {
      const inboxRow = ctx.stmts.stmtSelectInboxTimestampsForTarget.get(seq, boundary.actorId) as
        | {
            sender_id: string;
            kind: string;
            ref_id: string | null;
            created_at: number;
            deliver_at: number | null;
            drained_at: number | null;
          }
        | undefined;
      const inboxCreatedAt = inboxRow ? (toPositiveSafeInt(Number(inboxRow.created_at)) ?? null) : null;
      const targetMsgIds = new Set<string>([
        `inbox:${boundary.actorId}:${seq}`,
        ...(insertedUserMsgIdsBySeq.get(seq) ?? []),
      ]);
      for (const msgId of targetMsgIds) {
        ctx.stmts.stmtStampUserMessageConsumedAt.run(inboxRow?.drained_at ?? now, inboxCreatedAt, msgId, boundary.actorId);
      }
      if (inboxRow && isOwnerInboxMessage({ senderId: inboxRow.sender_id, kind: inboxRow.kind })) {
        lastSeq = ctx.db.appendSyncAction(
          'inbox',
          String(seq),
          'upsert',
          {
            receiptOnly: true,
            senderId: inboxRow.sender_id,
            kind: inboxRow.kind,
            targetActorId: boundary.actorId,
            ...(inboxRow.ref_id ? { refId: inboxRow.ref_id } : {}),
          },
          now,
        );
      }
    }
  }
  if (drainedSeqs.length && ctx.db.raw.prepare(`SELECT 1 FROM inbox WHERE read_urgency = 'soon'
    AND seq IN (SELECT value FROM json_each(?)) LIMIT 1`).get(JSON.stringify(drainedSeqs))) {
    ctx.timers.reconcileSoonInTx(boundary.actorId, now, tx);
  }
  // 5b. Run actor exit/hold/idle wait transitions AFTER explicit drainInboxSeqs
  // so terminal actors closing with consumed inbox seqs still record drainedSeqs accurately, while any
  // remaining undrained inbox items are swept by onActorExited before outboundInbox.
  if (effectiveActorStatus !== undefined) {
    const hitMaxStepsHold =
      effectiveActorStatus === 'held' &&
      (boundary.turnAttemptSettlement?.failureReason === 'max_steps_reached' ||
        (Array.isArray(boundary.messages) &&
          boundary.messages.some(
            (m) =>
              Boolean(
                m.meta &&
                  typeof m.meta === 'object' &&
                  (m.meta as Record<string, unknown>).maxStepsReached === true,
              ),
          )));
    ctx.timers.onActorExited(
      boundary.actorId,
      effectiveActorStatus,
      now,
      tx,
      hitMaxStepsHold ? { reason: 'max_steps_reached' } : undefined,
    );
  }

  // 6. Post outbound inbox messages (guard terminal target & malformed urgency so turn settlement never rolls back)
  if (boundary.outboundInbox && boundary.outboundInbox.length > 0) {
    for (const msg of boundary.outboundInbox) {
      let safeUrgency = msg.readUrgency;
      if (safeUrgency !== undefined) {
        try {
          safeUrgency = normalizeReadUrgency(safeUrgency);
        } catch {
          ctx.logStream.write(
            `${JSON.stringify({
              event: 'kernel.boundary.outbound_urgency_coerced',
              ts: now,
              actorId: boundary.actorId,
              targetActorId: msg.targetActorId,
              rawReadUrgency: msg.readUrgency,
              coercedReadUrgency: 'normal',
            })}\n`,
          );
          safeUrgency = 'normal';
        }
      }
      const sanitizedMsg = safeUrgency !== msg.readUrgency ? { ...msg, readUrgency: safeUrgency } : msg;
      const outboundActorLabel = effectiveCaller?.actorId?.trim() || boundary.actorId.trim() || 'boundary';
      try {
        const senderId = typeof sanitizedMsg.senderId === 'string' ? sanitizedMsg.senderId.trim() : '';
        if (isReservedOwnerInboxKind(sanitizedMsg.kind) || isTrustedOwnerSenderId(senderId)) {
          throw makePermissionDeniedError(
            `PERMISSION_DENIED: actor "${outboundActorLabel}" cannot post owner inbox message (sender="${senderId}", kind="${String(sanitizedMsg.kind ?? '')}") via boundary.commit`,
          );
        }
        if (hasReservedBgTaskKind(sanitizedMsg)) {
          throw makePermissionDeniedError(
            `PERMISSION_DENIED: actor "${outboundActorLabel}" cannot post reserved bg_task.* outboundInbox via boundary.commit`,
          );
        }
        // API post is committed with the tool result. Keep explicit lease fields
        // intact so the inbox guard still rejects partial or mismatched identities.
        const outbound = verifiedTurnId && senderId === boundary.actorId && msg.targetActorId === 'user'
          && msg.turnId === undefined && msg.leaseEpoch === undefined
          ? { ...sanitizedMsg, turnId: verifiedTurnId, leaseEpoch: verifiedLeaseEpoch }
          : sanitizedMsg;
        const res = execInboxPost(
          ctx,
          outbound,
          now,
          tx,
          'inbox',
          effectiveCaller,
          preExtractedDeliverables,
          undefined,
          preCheckedLocalPaths,
        );
        lastSeq = res.syncSeq;
      } catch (err) {
        const code = (err as Error & { code?: string })?.code;
        if (code === 'FAILED_PRECONDITION') {
          ctx.logStream.write(
            `${JSON.stringify({
              event: 'kernel.boundary.outbound_skipped_terminal',
              ts: now,
              actorId: boundary.actorId,
              targetActorId: msg.targetActorId,
              kind: msg.kind,
              message: err instanceof Error ? err.message : String(err),
            })}\n`,
          );
          continue;
        }
        if (code === 'PERMISSION_DENIED' && !effectiveCaller) {
          ctx.logStream.write(
            `${JSON.stringify({
              event: 'kernel.boundary.outbound_skipped_unauthorized',
              ts: now,
              actorId: boundary.actorId,
              targetActorId: msg.targetActorId,
              senderId: msg.senderId,
              kind: msg.kind,
              message: err instanceof Error ? err.message : String(err),
            })}\n`,
          );
          continue;
        }
        throw err;
      }
    }
  }

  // 7. Apply issue mutations
  if (boundary.issueMutations && boundary.issueMutations.length > 0) {
    for (const mut of boundary.issueMutations) {
      const effectiveMut =
        mut.action === 'create' && mut.createdBy === undefined
          ? { ...mut, createdBy: boundary.actorId }
          : mut;
      lastSeq = execIssueMutation(
        ctx,
        effectiveMut,
        now,
        tx,
        preExtractedDeliverables,
        effectiveCaller,
        preCheckedLocalPaths,
      );
    }
  }

  // 7b. Register persistent waits atomically in the same SQLite transaction
  if (boundary.waits && boundary.waits.length > 0) {
    for (const wait of boundary.waits) {
      const res = ctx.timers.execRegisterWait(wait, now, tx, effectiveCaller);
      lastSeq = res.seq;
    }
  }

  // 7c. Atomically advance/settle durable TurnAttempt ledger inside the same SQLite transaction.
  // Settlement is strictly driven by explicit `boundary.turnAttemptSettlement` and structured outcome flags
  // (NEVER inferred from write-only audit `meta.turnRetry`).
  if (verifiedTurnId !== undefined && verifiedLeaseEpoch !== undefined) {
    const settlementStatus = boundary.turnAttemptSettlement?.status;
    const hasFailureOutcome =
      settlementStatus === 'failed' ||
      settlementStatus === 'interrupted' ||
      settlementStatus === 'exhausted' ||
      Boolean(boundary.messages?.some(isFailureBoundaryMessage));
    const assistantStepMsgs =
      boundary.messages?.filter((m) => m.role === 'assistant' && !isFailureBoundaryMessage(m)).length ?? 0;
    const toolStepMsgs =
      boundary.messages?.filter((m) => m.role === 'tool' || m.kind === 'tool').length ?? 0;
    recordTurnAttemptBoundaryProgressInTx(ctx.db.raw, {
      actorId: boundary.actorId,
      turnId: verifiedTurnId,
      leaseEpoch: verifiedLeaseEpoch,
      now,
      settlement: boundary.turnAttemptSettlement,
      drainedSeqs,
      stepsIncrement: assistantStepMsgs,
      hadProgress: assistantStepMsgs > 0 || toolStepMsgs > 0,
      finalActorStatus: effectiveActorStatus,
      hasFailureOutcome,
    });
    if (settlementStatus) {
      tx.onCommit(() => ctx.timers.recheckAfterRelease(boundary.actorId));
    }
    // Refresh already-delivered owner messages in live clients after a terminal failure.
    if (drainedSeqs.length && (settlementStatus === 'failed' || settlementStatus === 'exhausted')) {
      const failed = ctx.db.raw.prepare(
        `SELECT seq FROM inbox WHERE seq IN (SELECT value FROM json_each(?)) AND ${ownerInboxSqlPredicate()}`,
      ).all(JSON.stringify(drainedSeqs));
      for (const { seq } of failed) {
        ctx.db.appendSyncAction('inbox', String(seq), 'upsert', { seq, receiptOnly: true }, now);
      }
    }
    const cbOutcome: 'completed' | 'interrupted' | 'failed' | null =
      settlementStatus === 'completed'
        ? 'completed'
        : settlementStatus === 'interrupted'
          ? 'interrupted'
          : settlementStatus === 'failed' || settlementStatus === 'exhausted'
            ? 'failed'
            : !hasFailureOutcome && assistantStepMsgs > 0 && effectiveActorStatus === 'idle'
              ? 'completed'
              : null;
    const outcome = settlementStatus ?? cbOutcome;
    if (activeTurn && outcome) {
      tx.onCommit(() => ctx.turnPhases?.finish(activeTurn, now, outcome, boundary.turnAttemptSettlement?.failureReason, boundary));
    }
    if (cbOutcome && !validatedQuarantine?.countTowardsGlobalCb) {
      const settlementReason = boundary.turnAttemptSettlement?.failureReason;
      const settledTurnId = verifiedTurnId;
      const settledLeaseEpoch = verifiedLeaseEpoch;
      const settledProvider = activeTurn?.providerKey;
      tx.onCommit(() => {
        ctx.scheduler.recordProviderTurnOutcome(boundary.actorId, cbOutcome, now, {
          turnId: settledTurnId,
          leaseEpoch: settledLeaseEpoch,
          ...(settlementReason ? { reason: settlementReason } : {}),
          ...(settledProvider ? { provider: settledProvider } : {}),
        });
      });
    }
  }

  // 7d. Atomically register retry quarantine / cooldown inside the same boundary.commit transaction
  // so no other runner can observe `idle` + released lease before quarantine takes effect (R61-1 TOCTOU).
  let quarantineRes: ReturnType<typeof execActorQuarantine> | undefined;
  if (
    validatedQuarantine &&
    (validatedQuarantine.fatal ||
      validatedQuarantine.effectiveBackoffMs === undefined ||
      validatedQuarantine.effectiveBackoffMs > 0)
  ) {
    quarantineRes = execActorQuarantine(
      ctx,
      boundary.actorId,
      validatedQuarantine.reason,
      validatedQuarantine.fatal,
      validatedQuarantine.effectiveBackoffMs,
      now,
      validatedQuarantine.countTowardsGlobalCb,
      validatedQuarantine.faultDomain,
      effectiveCaller,
      tx,
      validatedQuarantine.provider,
    );
    if (quarantineRes.seq > 0) lastSeq = quarantineRes.seq;
  }

  // 8. Append boundary turn sync_action and return authoritative post-commit active watermark
  const spentRow = ctx.stmts.stmtSelectActorSpent.get(boundary.actorId) as
    | { spent_cents: number }
    | undefined;
  const spentCents = spentRow ? Number(spentRow.spent_cents) : 0;
  const wmRow = ctx.stmts.stmtMaxActiveViewPosition.get(boundary.actorId) as { max_pos: number };
  const activeWatermarkPos = Number(wmRow?.max_pos ?? 0);

  lastSeq = ctx.db.appendSyncAction(
    'actor',
    boundary.actorId,
    'event',
    {
      turnId: boundary.turnId ?? null,
      status: boundary.actorStatus ?? null,
      costCents,
      spentCents,
      messages: effectiveMessages.length,
      viewEntries: effectiveViewEntries.length,
      drained,
    },
    now,
  );

  const result = {
    seq: lastSeq,
    committedAt: now,
    spentCents,
    drained,
    activeWatermarkPos,
    ...(quarantineRes
      ? {
          quarantinedUntil: quarantineRes.quarantinedUntil,
          providerCircuitOpen: quarantineRes.providerCircuitOpen,
        }
      : {}),
  };

  if (boundary.idempotencyKey) {
    const spendPayloadHash = computeCanonicalSpendPayloadHash(boundary);
    ctx.stmts.stmtInsertBatchIdem.run(
      boundary.idempotencyKey,
      boundary.actorId,
      JSON.stringify({
        ...result,
        _idemMeta: {
          op: 'boundary.commit',
          turnId: verifiedTurnId ?? boundary.turnId ?? null,
          leaseEpoch: verifiedLeaseEpoch ?? boundary.leaseEpoch ?? null,
          ...(isSpendReconciliationOnly ? { spendReconciliationOnly: true } : {}),
          ...(spendPayloadHash ? { spendPayloadHash } : {}),
        },
      }),
      now,
    );
  }

  return result;
}
