import { reviveIdleWorkerInTx } from '../../store/idle-worker-archive.ts';
import {
  DISCOVERY_PROJECTS_KEY, readDiscoveryProjects,
  AUTOPILOT_ROUND_KEY,
  readAutopilotRound,
  PENDING_CHAT_INPUT_SQL,
  PENDING_INBOX_TIMER_SQL,
  PENDING_SCHEDULED_INBOX_SQL,
  deliveredInboxSqlPredicate,
  findSupersededInboxSeqs,
  isIdempotentInboxDedup,
  isOwnerInboxMessage,
  isReservedOwnerInboxKind,
  isTrustedOwnerSenderId,
  normalizeInboxSeq,
  parseTabSeenJson,
  pendingInboxSql,
  shouldExposeIssueForInboxMessage,
} from '../../../../store/src/index.ts';
import { syncInboxDeliverablesInTx } from '../../store/deliverables-backfill.ts';
import {
  isClosedIssueStatus,
  normalizeOwnerSignal,
  parseParticipants,
  resolveEffectiveOwnerSignal,
  type OwnerSignal,
} from '../../../../store/src/index.ts';
import {
  extractInboxPayloadText,
  isTerminalActorStatus,
  normalizeReadUrgency,
  upsertKernelMeta,
} from '../../store/schema.ts';
import {
  deleteInboxFtsInTx,
  enqueueExistingDeliverablesRefreshInTx,
  indexInboxInTx,
  type PreExtractedDeliverableBody,
} from '../../store/search-index-writer.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { isCompletionInboxPayload, unreadInboxRefs } from '../../scheduler/wait-tracker.ts';
import type { WakeupReason } from '../../scheduler/turn-scheduler.ts';
import {
  STOP_ROUTING_COLUMNS,
  TASK_DIRECTORY_INPUT_SQL,
  type ClaimedInputRoute,
  assertRunningTurnAttemptInTx,
  recordInboxTakeInTx,
  settleRunningTurnAttemptOnReleaseInTx,
  isValidExecutionIdentity,
} from '../../scheduler/turn-attempts.ts';
import {
  MAX_CONDITION_TIMEOUT_MS,
  parseWhenSchedule,
  validateInboxSchedule,
  type ParsedConditionSchedule,
  type ValidatedInboxSchedule,
} from '../../scheduler/time-parser.ts';
import type {
  InboxPostInput,
  PendingChatScope,
  SkippedWorkerIssueBinding,
  WorkerIssueBindingReceipt,
} from '../types.ts';
import {
  makeBadRequest, makeCodedError, makeFailedPrecondition, resolveInboxTargetActorId, safeParseMeta,
  type KernelHandlerContext,
} from './handler-context.ts';
import {
  bindActorIssuesInTx,
  inspectExplicitIssueIdsForWorkerMessage,
  parseInboxPayloadObject,
  resolveAndValidateDelegateInboxIssues,
  selectActorBoundIssueIds,
} from './delegate-issue-gate.ts';
import { execIssueUpdate, maybePromoteDelegatedIssueToDoing } from './issues.ts';
import { parseOwnerSignalInput } from './issue-owner-state.ts';
import {
  allocateNextOwnerRequestNumInTx,
  autoResolveOpenOwnerRequestsInTx,
  createOwnerRequestInTx,
  normalizeInlineResolveBindings,
  parseQuotedOwnerRequestSeqs,
  resolveOwnerRequestsInTx,
  restoreAnsweredOwnerRequestsForCancelledInboxInTx,
  validateNeedsReplyTargetInTx,
} from './issue-requests.ts';
import {
  makePermissionDeniedError,
  requirePlatformCaller,
  resolveCallerIdentity,
  selectActorHierarchyRow,
  type KernelCallerIdentity,
} from './subtree-authz.ts';

const NON_ROOT_ALLOWED_INBOX_KINDS = new Set<string>([
  'message',
  'issue_say',
]);

const NON_ROOT_FORBIDDEN_INBOX_SPOOF_KEYS_LOWER = new Set<string>([
  'dream',
  'external',
  'targetid',
  'target_id',
  'targetactorid',
  'target_actor_id',
]);

const NON_ROOT_PINNED_IDENTITY_PAYLOAD_KEYS_LOWER = new Set<string>([
  'from',
  'senderid',
  'sender_id',
  'actorid',
  'actor_id',
  'by',
]);

const NON_ROOT_FORBIDDEN_INBOX_PROVISIONING_KEYS_LOWER = new Set<string>([
  'writescope',
  'write_scope',
  'worktree',
  'worktreepath',
  'worktree_path',
  'worktreeroot',
  'worktree_root',
  'readonly',
  'read_only',
  'workdir',
  'work_dir',
  'baserepo',
  'base_repo',
  'branch',
  'sandboxmode',
  'sandbox_mode',
  'requiredcapabilities',
  'required_capabilities',
  'blobrefs',
  'blob_refs',
  'inputmanifestsha256',
  'input_manifest_sha256',
]);

function isReservedBgTaskInboxKind(val: unknown): boolean {
  return typeof val === 'string' && val.trim().toLowerCase().startsWith('bg_task.');
}

function isAllowedNonRootInboxKind(val: unknown): val is string {
  return typeof val === 'string' && NON_ROOT_ALLOWED_INBOX_KINDS.has(val.trim().toLowerCase());
}

function findForbiddenNonRootSpoofField(
  obj: Record<string, unknown> | null | undefined,
  callerActorId: string,
): string | null {
  if (!obj) return null;
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (NON_ROOT_FORBIDDEN_INBOX_SPOOF_KEYS_LOWER.has(lower)) {
      return k;
    }
    if (NON_ROOT_PINNED_IDENTITY_PAYLOAD_KEYS_LOWER.has(lower)) {
      if (typeof v !== 'string' || v.trim() !== callerActorId) {
        return k;
      }
    }
  }
  return null;
}

function isPeriodicWhenExpression(whenExpr: string, now: number): boolean {
  const trimmed = whenExpr.trim();
  if (!trimmed || /^if\s+/i.test(trimmed)) return false;
  try {
    return parseWhenSchedule(trimmed, now, { minPeriodMs: 0 }).kind === 'periodic';
  } catch {
    return /^(?:every\s+|.+\s+every\s+)/i.test(trimmed);
  }
}

function findForbiddenProvisioningKey(obj: Record<string, unknown> | null | undefined): string | null {
  if (!obj) return null;
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (NON_ROOT_FORBIDDEN_INBOX_PROVISIONING_KEYS_LOWER.has(k.toLowerCase())) {
      return k;
    }
  }
  return null;
}

type InboxExecutionLease = Pick<InboxPostInput, 'turnId' | 'leaseEpoch'>;

function assertInboxLeaseInTx(
  ctx: KernelHandlerContext,
  operation: 'post' | 'drain',
  leaseActorId: string,
  lease: InboxExecutionLease,
  now: number,
  payloadTurnId?: string,
): string {
  const activeTurn = leaseActorId ? ctx.scheduler.getActiveTurn(leaseActorId) : undefined;
  const activeTurnExpired = activeTurn !== undefined && ctx.scheduler.isTurnLeaseExpired(activeTurn, now);
  if (
    !leaseActorId ||
    !activeTurn ||
    activeTurnExpired ||
    !isValidExecutionIdentity(lease.turnId, lease.leaseEpoch) ||
    activeTurn.turnId !== lease.turnId ||
    activeTurn.leaseEpoch !== lease.leaseEpoch ||
    (payloadTurnId !== undefined && payloadTurnId !== lease.turnId)
  ) {
    const err = new Error(
      activeTurnExpired
        ? `Inbox ${operation} turn ${lease.turnId ?? '(missing)'} (epoch=${lease.leaseEpoch ?? 'missing'}) lease expired for actor ${leaseActorId || '(unknown)'} (expiredAt=${activeTurn!.expiresAt})`
        : `Inbox ${operation} turn ${lease.turnId ?? '(missing)'} (epoch=${lease.leaseEpoch ?? 'missing'}) is not the active lease for actor ${leaseActorId || '(unknown)'} (active: ${activeTurn?.turnId ?? 'none'} epoch=${activeTurn?.leaseEpoch ?? 'none'})`,
    ) as Error & { code?: string; data?: unknown };
    err.code = 'TURN_NOT_OWNED';
    err.data = {
      actorId: leaseActorId || null,
      turnId: lease.turnId ?? null,
      leaseEpoch: lease.leaseEpoch ?? null,
      activeTurnId: activeTurnExpired ? null : (activeTurn?.turnId ?? null),
      activeLeaseEpoch: activeTurnExpired ? null : (activeTurn?.leaseEpoch ?? null),
      ...(activeTurnExpired ? { expired: true, leaseExpiresAt: activeTurn!.expiresAt } : {}),
    };
    throw err;
  }
  return assertRunningTurnAttemptInTx(ctx.db.raw, leaseActorId, lease.turnId!, lease.leaseEpoch!).attemptId;
}

function assertInboxTargetActive(ctx: KernelHandlerContext, targetActorId: string, directPostAt?: number): void {
  if (targetActorId !== 'user') {
    const targetActor = ctx.stmts.stmtSelectActorStatus.get(targetActorId) as
      | { status: string }
      | undefined;
    if (targetActor && isTerminalActorStatus(targetActor.status)) {
      if (directPostAt !== undefined && targetActor.status === 'closed' &&
          !ctx.scheduler.getActiveTurn(targetActorId) && reviveIdleWorkerInTx(ctx.db.raw, targetActorId, directPostAt)) {
        ctx.db.appendSyncAction('actor', targetActorId, 'upsert',
          { id: targetActorId, status: 'idle', updatedAt: directPostAt }, directPostAt);
        return;
      }
      const err = new Error(
        `Cannot post inbox message to terminal actor ${targetActorId} (status=${targetActor.status})`,
      ) as Error & { code?: string; data?: unknown };
      err.code = 'FAILED_PRECONDITION';
      err.data = { targetActorId, status: targetActor.status };
      throw err;
    }
  }
}

function issueReplyActor(ctx: KernelHandlerContext, rawId: unknown) {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id || isTrustedOwnerSenderId(id)) return null;
  const actor = ctx.stmts.stmtSelectActorStatus.get(id) as { status: string; kind: string } | undefined;
  const status = actor?.status.trim().toLowerCase();
  if (!actor || !status || isTerminalActorStatus(status) || status === 'done' || status === 'stopped') return null;
  return { id, kind: actor.kind, paused: status === 'held' };
}

// The gateway's snapshot can predate a close, handoff or worker exit. Resolve
// ownership and delivery together, only for a fresh primary Owner reply.
function resolveIssueReplyInTx(
  ctx: KernelHandlerContext, id: string, requestedId: string, route: 'assignee' | 'explicit' | undefined,
) {
  const issue = ctx.stmts.stmtSelectIssue.get(id) as {
    status: string; assignee_id: string | null; defer_until: number | null;
    created_by: string; participants: string; meta: string;
  };
  const meta = safeParseMeta(issue.meta);
  const assignee = issueReplyActor(ctx, issue.assignee_id);
  let target = route === 'assignee' ? assignee : issueReplyActor(ctx, requestedId);
  if (route !== 'assignee' && !target) {
    throw makeFailedPrecondition(`Cannot post inbox message to terminal actor ${requestedId}`);
  }
  if (route === 'assignee' && assignee?.paused) {
    // A temporary pause retains ownership. Recheck the same coordinators as
    // resolveReturnTarget against the current issue, even if the old project is still live.
    target = null;
    const filer = [meta.created_by, meta.createdBy, meta.filer, meta.filedBy, meta.filed_by]
      .find(v => typeof v === 'string' && v.trim() && !isTrustedOwnerSenderId(v));
    for (const candidate of [issue.created_by, filer, ...parseParticipants(issue.participants)]) {
      const actor = issueReplyActor(ctx, candidate);
      if (actor && !actor.paused && actor.kind === 'root') {
        target = actor;
        break;
      }
    }
  }
  let reassignTo: string | undefined;
  if (!assignee || !target) {
    const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
    const root = issueReplyActor(ctx, rootRow?.id ?? null);
    if (!root || root.paused) throw makeFailedPrecondition('No active root for issue reply');
    target ??= root;
    if (!assignee) reassignTo = root.id;
  }
  return {
    id, targetActorId: target.id, reassignTo,
    // A gateway follow-up starts an assigned todo. An ordinary inbox comment
    // on a runnable todo only touches it.
    resume: !assignee || isClosedIssueStatus(issue.status) || issue.defer_until !== null ||
      (route !== undefined && issue.status === 'todo') || meta.stage === 'parked',
  };
}

// A page can outlive its issue assignment or even its original file reference.
// Check the owner's key across recipients and issues inside the inbox write transaction.
function findPageReply(
  ctx: KernelHandlerContext, key: string, kind: string, refId: string | null, payload: Record<string, unknown>,
) {
  const row = ctx.stmts.stmtSelectUserMutation.get(key) as
    | { seq: number; target_actor_id: string; kind: string; ref_id: string | null; payload: string }
    | undefined;
  if (!row) return;
  const prior = parseInboxPayloadObject(row.payload);
  if (!prior || row.kind !== kind || (kind === 'issue_say' && row.ref_id !== refId) ||
      prior.source !== payload.source || prior.deliverablePath !== payload.deliverablePath ||
      prior.version !== payload.version || prior.text !== payload.text || prior.cut !== payload.cut) {
    throw Object.assign(new Error('clientMutationId already used for another reply'), { code: 'CONFLICT' });
  }
  return row;
}

const COMPLETION_UNREAD_PREFIX_RE =
  /^\[系统提示\] 结报时仍有未领取的消息（[^）]*），以下结论可能未包含这些要求。\n/;

