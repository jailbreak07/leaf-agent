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

import {
  assertSpendReconciliationEpoch, computeCanonicalSpendPayloadHash, getBoundaryCaller,
  indexContextBlobs, validateBoundaryQuarantine, validateBoundaryTrace, isPlainBoundaryObj,
  toStrictNonNegInt, toOptionalStrictNonNegInt, toPositiveSafeInt, hasReservedBgTaskKind,
  assertBoundaryCommitAuthorized,
} from './shared.ts';
import { externalizeMessageSteps, normalizeMessageMeta, extractMessageInboxSeq, isFailureBoundaryMessage, isPureUsageWatermarkMessage, shouldClearRunnerFailureStatusLine, type PreExternalizedMessageSteps } from './telemetry.ts';
import { filterDeletedInboxBoundaryEntries } from './inbox-filter.ts';

export interface BoundaryCommitResult {
  seq: number; committedAt: number; spentCents: number; drained: number;
  activeWatermarkPos?: number; quarantinedUntil?: number | null;
  providerCircuitOpen?: boolean; idempotent?: boolean;
}
export interface PreparedBoundaryCommit {
  boundary: BoundaryRequest; effectiveCaller?: KernelCallerIdentity;
  targetActorRow?: { status: string; kind?: string };
  effectiveActorStatus?: string; isSpendReconciliationOnly: boolean;
  spendReconciliationTombstone?: { actor_id: string }; activeTurn?: ActiveTurn;
  verifiedTurnId?: string; verifiedLeaseEpoch?: number; now: number;
  validatedQuarantine?: ReturnType<typeof validateBoundaryQuarantine>;
  validatedTraces?: ReturnType<typeof validateBoundaryTrace>[];
  costCents: number; apiMessageCost?: number;
}
export function prepareBoundaryCommit(
  ctx: KernelHandlerContext, boundary: BoundaryRequest, tx: GroupCommitTx, caller?: KernelCallerIdentity,
): PreparedBoundaryCommit | BoundaryCommitResult {
  const effectiveCaller = caller ?? getBoundaryCaller(boundary);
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

  if (targetActorRow?.kind === 'worker' && !isTerminalActorStatus(targetActorRow.status) &&
      boundary.turnAttemptSettlement?.status === 'completed' &&
      (effectiveActorStatus === 'idle' || effectiveActorStatus === 'closed' || effectiveActorStatus === 'exited')) {
    const session = ctx.db.raw.prepare(`SELECT role FROM actor_issue_sessions WHERE actor_id=? AND role<>'helper'
      ORDER BY role='ephemeral' LIMIT 1`).get(boundary.actorId);
    if (session) effectiveActorStatus = session.role === 'ephemeral' ? 'closed' : 'idle';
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


  return { boundary, effectiveCaller, targetActorRow, effectiveActorStatus, isSpendReconciliationOnly,
    spendReconciliationTombstone, activeTurn, verifiedTurnId, verifiedLeaseEpoch, now,
    validatedQuarantine, validatedTraces, costCents, apiMessageCost };
}
