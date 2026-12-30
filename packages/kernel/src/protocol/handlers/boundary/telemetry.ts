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

import { toStrictNonNegInt, isPlainBoundaryObj } from './shared.ts';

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

export function isPureUsageWatermarkMessage(msg: BoundaryMessageInput | null | undefined): boolean {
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

export function isFailureBoundaryMessage(msg: BoundaryMessageInput): boolean {
  if (msg.kind === 'error' || msg.kind === 'turn_interrupted') return true;
  const meta = msg.meta;
  if (!meta) return false;
  if (meta.failed === true || meta.aborted === true || meta.timedOut === true) return true;
  if (meta.accountFatal !== undefined && meta.accountFatal !== null) return true;
  return false;
}

export function shouldClearRunnerFailureStatusLine(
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

export function nonNegFinite(v: unknown): number | undefined {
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

export function externalizeMessageSteps(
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

export function normalizeMessageMeta(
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

export function extractInboxMirrorSeqForActor(actorId: string, entryId: string): number | null {
  const prefix = `inbox:${actorId}:`;
  if (!entryId.startsWith(prefix)) return null;
  const raw = entryId.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const seq = Number(raw);
  return Number.isSafeInteger(seq) ? seq : null;
}

export function extractMessageInboxSeq(actorId: string, msg: BoundaryMessageInput): number | null {
  if (msg.role !== 'user') return null;
  const metaSeq = msg.meta?.inboxSeq;
  if (typeof metaSeq === 'number' && Number.isSafeInteger(metaSeq) && metaSeq > 0) {
    return metaSeq;
  }
  return extractInboxMirrorSeqForActor(actorId, msg.id);
}

export function extractMidTurnUpdateInboxSeq(actorId: string, update: unknown): number | null {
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
