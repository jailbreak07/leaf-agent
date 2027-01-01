import { canSpeakForIssue } from '../issue-sessions.ts';
import { isTrustedOwnerSenderId, isReservedOwnerInboxKind } from '../../../../../store/src/index.ts';
import { reviveIdleWorkerInTx } from '../../../store/idle-worker-archive.ts';
import { isTerminalActorStatus } from '../../../store/schema.ts';
import { parseWhenSchedule } from '../../../scheduler/time-parser.ts';
import {
  assertRunningTurnAttemptInTx,
  isValidExecutionIdentity,
} from '../../../scheduler/turn-attempts.ts';
import type { InboxPostInput } from '../../types.ts';
import { resolveInboxTargetActorId, type KernelHandlerContext } from '../handler-context.ts';
import {
  makePermissionDeniedError,
  selectActorHierarchyRow,
  type KernelCallerIdentity,
} from '../subtree-authz.ts';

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

export type InboxExecutionLease = Pick<InboxPostInput, 'turnId' | 'leaseEpoch'>;

export function isReservedBgTaskInboxKind(val: unknown): boolean {
  return typeof val === 'string' && val.trim().toLowerCase().startsWith('bg_task.');
}

export function isAllowedNonRootInboxKind(val: unknown): val is string {
  return typeof val === 'string' && NON_ROOT_ALLOWED_INBOX_KINDS.has(val.trim().toLowerCase());
}

export function findForbiddenNonRootSpoofField(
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

export function isPeriodicWhenExpression(whenExpr: string, now: number): boolean {
  const trimmed = whenExpr.trim();
  if (!trimmed || /^if\s+/i.test(trimmed)) return false;
  try {
    return parseWhenSchedule(trimmed, now, { minPeriodMs: 0 }).kind === 'periodic';
  } catch {
    return /^(?:every\s+|.+\s+every\s+)/i.test(trimmed);
  }
}

export function findForbiddenProvisioningKey(obj: Record<string, unknown> | null | undefined): string | null {
  if (!obj) return null;
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (NON_ROOT_FORBIDDEN_INBOX_PROVISIONING_KEYS_LOWER.has(k.toLowerCase())) {
      return k;
    }
  }
  return null;
}

export function assertInboxLeaseInTx(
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

export function assertInboxTargetActive(
  ctx: KernelHandlerContext,
  targetActorId: string,
  directPostAt?: number,
): void {
  if (targetActorId !== 'user') {
    const targetActor = ctx.stmts.stmtSelectActorStatus.get(targetActorId) as
      | { status: string }
      | undefined;
    if (targetActor && isTerminalActorStatus(targetActor.status)) {
      if (
        directPostAt !== undefined &&
        targetActor.status === 'closed' &&
        !ctx.scheduler.getActiveTurn(targetActorId) &&
        reviveIdleWorkerInTx(ctx.db.raw, targetActorId, directPostAt)
      ) {
        ctx.db.appendSyncAction(
          'actor',
          targetActorId,
          'upsert',
          { id: targetActorId, status: 'idle', updatedAt: directPostAt },
          directPostAt,
        );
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

export function assertPostCallerAndPayloadAuthorized(
  msg: InboxPostInput,
  resolvedCaller: { callerActorId: string; isRoot: boolean } | null,
  callerId: string,
  inspectedPayloadObj: Record<string, unknown> | null,
  hasCallerSuppliedSchedule: boolean,
): InboxPostInput {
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
    const err = new Error(`Invalid sourceCreatedAt in inbox.post: ${String(msg.sourceCreatedAt)}`) as Error & {
      code?: string;
    };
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
  return msg;
}

export function resolveAndAuthorizePostTargets(
  ctx: KernelHandlerContext,
  msg: InboxPostInput,
  resolvedCaller: { callerActorId: string; isRoot: boolean } | null,
  replyRoute: 'assignee' | 'explicit' | undefined,
  isFromOwner: boolean,
  readUrgency: string,
): {
  targetActorId: string;
  preflight: string[];
  missingTarget: unknown;
} {
  // RetentionGc may have reaped a worker since it consumed its copy. Its
  // literal ID can still match a receipt, but never allow a new delivery.
  let missingTarget: unknown;
  const resolveTarget = (id: string) => {
    try {
      return resolveInboxTargetActorId(ctx.stmts, id, msg.senderId);
    } catch (err) {
      if (
        (err as { code?: string }).code !== 'ACTOR_NOT_FOUND' ||
        isFromOwner ||
        !msg.clientMutationId ||
        id.trim().toLowerCase() === 'parent'
      ) {
        throw err;
      }
      missingTarget ??= err;
      return id.trim();
    }
  };
  const targetActorId = replyRoute ? msg.targetActorId : resolveTarget(msg.targetActorId);
  const preflight = (msg.preflightTargetActorIds ?? []).map(resolveTarget);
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
    const leadReply = targetActorId === 'user' && msg.kind === 'issue_say' && typeof msg.refId === 'string'
      && !msg.issueMutation && !preflight.length && !msg.deliverAt && !msg.resolveRequests?.length
      && canSpeakForIssue(ctx, msg.refId, resolvedCaller.callerActorId);
    const forbidden = leadReply ? undefined : [targetActorId, ...preflight].find(
      (id) => id === 'user' || isTrustedOwnerSenderId(id) || !allowedTargets.has(id),
    );
    if (forbidden) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: non-root actor "${resolvedCaller.callerActorId}" cannot post inbox message to "${forbidden}"`,
      );
    }
  }
  return { targetActorId, preflight, missingTarget };
}

export function assertPostExecutionLeaseInTx(
  ctx: KernelHandlerContext,
  msg: InboxPostInput,
  leaseActorId: string,
  now: number,
  payloadTurnId?: string,
): void {
  // Execution-originated inbox writeback lease fencing:
  // 1. When top-level `turnId` or `leaseEpoch` is present, verify BOTH match the active lease
  //    AND durable `running` attempt inside this write tx.
  // 2. When only legacy `payload.turnId` is present (no top-level lease fields), reject if the
  //    active turn is expired/mismatched OR if a durable `turn_attempts` row proves that turn already ended.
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
}

export type { KernelCallerIdentity };