function stripCompletionUnreadPrefix(storedText: string, incomingText: string): string {
  if (!incomingText.startsWith('[系统提示] 结报时仍有未领取的消息（')) {
    return storedText.replace(COMPLETION_UNREAD_PREFIX_RE, '');
  }
  return storedText;
}

function makeInboxConflict(detail: string): Error & { code: string } {
  const msg = detail.startsWith('CONFLICT:') ? detail : `CONFLICT: ${detail}`;
  return Object.assign(new Error(msg), { code: 'CONFLICT' });
}

/**
 * Owner chat input may interrupt an active turn only when it belongs to one of
 * that turn's claimed conversations. A claimed main-chat input is represented
 * by a null ref_id and main_chat=1. Issue replies stay scoped to their issue.
 */
function ownerInputMatchesClaimedRoute(
  active: { claimedRoutes?: readonly ClaimedInputRoute[] },
  refId: string | null,
): boolean {
  const routes = active.claimedRoutes;
  if (!routes?.length) return false;
  return routes.some((route) => refId
    ? route.ref_id?.trim().toUpperCase() === refId.trim().toUpperCase()
    : route.ref_id === null && Boolean(route.main_chat));
}

export function execInboxPost(
  ctx: KernelHandlerContext,
  msg: InboxPostInput,
  now: number,
  tx?: GroupCommitTx,
  wakeupReason: WakeupReason = 'inbox',
  caller?: KernelCallerIdentity,
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  preHashedFiles?: ReadonlyMap<string, string | null>,
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>,
  directInboxRequest = false,
): {
  inboxSeq: number;
  syncSeq: number;
  targetActorId: string;
  deduplicated?: boolean;
  issueBinding?: WorkerIssueBindingReceipt;
} {
  const resolvedCaller = resolveCallerIdentity(ctx.db.raw, caller);
  const callerId = resolvedCaller?.callerActorId ?? '';
  if (isReservedOwnerInboxKind(msg.kind)) {
    if (!isTrustedOwnerSenderId(msg.senderId)) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: sender "${msg.senderId ?? ''}" is not authorized to post reserved owner inbox kind "${msg.kind}"`,
      );
    }
    if (callerId) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: actor "${callerId}" is not authorized to post reserved owner inbox kind "${msg.kind}"`,
      );
    }
  } else if (callerId && isTrustedOwnerSenderId(msg.senderId)) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: actor "${callerId}" cannot spoof owner sender "${msg.senderId}"`,
    );
  }
  const inspectedPayloadObj = parseInboxPayloadObject(msg.payload);
  const hasCallerSuppliedSchedule = Boolean(
    inspectedPayloadObj &&
      Object.prototype.hasOwnProperty.call(inspectedPayloadObj, '_schedule') &&
      inspectedPayloadObj._schedule !== undefined,
  );
  if (
    msg.deliverAt !== undefined &&
    (typeof msg.deliverAt !== 'number' || !Number.isFinite(msg.deliverAt) || msg.deliverAt < 0)
  ) {
    const err = new Error(`Invalid deliverAt in inbox.post: ${String(msg.deliverAt)}`) as Error & { code?: string };
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  if (
    msg.sourceCreatedAt !== undefined &&
    msg.sourceCreatedAt !== null &&
    (typeof msg.sourceCreatedAt !== 'number' || !Number.isFinite(msg.sourceCreatedAt) || msg.sourceCreatedAt <= 0)
  ) {
    const err = new Error(`Invalid sourceCreatedAt in inbox.post: ${String(msg.sourceCreatedAt)}`) as Error & { code?: string };
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  if (resolvedCaller) {
    if (hasCallerSuppliedSchedule) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot supply internal payload._schedule in inbox.post; use payload.when instead`,
      );
    }
    if (isReservedBgTaskInboxKind(msg.kind) || isReservedBgTaskInboxKind(inspectedPayloadObj?.kind)) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot post reserved bg_task.* inbox kind`,
      );
    }
    if (!resolvedCaller.isRoot) {
      const trimmedSender = typeof msg.senderId === 'string' ? msg.senderId.trim() : '';
      if (trimmedSender !== resolvedCaller.callerActorId) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: non-root actor "${resolvedCaller.callerActorId}" cannot spoof inbox senderId "${trimmedSender}"`,
        );
      }
      if (!isAllowedNonRootInboxKind(msg.kind)) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: non-root actor "${resolvedCaller.callerActorId}" cannot post inbox kind "${String(msg.kind ?? '')}" (allowed: message, issue_say)`,
        );
      }
      msg = { ...msg, kind: msg.kind.trim().toLowerCase() };
      if (inspectedPayloadObj?.kind !== undefined && !isAllowedNonRootInboxKind(inspectedPayloadObj.kind)) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: non-root actor "${resolvedCaller.callerActorId}" cannot post payload.kind "${String(inspectedPayloadObj.kind)}" (allowed: message, issue_say)`,
        );
      }
      const spoofedPayloadField = findForbiddenNonRootSpoofField(
        inspectedPayloadObj,
        resolvedCaller.callerActorId,
      );
      if (spoofedPayloadField !== null) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: non-root actor "${resolvedCaller.callerActorId}" cannot include spoofed or reserved payload field "${spoofedPayloadField}" in inbox.post`,
        );
      }
      const forbiddenKey =
        findForbiddenProvisioningKey(msg as unknown as Record<string, unknown>) ??
        findForbiddenProvisioningKey(inspectedPayloadObj);
      if (forbiddenKey !== null) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: non-root actor "${resolvedCaller.callerActorId}" cannot include provisioning field "${forbiddenKey}" in inbox.post`,
        );
      }
    }
  }
  // Gateway routing hints are private to this write. A replay can reference a
  // recipient that no longer exists, so resolve the target after deduplication.
  const replyRoute = msg.kind === 'issue_say' && msg.senderId === 'user' &&
    (inspectedPayloadObj?.issueReplyRoute === 'assignee' || inspectedPayloadObj?.issueReplyRoute === 'explicit')
    ? inspectedPayloadObj.issueReplyRoute : undefined;
  const isFromOwner = isOwnerInboxMessage({ senderId: msg.senderId, kind: msg.kind });
  // RetentionGc may have reaped a worker since it consumed its copy. Its
  // literal ID can still match a receipt, but never allow a new delivery.
  let missingTarget: unknown;
  const resolveTarget = (id: string) => {
    try {
      return resolveInboxTargetActorId(ctx.stmts, id, msg.senderId);
    } catch (err) {
      if ((err as { code?: string }).code !== 'ACTOR_NOT_FOUND' ||
          isFromOwner || !msg.clientMutationId || id.trim().toLowerCase() === 'parent') throw err;
      missingTarget ??= err;
      return id.trim();
    }
  };
  let targetActorId = replyRoute ? msg.targetActorId : resolveTarget(msg.targetActorId);
  const preflight = (msg.preflightTargetActorIds ?? []).map(resolveTarget);
  const requestedReadUrgency = normalizeReadUrgency(msg.readUrgency);
  let readUrgency = requestedReadUrgency;
  if (resolvedCaller && !resolvedCaller.isRoot) {
    if (readUrgency === 'interrupt') {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: non-root actor "${resolvedCaller.callerActorId}" cannot post inbox message with readUrgency "interrupt"`,
      );
    }
    const callerRow = selectActorHierarchyRow(ctx.db.raw, resolvedCaller.callerActorId);
    const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
    const allowedTargets = new Set<string>([resolvedCaller.callerActorId]);
    if (callerRow) {
      const parentId = callerRow.parent_id?.trim();
      if (parentId) {
        allowedTargets.add(parentId);
        if (parentId === 'root' && rootRow?.id) {
          allowedTargets.add(rootRow.id);
        }
      } else if (callerRow.kind?.trim().toLowerCase() === 'worker') {
        allowedTargets.add('root');
        if (rootRow?.id) allowedTargets.add(rootRow.id);
      }
      const projectId = callerRow.project_id?.trim();
      if (projectId) allowedTargets.add(projectId);
    }
    const forbidden = [targetActorId, ...preflight].find(id =>
      id === 'user' || isTrustedOwnerSenderId(id) || !allowedTargets.has(id),
    );
    if (forbidden) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: non-root actor "${resolvedCaller.callerActorId}" cannot post inbox message to "${forbidden}"`,
      );
    }
  }
  const allowTerminal = (msg as { allowTerminal?: boolean }).allowTerminal === true;
  // Execution-originated inbox writeback lease fencing:
  // 1. When top-level `turnId` or `leaseEpoch` is present, verify BOTH match the active lease
  //    AND durable `running` attempt inside this write tx.
  // 2. When only legacy `payload.turnId` is present (no top-level lease fields), reject if the
  //    active turn is expired/mismatched OR if a durable `turn_attempts` row proves that turn already ended.
  const payloadTurnId =
    typeof inspectedPayloadObj?.turnId === 'string' && inspectedPayloadObj.turnId.trim()
      ? inspectedPayloadObj.turnId.trim()
      : undefined;
  const leaseActorId = callerId || (typeof msg.senderId === 'string' ? msg.senderId.trim() : '');
  if (msg.turnId !== undefined || msg.leaseEpoch !== undefined) {
    assertInboxLeaseInTx(ctx, 'post', leaseActorId, msg, now, payloadTurnId);
  } else if (payloadTurnId !== undefined && leaseActorId) {
    const activeTurn = ctx.scheduler.getActiveTurn(leaseActorId);
    const activeTurnExpired = activeTurn !== undefined && ctx.scheduler.isTurnLeaseExpired(activeTurn, now);
    let staleAttemptStatus: string | null = null;
    if (!activeTurn) {
      const attemptRow = ctx.db.raw
        .prepare(
          `SELECT status FROM turn_attempts WHERE actor_id = ? AND turn_id = ? ORDER BY lease_epoch DESC LIMIT 1`,
        )
        .get(leaseActorId, payloadTurnId) as { status?: string } | undefined;
      if (attemptRow?.status && attemptRow.status !== 'running') {
        staleAttemptStatus = attemptRow.status;
      }
    }
    if (
      (activeTurn && (activeTurnExpired || activeTurn.turnId !== payloadTurnId)) ||
      staleAttemptStatus !== null
    ) {
      const err = new Error(
        activeTurnExpired
          ? `Inbox post payload.turnId ${payloadTurnId} lease expired for actor ${leaseActorId} (expiredAt=${activeTurn!.expiresAt})`
          : `Inbox post payload.turnId ${payloadTurnId} is not the active lease for actor ${leaseActorId} (active: ${activeTurn?.turnId ?? 'none'}${staleAttemptStatus ? `, attemptStatus=${staleAttemptStatus}` : ''})`,
      ) as Error & { code?: string; data?: unknown };
      err.code = 'TURN_NOT_OWNED';
      err.data = {
        actorId: leaseActorId,
        turnId: payloadTurnId,
        leaseEpoch: null,
        activeTurnId: activeTurnExpired ? null : (activeTurn?.turnId ?? null),
        activeLeaseEpoch: activeTurnExpired ? null : (activeTurn?.leaseEpoch ?? null),
        ...(activeTurnExpired ? { expired: true, leaseExpiresAt: activeTurn!.expiresAt } : {}),
      };
      throw err;
    }
  }
  const isDelegateInbox =
    typeof msg.kind === 'string' && msg.kind.trim().toLowerCase() === 'delegate';
  // Persist the same object we validate, including issueIds when adding replyTo.
  if (isDelegateInbox) msg = { ...msg, kind: 'delegate', payload: inspectedPayloadObj ?? msg.payload };
  // Both direct CLI writes and boundary posts reach here after lease validation.
  // Only persist the join key. The final steps may arrive after this post.
  const reportTurnId = targetActorId === 'user' && msg.senderId === leaseActorId &&
    (msg.kind === 'message' || msg.kind === 'issue_say' || msg.kind === 'report') ? msg.turnId : undefined;
  let payloadObj = inspectedPayloadObj && (isDelegateInbox || reportTurnId || replyRoute || typeof msg.payload === 'object')
    ? { ...inspectedPayloadObj }
    : null;
  // A forwarded report must join its own batch. Only the scheduler can
  // assign membership or mark this new delivery ready.
  if (inspectedPayloadObj && ('_soonBatch' in inspectedPayloadObj || '_soonFlushedAt' in inspectedPayloadObj)) {
    payloadObj ??= { ...inspectedPayloadObj };
    delete payloadObj._soonBatch;
    delete payloadObj._soonFlushedAt;
  }
  if (replyRoute) delete payloadObj?.issueReplyRoute;
  if (reportTurnId) {
    if (!payloadObj && typeof msg.payload === 'string') payloadObj = { text: msg.payload };
    if (payloadObj) payloadObj.turnId = reportTurnId;
  }
  // Direct `ctx post` writes carry the lease on the envelope. Persist the same
  // execution fence inside the durable payload so startup recovery can
  // attribute an end report after the runner process disappears. Capability
  // proxy writes already stamp these fields, and this assignment is idempotent.
  if (payloadObj && msg.turnId !== undefined && msg.leaseEpoch !== undefined) {
    payloadObj.turnId = msg.turnId;
    payloadObj.leaseEpoch = msg.leaseEpoch;
  }
  const delegateResolved = isDelegateInbox
    ? resolveAndValidateDelegateInboxIssues(ctx, {
        refId: msg.refId,
        payload: msg.payload,
      })
    : null;
  const delegateIssueId = delegateResolved?.primaryIssueId ?? null;

  const trimStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const topReplyTo = trimStr((msg as { replyTo?: unknown }).replyTo);
  if (topReplyTo !== undefined) {
    payloadObj = payloadObj
      ? { ...payloadObj, replyTo: payloadObj.replyTo ?? topReplyTo }
      : { text: typeof msg.payload === 'string' ? msg.payload : '', replyTo: topReplyTo };
  }
  const resolvedReplyTo = trimStr(payloadObj?.replyTo) ?? topReplyTo ?? null;
  const topClientMutationId = trimStr((msg as { clientMutationId?: unknown }).clientMutationId);
  if (topClientMutationId !== undefined && payloadObj && !trimStr(payloadObj.clientMutationId)) {
    payloadObj.clientMutationId = topClientMutationId;
  }
  const resolvedClientMutationId = trimStr(payloadObj?.clientMutationId) ?? topClientMutationId ?? null;

  const rawSenderId = trimStr(msg.senderId) ?? '';
  const effectiveDedupSender = rawSenderId || callerId;
  const effectiveDedupKey =
    trimStr(msg.dedupKey) ?? (resolvedClientMutationId ? `cmid:${resolvedClientMutationId}` : undefined);
  const isIdempotentDedup = !!effectiveDedupKey && isIdempotentInboxDedup(effectiveDedupKey, msg.kind);
  const rawRefId = trimStr(msg.refId) ?? null;
  const candidateRefId = rawRefId && /^i\d+$/i.test(rawRefId) ? rawRefId.toUpperCase() : rawRefId;
  const existingRefIssue = candidateRefId
    ? (ctx.stmts.stmtSelectIssueIdExists.get(candidateRefId) as { id: string } | undefined)
    : undefined;
  const resolvedIssueRefId =
    existingRefIssue?.id ?? (rawRefId && /^i\d+$/i.test(rawRefId) ? rawRefId.toUpperCase() : null);
  const isIssueSay = msg.kind === 'issue_say' && resolvedIssueRefId !== null;
  const normalizedRefId = isIssueSay
    ? resolvedIssueRefId
    : delegateIssueId ?? resolvedIssueRefId ?? rawRefId;
  const isCcMessage =
    payloadObj?.cc === true || payloadObj?.cc === 1 || payloadObj?.cc === '1';
  const rawResolveRequests = Array.isArray(msg.resolveRequests)
    ? msg.resolveRequests
    : Array.isArray(payloadObj?.resolveRequests)
      ? (payloadObj!.resolveRequests as InboxPostInput['resolveRequests'])
      : undefined;
  const isInlineActorCaller = Boolean(callerId) || !isFromOwner;
  const bindings = normalizeInlineResolveBindings(
    rawResolveRequests, isIssueSay ? normalizedRefId : null, isInlineActorCaller ? 'obsolete' : 'answered',
  );
  if (isIssueSay && !isFromOwner && resolvedClientMutationId && bindings.length) {
    // Only the primary carries the resolution. Keep a copy on its receipt
    // even once the referenced requests have been closed.
    payloadObj ??= { text: typeof msg.payload === 'string' ? msg.payload : '' };
    payloadObj.resolveRequests = bindings;
  }
  if (isIdempotentDedup && effectiveDedupKey) {
    // Owner reply identity follows the issue, never its current executor. A silent
    // copy and its primary are separate operations even when their recipients swap.
    const rootId = !isFromOwner
      ? (ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined)?.id
      : undefined;
    const altDedupSender =
      rootId && rootId !== 'root'
        ? effectiveDedupSender === 'root'
          ? rootId
          : effectiveDedupSender === rootId
            ? 'root'
            : null
        : null;
    const lookupDedup = (sender: string) =>
      (isIssueSay && isFromOwner && resolvedClientMutationId
        ? ctx.stmts.stmtSelectIssueReplyByMutation.get(
            normalizedRefId, sender, resolvedClientMutationId, Number(isCcMessage),
          )
        : ctx.stmts.stmtSelectInboxByDedupKey.get(targetActorId, effectiveDedupKey, sender)
      ) as { seq: number; target_actor_id: string } | undefined;
    const pageReply = msg.senderId === 'user' && (isIssueSay || msg.kind === 'deliverable_reply')
      && resolvedClientMutationId && payloadObj?.source === 'deliverable_page_reply' ? payloadObj : null;
    const existing = pageReply
      ? findPageReply(ctx, effectiveDedupKey, msg.kind, normalizedRefId, pageReply)
      : lookupDedup(effectiveDedupSender) ?? (altDedupSender ? lookupDedup(altDedupSender) : undefined);
    const readHandoff = (obj: Record<string, unknown> | null | undefined) =>
      obj && Object.prototype.hasOwnProperty.call(obj, 'handoffTo') && obj.handoffTo !== undefined
        ? { has: true, to: typeof obj.handoffTo === 'string' ? obj.handoffTo.trim() || null : null }
        : { has: false, to: null };
    if (!pageReply && resolvedClientMutationId !== null) {
      type PriorInboxRow = {
        seq: number;
        target_actor_id: string;
        kind: string;
        ref_id: string | null;
        payload: string;
        read_urgency: string;
      };
      const priorRows: PriorInboxRow[] =
        isIssueSay && isFromOwner
          ? existing
            ? (ctx.db.raw
                .prepare(`SELECT seq, target_actor_id, kind, ref_id, payload, read_urgency FROM inbox WHERE seq = ?`)
                .all(existing.seq) as PriorInboxRow[])
            : []
          : (ctx.db.raw
              .prepare(
                `SELECT seq, target_actor_id, kind, ref_id, payload, read_urgency
                 FROM inbox
                 WHERE dedup_key = ?
                   AND (sender_id = ? OR (? IS NOT NULL AND sender_id = ?))
                 ORDER BY seq ASC`,
              )
              .all(
                effectiveDedupKey,
                effectiveDedupSender,
                altDedupSender,
                altDedupSender,
              ) as PriorInboxRow[]);
      if (priorRows.length > 0) {
        const firstPrior = priorRows[0]!;
        if (firstPrior.kind !== msg.kind) {
          throw makeInboxConflict(
            `Idempotency key "${resolvedClientMutationId}" already used for inbox kind "${firstPrior.kind}", cannot reuse for "${msg.kind}"`,
          );
        }
        if ((firstPrior.ref_id ?? null) !== (normalizedRefId ?? null)) {
          throw makeInboxConflict(
            `Idempotency key "${resolvedClientMutationId}" already used on ref "${firstPrior.ref_id ?? 'none'}", cannot reuse on "${normalizedRefId ?? 'none'}"`,
          );
        }
        if (!isFromOwner) {
          const incomingBatchTargets = [...new Set([targetActorId, ...preflight])].sort();
          const firstSyncRow = ctx.db.raw
            .prepare(
              `SELECT payload FROM sync_actions WHERE entity_type = 'inbox' AND entity_id = ? AND op = 'upsert' ORDER BY seq DESC LIMIT 1`,
            )
            .get(String(firstPrior.seq)) as { payload: string } | undefined;
          const firstSyncObj = firstSyncRow ? parseInboxPayloadObject(firstSyncRow.payload) : null;
          const recordedBatchTargets = Array.isArray(firstSyncObj?.batchTargets)
            ? (firstSyncObj!.batchTargets as unknown[])
                .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            : null;
          const priorBatchTargets =
            recordedBatchTargets && recordedBatchTargets.length > 0
              ? [...new Set(recordedBatchTargets)].sort()
              : [...new Set(priorRows.map((r) => r.target_actor_id))].sort();
          const isLegacyRoutedIssueSayCc =
            isIssueSay &&
            isCcMessage &&
            priorBatchTargets.length === 1 &&
            incomingBatchTargets.length === 1 &&
            trimStr(payloadObj?.routedTo) === priorBatchTargets[0];
          const sameTargets =
            incomingBatchTargets.length === priorBatchTargets.length &&
            incomingBatchTargets.every((t, idx) => t === priorBatchTargets[idx]);
          if (!sameTargets && !isLegacyRoutedIssueSayCc) {
            throw makeInboxConflict(
              `Idempotency key "${resolvedClientMutationId}" already used with different target(s) (${priorBatchTargets.join(', ')})`,
            );
          }
        }
        const matchedPrior = priorRows.find((r) => r.target_actor_id === targetActorId) ?? firstPrior;
        const matchedPriorObj = parseInboxPayloadObject(matchedPrior.payload);
        const nextText = extractInboxPayloadText(payloadObj ?? msg.payload);
        const priorText = stripCompletionUnreadPrefix(
          extractInboxPayloadText(matchedPriorObj ?? matchedPrior.payload),
          nextText,
        );
        if (priorText !== nextText) {
          throw makeInboxConflict(
            `Idempotency key "${resolvedClientMutationId}" already used with different message body`,
          );
        }
        if (isIssueSay) {
          if (!isFromOwner && JSON.stringify(matchedPriorObj?.explicitCc ?? []) !== JSON.stringify(payloadObj?.explicitCc ?? [])) {
            throw makeInboxConflict(`Idempotency key "${resolvedClientMutationId}" already used with different --cc`);
          }
          if (!isFromOwner && matchedPrior.target_actor_id === targetActorId &&
              JSON.stringify(matchedPriorObj?.resolveRequests ?? []) !== JSON.stringify(bindings)) {
            throw makeInboxConflict(`Idempotency key "${resolvedClientMutationId}" already used with different --resolve`);
          }
          const prevHandoff = readHandoff(matchedPriorObj);
          const nextHandoff = readHandoff(payloadObj);
          if (prevHandoff.has !== nextHandoff.has || (nextHandoff.has && prevHandoff.to !== nextHandoff.to)) {
            throw makeInboxConflict(
              `Idempotency key "${resolvedClientMutationId}" already used on ${normalizedRefId} with ${prevHandoff.has ? `handoff=${prevHandoff.to ?? 'none'}` : 'no handoff'}`,
            );
          }
        }
        const priorReplyTo = trimStr(matchedPriorObj?.replyTo) ?? null;
        if (priorReplyTo !== resolvedReplyTo) {
          throw makeInboxConflict(
            `Idempotency key "${resolvedClientMutationId}" already used with different replyTo`,
          );
        }
        if (Boolean(matchedPriorObj?.end) !== Boolean(payloadObj?.end)) {
          throw makeInboxConflict(
            `Idempotency key "${resolvedClientMutationId}" already used with different --end flag`,
          );
        }
        if ((trimStr(matchedPriorObj?.when) ?? null) !== (trimStr(payloadObj?.when) ?? null)) {
          throw makeInboxConflict(
            `Idempotency key "${resolvedClientMutationId}" already used with different --when schedule`,
          );
        }
        // ctx post uses body even with --kind issue_say. ctx issue say uses
        // text and has no --read option (older handoffs defaulted to normal).
        const compareRead = !isFromOwner && (!isIssueSay || typeof payloadObj?.body === 'string');
        if (compareRead && (matchedPriorObj?._requestedRead ?? matchedPrior.read_urgency) !== requestedReadUrgency) {
          throw makeInboxConflict(`Idempotency key "${resolvedClientMutationId}" already used with different --read urgency`);
        }
        if (matchedPrior.target_actor_id === targetActorId) {
          const topSig = parseOwnerSignalInput(msg.ownerSignal, 'inbox.post');
          const paySig =
            isIssueSay && payloadObj && payloadObj.signal !== undefined && payloadObj.signal !== null
              ? parseOwnerSignalInput(payloadObj.signal, 'inbox.post')
              : undefined;
          const effSig = topSig ?? paySig;
          const incomingNeedsReply =
            (isIssueSay && targetActorId === 'user' && effSig === 'needs_decision' && !isCcMessage) ||
            msg.needsReply === true ||
            payloadObj?.needsReply === true ||
            payloadObj?.needs_reply === true;
          const priorNeedsReply =
            matchedPriorObj?.needsReply === true || matchedPriorObj?.needs_reply === true;
          if (priorNeedsReply !== incomingNeedsReply) {
            throw makeInboxConflict(
              `Idempotency key "${resolvedClientMutationId}" already used with ${priorNeedsReply ? 'needsReply=true' : 'needsReply=false'}`,
            );
          }
        }
      }
    } else if (isIssueSay && !pageReply) {
      const priorRow = existing
        ? (ctx.db.raw.prepare(`SELECT ref_id, payload FROM inbox WHERE seq = ?`).get(existing.seq) as
            | { ref_id: string | null; payload: string }
            | undefined)
        : (ctx.db.raw
            .prepare(
              `SELECT ref_id, payload FROM inbox
               WHERE ref_id = ? AND kind = 'issue_say' AND dedup_key = ?
                 AND (sender_id = ? OR (? IS NOT NULL AND sender_id = ?))
               ORDER BY seq ASC LIMIT 1`,
            )
            .get(normalizedRefId, effectiveDedupKey, effectiveDedupSender, altDedupSender, altDedupSender) as
            | { ref_id: string | null; payload: string }
            | undefined);
      if (priorRow) {
        if (priorRow.ref_id && normalizedRefId && priorRow.ref_id !== normalizedRefId) {
          throw makeInboxConflict(
            `Idempotency key "${effectiveDedupKey}" already used on issue ${priorRow.ref_id}, cannot reuse on ${normalizedRefId}`,
          );
        }
        const prevHandoff = readHandoff(parseInboxPayloadObject(priorRow.payload));
        const nextHandoff = readHandoff(payloadObj);
        if (prevHandoff.has !== nextHandoff.has || (nextHandoff.has && prevHandoff.to !== nextHandoff.to)) {
          throw makeInboxConflict(
            `Idempotency key "${effectiveDedupKey}" already used on ${normalizedRefId} with ${prevHandoff.has ? `handoff=${prevHandoff.to ?? 'none'}` : 'no handoff'}`,
          );
        }
      }
    }
    // Issue replies are idempotent across assignee changes, main chat is actor-scoped.
    if (resolvedClientMutationId && msg.senderId === 'user' && !isCcMessage &&
        (msg.kind === 'user_message' || isIssueSay) &&
        ctx.db.raw.prepare(`SELECT 1 FROM cancelled_chat_inputs
          WHERE actor_id = ? AND issue_id = ? AND mutation_id = ?`)
          .get(normalizedRefId ? '' : targetActorId, normalizedRefId ?? '', resolvedClientMutationId)) {
      throw Object.assign(new Error('Chat input was cancelled before delivery'), { code: 'CONFLICT' });
    }
    if (existing) {
      const syncRow = ctx.stmts.stmtSelectInboxSyncSeq.get(String(existing.seq)) as
        | { seq: number }
        | undefined;
      return {
        inboxSeq: existing.seq,
        syncSeq: syncRow?.seq ?? 0,
        targetActorId: existing.target_actor_id,
        deduplicated: true,
      };
    }
  }

  if (missingTarget) throw missingTarget;
  if (replyRoute === 'explicit') targetActorId = resolveInboxTargetActorId(ctx.stmts, msg.targetActorId, msg.senderId);
  if (!allowTerminal) {
    // Only a fresh, explicitly addressed post may revive an old idle archive.
    // Receipt lookup and sender/lease checks above must finish first.
    const direct = directInboxRequest && tx && wakeupReason === 'inbox' && msg.kind === 'message' &&
      (msg.deliverAt === undefined || msg.deliverAt <= now) &&
      msg.targetActorId.trim() === targetActorId && !preflight.length && !inspectedPayloadObj?.cc &&
      !inspectedPayloadObj?.broadcast && !hasCallerSuppliedSchedule && !inspectedPayloadObj?.when &&
      (!resolvedCaller || resolvedCaller.isRoot);
    if (replyRoute !== 'assignee') assertInboxTargetActive(ctx, targetActorId, direct ? now : undefined);
    for (const id of preflight) assertInboxTargetActive(ctx, id);
  }
  const topExplicitSignal = parseOwnerSignalInput(msg.ownerSignal, 'inbox.post');
  const payloadExplicitSignal =
    isIssueSay && payloadObj && payloadObj.signal !== undefined && payloadObj.signal !== null
      ? parseOwnerSignalInput(payloadObj.signal, 'inbox.post')
      : undefined;
  if (
    topExplicitSignal !== undefined &&
    payloadExplicitSignal !== undefined &&
    topExplicitSignal !== payloadExplicitSignal
  ) {
    const err = new Error(
      `Conflicting ownerSignal "${topExplicitSignal}" vs payload.signal "${payloadExplicitSignal}" in inbox.post`,
    ) as Error & { code?: string };
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  const explicitSignal = topExplicitSignal ?? payloadExplicitSignal;
  if (resolvedCaller && !resolvedCaller.isRoot && explicitSignal !== undefined) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: non-root actor "${resolvedCaller.callerActorId}" cannot set ownerSignal "${explicitSignal}" in inbox.post`,
    );
  }
  const needsReply =
    (isIssueSay && targetActorId === 'user' && explicitSignal === 'needs_decision' && !payloadObj?.cc) ||
    msg.needsReply === true ||
    payloadObj?.needsReply === true ||
    payloadObj?.needs_reply === true;

  if (msg.seenRequestSeqs !== undefined) {
    if (!Array.isArray(msg.seenRequestSeqs) || !msg.seenRequestSeqs.every(seq => Number.isSafeInteger(seq) && seq > 0)) {
      throw makeBadRequest('seenRequestSeqs must be an array of positive safe integers');
    }
    if (rawResolveRequests?.length) throw makeBadRequest('Cannot combine seenRequestSeqs with resolveRequests');
  }

  let pendingRequestIssueId: string | null = null;
  let pendingRequestNum: number | null = null;
  if (needsReply) {
    const validated = validateNeedsReplyTargetInTx(ctx.db.raw, {
      issueId: normalizedRefId,
      targetActorId,
      isFromOwner,
    });
    pendingRequestIssueId = validated.issueId;
    pendingRequestNum = allocateNextOwnerRequestNumInTx(ctx.db.raw, validated.issueId);
  }

  const resolvedSignal: OwnerSignal | undefined =
    explicitSignal !== undefined
      ? explicitSignal
      : needsReply
        ? 'needs_decision'
        : isIssueSay && !isFromOwner
          ? targetActorId === 'user'
            ? 'notify'
            : 'quiet'
          : undefined;

  if (resolvedSignal !== undefined || needsReply) {
    payloadObj =
      payloadObj !== null
        ? { ...payloadObj }
        : { text: typeof msg.payload === 'string' ? msg.payload : '' };
    if (resolvedSignal !== undefined) {
      payloadObj.signal = resolvedSignal;
    }
    if (needsReply && pendingRequestNum !== null) {
      payloadObj.needsReply = true;
      payloadObj.requestRef = `Q${pendingRequestNum}`;
    }
  }

  let deliverAt = msg.deliverAt ?? now;
  let conditionalSchedule: ParsedConditionSchedule | null = null;

  if (payloadObj && typeof payloadObj.when === 'string' && payloadObj.when.trim() && !hasCallerSuppliedSchedule) {
    const targetsNonSelf =
      resolvedCaller !== null &&
      !resolvedCaller.isRoot &&
      (targetActorId !== resolvedCaller.callerActorId ||
        preflight.some((id) => id !== resolvedCaller.callerActorId));
    if (targetsNonSelf && isPeriodicWhenExpression(payloadObj.when, now)) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: non-root actor "${resolvedCaller!.callerActorId}" cannot schedule periodic inbox timer for another actor "${targetActorId}"`,
      );
    }
    const parsed = parseWhenSchedule(payloadObj.when, now, {
      minPeriodMs: ctx.timers.getMinPeriodMs(),
    });
    if (parsed.kind === 'periodic') {
      if (targetsNonSelf) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: non-root actor "${resolvedCaller!.callerActorId}" cannot schedule periodic inbox timer for another actor "${targetActorId}"`,
        );
      }
      deliverAt = msg.deliverAt ?? parsed.deliverAt;
      payloadObj._schedule = { kind: 'periodic', everyMs: parsed.everyMs, raw: parsed.raw };
    } else if (parsed.kind === 'conditional' && parsed.condition) {
      deliverAt = parsed.deliverAt;
      conditionalSchedule = parsed.condition;
      payloadObj._schedule = {
        kind: 'conditional',
        condition: parsed.condition,
        raw: parsed.raw,
      };
    } else if (msg.deliverAt === undefined) {
      deliverAt = parsed.deliverAt;
    }
  } else if (hasCallerSuppliedSchedule && inspectedPayloadObj) {
    const validatedSched = validateInboxSchedule(inspectedPayloadObj._schedule, now, {
      minPeriodMs: ctx.timers.getMinPeriodMs(),
    });
    payloadObj = payloadObj
      ? { ...payloadObj, _schedule: validatedSched }
      : { ...inspectedPayloadObj, _schedule: validatedSched };
    if (validatedSched.kind === 'conditional') {
      conditionalSchedule = validatedSched.condition;
      const maxCondDeliverAt = validatedSched.condition.timeoutAt ?? now + MAX_CONDITION_TIMEOUT_MS;
      deliverAt = msg.deliverAt !== undefined ? Math.min(Math.floor(msg.deliverAt), maxCondDeliverAt) : maxCondDeliverAt;
    }
  }

  if (conditionalSchedule && payloadObj) {
    // Only the timer transaction can supply the outcome of this reservation.
    delete payloadObj.timedOut;
    delete payloadObj.conditionSatisfiedAt;
    delete payloadObj.terminatedReason;
    delete payloadObj.terminatedActorId;
  }
  const schedule = payloadObj?._schedule as ValidatedInboxSchedule | undefined;
  const immediatePeriodic = deliverAt <= now && schedule?.kind === 'periodic' ? payloadObj : null;
  if (immediatePeriodic && !tx) throw new Error('Periodic inbox delivery requires a write transaction');

  const isFutureScheduled = deliverAt > now;
  const isSystemRecallNotice =
    (payloadObj?.messageType ?? inspectedPayloadObj?.messageType) === 'system_recall_notice';
  const primaryReply = isFromOwner && !!existingRefIssue && !isCcMessage && !isFutureScheduled &&
    !isSystemRecallNotice &&
    (isIssueSay || msg.kind === 'user_message' || msg.kind === 'deliverable_reply');
  if (replyRoute && !existingRefIssue) throw makeCodedError('NOT_FOUND', `Issue not found: ${msg.refId}`);
  if (replyRoute && !primaryReply) throw makeBadRequest('Only immediate primary replies can specify issueReplyRoute');
  const issueReply = primaryReply && isIssueSay && msg.senderId === 'user'
    ? resolveIssueReplyInTx(ctx, existingRefIssue.id, targetActorId, replyRoute)
    : null;
  if (issueReply) targetActorId = issueReply.targetActorId;

  const trimmedSenderId = typeof msg.senderId === 'string' ? msg.senderId.trim() : '';
  let canonicalSenderId = trimmedSenderId;
  if (trimmedSenderId === 'root') {
    const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
    if (rootRow?.id) canonicalSenderId = rootRow.id;
  }
  // An actor recording an immediate `issue_say` addressed to itself (e.g. `ctx issue say --quiet`
  // on its own assigned issue) must still persist the issue timeline comment, but MUST NOT enqueue an
  // undrained self-echo inbox item or wake itself back up on its own text.
  const isSelfEchoIssueSay =
    msg.kind === 'issue_say' &&
    !isFromOwner &&
    !isFutureScheduled &&
    !conditionalSchedule &&
    targetActorId !== 'user' &&
    canonicalSenderId !== '' &&
    canonicalSenderId === targetActorId;
  if (
    !isSelfEchoIssueSay &&
    !isFromOwner &&
    !isFutureScheduled &&
    !conditionalSchedule &&
    !isCcMessage &&
    (msg.kind === 'message' || msg.kind === 'issue_say') &&
    canonicalSenderId !== '' &&
    canonicalSenderId !== targetActorId
  ) {
    const senderHierarchy = selectActorHierarchyRow(ctx.db.raw, canonicalSenderId);
    if (senderHierarchy?.kind?.trim().toLowerCase() === 'worker') {
      const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
      const parentId = senderHierarchy.parent_id?.trim() || null;
      const isToParent =
        (parentId !== null && (targetActorId === parentId || (parentId === 'root' && rootRow?.id === targetActorId))) ||
        (parentId === null && (targetActorId === 'root' || rootRow?.id === targetActorId));
      if (isToParent) {
        // --end can reach the parent before the worker releases its turn.
        // Flag unclaimed corrections on the report itself, even in a soon batch.
        if (msg.kind === 'message' && payloadObj && isCompletionInboxPayload(payloadObj)) {
          const pending = ctx.db.raw.prepare(`
            SELECT seq FROM inbox WHERE target_actor_id = ? AND sender_id IN (?, ?)
              AND kind IN ('message', 'issue_say', 'goal') AND ${pendingInboxSql()}
            ORDER BY seq DESC
          `).all(canonicalSenderId, targetActorId, rootRow?.id === targetActorId ? 'root' : targetActorId, now) as { seq: number }[];
          if (pending.length) {
            const refs = unreadInboxRefs(pending);
            const key = typeof payloadObj.body === 'string' ? 'body' : 'text';
            payloadObj[key] = `[系统提示] 结报时仍有未领取的消息（${refs}），以下结论可能未包含这些要求。\n${extractInboxPayloadText(payloadObj)}`;
          }
        }

        const refIssueMatch =
          typeof normalizedRefId === 'string' && /^I\d+$/i.test(normalizedRefId)
            ? normalizedRefId.toUpperCase()
            : null;
        let delegateRow: { return_read?: unknown } | undefined;
        // 1. Prefer a drained (in-flight / active) delegate matching the explicit issue ref, if any.
        if (refIssueMatch) {
          delegateRow = ctx.db.raw
            .prepare(
              `SELECT json_extract(payload, '$.returnRead') AS return_read
               FROM inbox
               WHERE target_actor_id = ? AND kind = 'delegate' AND drained_at IS NOT NULL AND json_valid(payload)
                 AND (
                   UPPER(COALESCE(ref_id, '')) = ?
                   OR EXISTS (
                     SELECT 1 FROM json_each(payload, '$.issueIds') j
                     WHERE UPPER(CAST(j.value AS TEXT)) = ?
                   )
                 )
               ORDER BY drained_at DESC, seq DESC
               LIMIT 1`,
            )
            .get(canonicalSenderId, refIssueMatch, refIssueMatch) as { return_read?: unknown } | undefined;
        }
        // 2. Otherwise use the most recently drained (currently executing) delegate — never let
        //    a queued undrained follow-up delegate downgrade an in-flight task's returnRead.
        if (!delegateRow) {
          delegateRow = ctx.db.raw
            .prepare(
              `SELECT json_extract(payload, '$.returnRead') AS return_read
               FROM inbox
               WHERE target_actor_id = ? AND kind = 'delegate' AND drained_at IS NOT NULL AND json_valid(payload)
               ORDER BY drained_at DESC, seq DESC
               LIMIT 1`,
            )
            .get(canonicalSenderId) as { return_read?: unknown } | undefined;
        }
        // 3. Fallback only when no delegate has been drained yet (e.g. direct RPC/pre-drain post).
        if (!delegateRow) {
          delegateRow = ctx.db.raw
            .prepare(
              `SELECT json_extract(payload, '$.returnRead') AS return_read
               FROM inbox
               WHERE target_actor_id = ? AND kind = 'delegate' AND json_valid(payload)
               ORDER BY seq DESC
               LIMIT 1`,
            )
            .get(canonicalSenderId) as { return_read?: unknown } | undefined;
        }
        const suggestedReturnRead =
          typeof delegateRow?.return_read === 'string'
            ? delegateRow.return_read.trim().toLowerCase()
            : '';
        if (
          suggestedReturnRead === 'now' ||
          suggestedReturnRead === 'soon' ||
          suggestedReturnRead === 'next'
        ) {
          const urgencyRank: Record<string, number> = {
            next: 0,
            soon: 1,
            normal: 2,
            now: 2,
            interrupt: 3,
          };
          if (msg.readUrgency === undefined) {
            readUrgency = suggestedReturnRead;
          } else if ((urgencyRank[suggestedReturnRead] ?? 0) > (urgencyRank[readUrgency] ?? 0)) {
            readUrgency = suggestedReturnRead;
          }
        }
      }
    }
  }
  // Self echoes and delegate returnRead can change the delivery urgency.
  // Retries compare the sender's request, regardless of later delegations.
  const effectiveReadUrgency = isSelfEchoIssueSay ? 'next' : readUrgency;
  if (resolvedClientMutationId && !isFromOwner && payloadObj) {
    if (effectiveReadUrgency !== requestedReadUrgency) payloadObj._requestedRead = requestedReadUrgency;
    else delete payloadObj._requestedRead;
  }
  const payloadStr =
    payloadObj !== null
      ? JSON.stringify(payloadObj)
      : typeof msg.payload === 'string'
        ? msg.payload
        : JSON.stringify(msg.payload ?? {});

  const initialDrainedAt = isSelfEchoIssueSay ? now : null;
  const consoleSeenAt =
    isFromOwner || isCcMessage || isSelfEchoIssueSay || (targetActorId === 'user' && resolvedSignal === 'quiet')
      ? now
      : null;
  let supersededDedupSeqs: number[] = [];
  if (effectiveDedupKey && !isIdempotentDedup) {
    supersededDedupSeqs = findSupersededInboxSeqs(
      ctx.db.raw, targetActorId, effectiveDedupKey, effectiveDedupSender, normalizedRefId,
    );
    if (supersededDedupSeqs.length > 0) {
      const delPh = supersededDedupSeqs.map(() => '?').join(', ');
      ctx.db.raw.prepare(`DELETE FROM inbox WHERE seq IN (${delPh})`).run(...supersededDedupSeqs);
    }
  }
  const deliveredAt = isFutureScheduled ? null : now;
  const res = ctx.stmts.stmtInsertInbox.run(
    targetActorId,
    msg.senderId,
    msg.kind,
    normalizedRefId,
    payloadStr,
    effectiveReadUrgency,
    deliverAt,
    effectiveDedupKey ?? null,
    initialDrainedAt,
    consoleSeenAt,
    deliveredAt,
    now,
  );
  const inboxSeq = Number(res.lastInsertRowid);
  if (msg.senderId === 'user' && msg.kind === 'user_message' && typeof inspectedPayloadObj?.stopDiscoveryId === 'string' &&
      readDiscoveryProjects(ctx.db.raw, targetActorId)?.id === inspectedPayloadObj.stopDiscoveryId) {
    ctx.db.raw.prepare('DELETE FROM kernel_meta WHERE key = ?').run(DISCOVERY_PROJECTS_KEY);
  }
  // Only the kickoff can dispatch for a one-shot round. A worker's report
  // belongs to it, but a root collecting that report cannot extend it.
  if (!isFutureScheduled && !conditionalSchedule && !isCcMessage && effectiveReadUrgency !== 'next' &&
      targetActorId !== 'user' && targetActorId !== canonicalSenderId &&
      (msg.kind === 'delegate' || msg.kind === 'message' || msg.kind === 'issue_say')) {
    const routes = ctx.scheduler.getActiveTurn(canonicalSenderId)?.claimedRoutes;
    if (routes?.length) {
      const round = readAutopilotRound(ctx.db.raw);
      const fromRoot = round.length > 0 && selectActorHierarchyRow(ctx.db.raw, canonicalSenderId)?.kind === 'root';
      if (routes.some(route => fromRoot ? route.seq === round[0] : round.includes(route.seq))) {
        upsertKernelMeta(ctx.db.raw, AUTOPILOT_ROUND_KEY, JSON.stringify([...round, inboxSeq]), now);
      }
    }
  }
  // P2-4 + F08: Atomically supersede any open owner_requests pointing at dedupKey-deleted inbox rows
  // and clear legacy `issues.owner_signal = 'needs_decision'` when the last open request is obsoleted
  // by an ordinary non-needsReply replacement.
  if (supersededDedupSeqs.length > 0) {
    const ph = supersededDedupSeqs.map(() => '?').join(', ');
    const obsoletedIssues = ctx.db.raw
      .prepare(
        `SELECT DISTINCT issue_id
         FROM owner_requests
         WHERE inbox_seq IN (${ph})
           AND resolved_at IS NULL`,
      )
      .all(...supersededDedupSeqs) as Array<{ issue_id: string }>;
    ctx.db.raw
      .prepare(
        `UPDATE owner_requests
         SET resolved_at = ?,
             resolved_reason = 'obsolete',
             resolved_by = ?,
             resolved_source_seq = ?
         WHERE inbox_seq IN (${ph})
           AND resolved_at IS NULL`,
      )
      .run(now, callerId || msg.senderId, inboxSeq, ...supersededDedupSeqs);
    if (obsoletedIssues.length > 0 && !needsReply) {
      const stmtHasOpenReq = ctx.db.raw.prepare(
        `SELECT 1 FROM owner_requests WHERE issue_id = ? AND resolved_at IS NULL LIMIT 1`,
      );
      const stmtClearLegacyNeedsDecision = ctx.db.raw.prepare(
        `UPDATE issues
         SET owner_signal = 'quiet', updated_at = MAX(updated_at, ?)
         WHERE id = ?
           AND owner_signal = 'needs_decision'
           AND status NOT IN ('done', 'cancelled')`,
      );
      for (const row of obsoletedIssues) {
        if (!stmtHasOpenReq.get(row.issue_id)) {
          stmtClearLegacyNeedsDecision.run(now, row.issue_id);
        }
      }
    }
  }
  const inboxTextForReq = extractInboxPayloadText(payloadObj ?? msg.payload);
  if (needsReply && pendingRequestIssueId && pendingRequestNum !== null) {
    createOwnerRequestInTx(ctx.db.raw, {
      inboxSeq,
      issueId: pendingRequestIssueId,
      requestNum: pendingRequestNum,
      senderId: msg.senderId,
      text: inboxTextForReq,
      createdAt: isFutureScheduled ? deliverAt : now,
    });
    // P3-4: Future-scheduled needsReply messages must NOT latch owner_exposed_at before deliverAt <= now.
    if (!isFutureScheduled) {
      ctx.stmts.stmtLatchIssueOwnerExposed.run(now, pendingRequestIssueId);
    }
  }
  const rawSourceCreatedAt =
    msg.sourceCreatedAt !== undefined && msg.sourceCreatedAt !== null
      ? msg.sourceCreatedAt
      : (payloadObj?.sourceCreatedAt ?? inspectedPayloadObj?.sourceCreatedAt);
  const ownerReplyMaxCreatedAt =
    typeof rawSourceCreatedAt === 'number' &&
    Number.isFinite(rawSourceCreatedAt) &&
    rawSourceCreatedAt > 0
      ? Math.min(Math.floor(rawSourceCreatedAt), now)
      : null;
  const rawSeenSeq =
    msg.seenSeq !== undefined ? msg.seenSeq : (payloadObj?.seenSeq ?? inspectedPayloadObj?.seenSeq);
  const explicitSeenSeq =
    typeof rawSeenSeq === 'number' && Number.isSafeInteger(rawSeenSeq) && rawSeenSeq >= 0
      ? normalizeInboxSeq(rawSeenSeq)
      : null;
  const isImOwnerReply = isFromOwner && msg.senderId.startsWith('im:') && !isSystemRecallNotice;
  let imDeliveredCeilingSeq: number | null = null;
  if (isFromOwner && existingRefIssue && normalizedRefId && explicitSeenSeq === null) {
    const imDeliveredSql = `
      SELECT MAX(seq) AS max_seq
      FROM inbox
      WHERE target_actor_id = 'user'
        AND ref_id = ?
        AND seq < ?
        AND drained_at IS NOT NULL
        AND ${deliveredInboxSqlPredicate('inbox')}
        ${ownerReplyMaxCreatedAt !== null ? 'AND created_at <= ?' : ''}
    `;
    const imDeliveredParams: Array<string | number> = [normalizedRefId, inboxSeq, now];
    if (ownerReplyMaxCreatedAt !== null) imDeliveredParams.push(ownerReplyMaxCreatedAt);
    const row = ctx.db.raw.prepare(imDeliveredSql).get(...imDeliveredParams) as
      | { max_seq: number | null }
      | undefined;
    const rawMax = row?.max_seq;
    if (typeof rawMax === 'number' && Number.isSafeInteger(rawMax) && rawMax > 0) {
      imDeliveredCeilingSeq = normalizeInboxSeq(rawMax);
    }
  }
  let resolvedOwnerRequestMaxSeq: number | null = null;
  const quotedOwnerRequestSeqs = parseQuotedOwnerRequestSeqs(inboxTextForReq);
  const quotedSeenRequestSeqs = msg.seenRequestSeqs !== undefined && quotedOwnerRequestSeqs.length > 0
    ? quotedOwnerRequestSeqs.filter((seq) => msg.seenRequestSeqs!.includes(seq))
    : undefined;
  const seenRequestSeqs = msg.seenRequestSeqs !== undefined
    ? (quotedSeenRequestSeqs && quotedSeenRequestSeqs.length > 0 ? quotedSeenRequestSeqs : msg.seenRequestSeqs)
    : quotedOwnerRequestSeqs.length > 0
      ? quotedOwnerRequestSeqs
      : undefined;
  if (bindings.length > 0) {
    const effectiveResolver = callerId || (isFromOwner ? 'user' : msg.senderId);
    const resolveRes = resolveOwnerRequestsInTx(ctx, {
      bindings,
      isActorCaller: isInlineActorCaller,
      callerActorId: isInlineActorCaller ? effectiveResolver : null,
      resolvedBy: effectiveResolver,
      sourceSeq: inboxSeq,
      now,
    });
    if (isFromOwner && normalizedRefId) {
      for (const { request: r } of resolveRes.resolved) {
        if (r.issueId === normalizedRefId && r.resolvedReason === 'answered' && Number.isSafeInteger(r.inboxSeq) && r.inboxSeq > 0) {
          resolvedOwnerRequestMaxSeq = Math.max(resolvedOwnerRequestMaxSeq ?? 0, r.inboxSeq);
        }
      }
    }
  } else if (primaryReply) {
    // An ordinary Owner reply on an issue deterministically resolves
    // earlier delivered open `owner_requests` on that issue without mutating `approvals`.
    // R72 #3: When a reliable external IM source timestamp is present, only resolve requests
    // that already existed at or before the reply was authored so delayed webhooks never
    // swallow newer questions created during network/delivery lag.
    // Also constrain auto-resolution to explicit `seenSeq` (e.g. Feishu quote-reply to Q1
    // while Q2 is unsent/newer) and, for unquoted IM replies once prior outbound rows were
    // delivered, to the already-delivered (`drained_at IS NOT NULL`) ceiling so unsent asks stay open.
    const rawQuoteOnlyReply = msg.seenRequestSeqs === undefined && quotedOwnerRequestSeqs.length > 0 && explicitSeenSeq === null;
    const autoResolveCeilingSeq =
      msg.seenRequestSeqs !== undefined
        ? null
        : explicitSeenSeq !== null
          ? explicitSeenSeq
          : rawQuoteOnlyReply
            ? (imDeliveredCeilingSeq ?? 0)
            : isImOwnerReply
              ? imDeliveredCeilingSeq
              : null;
    if (autoResolveCeilingSeq !== 0) {
      const autoResolveMaxInboxSeq =
        autoResolveCeilingSeq !== null ? Math.min(inboxSeq, autoResolveCeilingSeq + 1) : inboxSeq;
      const autoRes = autoResolveOpenOwnerRequestsInTx(ctx, {
        issueId: normalizedRefId!,
        reason: 'answered',
        resolvedBy: callerId || msg.senderId || 'user',
        sourceSeq: inboxSeq,
        maxInboxSeq: autoResolveMaxInboxSeq,
        seenRequestSeqs,
        ...(ownerReplyMaxCreatedAt !== null ? { maxCreatedAt: ownerReplyMaxCreatedAt } : {}),
        now,
      });
      for (const r of autoRes.resolved) {
        if (r.issueId === normalizedRefId && Number.isSafeInteger(r.inboxSeq) && r.inboxSeq > 0) {
          resolvedOwnerRequestMaxSeq = Math.max(resolvedOwnerRequestMaxSeq ?? 0, r.inboxSeq);
        }
      }
    }
  }
  if (issueReply?.resume) {
    // Repair a lost executor without treating it as an intentional handoff,
    // which would obsolete requests outside the Owner's seenRequestSeqs.
    if (issueReply.reassignTo) {
      ctx.db.raw.prepare('UPDATE issues SET assignee_id = ? WHERE id = ?').run(issueReply.reassignTo, issueReply.id);
    }
    execIssueUpdate(ctx, {
      id: issueReply.id, status: 'doing', deferUntil: null, updatedBy: 'user',
      metaPatch: {}, unsetMeta: ['closeReason', 'stage', 'snooze', 'revisitAt'],
    }, now, tx, preExtractedBodies);
  }
  indexInboxInTx(ctx.db.raw, { seq: inboxSeq, senderId: msg.senderId, targetActorId, refId: normalizedRefId, kind: msg.kind, payload: payloadStr, isNew: true });
  const syncSeq = ctx.db.appendSyncAction(
    'inbox',
    String(inboxSeq),
    'upsert',
    {
      seq: inboxSeq,
      targetActorId,
      senderId: msg.senderId,
      kind: msg.kind,
      refId: normalizedRefId,
      ...(isCcMessage ? { cc: true } : {}),
      ...(resolvedSignal ? { signal: resolvedSignal } : {}),
      ...(resolvedReplyTo ? { replyTo: resolvedReplyTo } : {}),
      ...(resolvedClientMutationId
        ? {
            clientMutationId: resolvedClientMutationId,
            batchTargets: [...new Set([targetActorId, ...preflight])].sort(),
          }
        : {}),
      ...(needsReply && pendingRequestNum !== null
        ? { needsReply: true, requestRef: `Q${pendingRequestNum}` }
        : {}),
    },
    now,
  );

  // F07: Unified first-exposure latch shared with timers & startup reconciliation.
  // Latches any non-future, non-quiet Owner-facing issue-linked message (including `kind: 'message'`).
  const isOwnerExposedMessage =
    !isFutureScheduled &&
    Boolean(resolvedIssueRefId) &&
    shouldExposeIssueForInboxMessage({
      refId: resolvedIssueRefId,
      kind: msg.kind,
      targetActorId,
      senderId: msg.senderId,
      signal: resolvedSignal ?? (typeof payloadObj?.signal === 'string' ? payloadObj.signal : null),
      cc: payloadObj?.cc,
    });
  if (isOwnerExposedMessage && resolvedIssueRefId) {
    ctx.stmts.stmtLatchIssueOwnerExposed.run(now, resolvedIssueRefId);
    // When a brand-new user-facing AI reply arrives on an already-closed issue (excluding
    // synthetic `issue.closed` records), latch `meta.closedUnread = true` so the issue re-enters
    // Owner's unread queue until read again.
    if (
      !isFromOwner &&
      targetActorId === 'user' &&
      !isCcMessage &&
      resolvedSignal !== 'quiet' &&
      msg.kind.trim().toLowerCase() !== 'issue.closed'
    ) {
      const closedIssueRow = ctx.db.raw
        .prepare(`SELECT status, meta FROM issues WHERE id = ? LIMIT 1`)
        .get(resolvedIssueRefId) as { status: string; meta: string } | undefined;
      if (closedIssueRow && isClosedIssueStatus(closedIssueRow.status)) {
        const closedMeta = safeParseMeta(closedIssueRow.meta);
        if (closedMeta.closedUnread !== true) {
          closedMeta.closedUnread = true;
          ctx.db.raw
            .prepare(`UPDATE issues SET meta = ?, updated_at = ? WHERE id = ?`)
            .run(JSON.stringify(closedMeta), now, resolvedIssueRefId);
          if (!(isIssueSay || primaryReply)) {
            ctx.db.appendSyncAction(
              'issue',
              resolvedIssueRefId,
              'event',
              { id: resolvedIssueRefId, updatedAt: now, touchOnly: true },
              now,
            );
          }
        }
      }
    }
  }

  // Keep issues.updated_at, owner_signal, notify_at, and owner reply clear in sync on primary `issue_say`.
  if ((isIssueSay || primaryReply) && !isCcMessage) {
    const issueId = normalizedRefId!;
    const issueRow = ctx.stmts.stmtSelectIssue.get(issueId) as
      | {
          id: string;
          status: string;
          owner_exposed_at: number | null;
          meta: string;
          owner_signal: string | null;
          notify_at: number;
        }
      | undefined;
    if (issueRow) {
      const isNonRootCaller = Boolean(resolvedCaller && !resolvedCaller.isRoot);
      const skipIssueTouch = isNonRootCaller && issueRow.owner_exposed_at != null;
      if (!skipIssueTouch) {
      let nextOwnerSignal = normalizeOwnerSignal(issueRow.owner_signal);
      let nextNotifyAt = Number(issueRow.notify_at ?? 0);
      let ownerReplyCleared = false;

      if (isFromOwner) {
        if (!isSystemRecallNotice) {
        // Advance last_read_seq monotonically ONLY up to explicit `seenSeq` (highest
        // visible seq Owner actually saw). NEVER jump last_read_seq to ownerReplySeq (`inboxSeq`),
        // so concurrent unseen AI messages arriving while Owner types remain unread.
        const prevOwnerState = ctx.stmts.stmtSelectOwnerIssueState.get(issueId) as
          | {
              last_read_seq: number;
              last_read_at: number;
              tab_seen_json: string;
              starred?: number;
            }
          | undefined;
        const prevLastReadSeq = normalizeInboxSeq(Number(prevOwnerState?.last_read_seq ?? 0));
        // External IM replies (e.g. Feishu) that answer open owner_requests or reply to
        // already-IM-delivered updates carry real read evidence even without Console UI `seenSeq`,
        // while capping at explicit `seenSeq` / resolved request seq / pre-reply IM-delivered seq so
        // concurrent or unsent newer AI messages remain unread.
        const imDeliveredSeenSeq =
          explicitSeenSeq === null && resolvedOwnerRequestMaxSeq === null && isImOwnerReply
            ? imDeliveredCeilingSeq
            : null;
        const candidateSeenSeqs = [explicitSeenSeq, resolvedOwnerRequestMaxSeq, imDeliveredSeenSeq].filter(
          (v): v is number => v !== null,
        );
        const effectiveSeenSeq = candidateSeenSeqs.length > 0 ? Math.max(...candidateSeenSeqs) : null;
        const nextLastReadSeq =
          effectiveSeenSeq !== null ? Math.max(prevLastReadSeq, effectiveSeenSeq) : prevLastReadSeq;
        // F04: Reply time is NOT read evidence — advance `last_read_at` ONLY when read evidence (`effectiveSeenSeq`) is present.
        const prevLastReadAt = Number(prevOwnerState?.last_read_at ?? 0);
        const nextLastReadAt =
          effectiveSeenSeq !== null ? Math.max(prevLastReadAt, now) : prevLastReadAt;
        const prevTabSeenJson = JSON.stringify(parseTabSeenJson(prevOwnerState?.tab_seen_json));
        const prevStarredInt = Number(prevOwnerState?.starred ?? 0) === 1 ? 1 : 0;
        ctx.stmts.stmtUpsertOwnerIssueState.run(
          issueId,
          nextLastReadSeq,
          nextLastReadAt,
          0,
          prevTabSeenJson,
          now,
          prevStarredInt,
        );
        if (effectiveSeenSeq !== null && effectiveSeenSeq > 0) {
          ctx.stmts.stmtMarkIssueUserInboxSeenUpTo.run(
            now,
            issueId,
            effectiveSeenSeq,
            now,
            effectiveSeenSeq,
            effectiveSeenSeq,
          );
        }
        ctx.stmts.stmtLatchIssueOwnerExposed.run(now, issueId);
        // Keep legacy `owner_signal` consistent with remaining delivered open `owner_requests`
        // (e.g., when explicit `resolveRequests` resolved Q2 while Q3 stays open, keep `needs_decision`;
        // never let future-scheduled/cancelled requests leak `needs_decision` prematurely).
        const hasRemainingOpenReq = Boolean(
          ctx.db.raw
            .prepare(
              `SELECT 1
               FROM owner_requests r
               LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
               WHERE r.issue_id = ?
                 AND r.resolved_at IS NULL
                 AND (ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})
               LIMIT 1`,
            )
            .get(issueId, now),
        );
        if (hasRemainingOpenReq) {
          nextOwnerSignal = 'needs_decision';
        } else if (primaryReply) {
          nextOwnerSignal = 'quiet';
          ownerReplyCleared = true;
        }
        }
      } else if (!isClosedIssueStatus(issueRow.status) && !isFutureScheduled && targetActorId === 'user') {
        if (resolvedSignal !== 'quiet') {
          ctx.stmts.stmtLatchIssueOwnerExposed.run(now, issueId);
        }
        if (resolvedSignal === 'needs_decision') {
          nextOwnerSignal = 'needs_decision';
          nextNotifyAt = now;
        } else if (resolvedSignal === 'notify') {
          const existingEffective = resolveEffectiveOwnerSignal(issueRow);
          nextOwnerSignal =
            nextOwnerSignal === 'needs_decision' || existingEffective === 'needs_decision'
              ? 'needs_decision'
              : 'notify';
          nextNotifyAt = now;
        }
      }

      const upd = ctx.stmts.stmtTouchIssueSignal.run(now, nextOwnerSignal, nextNotifyAt, issueId);
      if (Number(upd.changes) > 0) {
        ctx.db.appendSyncAction(
          'issue',
          issueId,
          'event',
          {
            id: issueId,
            updatedAt: now,
            touchOnly: true,
            ...(nextOwnerSignal ? { ownerSignal: nextOwnerSignal } : {}),
            ...(nextNotifyAt > 0 ? { notifyAt: nextNotifyAt } : {}),
            ...(ownerReplyCleared ? { ownerReplyCleared: true } : {}),
          },
          now,
        );
      }
      }
    }
  }

  // Keep deliverables table continuously indexed for user reports and issue comments,
  // and retroactively latch human_exposed_at when Owner speaks on an issue or an outbound
  // user message embeds `![[Ixxxx]]`.
  const inboxText = extractInboxPayloadText(payloadObj ?? msg.payload);
  const isOwnerOrUserIssueSay =
    msg.kind === 'issue_say' &&
    Boolean(msg.refId && /^I\d+$/i.test(msg.refId)) &&
    (targetActorId === 'user' || isOwnerInboxMessage({ senderId: msg.senderId, kind: msg.kind }));
  if (!isCcMessage && ((inboxText && inboxText.includes('[[')) || isOwnerOrUserIssueSay)) {
    const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
    syncInboxDeliverablesInTx(
      ctx.db.raw,
      {
        seq: inboxSeq,
        senderId: msg.senderId,
        targetActorId,
        kind: msg.kind,
        refId: normalizedRefId,
        text: inboxText,
        createdAt: now,
        rootId: rootRow?.id ?? 'root',
      },
      preExtractedBodies,
      preCheckedLocalPaths ? { preCheckedLocalPaths } : undefined,
      preHashedFiles,
    );
  }
  if (!isCcMessage) {
    enqueueExistingDeliverablesRefreshInTx(ctx.db.raw, {
      issueId: normalizedRefId,
      text: inboxText,
    });
  }

  const issueBinding =
    !conditionalSchedule && deliverAt <= now && !isCcMessage && readUrgency !== 'next'
      ? applyWorkerDelivery(ctx, targetActorId, msg.senderId, msg.kind, normalizedRefId, payloadObj ?? msg.payload, now, tx)
      : undefined;

  if (!conditionalSchedule && deliverAt <= now) {
    ctx.timers.onInboxFromOwner(
      targetActorId,
      msg.senderId,
      readUrgency,
      now,
      tx,
      msg.kind,
      payloadObj ?? msg.payload,
      inboxSeq,
    );
  }

  if (immediatePeriodic && tx) {
    ctx.timers.rearmPeriodicInboxInTx({
      seq: inboxSeq, target_actor_id: targetActorId, sender_id: msg.senderId, kind: msg.kind,
      ref_id: normalizedRefId, read_urgency: readUrgency, dedup_key: effectiveDedupKey ?? null,
    }, immediatePeriodic, deliverAt, now, tx);
  }

  if ((effectiveReadUrgency === 'soon' && !conditionalSchedule && !isFutureScheduled) || supersededDedupSeqs.length) {
    ctx.timers.reconcileSoonInTx(targetActorId, now, tx);
  }
  const fireWakeup = () => {
    // A stop later in the same group commit can retire an unclaimed nudge.
    if ((msg.kind === 'autopilot_once' || msg.kind === 'idle_sweep' || msg.kind === 'discovery_hint') &&
        !ctx.stmts.stmtSelectUndrainedInboxBySeq.get(targetActorId, inboxSeq)) return;
    if (effectiveDedupKey && !isIdempotentDedup) {
      // F01: Cancel timers ONLY for actually superseded seqs — never cancel a surviving timer
      // belonging to another sender whose open `owner_requests` row was protected by SQL dedup.
      ctx.timers.cancelInboxDedup(targetActorId, effectiveDedupKey, supersededDedupSeqs);
    }
    if (isSelfEchoIssueSay) {
      // Self-addressed immediate issue_say is persisted already drained; never wake sender.
      return;
    }
    if (conditionalSchedule) {
      ctx.timers.armConditionalInboxTimer(
        inboxSeq,
        targetActorId,
        conditionalSchedule,
        msg.refId ?? null,
        effectiveDedupKey ?? null,
      );
      return;
    }
    if (deliverAt > now) {
      ctx.timers.armInboxTimer(
        inboxSeq,
        targetActorId,
        deliverAt,
        msg.refId ?? null,
        effectiveDedupKey ?? null,
        wakeupReason === 'inbox' ? 'timer' : wakeupReason,
      );
      return;
    }
    if (readUrgency === 'next') {
      // Never wake an idle actor for read: 'next'; delivered when actor runs anyway.
      return;
    }
    if (readUrgency === 'soon') return;
    // A wakeup does not imply a complete take. Keep the batch clock until
    // the committed drain tells us which rows are still waiting.
    const active = ctx.scheduler.getActiveTurn(targetActorId);
    if (readUrgency === 'interrupt') {
      const explicitReason =
        msg.payload &&
        typeof msg.payload === 'object' &&
        'reason' in msg.payload &&
        typeof (msg.payload as { reason?: unknown }).reason === 'string'
          ? (msg.payload as { reason: string }).reason
          : 'inbox_interrupt';
      ctx.broadcastLive?.({
        actorId: targetActorId,
        ...(active ? { turnId: active.turnId } : {}),
        kind: 'status',
        ts: now,
        text: 'interrupted',
        meta: {
          interrupt: true,
          controlOp: 'inbox.interrupt',
          reason: explicitReason,
          inboxSeq,
        },
      });
    }
    if (active) {
      const isUserInput =
        isOwnerInboxMessage({ senderId: msg.senderId, kind: msg.kind }) &&
        targetActorId !== 'user' &&
        payloadObj?.noInterrupt !== true &&
        ownerInputMatchesClaimedRoute(active, normalizedRefId);
      if (readUrgency === 'interrupt' || isUserInput) {
        const isExplicitInterrupt = readUrgency === 'interrupt';
        const reason = isExplicitInterrupt
          ? (msg.payload &&
            typeof msg.payload === 'object' &&
            'reason' in msg.payload &&
            typeof (msg.payload as { reason?: unknown }).reason === 'string'
              ? (msg.payload as { reason: string }).reason
              : 'inbox_interrupt')
          : 'user_input_interrupt';
        const mode: 'immediate' | 'step_boundary' = isExplicitInterrupt ? 'immediate' : 'step_boundary';
        ctx.sendNotifyToConn(active.ownerConnId, {
          type: 'notify',
          event: 'interrupt',
          actorId: targetActorId,
          turnId: active.turnId,
          leaseEpoch: active.leaseEpoch,
          reason,
          mode,
          inboxSeq,
          payload: {
            actorId: targetActorId,
            turnId: active.turnId,
            leaseEpoch: active.leaseEpoch,
            reason,
            mode,
            inboxSeq,
          },
        });
      }
    }
    ctx.scheduler.notifyInboxEnqueued(targetActorId, {
      reason: wakeupReason,
      refId: msg.refId ?? null,
      inboxSeq,
      deliverAt,
      now,
    });
  };
  if (tx) {
    tx.onCommit(fireWakeup);
  } else {
    fireWakeup();
  }

  return { inboxSeq, syncSeq, targetActorId, ...(issueBinding ? { issueBinding } : {}) };
}

/** Serialize Stop with post/acquire. A mixed claim loses its lease, but only
 * the selected deliveries are consumed. The remaining inputs can be claimed again. */
export function cancelPendingChatInTx(
  ctx: KernelHandlerContext,
  actorId: string,
  scope: PendingChatScope,
  reason: string,
  now: number,
) {
  const db = ctx.db.raw;
  const conversation = scope !== 'all' && 'issueId' in scope ? scope : null;
  const through = scope !== 'all' && 'through' in scope ? Math.min(scope.through, now) : now;
  const ids = conversation?.clientMutationIds ?? [];
  const current = ctx.scheduler.getActiveTurn(actorId);
  // Match the immutable local claim or the dispatcher's remote CAS snapshot.
  const remote = !current && scope !== 'all' ? scope.remoteTurn : undefined;
  const routes = current?.claimedRoutes ?? (remote ? db.prepare(
    `SELECT ${STOP_ROUTING_COLUMNS} FROM inbox WHERE target_actor_id = ?
      AND seq IN (SELECT value FROM json_each(?))`,
  ).all(actorId, JSON.stringify(remote.inboxSeqs)) as ClaimedInputRoute[] : []);
  // A dedicated worker can resume with an empty claim or an untagged
  // continuation. Never infer issue ownership for a coordinator or main chat.
  const boundWorker = conversation?.issueId && !conversation.onlyInflight && (current || remote) &&
    routes.every(row => row.ref_id === null && !row.main_chat) &&
    db.prepare("SELECT 1 FROM actors WHERE id = ? AND kind = 'worker' AND issue_id = ?")
      .get(actorId, conversation.issueId);
  // A delayed Stop may find a new local or remote claim. Use the sender's
  // snapshot, never the writer's wall clock, to bound owner chat inputs.
  const limit = scope !== 'all' ? scope.throughInboxSeq : undefined;
  const observed = scope !== 'all' && scope.observedTurnId && scope.observedTurnId === (current ?? remote)?.turnId;
  const selected = routes.filter(row => {
    if (row.created_at > through) return false;
    const inflight = row.mutation_id !== null && ids.includes(row.mutation_id);
    if ((row.main_chat || row.chat_bound) && limit !== undefined && row.seq > limit && !observed && !inflight) return false;
    if (!conversation) return true;
    if (boundWorker) return true;
    if (row.ref_id !== conversation.issueId || (row.ref_id === null && !row.main_chat)) return false;
    return !conversation.onlyInflight || inflight;
  }).map(row => row.seq);
  const stopUnscoped = !conversation && (limit === undefined || !routes.length) && current && current.startedAt <= through;
  const active = current && (selected.length || (boundWorker && !routes.length) || stopUnscoped)
    ? current : undefined;
  // R59: Stopping an active conversation turn only consumes its claimed inputs
  // (plus any aborted in-flight sends), preserving queued steering messages.
  const matchedActive = Boolean(active || (remote && selected.length > 0));
  // Direct worker interrupts can stop the claim, never queued follow-ups.
  const activeOnly = scope !== 'all' && 'activeOnly' in scope;
  const drainPending = !activeOnly && (!conversation || !matchedActive || ids.length > 0);
  // An aborted POST can have committed after the snapshot. Only its exact
  // mutation ID may cross the limit. Never consume queued steering on active Stop.
  const pendingLimit = conversation?.onlyInflight || matchedActive ? -1 : limit ?? Number.MAX_SAFE_INTEGER;
  const pendingFilter = conversation
    ? `AND ref_id IS ? AND (seq <= ? OR dedup_key IN (SELECT 'cmid:' || value FROM json_each(?)))`
    : '';
  const pendingArgs = conversation ? [conversation.issueId, pendingLimit, JSON.stringify(ids)] : [];
  const rows = drainPending
    ? db.prepare(
      `UPDATE inbox SET drained_at = ? WHERE target_actor_id = ? AND drained_at IS NULL
       AND ((${PENDING_CHAT_INPUT_SQL} AND created_at <= ? ${pendingFilter})
         OR seq IN (SELECT value FROM json_each(?))) RETURNING seq`,
    ).all(now, actorId, through, through, ...pendingArgs, JSON.stringify(selected))
    : db.prepare(
      `UPDATE inbox SET drained_at = ? WHERE target_actor_id = ? AND drained_at IS NULL
       AND seq IN (SELECT value FROM json_each(?)) RETURNING seq`,
    ).all(now, actorId, JSON.stringify(selected));
  const seqs = rows.map(row => Number(row.seq));
  if (drainPending && conversation?.issueId && ids.length) {
    const idsJson = JSON.stringify(ids);
    const extra = db.prepare(
      `UPDATE inbox SET drained_at = ? WHERE ref_id = ? AND kind = 'issue_say' AND drained_at IS NULL
       AND dedup_key IN (SELECT 'cmid:' || value FROM json_each(?) UNION ALL SELECT 'cmid:' || value || ':cc' FROM json_each(?))
       AND NOT EXISTS (SELECT 1 FROM turn_attempt_inbox tai WHERE tai.inbox_seq = inbox.seq AND tai.status = 'running')
       RETURNING seq, read_urgency`,
    ).all(now, conversation.issueId, idsJson, idsJson) as Array<{ seq: number; read_urgency: string }>;
    for (const r of extra) if (r.read_urgency !== 'next') seqs.push(Number(r.seq));
  }
  // A previous API tool step already wrote the input into the model's prefix.
  // Stopping this reply cancels the claim but leaves that history in place.
  const keepHistory = active && conversation ? new Set(db.prepare(`
    SELECT s.value AS seq FROM json_each(?) s
    JOIN messages_meta m ON m.id = 'inbox:' || ? || ':' || s.value
    WHERE m.actor_id = ? AND EXISTS (
      SELECT 1 FROM messages_meta a WHERE a.actor_id = m.actor_id AND a.turn_id = m.turn_id
        AND a.kind = 'assistant' AND json_extract(a.meta, '$.runtimeMode') = 'api'
    )
  `).all(JSON.stringify(selected), actorId, actorId).map(row => Number(row.seq))) : undefined;
  if (seqs.length) {
    const restorable = keepHistory ? seqs.filter(seq => !keepHistory.has(seq)) : seqs;
    restoreAnsweredOwnerRequestsForCancelledInboxInTx(ctx, restorable, now);
  }
  let fenced = 0;
  const markRowCancelled = db.prepare(
    `UPDATE inbox SET payload = json_set(
       CASE WHEN json_valid(payload) AND json_type(payload) = 'object' THEN payload
            ELSE json_object('body', payload) END,
       '$.cancelled', json('true')
     ) WHERE seq = ?`,
  );
  const cancelledMarked = new Set<number>();
  if (ids.length) {
    const seqSet = new Set(seqs), scopeActor = conversation?.issueId ? '' : actorId, scopeIssue = conversation?.issueId ?? '';
    const checkPrior = conversation?.issueId
      ? db.prepare(`SELECT seq, drained_at FROM inbox WHERE ref_id = ? AND kind = 'issue_say' AND dedup_key = ? LIMIT 1`)
      : db.prepare(`SELECT seq, drained_at FROM inbox WHERE target_actor_id = ? AND ref_id IS NULL AND dedup_key = ? LIMIT 1`);
    const hasFence = db.prepare(`SELECT 1 FROM cancelled_chat_inputs WHERE actor_id = ? AND issue_id = ? AND mutation_id = ?`);
    const markFence = db.prepare(`INSERT OR IGNORE INTO cancelled_chat_inputs (actor_id, issue_id, mutation_id, cancelled_at) VALUES (?, ?, ?, ?)`);
    const markCcCancelled = conversation?.issueId
      ? db.prepare(
          `UPDATE inbox SET drained_at = COALESCE(drained_at, ?), payload = json_set(
             CASE WHEN json_valid(payload) AND json_type(payload) = 'object' THEN payload
                  ELSE json_object('body', payload) END,
             '$.cancelled', json('true')
           ) WHERE ref_id = ? AND kind = 'issue_say' AND dedup_key = ? RETURNING seq`,
        )
      : null;
    for (const id of ids) {
      const prior = checkPrior.get(conversation?.issueId ?? actorId, `cmid:${id}`) as { seq: number; drained_at: number | null } | undefined;
      const priorSeq = prior ? Number(prior.seq) : 0, wasCancelledHere = prior ? seqSet.has(priorSeq) : false;
      const alreadyFenced = Boolean(hasFence.get(scopeActor, scopeIssue, id));
      if (prior && prior.drained_at !== null && !wasCancelledHere && !alreadyFenced) continue;
      markFence.run(scopeActor, scopeIssue, id, now);
      fenced += 1;
      if (prior && (wasCancelledHere || alreadyFenced) && !keepHistory?.has(priorSeq)) {
        markRowCancelled.run(priorSeq);
        deleteInboxFtsInTx(db, priorSeq);
        cancelledMarked.add(priorSeq);
        const cancelledCcRows = markCcCancelled?.all(now, conversation!.issueId, `cmid:${id}:cc`) as Array<{ seq: number }> | undefined;
        if (cancelledCcRows) {
          for (const ccRow of cancelledCcRows) deleteInboxFtsInTx(db, Number(ccRow.seq));
        }
        if (wasCancelledHere) ctx.db.appendSyncAction('inbox', String(priorSeq), 'delete', { id: String(priorSeq), cancelled: true, reason }, now);
      }
    }
  }
  const selectedSet = new Set(selected);
  for (const seq of seqs) {
    if (cancelledMarked.has(seq) || selectedSet.has(seq) || keepHistory?.has(seq)) continue;
    markRowCancelled.run(seq);
    deleteInboxFtsInTx(db, seq);
    cancelledMarked.add(seq);
  }
  settleCancelledInputs(ctx, actorId, seqs, selected, active, reason, now, keepHistory);
  return { active, cancelled: seqs.length, selected, fenced,
    remoteTurnId: selected.length ? remote?.turnId : undefined };
}

export function settleCancelledInputs(
  ctx: KernelHandlerContext,
  actorId: string,
  seqs: number[],
  selected: number[],
  active: ReturnType<KernelHandlerContext['scheduler']['getActiveTurn']>,
  reason: string,
  now: number,
  keepHistory?: ReadonlySet<number>,
) {
  const db = ctx.db.raw;
  if (seqs.length) {
    // A previous tool step may already have persisted the shared prompt. Retire
    // only the cancelled inputs so siblings resume with their existing progress.
    for (const seq of seqs) {
      if (!keepHistory?.has(seq)) ctx.stmts.stmtDeactivateViewEntry.run(now, actorId, `inbox:${actorId}:${seq}`);
    }
    ctx.db.appendSyncAction('inbox', seqs.join(','), 'event', {
      drained: seqs.length, seqs, cancelled: true, reason,
    }, now);
  }
  if (active) {
    // Release siblings without a cancellation cause. The terminal attempt guard
    // rejects a stale final boundary trying to drain the original full batch.
    db.prepare(`UPDATE turn_attempt_inbox SET status = 'released', updated_at = ?
      WHERE actor_id = ? AND attempt_id = ? AND status = 'running'
        AND inbox_seq NOT IN (SELECT value FROM json_each(?))`)
      .run(now, actorId, active.attemptId, JSON.stringify(selected));
    settleRunningTurnAttemptOnReleaseInTx(db, {
      actorId, turnId: active.turnId, leaseEpoch: active.leaseEpoch, now,
      status: 'released', failureReason: reason,
    });
  }
}

// An ordinary drain at/after deliver_at acknowledges receipt and must still
// allow periodic rearming. Cancellation must win *before* that boundary.
export function execInboxDrain(
  ctx: KernelHandlerContext,
  seqs: number[],
  now: number,
  options: {
    ownerActorId?: string;
    caller?: KernelCallerIdentity;
    lease?: InboxExecutionLease;
    tx?: GroupCommitTx;
    cancellation?: { tx: GroupCommitTx; listed: boolean };
  } = {},
): { drained: number; syncSeq: number; cancelled?: boolean } {
  const { ownerActorId, caller, lease = {}, cancellation } = options;
  const resolvedCaller = resolveCallerIdentity(ctx.db.raw, caller);
  let trimmedOwner =
    typeof ownerActorId === 'string' && ownerActorId.trim() ? ownerActorId.trim() : null;

  if (resolvedCaller && !resolvedCaller.isRoot) {
    if (trimmedOwner && trimmedOwner !== resolvedCaller.callerActorId) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot drain inbox for "${trimmedOwner}"`,
      );
    }
    trimmedOwner = resolvedCaller.callerActorId;
  }

  // Control-plane drains can specify an owner without acting as that actor.
  // A worker with a durable attempt stays fenced even after scheduler teardown.
  const actorId = resolvedCaller?.callerActorId ?? trimmedOwner ?? '';
  const explicitLease = lease.turnId !== undefined || lease.leaseEpoch !== undefined;
  let attemptId: string | undefined;
  if (explicitLease || (resolvedCaller && !resolvedCaller.isRoot && (
    ctx.scheduler.getActiveTurn(actorId) ||
    ctx.db.raw.prepare('SELECT 1 FROM turn_attempts WHERE actor_id = ? LIMIT 1').get(actorId)
  ))) {
    attemptId = assertInboxLeaseInTx(ctx, 'drain', actorId, lease, now);
  }

  // A leased ctx inbox --take cannot change the running tools' directory.
  // Leave other tasks (and ordinary input during a scoped task) for a fresh claim.
  if (attemptId && !cancellation) {
    const scoped = ctx.db.raw.prepare(`SELECT 1 FROM inbox
      WHERE seq IN (SELECT inbox_seq FROM turn_attempt_inbox WHERE attempt_id = ?)
        AND ${TASK_DIRECTORY_INPUT_SQL} LIMIT 1`).get(attemptId);
    if (scoped) return { drained: 0, syncSeq: 0 };
    const reserved = ctx.db.raw.prepare(`SELECT seq FROM inbox
      WHERE seq IN (SELECT value FROM json_each(?)) AND ${TASK_DIRECTORY_INPUT_SQL}`).all(JSON.stringify(seqs));
    if (reserved.length) {
      const held = new Set(reserved.map(row => Number(row.seq)));
      seqs = seqs.filter(seq => !held.has(seq));
    }
  }

  const resolvedRootOwner =
    trimmedOwner === 'root'
      ? ((ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined)?.id ?? null)
      : null;

  // Match the Gateway list for settings. CLI senders can also withdraw a
  // scheduled owner request. Guard each write, rolling back the whole key
  // if any selected occurrence already fired or changed ownership.
  const cancelTimer = cancellation && ctx.db.raw.prepare(`
    UPDATE inbox SET drained_at = ?, payload = json_set(
      CASE WHEN json_valid(payload) AND json_type(payload) = 'object' THEN payload
           ELSE json_object('body', payload) END,
      '$.cancelled', json('true')
    ) WHERE seq = ?
      AND (? IS NULL OR sender_id = ? OR sender_id = ?)
      AND ${cancellation.listed ? PENDING_INBOX_TIMER_SQL : PENDING_SCHEDULED_INBOX_SQL}
  `);

  let drained = 0;
  const drainedSeqs: number[] = [];
  for (const seq of seqs) {
    let changes = 0;
    if (cancelTimer) {
      changes = Number(cancelTimer.run(now, seq, trimmedOwner, trimmedOwner, resolvedRootOwner, now).changes);
      if (!changes) {
        if (cancellation?.listed && seqs.length === 1) return { drained: 0, syncSeq: 0, cancelled: false };
        throw Object.assign(new Error('Timer already due or changed. Refresh with ctx ps --timers.'), { code: 'CONFLICT' });
      }
    } else if (trimmedOwner) {
      changes = Number(
        ctx.stmts.stmtDrainInboxScoped.run(now, seq, trimmedOwner, trimmedOwner, now).changes,
      );
      if (changes === 0 && resolvedRootOwner && resolvedRootOwner !== trimmedOwner) {
        changes = Number(
          ctx.stmts.stmtDrainInboxScoped.run(now, seq, resolvedRootOwner, resolvedRootOwner, now).changes,
        );
      }
    } else {
      changes = Number(ctx.stmts.stmtDrainInbox.run(now, seq).changes);
    }
    if (changes > 0) {
      drained += changes;
      drainedSeqs.push(seq);
    }
  }
  if (drainedSeqs.length > 0) {
    if (!cancellation) {
      for (const seq of drainedSeqs) {
        const inboxRow = ctx.stmts.stmtSelectInboxTargetAndCreatedBySeq.get(seq) as
          | {
              target_actor_id: string;
              sender_id: string;
              kind: string;
              ref_id: string | null;
              created_at: number;
              deliver_at: number | null;
            }
          | undefined;
        if (!inboxRow || !inboxRow.target_actor_id || inboxRow.target_actor_id === 'user') continue;
        const createdAt = Number(inboxRow.created_at ?? 0);
        const deliverAt = Number(inboxRow.deliver_at ?? createdAt);
        // Pre-due cancellations (drained_at < deliver_at) are not consumption events.
        if (deliverAt > createdAt && now < deliverAt) continue;
        const inboxCreatedAt = Number.isSafeInteger(createdAt) && createdAt > 0 ? createdAt : null;
        const targetId = inboxRow.target_actor_id;
        const res = ctx.stmts.stmtStampUserMessageConsumedAt.run(
          now,
          inboxCreatedAt,
          `inbox:${targetId}:${seq}`,
          targetId,
        );
        if (Number(res.changes) === 0 && targetId === 'root' && resolvedRootOwner && resolvedRootOwner !== 'root') {
          ctx.stmts.stmtStampUserMessageConsumedAt.run(
            now,
            inboxCreatedAt,
            `inbox:${resolvedRootOwner}:${seq}`,
            resolvedRootOwner,
          );
        }
        // Publish a live receipt update for consumed Owner messages so connected consoles
        // receive `receipt.readAt` immediately (including mid-turn `ctx inbox --take` drains).
        if (isOwnerInboxMessage({ senderId: inboxRow.sender_id, kind: inboxRow.kind })) {
          ctx.db.appendSyncAction(
            'inbox',
            String(seq),
            'upsert',
            {
              receiptOnly: true,
              senderId: inboxRow.sender_id,
              kind: inboxRow.kind,
              targetActorId: targetId,
              ...(inboxRow.ref_id ? { refId: inboxRow.ref_id } : {}),
            },
            now,
          );
        }
      }
    }
    if (options.tx) {
      const targets = ctx.db.raw.prepare(`SELECT DISTINCT target_actor_id FROM inbox
        WHERE seq IN (SELECT value FROM json_each(?)) AND read_urgency = 'soon'`).all(JSON.stringify(drainedSeqs));
      for (const row of targets) ctx.timers.reconcileSoonInTx(String(row.target_actor_id), now, options.tx);
    }
    if (attemptId && !cancellation) {
      recordInboxTakeInTx(ctx.db.raw, actorId, attemptId, drainedSeqs, now);
    }
    // F03: Pre-due cancellation (`drained_at < deliver_at`) immediately obsoletes any attached
    // open `owner_requests` row; ordinary post-delivery drains (`drained_at >= deliver_at`) are untouched.
    const ph = drainedSeqs.map(() => '?').join(', ');
    ctx.db.raw
      .prepare(
        `UPDATE owner_requests
         SET resolved_at = ?,
             resolved_reason = 'obsolete',
             resolved_by = ?
         WHERE inbox_seq IN (${ph})
           AND resolved_at IS NULL
           AND EXISTS (
             SELECT 1 FROM inbox ib
             WHERE ib.seq = owner_requests.inbox_seq
               AND ib.drained_at IS NOT NULL
               AND ib.drained_at < ib.deliver_at
           )`,
      )
      .run(now, resolvedCaller?.callerActorId ?? trimmedOwner ?? 'system', ...drainedSeqs);
  }
  if (cancellation) {
    for (const seq of drainedSeqs) deleteInboxFtsInTx(ctx.db.raw, seq);
    cancellation.tx.onCommit(() => {
      for (const seq of drainedSeqs) ctx.timers.cancelInboxSeq(seq);
    });
  }
  const reportedSeqs = trimmedOwner || explicitLease ? drainedSeqs : seqs;
  const syncSeq = ctx.db.appendSyncAction(
    'inbox',
    reportedSeqs.join(','),
    'event',
    {
      drained, seqs: reportedSeqs,
      // Attribute a leased inbox --take to the exact turn. Earlier posts cannot
      // acknowledge a question the actor is only now taking from its inbox.
      ...(!cancellation && explicitLease && drainedSeqs.length ? {
        actorId, turnId: lease.turnId, leaseEpoch: lease.leaseEpoch,
        takenThrough: (ctx.db.raw.prepare('SELECT MAX(seq) AS seq FROM inbox').get() as { seq: number }).seq,
      } : {}),
    },
    now,
  );
  return { drained, syncSeq, ...(cancellation ? { cancelled: true } : {}) };
}

export function execInboxSeen(
  ctx: KernelHandlerContext,
  seqs: number[],
  now: number,
  caller?: KernelCallerIdentity,
): { seen: number; syncSeq: number } {
  requirePlatformCaller(ctx.db.raw, caller, 'inbox.seen');
  let seen = 0;
  for (const seq of seqs) {
    const res = ctx.stmts.stmtMarkInboxSeen.run(now, seq, now);
    seen += Number(res.changes);
  }
  const syncSeq = ctx.db.appendSyncAction(
    'inbox',
    seqs.join(','),
    'event',
    { seen, seqs },
    now,
  );
  return { seen, syncSeq };
}

export function applyWorkerDelivery(
  ctx: KernelHandlerContext, targetActorId: string, senderId: string, rawKind: string,
  refId: string | null, payload: unknown, now: number, tx?: GroupCommitTx,
): WorkerIssueBindingReceipt | undefined {
  const kind = rawKind.trim().toLowerCase();
  if (targetActorId === 'user' || !['delegate', 'message', 'task'].includes(kind)) return undefined;
  const worker = ctx.db.raw.prepare(`
    SELECT kind, status, parent_id, project_id, issue_id FROM actors WHERE id = ? LIMIT 1
  `).get(targetActorId) as {
    kind: string;
    status: string;
    parent_id: string | null;
    project_id: string | null;
    issue_id: string | null;
  } | undefined;
  if (!worker || worker.kind !== 'worker') return undefined;

  if (kind === 'delegate') {
    if (worker.status !== 'idle' && worker.status !== 'running') return undefined;
    const ids = resolveAndValidateDelegateInboxIssues(ctx, { refId, payload }).allIssueIds;
    if (!ids.length) return undefined;
    bindActorIssuesInTx(ctx.db.raw, targetActorId, ids, now, 'add');
    const promotedIssueIds: string[] = [];
    for (const issueId of ids) {
      if (maybePromoteDelegatedIssueToDoing(ctx, {
        kind: 'worker', status: worker.status, issueId,
        fallbackAssigneeId: worker.parent_id ?? worker.project_id ?? senderId,
      }, now, tx)) {
        promotedIssueIds.push(issueId);
      }
    }
    return { boundIssueIds: ids, promotedIssueIds, skipped: [] };
  }

  if (senderId !== 'root' && senderId !== worker.parent_id &&
      !ctx.db.raw.prepare("SELECT 1 FROM actors WHERE id=? AND kind='root'").get(senderId)) {
    return undefined;
  }

  const inspected = inspectExplicitIssueIdsForWorkerMessage(ctx, { refId, payload });
  if (inspected.eligibleIssueIds.length === 0 && inspected.skipped.length === 0) return undefined;

  const existingBound = new Set(selectActorBoundIssueIds(ctx.db.raw, targetActorId, worker.issue_id));
  if (worker.status !== 'idle' && worker.status !== 'running') {
    const boundIssueIds: string[] = [];
    const skipped: SkippedWorkerIssueBinding[] = [];
    for (const id of inspected.eligibleIssueIds) {
      if (existingBound.has(id)) boundIssueIds.push(id);
      else skipped.push({ issueId: id, reason: 'worker_not_eligible', status: worker.status });
    }
    for (const item of inspected.skipped) {
      if (existingBound.has(item.issueId)) boundIssueIds.push(item.issueId);
      else skipped.push(item);
    }
    return { boundIssueIds, promotedIssueIds: [], skipped };
  }

  const eligibleIds = inspected.eligibleIssueIds;
  if (eligibleIds.length > 0) {
    bindActorIssuesInTx(ctx.db.raw, targetActorId, eligibleIds, now, 'add');
  }
  const promotedIssueIds: string[] = [];
  for (const issueId of eligibleIds) {
    if (maybePromoteDelegatedIssueToDoing(ctx, {
      kind: 'worker', status: worker.status, issueId,
      fallbackAssigneeId: worker.parent_id ?? worker.project_id ?? senderId,
    }, now, tx)) {
      promotedIssueIds.push(issueId);
    }
  }
  const boundIssueIds = [...eligibleIds];
  const skipped: SkippedWorkerIssueBinding[] = [];
  for (const item of inspected.skipped) {
    if (existingBound.has(item.issueId)) {
      if (!boundIssueIds.includes(item.issueId)) boundIssueIds.push(item.issueId);
    } else {
      skipped.push(item);
    }
  }
  return { boundIssueIds, promotedIssueIds, skipped };
}
