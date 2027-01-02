import { changeIssueLead, canSpeakForIssue, recoverIssueLead } from './issue-sessions.ts';
import { attachMainInputs, resolveIssueIdRedirect } from './issue-handoff.ts';
import { execInboxPost } from './context-inbox.ts';
import { isTerminalActorStatus } from '../../store/schema.ts';
import { bindDiscoveryIssue } from './discovery-projects.ts';
import {
  UNREAD_CUTOVER_KEY,
  deliveredInboxSqlPredicate,
  isTrustedOwnerSenderId,
  normalizeInboxSeq,
  ownerPendingEligibleAiInboxSqlPredicate,
} from '../../../../store/src/index.ts';
import {
  syncIssueDeliverablesDetailedInTx,
  syncIssueDeliverablesInTx,
} from '../../store/deliverables-backfill.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import {
  indexIssueInTx,
  syncIssueGraphAndTemporalByIdInTx,
  type PreExtractedDeliverableBody,
} from '../../store/search-index-writer.ts';
import {
  isClosedIssueStatus,
  normalizeDeferUntil,
  normalizeIssueStatus,
  isCanonicalIssueStatus,
  normalizeOwnerSignal,
  parseParticipants,
  resolveEffectiveOwnerSignal,
  type CanonicalIssueStatus,
  type OwnerSignal,
} from '../../../../store/src/index.ts';
import type {
  InboxPostInput,
  IssueCloseInput,
  IssueCreateInput,
  IssueMutationInput,
  IssueUpdateInput,
  OwnerRequestRecord,
} from '../types.ts';
import {
  isPlainObject,
  makeBadRequest,
  makeFailedPrecondition,
  makeInvalidArgument,
  makeInvalidParams,
  safeParseMeta,
  type KernelHandlerContext,
} from './handler-context.ts';
import {
  cancelScheduledInboxForClosedIssueInTx,
  getLatestIssueCloseEvent,
  lookupIdempotentCloseEvent,
  recordAtomicIssueCloseInTx,
  type AtomicIssueCloseResult,
  type ClosedIssueStatus,
} from './issue-close-events.ts';
import { parseOwnerSignalInput } from './issue-owner-state.ts';
import {
  autoResolveOpenOwnerRequestsInTx,
  registerIssueNeedsReplyInTx,
} from './issue-requests.ts';
import {
  assertWorkerCanMutateIssueDep,
  execIssueDepAdd,
  execIssueDepRemove,
  handleIssueClosedCascadesInTx,
  hasOpenAnyOwnerRequestsInTx,
  hasOpenOtherActorOwnerRequestsInTx,
  isIssueOwnedByCaller,
  maybeEmitUnblocked,
  promoteDelegatedIssueToDoingInTx,
} from './issue-cascades.ts';
import {
  makePermissionDeniedError,
  resolveCallerIdentity,
  type KernelCallerIdentity,
} from './subtree-authz.ts';

function isUserAssigneeVal(val: unknown): boolean {
  return typeof val === 'string' && isTrustedOwnerSenderId(val);
}

function executor(ctx: KernelHandlerContext, val: string | null | undefined): string | null {
  const id = val?.trim();
  return id === 'root' ? resolveRootActorId(ctx) : id || null;
}

export {
  assertWorkerCanMutateIssueDep,
  execIssueDepAdd,
  execIssueDepRemove,
  handleIssueClosedCascadesInTx,
  maybeEmitUnblocked,
};

const ISSUE_META_CREATOR_KEYS = ['created_by', 'createdBy', 'filer', 'filedBy', 'filed_by'] as const;

function validateStage(stage: unknown): void {
  if (stage == null) return;
  if (typeof stage !== 'string') throw makeBadRequest('Issue stage must be a string');
  if (stage.trim().toLowerCase() === 'review') throw makeBadRequest('Retired issue stage');
}

function extractMetaCreator(meta: Record<string, unknown> | undefined): string | null {
  if (!meta) return null;
  for (const key of ISSUE_META_CREATOR_KEYS) {
    const val = meta[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

/** A usable meta.bodyUpdatedAt: finite, positive epoch ms not in the future. */
const isValidStamp = (v: unknown, now: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= now;

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqualJson(item, b[idx]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
    const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(
      (k) => Object.prototype.hasOwnProperty.call(bObj, k) && deepEqualJson(aObj[k], bObj[k]),
    );
  }
  return false;
}

function resolveDefaultCreator(ctx: KernelHandlerContext, meta?: Record<string, unknown>): string {
  const fromMeta = extractMetaCreator(meta);
  if (fromMeta) return fromMeta;
  const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
  return rootRow?.id ?? 'root';
}

function validateIssuePriority(value: unknown): number {
  if (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 4) {
    throw makeBadRequest('priority must be an integer from 0 to 4');
  }
  return Number(value);
}

function validateIssueParent(ctx: KernelHandlerContext, issueId: string | null, parentId: string | null): void {
  if (parentId === null || parentId.trim() === '') return;
  let cursor = parentId.trim();
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === issueId || seen.has(cursor)) throw makeBadRequest('parent_id would create an ancestor cycle');
    seen.add(cursor);
    const row = ctx.db.raw.prepare('SELECT parent_id FROM issues WHERE id = ?').get(cursor) as { parent_id: string | null } | undefined;
    if (!row) throw makeBadRequest(`parent_id issue not found: ${cursor}`);
    cursor = typeof row.parent_id === 'string' ? row.parent_id.trim() : '';
  }
}

function issueUpdateBatchIdemKey(key: string): string {
  return `issue.update:${key}`;
}

function makeIssueConflict(message: string): Error & { code: string } {
  const prefixed = message.startsWith('CONFLICT:') ? message : `CONFLICT: ${message}`;
  const err = new Error(prefixed) as Error & { code: string };
  err.code = 'CONFLICT';
  return err;
}

function buildIssueUpdateIdemFingerprint(
  ctx: KernelHandlerContext,
  issue: IssueUpdateInput,
  trimmedKey: string,
  explicitSignal: OwnerSignal | undefined,
  needsReplyBool: boolean,
): Record<string, unknown> {
  const canonicalAssignee =
    issue.assigneeId === undefined ? undefined : executor(ctx, issue.assigneeId);
  const isIssueSayKey = trimmedKey.startsWith('issue_say:');
  return {
    kind: isIssueSayKey ? 'issue_say' : 'issue.update',
    id: issue.id,
    title: issue.title,
    body: issue.body,
    status: issue.status,
    priority: issue.priority,
    assigneeId: canonicalAssignee,
    leadActorId: issue.leadActorId,
    parentId: issue.parentId,
    participants:
      !isIssueSayKey && issue.participants !== undefined
        ? parseParticipants(issue.participants)
        : undefined,
    deferUntil: issue.deferUntil !== undefined ? normalizeDeferUntil(issue.deferUntil) : undefined,
    ownerSignal: explicitSignal,
    needsReply: isIssueSayKey ? needsReplyBool : issue.needsReply,
    exposeToOwner: issue.exposeToOwner,
    meta: issue.meta,
    metaPatch: issue.metaPatch,
    unsetMeta: issue.unsetMeta,
    addParticipants: isIssueSayKey ? undefined : issue.addParticipants,
    removeParticipants: issue.removeParticipants,
  };
}

export function execIssueGet(
  ctx: KernelHandlerContext,
  issueId: string,
  idemCheck?: { idempotencyKey?: string; callerActorId?: string },
): {
  id: string;
  title: string;
  status: string;
  leadActorId: string | null;
  leadEpoch: number;
  assigneeId: string | null;
  parentId: string | null;
  createdBy: string | null;
  ownerSignal: OwnerSignal;
  notifyAt: number;
  ownerExposedAt: number | null;
  result: string | null;
  meta: Record<string, unknown>;
  idempotentReplayForCaller?: boolean;
} | null {
  const id = typeof issueId === 'string' ? issueId.trim() : '';
  if (!id) throw makeBadRequest('issue.get requires non-empty issueId');
  const row = ctx.db.raw
    .prepare(
      `SELECT id, title, status, assignee_id, lead_actor_id, lead_epoch, parent_id, created_by, owner_signal, notify_at, owner_exposed_at, meta
       FROM issues WHERE id = ?`,
    )
    .get(id) as
    | {
        id: string;
        title: string;
        status: string;
        lead_actor_id: string | null;
        lead_epoch: number;
        assignee_id: string | null;
        parent_id: string | null;
        created_by: string | null;
        owner_signal: string | null;
        notify_at: number;
        owner_exposed_at: number | null;
        meta: string;
      }
    | undefined;
  if (!row) return null;
  const meta = safeParseMeta(row.meta);
  const latestClose = getLatestIssueCloseEvent(ctx.db.raw, row.id);
  const legacyResult = typeof meta.result === 'string' && meta.result.trim() ? meta.result : null;
  // F16: When a canonical close event exists, never restore an obsolete `meta.result` over an empty reclose summary.
  const result = latestClose ? latestClose.summary.trim() || null : legacyResult;
  const checkKey = idemCheck?.idempotencyKey?.trim();
  const checkCaller = idemCheck?.callerActorId?.trim();
  let idempotentReplayForCaller = false;
  if (checkKey && checkCaller) {
    const batchRow = ctx.stmts.stmtSelectBatchIdem.get(issueUpdateBatchIdemKey(checkKey)) as
      | { response_json: string }
      | undefined;
    if (batchRow) {
      const parsed = safeParseMeta(batchRow.response_json) as {
        result?: { id?: string };
        _idemMeta?: { callerScope?: string };
      };
      if (parsed.result?.id === row.id && parsed._idemMeta?.callerScope === `actor:${checkCaller}`) {
        idempotentReplayForCaller = true;
      }
    }
  }
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    leadActorId: row.lead_actor_id,
    leadEpoch: row.lead_epoch,
    assigneeId: row.assignee_id,
    parentId: row.parent_id,
    createdBy: row.created_by,
    ownerSignal: resolveEffectiveOwnerSignal({
      status: row.status,
      owner_signal: row.owner_signal,
      assignee_id: row.assignee_id,
      meta,
    }),
    notifyAt: Number(row.notify_at ?? 0),
    ownerExposedAt:
      row.owner_exposed_at !== null && row.owner_exposed_at !== undefined
        ? Number(row.owner_exposed_at)
        : null,
    result,
    meta,
    ...(idempotentReplayForCaller ? { idempotentReplayForCaller: true } : {}),
  };
}

export function execIssueMutation(
  ctx: KernelHandlerContext,
  mut: IssueMutationInput,
  now: number,
  tx: GroupCommitTx,
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  caller?: KernelCallerIdentity,
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>,
): number {
  if (
    !mut ||
    typeof mut !== 'object' ||
    Array.isArray(mut) ||
    typeof (mut as { action?: unknown }).action !== 'string'
  ) {
    throw makeInvalidArgument('issueMutation requires a string "action"');
  }
  switch (mut.action) {
    case 'create':
      return execIssueCreate(ctx, mut, now, preExtractedBodies, caller, tx, undefined, preCheckedLocalPaths).seq;
    case 'update':
      return execIssueUpdate(ctx, mut, now, tx, preExtractedBodies, caller, false, undefined, preCheckedLocalPaths).seq;
    case 'dep.add':
      return execIssueDepAdd(ctx, mut.issueId, mut.blockedById, now, caller).seq;
    case 'dep.remove':
      return execIssueDepRemove(ctx, mut.issueId, mut.blockedById, now, tx, caller).seq;
    default: {
      const unknownAction = String((mut as { action?: unknown }).action);
      throw makeInvalidArgument(
        `Unsupported issueMutation action "${unknownAction}". Expected create, update, dep.add, or dep.remove`,
      );
    }
  }
}

function isNonPlatformIssueCaller(resolvedCaller: ReturnType<typeof resolveCallerIdentity>): boolean {
  return Boolean(resolvedCaller && !resolvedCaller.isRoot);
}

function resolveRootActorId(ctx: KernelHandlerContext): string {
  const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
  return rootRow?.id ?? 'root';
}

function resolveCanonicalIssueStatus(
  inputStatus: string | undefined,
  fallbackStatus: CanonicalIssueStatus,
): CanonicalIssueStatus {
  if (inputStatus === undefined) return fallbackStatus;
  if (!isCanonicalIssueStatus(inputStatus)) {
    throw makeBadRequest(
      `Invalid issue status "${inputStatus}". Must be one of: todo, doing, done, cancelled`,
    );
  }
  return inputStatus;
}

export function execIssueCreate(
  ctx: KernelHandlerContext,
  issue: IssueCreateInput,
  now: number,
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  caller?: KernelCallerIdentity,
  tx?: GroupCommitTx,
  preHashedFiles?: ReadonlyMap<string, string | null>,
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>,
): { id: string; num: number; seq: number; requestRef?: string; requestInboxSeq?: number } {
  const resolvedCaller = resolveCallerIdentity(ctx.db.raw, caller);
  const isNonPlatformCaller = isNonPlatformIssueCaller(resolvedCaller);
  if (isNonPlatformCaller && isUserAssigneeVal(issue.assigneeId)) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot create issue assigned to "user"`,
    );
  }
  if (issue.meta !== undefined && !isPlainObject(issue.meta)) {
    throw makeInvalidParams('issue.create requires "issue.meta" to be a plain JSON object');
  }
  if (issue.needsReply !== undefined && typeof issue.needsReply !== 'boolean') {
    throw makeInvalidParams('issue.create requires "issue.needsReply" to be a boolean');
  }
  const needsReplyBool = issue.needsReply === true || normalizeOwnerSignal(issue.ownerSignal) === 'needs_decision';
  if (isNonPlatformCaller && needsReplyBool) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot set needsReply on issue.create`,
    );
  }
  const explicitSignal = parseOwnerSignalInput(issue.ownerSignal, 'issue.create');
  if (
    isNonPlatformCaller &&
    ((explicitSignal !== undefined && explicitSignal !== 'quiet') || issue.exposeToOwner === true)
  ) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot set owner notification/exposure fields on issue.create`,
    );
  }
  if (needsReplyBool && explicitSignal !== undefined && explicitSignal !== 'needs_decision') {
    throw makeBadRequest(
      `Cannot combine needsReply with ownerSignal="${explicitSignal}" in issue.create (needsReply requires ownerSignal="needs_decision")`,
    );
  }
  const num =
    issue.num !== undefined
      ? issue.num
      : Number((ctx.stmts.stmtMaxIssueNum.get() as { max_num: number }).max_num) + 1;
  const id = issue.id ?? `I${num}`;

  const metaObj: Record<string, unknown> = { ...(issue.meta ?? {}) };
  validateStage(metaObj.stage);
  if (!isValidStamp(metaObj.bodyUpdatedAt, now)) metaObj.bodyUpdatedAt = now;

  const status = resolveCanonicalIssueStatus(issue.status, 'todo');

  if (isNonPlatformCaller) {
    const callerId = resolvedCaller!.callerActorId;
    if (isTrustedOwnerSenderId(callerId) || isUserAssigneeVal(callerId)) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: non-platform caller "${callerId}" cannot impersonate Owner on issue.create`,
      );
    }
    if (issue.createdBy !== undefined) {
      if (typeof issue.createdBy !== 'string') {
        throw makeInvalidParams('issue.create requires "issue.createdBy" to be a string');
      }
      const trimmedCreatedBy = issue.createdBy.trim();
      if (trimmedCreatedBy && trimmedCreatedBy !== callerId) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: worker "${callerId}" cannot set createdBy="${trimmedCreatedBy}" on issue.create`,
        );
      }
    }
    for (const key of ISSUE_META_CREATOR_KEYS) {
      const rawVal = metaObj[key];
      if (rawVal === undefined) continue;
      if (typeof rawVal !== 'string') {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: worker "${callerId}" cannot set non-string meta.${key} on issue.create`,
        );
      }
      const trimmedVal = rawVal.trim();
      if (trimmedVal && trimmedVal !== callerId) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: worker "${callerId}" cannot set meta.${key}="${trimmedVal}" on issue.create`,
        );
      }
    }
  }

  const createdBy = isNonPlatformCaller
    ? resolvedCaller!.callerActorId
    : typeof issue.createdBy === 'string' && issue.createdBy.trim()
      ? issue.createdBy.trim()
      : resolveDefaultCreator(ctx, metaObj);

  const requestSenderId = resolvedCaller ? resolvedCaller.callerActorId : createdBy;
  if (needsReplyBool && isTrustedOwnerSenderId(requestSenderId)) {
    throw makeBadRequest('needsReply cannot be set on Owner-originated messages');
  }
  if (needsReplyBool && isClosedIssueStatus(status)) {
    throw makeFailedPrecondition(
      `Cannot open needsReply request on closed issue ${id} (status=${status})`,
    );
  }

  const assigneeId = issue.assigneeId !== undefined
    ? executor(ctx, issue.assigneeId)
    : isUserAssigneeVal(createdBy) ? resolveRootActorId(ctx) : executor(ctx, createdBy);
  if (isUserAssigneeVal(assigneeId)) throw makeBadRequest('Owner cannot be assigned issues. Use needsReply.');
  const createPriority = validateIssuePriority(issue.priority ?? 2);
  const createParentId = issue.parentId ?? null;
  validateIssueParent(ctx, id, createParentId);

  if ((status === 'doing') && (!assigneeId || !assigneeId.trim())) {
    throw makeBadRequest(`assignee_id is required when status is "${status}"`);
  }

  const participants = parseParticipants(issue.participants ?? []);
  const deferUntil = isClosedIssueStatus(status) ? null : normalizeDeferUntil(issue.deferUntil ?? null);
  if (deferUntil === -1 && metaObj.stage === 'parked') delete metaObj.revisitAt;
  let ownerSignalCol: OwnerSignal | null;
  let notifyAt: number;
  if (isClosedIssueStatus(status)) {
    ownerSignalCol = 'quiet';
    notifyAt = 0;
  } else if (needsReplyBool) {
    ownerSignalCol = 'needs_decision';
    notifyAt = now;
  } else if (explicitSignal !== undefined) {
    ownerSignalCol = explicitSignal;
    notifyAt = explicitSignal === 'quiet' ? 0 : now;
  } else {
    ownerSignalCol = null;
    notifyAt = 0;
  }

  const effectiveSignal = resolveEffectiveOwnerSignal({
    status,
    owner_signal: ownerSignalCol,
    assignee_id: assigneeId,
    meta: metaObj,
  });

  const ownerExposedAt: number | null =
    issue.exposeToOwner === true ||
    isTrustedOwnerSenderId(createdBy) ||
    needsReplyBool ||
    explicitSignal === 'needs_decision' ||
    explicitSignal === 'notify'
      ? now
      : null;

  const insRes = ctx.stmts.stmtInsertIssue.run(
    id,
    num,
    issue.title,
    issue.body ?? '',
    status,
    createPriority,
    assigneeId,
    createParentId,
    createdBy,
    JSON.stringify(participants),
    deferUntil,
    now,
    now,
    JSON.stringify(metaObj),
    ownerSignalCol,
    notifyAt,
    ownerExposedAt,
  );
  const rootId = resolveRootActorId(ctx);
  if (issue.leadActorId !== undefined) {
    if (isNonPlatformCaller) throw makePermissionDeniedError('Only the coordinator may assign a lead');
    const assigning = issue.leadActorId && issue.leadActorId !== 'root' && issue.leadActorId !== rootId;
    if (assigning) attachMainInputs(ctx, id, rootId);
    changeIssueLead(ctx, id, issue.leadActorId, now, 'update', tx, assigning ? issue.title : undefined);
  } else if (createParentId && issue.assigneeId === undefined && !isClosedIssueStatus(status)) {
    const parent = ctx.stmts.stmtSelectIssue.get(createParentId);
    const lead = parent?.lead_actor_id;
    if (typeof lead === 'string' && ['idle','running','waiting'].includes(String(ctx.stmts.stmtSelectActorStatus.get(lead)?.status))
        && recoverIssueLead(ctx, createParentId, lead, now)) {
      changeIssueLead(ctx, id, lead, now, 'delegate', tx);
    }
  }
  if (createdBy === rootId || isTrustedOwnerSenderId(createdBy)) {
    bindDiscoveryIssue(ctx.db.raw, rootId, id, issue.title, now);
  }
  indexIssueInTx(ctx.db.raw, {
    rowid: Number(insRes.lastInsertRowid),
    id,
    title: issue.title,
    body: issue.body ?? '',
  });
  syncIssueDeliverablesInTx(
    ctx.db.raw,
    {
      id,
      title: issue.title,
      body: issue.body ?? '',
      updatedAt: now,
      meta: metaObj,
      rootId: resolveDefaultCreator(ctx),
    },
    preExtractedBodies,
    preCheckedLocalPaths ? { preCheckedLocalPaths } : undefined,
    preHashedFiles,
  );
  const seq = ctx.db.appendSyncAction(
    'issue',
    id,
    'upsert',
    {
      id,
      num,
      title: issue.title,
      status,
      priority: issue.priority ?? 2,
      assigneeId,
      createdBy,
      by: createdBy,
      action: 'create',
      participants,
      deferUntil,
      ownerSignal: effectiveSignal,
      ownerExposedAt,
      notifyAt,
    },
    now,
  );
  let ownerRequest: OwnerRequestRecord | null = null;
  if (needsReplyBool) {
    const requestText = (issue.body ?? '').trim() || issue.title.trim();
    ownerRequest = registerIssueNeedsReplyInTx(ctx, {
      // The opening question is already displayed in the issue body or title.
      kind: 'issue.request',
      issueId: id,
      senderId: requestSenderId,
      text: requestText,
      now,
    }).request;
  }
  if (!isClosedIssueStatus(status) && (deferUntil !== null || metaObj.stage === 'parked')) {
    tx?.onCommit(() => ctx.timers.onIssueScheduled(deferUntil, metaObj));
  }
  return {
    id,
    num,
    seq,
    ...(ownerRequest
      ? { requestRef: ownerRequest.requestRef, requestInboxSeq: ownerRequest.inboxSeq }
      : {}),
  };
}

// Keep the proxy's normal inbox authentication, lease and target checks. Only the
// assignee, participant additions and explicit signal belong to an issue comment.
export function execAtomicIssueSay(
  ctx: KernelHandlerContext,
  msg: InboxPostInput,
  now: number,
  tx: GroupCommitTx,
  caller?: KernelCallerIdentity,
  preExtracted?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  preHashedFiles?: ReadonlyMap<string, string | null>,
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>,
) {
  const { issueMutation, preflightTargetActorIds: copies = [], ...primary } = msg;
  if (msg.kind !== 'issue_say' || !msg.refId || !isPlainObject(msg.payload) || !isPlainObject(issueMutation) ||
      !Array.isArray(copies) || copies.some(id => typeof id !== 'string' || !id.trim())) {
    throw makeInvalidParams('Expected an issue comment and valid recipients');
  }
  const assigneeId = msg.payload.handoffTo;
  if (assigneeId !== undefined && assigneeId !== null && (typeof assigneeId !== 'string' || !assigneeId.trim())) {
    throw makeInvalidParams('Invalid handoff target');
  }
  const allSayTargets = [primary.targetActorId, ...copies];
  const delivered = [
    execInboxPost(
      ctx,
      copies.length > 0 ? { ...primary, preflightTargetActorIds: copies } : primary,
      now,
      tx,
      'inbox',
      caller,
      preExtracted,
      preHashedFiles,
      preCheckedLocalPaths,
    ),
  ];
  for (const targetActorId of copies) {
    const siblingTargets = allSayTargets.filter((t) => t !== targetActorId);
    delivered.push(execInboxPost(ctx, {
      ...primary,
      targetActorId,
      ...(siblingTargets.length > 0 ? { preflightTargetActorIds: siblingTargets } : {}),
      ownerSignal: undefined, needsReply: undefined, resolveRequests: undefined,
      payload: { ...msg.payload, cc: true, routedTo: primary.targetActorId },
    }, now, tx, 'inbox', caller, preExtracted, preHashedFiles, preCheckedLocalPaths));
  }
  execIssueUpdate(ctx, {
    id: msg.refId,
    assigneeId,
    addParticipants: issueMutation.addParticipants,
    ownerSignal: issueMutation.ownerSignal,
    idempotencyKey: msg.clientMutationId ? `issue_say:${msg.refId}:${msg.clientMutationId}` : undefined,
  }, now, tx, preExtracted, caller, true, undefined, preCheckedLocalPaths);
  return { ...delivered[0], delivered };
}

function queryIssueUnreadDeliveryStateInTx(
  ctx: KernelHandlerContext,
  issueId: string,
  now: number,
): { hasUnreadDelivery: boolean; prevManualUnread: boolean } {
  const ownerState = ctx.stmts.stmtSelectOwnerIssueState.get(issueId) as
    | { last_read_seq?: number; manual_unread?: number }
    | undefined;
  const lastReadSeq = normalizeInboxSeq(Number(ownerState?.last_read_seq ?? 0));
  const prevManualUnread = Number(ownerState?.manual_unread ?? 0) === 1;
  const inboxRow = ctx.db.raw
    .prepare(
      `SELECT
         COALESCE(MAX(seq), 0) AS max_seq,
         COALESCE(MAX(CASE
           WHEN deliver_at > created_at
             AND (console_seen_at IS NULL OR console_seen_at < deliver_at)
           THEN 1 ELSE 0
         END), 0) AS has_unseen_delayed
       FROM inbox
       WHERE ref_id = ?
         AND ${deliveredInboxSqlPredicate('')}
         AND ${ownerPendingEligibleAiInboxSqlPredicate('')}`,
    )
    .get(issueId, now) as { max_seq?: number; has_unseen_delayed?: number } | undefined;
  const maxPendingEligibleSeq = normalizeInboxSeq(Number(inboxRow?.max_seq ?? 0));
  const hasUnseenDeliveredDelayed = Number(inboxRow?.has_unseen_delayed ?? 0) === 1;
  return {
    hasUnreadDelivery: maxPendingEligibleSeq > lastReadSeq || hasUnseenDeliveredDelayed,
    prevManualUnread,
  };
}

export function execIssueUpdate(
  ctx: KernelHandlerContext,
  issue: IssueUpdateInput,
  now: number,
  tx?: GroupCommitTx,
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  caller?: KernelCallerIdentity,
  fromIssueSay = false,
  preHashedFiles?: ReadonlyMap<string, string | null>,
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>,
): {
  id: string;
  seq: number;
  closeEventId?: number;
  closeInboxSeq?: number | null;
  resolvedRequestCount?: number;
  deduplicated?: boolean;
  requestRef?: string;
  requestInboxSeq?: number;
} {
  const resolvedCaller = resolveCallerIdentity(ctx.db.raw, caller);
  const isNonPlatformCaller = isNonPlatformIssueCaller(resolvedCaller);
  if (isNonPlatformCaller && isUserAssigneeVal(issue.assigneeId)) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot assign issue "${issue.id}" to "user"`,
    );
  }
  if (issue.meta !== undefined && !isPlainObject(issue.meta)) {
    throw makeInvalidParams('issue.update requires "issue.meta" to be a plain JSON object');
  }
  for (const values of [issue.addParticipants, issue.removeParticipants, issue.unsetMeta]) {
    if (values !== undefined && (!Array.isArray(values) || values.some(v => typeof v !== 'string' || !v.trim()))) {
      throw makeInvalidParams('issue.update requires arrays of non-empty strings for participant and metadata keys');
    }
  }
  if (issue.participants !== undefined && (issue.addParticipants || issue.removeParticipants)) {
    throw makeInvalidParams('Cannot both replace and edit participants');
  }
  if (issue.metaPatch !== undefined || issue.unsetMeta !== undefined) {
    if (issue.meta !== undefined || !isPlainObject(issue.metaPatch)) {
      throw makeInvalidParams('Expected a metadata patch without a full replacement');
    }
    // Worker close only needs closeReason. General metadata patches are reserved for the gateway.
    if (isNonPlatformCaller && (issue.unsetMeta ||
        !isClosedIssueStatus(issue.status) || Object.keys(issue.metaPatch).some(k => k !== 'closeReason') ||
        typeof issue.metaPatch.closeReason !== 'string')) {
      throw makePermissionDeniedError('PERMISSION_DENIED: worker cannot patch issue metadata');
    }
  }
  if (issue.needsReply !== undefined && typeof issue.needsReply !== 'boolean') {
    throw makeInvalidParams('issue.update requires "issue.needsReply" to be a boolean');
  }
  const needsReplyBool = issue.needsReply === true || normalizeOwnerSignal(issue.ownerSignal) === 'needs_decision';
  if (isNonPlatformCaller && needsReplyBool) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot set needsReply on issue "${issue.id}"`,
    );
  }
  const explicitSignal = parseOwnerSignalInput(issue.ownerSignal, 'issue.update');
  if (needsReplyBool && explicitSignal !== undefined && explicitSignal !== 'needs_decision') {
    throw makeBadRequest(
      `Cannot combine needsReply with ownerSignal="${explicitSignal}" in issue.update (needsReply requires ownerSignal="needs_decision")`,
    );
  }
  const explicitCanonicalStatus =
    issue.status !== undefined ? resolveCanonicalIssueStatus(issue.status, 'todo') : undefined;
  const explicitCloseStatus: ClosedIssueStatus | null =
    explicitCanonicalStatus && isClosedIssueStatus(explicitCanonicalStatus)
      ? explicitCanonicalStatus === 'cancelled'
        ? 'cancelled'
        : 'done'
      : null;
  const trimmedIdemKey = typeof issue.idempotencyKey === 'string' ? issue.idempotencyKey.trim() : '';
  const idemCallerScope = isNonPlatformCaller ? `actor:${resolvedCaller!.callerActorId}` : 'root';
  const idemFingerprint =
    trimmedIdemKey && explicitCloseStatus === null
      ? (JSON.parse(
          JSON.stringify(
            buildIssueUpdateIdemFingerprint(ctx, issue, trimmedIdemKey, explicitSignal, needsReplyBool),
          ),
        ) as Record<string, unknown>)
      : null;
  let existingCloseBatchMeta:
    | {
        result: {
          id: string;
          seq: number;
          closeEventId?: number;
          closeInboxSeq?: number | null;
          resolvedRequestCount?: number;
          deduplicated?: boolean;
        };
        issueId: string;
        status: ClosedIssueStatus;
        summary: string;
        closeReason: string | null;
      }
    | null = null;
  if (trimmedIdemKey) {
    const existingUpdateBatch = ctx.stmts.stmtSelectBatchIdem.get(
      issueUpdateBatchIdemKey(trimmedIdemKey),
    ) as { actor_id: string; response_json: string } | undefined;
    if (explicitCloseStatus !== null) {
      if (existingUpdateBatch) {
        const parsed = safeParseMeta(existingUpdateBatch.response_json) as {
          result?: {
            id: string;
            seq: number;
            closeEventId?: number;
            closeInboxSeq?: number | null;
            resolvedRequestCount?: number;
            deduplicated?: boolean;
          };
          _idemMeta?: {
            op?: string;
            issueId?: string;
            status?: string;
            summary?: string;
            closeReason?: string | null;
          };
        };
        if (parsed._idemMeta?.op !== 'issue.close' || !parsed.result) {
          throw makeIssueConflict(
            `Idempotency key "${trimmedIdemKey}" already used for a non-close issue.update; use a new idempotencyKey`,
          );
        }
        const batchIssueId = typeof parsed._idemMeta.issueId === 'string' ? parsed._idemMeta.issueId : '';
        const batchStatus: ClosedIssueStatus = parsed._idemMeta.status === 'cancelled' ? 'cancelled' : 'done';
        if (batchIssueId !== issue.id || batchStatus !== explicitCloseStatus) {
          throw makeIssueConflict(
            `Idempotency key "${trimmedIdemKey}" already used for close event on ${batchIssueId} (${batchStatus}), cannot reuse for ${issue.id} (${explicitCloseStatus})`,
          );
        }
        existingCloseBatchMeta = {
          result: parsed.result,
          issueId: batchIssueId,
          status: batchStatus,
          summary: typeof parsed._idemMeta.summary === 'string' ? parsed._idemMeta.summary : '',
          closeReason: typeof parsed._idemMeta.closeReason === 'string' ? parsed._idemMeta.closeReason : null,
        };
      }
    } else {
      const existingClose = ctx.db.raw
        .prepare(`SELECT issue_id, status FROM issue_close_events WHERE idempotency_key = ? LIMIT 1`)
        .get(trimmedIdemKey) as { issue_id: string; status: string } | undefined;
      if (existingClose) {
        throw makeIssueConflict(
          `Idempotency key "${trimmedIdemKey}" already used for close event on ${existingClose.issue_id} (${existingClose.status}), cannot reuse for issue.update`,
        );
      }
      if (existingUpdateBatch) {
        const parsed = safeParseMeta(existingUpdateBatch.response_json) as {
          result?: {
            id: string;
            seq: number;
            resolvedRequestCount?: number;
            requestRef?: string;
            requestInboxSeq?: number;
          };
          _idemMeta?: { op?: string; issueId?: string; status?: string; callerScope?: string; fingerprint?: unknown };
        };
        if (parsed._idemMeta?.op === 'issue.close') {
          throw makeIssueConflict(
            `Idempotency key "${trimmedIdemKey}" already used for close event on ${String(parsed._idemMeta.issueId ?? issue.id)} (${String(parsed._idemMeta.status ?? 'done')}), cannot reuse for issue.update`,
          );
        }
        if (
          !parsed.result ||
          !parsed._idemMeta ||
          parsed._idemMeta.callerScope !== idemCallerScope ||
          !deepEqualJson(parsed._idemMeta.fingerprint, idemFingerprint)
        ) {
          throw makeIssueConflict(
            `Idempotency key "${trimmedIdemKey}" already used for a conflicting issue.update mutation`,
          );
        }
        if (!ctx.stmts.stmtSelectIssueIdExists.get(issue.id)) {
          const err = new Error(`Issue not found: ${issue.id}`) as Error & { code?: string };
          err.code = 'NOT_FOUND';
          throw err;
        }
        return {
          ...parsed.result,
          deduplicated: true,
        };
      }
    }
  }
  if (fromIssueSay) {
    // A replay above may succeed after ownership changed. A fresh mutation must
    // meet the same governance checks as a proxied issue.update.
    assertWorkerCanMutateIssueDep(ctx, issue.id, 'issue.update', caller);
    if (issue.assigneeId) {
      const target = ctx.stmts.stmtSelectActorStatus.get(issue.assigneeId) as { status: string } | undefined;
      if (!target || isTerminalActorStatus(target.status)) {
        throw makeFailedPrecondition(`Cannot hand off to unavailable actor ${issue.assigneeId}`);
      }
    }
  }
  const existing = ctx.stmts.stmtSelectIssue.get(issue.id) as
    | {
        id: string;
        num: number;
        title: string;
        body: string;
        status: string;
        priority: number;
        assignee_id: string | null;
        parent_id: string | null;
        created_by: string;
        participants: string;
        defer_until: number | null;
        meta: string;
        owner_signal: string | null;
        notify_at: number;
        owner_exposed_at: number | null;
      }
    | undefined;

  if (!existing) {
    const err = new Error(`Issue not found: ${issue.id}`) as Error & { code?: string };
    err.code = 'NOT_FOUND';
    throw err;
  }

  if (resolveIssueIdRedirect(ctx, issue.id) !== issue.id && (issue.leadActorId !== undefined ||
      (issue.status && !isClosedIssueStatus(issue.status)))) {
    throw makeFailedPrecondition('Cannot reopen or assign a merged issue');
  }
  const leadEdit = isNonPlatformCaller && typeof issue.body === 'string' &&
    Object.keys(issue).every(key => ['id', 'body', 'idempotencyKey', 'updatedBy'].includes(key)) &&
    canSpeakForIssue(ctx, issue.id, resolvedCaller!.callerActorId);
  if (isNonPlatformCaller && (issue.leadActorId !== undefined || (!leadEdit && issue.body !== undefined &&
      ctx.db.raw.prepare("SELECT 1 FROM actor_issue_sessions WHERE issue_id=? AND actor_id=? AND role IN ('lead','archived','candidate','ephemeral')")
        .get(issue.id, resolvedCaller!.callerActorId)))) {
    throw makePermissionDeniedError('PERMISSION_DENIED: issue session cannot change this lead or overview');
  }
  if (isNonPlatformCaller && !leadEdit && existing.owner_exposed_at != null) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot modify Owner-exposed issue "${existing.id}"`,
    );
  }
  if (
    isNonPlatformCaller &&
    ((explicitSignal !== undefined && explicitSignal !== 'quiet') || issue.exposeToOwner === true)
  ) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot set owner notification/exposure fields on issue "${existing.id}"`,
    );
  }

  const prevMeta = safeParseMeta(existing.meta);
  const rawInputMeta = issue.meta;
  const rawMetaPatch = issue.metaPatch;
  // Resolve deltas only after the idempotency check, against the row in this write transaction.
  if (issue.metaPatch) {
    const meta = { ...prevMeta, ...issue.metaPatch };
    for (const key of issue.unsetMeta ?? []) delete meta[key];
    if (isClosedIssueStatus(existing.status) && (issue.status === 'doing' || issue.status === 'todo') &&
        !Object.hasOwn(issue.metaPatch, 'closeReason')) delete meta.closeReason;
    issue = { ...issue, meta };
  }
  let nextMetaObj = issue.meta ?? prevMeta;
  const title = issue.title ?? existing.title;
  const body = issue.body ?? existing.body;
  if (
    isNonPlatformCaller &&
    !leadEdit && !isIssueOwnedByCaller(existing, resolvedCaller!.callerActorId)
  ) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot modify issue "${existing.id}" not assigned to or owned by this worker`,
    );
  }
  const bodyChanged = issue.body !== undefined && issue.body !== existing.body;
  let specMetaTouched = false;
  if (bodyChanged || issue.meta !== undefined) {
    nextMetaObj = { ...nextMetaObj };
    const incoming = issue.meta?.bodyUpdatedAt;
    const explicitStamp = isValidStamp(incoming, now) && incoming !== prevMeta.bodyUpdatedAt;
    if (explicitStamp) nextMetaObj.bodyUpdatedAt = incoming;
    else if (bodyChanged) nextMetaObj.bodyUpdatedAt = now;
    else if (isValidStamp(prevMeta.bodyUpdatedAt, now)) nextMetaObj.bodyUpdatedAt = prevMeta.bodyUpdatedAt;
    else delete nextMetaObj.bodyUpdatedAt;
    const explicitSpec = issue.meta !== undefined && issue.meta.specState !== prevMeta.specState;
    if (bodyChanged && prevMeta.specState === 'aligning' && !explicitSpec) delete nextMetaObj.specState;
    specMetaTouched = true;
  }

  const status = resolveCanonicalIssueStatus(
    issue.status,
    normalizeIssueStatus(existing.status, nextMetaObj) ?? 'todo',
  );

  const requestSenderId = resolvedCaller ? resolvedCaller.callerActorId : resolveRootActorId(ctx);
  if (needsReplyBool && isTrustedOwnerSenderId(requestSenderId)) {
    throw makeBadRequest('needsReply cannot be set on Owner-originated messages');
  }
  if (needsReplyBool && isClosedIssueStatus(status)) {
    throw makeFailedPrecondition(
      `Cannot open needsReply request on closed issue ${existing.id} (status=${status})`,
    );
  }

  const priority = issue.priority === undefined ? existing.priority : validateIssuePriority(issue.priority);
  const assigneeId = issue.assigneeId === undefined ? existing.assignee_id : executor(ctx, issue.assigneeId);
  if (isUserAssigneeVal(assigneeId)) throw makeBadRequest('Owner cannot be assigned issues. Use needsReply.');
  const parentId = issue.parentId !== undefined ? issue.parentId : existing.parent_id;
  if (issue.parentId !== undefined) validateIssueParent(ctx, issue.id, parentId);

  const existingAssignee = executor(ctx, existing.assignee_id);
  if (
    (issue.status !== undefined || issue.assigneeId !== undefined) &&
    (status === 'doing') &&
    (!assigneeId || !assigneeId.trim())
  ) {
    throw makeBadRequest(`assignee_id is required when transitioning to "${status}"`);
  }

  const participants = new Set(parseParticipants(issue.participants ?? existing.participants));
  for (const id of parseParticipants(issue.addParticipants)) participants.add(id);
  for (const id of parseParticipants(issue.removeParticipants)) participants.delete(id);
  const participantsList = [...participants];

  const autoClearDefer =
    isClosedIssueStatus(status) ||
    (issue.status !== undefined && status === 'doing');

  const deferUntil =
    issue.deferUntil !== undefined
      ? isClosedIssueStatus(status)
        ? null
        : normalizeDeferUntil(issue.deferUntil)
      : autoClearDefer
        ? null
        : existing.defer_until;

  if (deferUntil === -1 && nextMetaObj.stage === 'parked' && 'revisitAt' in nextMetaObj) {
    nextMetaObj = { ...nextMetaObj };
    delete nextMetaObj.revisitAt;
    specMetaTouched = true;
  }
  const clearedDefer =
    (issue.deferUntil !== undefined || (autoClearDefer && existing.defer_until !== null)) &&
    deferUntil === null;
  validateStage(nextMetaObj.stage);
  let stageStripped = false;
  if ((issue.status !== undefined || clearedDefer) && Object.prototype.hasOwnProperty.call(nextMetaObj, 'stage')) {
    nextMetaObj = { ...nextMetaObj };
    delete nextMetaObj.stage;
    stageStripped = true;
  }

  const existingSignal = normalizeOwnerSignal(existing.owner_signal);
  const existingEffectiveSignal = resolveEffectiveOwnerSignal({
    status: existing.status,
    owner_signal: existing.owner_signal,
    assignee_id: existing.assignee_id,
    meta: prevMeta,
  });
  const isExistingNeedsDecision =
    existingEffectiveSignal === 'needs_decision' ||
    (!isClosedIssueStatus(existing.status) && existingSignal === 'needs_decision');
  if (isNonPlatformCaller) {
    const hasOtherOpenRequests = hasOpenOtherActorOwnerRequestsInTx(
      ctx.db.raw,
      existing.id,
      resolvedCaller!.callerActorId,
    );
    const hasAnyOpenRequests =
      hasOtherOpenRequests || hasOpenAnyOwnerRequestsInTx(ctx.db.raw, existing.id);
    if (hasOtherOpenRequests) {
      if (isClosedIssueStatus(status)) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot close issue "${existing.id}" while unresolved owner_requests from other actors exist`,
        );
      }
      if (explicitSignal !== undefined || issue.deferUntil !== undefined) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot modify owner governance fields on issue "${existing.id}" while unresolved owner_requests from other actors exist`,
        );
      }
    }
    if (isExistingNeedsDecision || hasAnyOpenRequests) {
      if (isClosedIssueStatus(status)) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot close issue "${existing.id}" while ownerSignal "needs_decision" or unresolved owner_requests are pending`,
        );
      }
      if (issue.deferUntil !== undefined && deferUntil !== null) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot defer issue "${existing.id}" to clear ownerSignal "needs_decision"`,
        );
      }
      if (explicitSignal === 'quiet') {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: worker "${resolvedCaller!.callerActorId}" cannot clear ownerSignal "needs_decision" on issue "${existing.id}"`,
        );
      }
    }
  }
  // Coordinator reassigning/handing off to a non-user assignee (without a new
  // `needs_decision` signal) deterministically resolves open `owner_requests` on this issue.
  const reassignedWithoutRequest =
    issue.assigneeId !== undefined &&
    !isNonPlatformCaller &&
    !isClosedIssueStatus(status) &&
    !needsReplyBool &&
    !!existingAssignee &&
    !!assigneeId &&
    assigneeId !== existingAssignee &&
    explicitSignal !== 'needs_decision';
  const explicitlyDeferred = issue.deferUntil !== undefined && deferUntil !== null;
  const existingNotifyAt = Number(existing.notify_at ?? 0);
  let nextOwnerSignal: OwnerSignal | null;
  let nextNotifyAt: number;
  if (isClosedIssueStatus(status)) {
    nextOwnerSignal = 'quiet';
    nextNotifyAt = existingNotifyAt;
  } else if (needsReplyBool) {
    nextOwnerSignal = 'needs_decision';
    nextNotifyAt = now;
  } else if (explicitSignal !== undefined) {
    if (explicitSignal === 'quiet') {
      nextOwnerSignal = 'quiet';
      nextNotifyAt = existingNotifyAt;
    } else if (explicitSignal === 'notify') {
      const keepNeedsDecision =
        !reassignedWithoutRequest &&
        !explicitlyDeferred &&
        (existingSignal === 'needs_decision' || existingEffectiveSignal === 'needs_decision');
      nextOwnerSignal = keepNeedsDecision ? 'needs_decision' : 'notify';
      nextNotifyAt = now;
    } else {
      nextOwnerSignal = 'needs_decision';
      nextNotifyAt = now;
    }
  } else if (explicitlyDeferred) {
    nextOwnerSignal = 'quiet';
    nextNotifyAt = existingNotifyAt;
  } else if (
    reassignedWithoutRequest &&
    (existingSignal === 'needs_decision' || existingEffectiveSignal === 'needs_decision')
  ) {
    nextOwnerSignal = 'quiet';
    nextNotifyAt = existingNotifyAt;
  } else if (isClosedIssueStatus(existing.status) && !isClosedIssueStatus(status)) {
    nextOwnerSignal = 'quiet';
    nextNotifyAt = existingNotifyAt;
  } else {
    nextOwnerSignal = existingSignal;
    nextNotifyAt = existingNotifyAt;
  }

  const effectiveSignal = resolveEffectiveOwnerSignal({
    status,
    owner_signal: nextOwnerSignal,
    assignee_id: assigneeId,
    meta: nextMetaObj,
  });

  const existingClosed = isClosedIssueStatus(existing.status);
  const targetClosed = isClosedIssueStatus(status);
  const targetClosedStatus: ClosedIssueStatus | null = targetClosed
    ? status === 'cancelled'
      ? 'cancelled'
      : 'done'
    : null;

  const resolveRequestedCloseSummary = (storedSummary: string): string =>
    typeof issue.closeSummary === 'string'
      ? issue.closeSummary
      : rawMetaPatch &&
          Object.prototype.hasOwnProperty.call(rawMetaPatch, 'result') &&
          typeof rawMetaPatch.result === 'string'
        ? rawMetaPatch.result
        : rawInputMeta && typeof rawInputMeta.result === 'string'
          ? rawInputMeta.result === storedSummary ||
            (storedSummary === '' && rawInputMeta.result === prevMeta.result)
            ? storedSummary
            : rawInputMeta.result
          : '';

  if (explicitCloseStatus && trimmedIdemKey) {
    let existingClose: ReturnType<typeof lookupIdempotentCloseEvent>;
    try {
      existingClose = lookupIdempotentCloseEvent(
        ctx.db.raw,
        issue.id,
        explicitCloseStatus,
        trimmedIdemKey,
      );
    } catch (err) {
      if ((err as { code?: string })?.code === 'CONFLICT' && err instanceof Error) {
        throw makeIssueConflict(err.message);
      }
      throw err;
    }
    if (existingClose) {
      const requestedCloseSummary = resolveRequestedCloseSummary(existingClose.summary);
      if (requestedCloseSummary !== existingClose.summary) {
        throw makeIssueConflict(
          `Idempotency key "${trimmedIdemKey}" already used for close event on ${issue.id} with different summary`,
        );
      }
      const latestClose = getLatestIssueCloseEvent(ctx.db.raw, issue.id);
      if (
        existingClosed &&
        existing.status === targetClosedStatus &&
        latestClose?.id === existingClose.id
      ) {
        if (
          typeof rawMetaPatch?.closeReason === 'string' &&
          typeof prevMeta.closeReason === 'string' &&
          rawMetaPatch.closeReason !== prevMeta.closeReason
        ) {
          throw makeIssueConflict(
            `Idempotency key "${trimmedIdemKey}" already used for close event on ${issue.id} with closeReason="${prevMeta.closeReason}", cannot reuse with "${rawMetaPatch.closeReason}"`,
          );
        }
        return {
          id: issue.id,
          seq: ctx.db.getLatestSyncSeq(),
          closeEventId: existingClose.id,
          closeInboxSeq: existingClose.inboxSeq,
          resolvedRequestCount: 0,
          deduplicated: true,
        };
      }
      throw makeIssueConflict(
        `Idempotency key "${issue.idempotencyKey}" already used for an earlier close event on ${issue.id} (current status=${existing.status}); use a new idempotencyKey`,
      );
    }
    if (existingCloseBatchMeta) {
      const requestedCloseSummary = resolveRequestedCloseSummary(existingCloseBatchMeta.summary);
      if (requestedCloseSummary !== existingCloseBatchMeta.summary) {
        throw makeIssueConflict(
          `Idempotency key "${trimmedIdemKey}" already used for close event on ${issue.id} with different summary`,
        );
      }
      if (!existingClosed || existing.status !== targetClosedStatus) {
        throw makeIssueConflict(
          `Idempotency key "${issue.idempotencyKey}" already used for an earlier close event on ${issue.id} (current status=${existing.status}); use a new idempotencyKey`,
        );
      }
      if (
        typeof rawMetaPatch?.closeReason === 'string' &&
        typeof existingCloseBatchMeta.closeReason === 'string' &&
        rawMetaPatch.closeReason !== existingCloseBatchMeta.closeReason
      ) {
        throw makeIssueConflict(
          `Idempotency key "${trimmedIdemKey}" already used for close event on ${issue.id} with closeReason="${existingCloseBatchMeta.closeReason}", cannot reuse with "${rawMetaPatch.closeReason}"`,
        );
      }
      return {
        ...existingCloseBatchMeta.result,
        seq: ctx.db.getLatestSyncSeq(),
        deduplicated: true,
      };
    }
  }

  const existingExposedAt =
    existing.owner_exposed_at !== null && existing.owner_exposed_at !== undefined
      ? Number(existing.owner_exposed_at)
      : null;
  const shouldExposeOnUpdate =
    issue.exposeToOwner === true ||
    (!targetClosed &&
      (needsReplyBool ||
        explicitSignal === 'needs_decision' ||
        explicitSignal === 'notify'));
  const nextOwnerExposedAt = existingExposedAt ?? (shouldExposeOnUpdate ? now : null);

  if (targetClosed) {
    cancelScheduledInboxForClosedIssueInTx(ctx, issue.id, now, targetClosedStatus ?? 'cancelled', tx);
  }

  const explicitClosedBy =
    typeof issue.closedBy === 'string' && issue.closedBy.trim() ? issue.closedBy.trim() : null;
  const explicitUpdatedBy =
    typeof issue.updatedBy === 'string' && issue.updatedBy.trim() ? issue.updatedBy.trim() : null;
  const isTransitioningClose = Boolean(
    targetClosedStatus && (!existingClosed || existing.status !== targetClosedStatus),
  );
  // P1-3: Authenticated actor callers ALWAYS attribute closedBy to callerActorId (ignoring untrusted input.closedBy).
  const resolvedCloseBy = isTransitioningClose
    ? resolvedCaller
      ? resolvedCaller.callerActorId
      : explicitClosedBy ??
        explicitUpdatedBy ??
        (typeof assigneeId === 'string' && assigneeId.trim() ? assigneeId.trim() : null) ??
        resolveDefaultCreator(ctx)
    : null;

  // Preserve unread reminders ONLY when AI closes an Owner-exposed issue that already has
  // unread Owner-visible delivery (or an active manualUnread pin). Owner-initiated closes, pure
  // internal unexposed closes, and exposed closes with no unread delivery stay cleanly quiet in
  // `recent` without disturbing historical pre-upgrade closed rows.
  const setClosedUnreadFlags = (closedUnread: boolean, closedManualUnread: boolean) => {
    const curUnread = nextMetaObj.closedUnread === true;
    const curManual = nextMetaObj.closedManualUnread === true;
    const hasExtraUnreadKey = !closedUnread && Object.prototype.hasOwnProperty.call(nextMetaObj, 'closedUnread');
    const hasExtraManualKey = !closedManualUnread && Object.prototype.hasOwnProperty.call(nextMetaObj, 'closedManualUnread');
    if (curUnread === closedUnread && curManual === closedManualUnread && !hasExtraUnreadKey && !hasExtraManualKey) {
      return;
    }
    nextMetaObj = { ...nextMetaObj };
    if (closedUnread) nextMetaObj.closedUnread = true;
    else delete nextMetaObj.closedUnread;
    if (closedManualUnread) nextMetaObj.closedManualUnread = true;
    else delete nextMetaObj.closedManualUnread;
    specMetaTouched = true;
  };

  if (isTransitioningClose) {
    if (isTrustedOwnerSenderId(resolvedCloseBy)) {
      setClosedUnreadFlags(false, false);
      ctx.db.raw
        .prepare(
          `UPDATE owner_issue_state
           SET manual_unread = 0, updated_at = MAX(updated_at, ?)
           WHERE issue_id = ? AND manual_unread = 1`,
        )
        .run(now, issue.id);
    } else if (nextOwnerExposedAt !== null) {
      const { hasUnreadDelivery, prevManualUnread } = queryIssueUnreadDeliveryStateInTx(ctx, issue.id, now);
      // Preserve closedUnread across terminal `done <-> cancelled` transitions (including
      // deliverable-only unread where inbox unread messages may be 0).
      const preserveDelivery = existingClosed
        ? prevMeta.closedUnread === true
        : hasUnreadDelivery;
      const preserveManual = prevManualUnread && (!existingClosed || prevMeta.closedManualUnread === true);
      setClosedUnreadFlags(preserveDelivery, preserveManual);
    } else {
      setClosedUnreadFlags(false, false);
    }
  } else if (existingClosed && !targetClosed) {
    setClosedUnreadFlags(false, false);
  } else if (existingClosed && targetClosed && issue.meta !== undefined) {
    const preserveUnread =
      Object.prototype.hasOwnProperty.call(issue.meta, 'closedUnread')
        ? issue.meta.closedUnread === true
        : prevMeta.closedUnread === true;
    const preserveManual =
      Object.prototype.hasOwnProperty.call(issue.meta, 'closedManualUnread')
        ? issue.meta.closedManualUnread === true
        : prevMeta.closedManualUnread === true;
    setClosedUnreadFlags(preserveUnread, preserveManual);
  }

  const meta =
    issue.meta !== undefined || specMetaTouched || stageStripped
      ? JSON.stringify(nextMetaObj)
      : existing.meta;

  ctx.stmts.stmtUpdateIssue.run(
    title,
    body,
    status,
    priority,
    assigneeId,
    parentId,
    JSON.stringify(participantsList),
    deferUntil,
    now,
    meta,
    nextOwnerSignal,
    nextNotifyAt,
    nextOwnerExposedAt,
    issue.id,
  );
  if (issue.leadActorId !== undefined) changeIssueLead(ctx, issue.id, issue.leadActorId, now, 'update', tx);
  if (title !== existing.title || body !== existing.body) {
    indexIssueInTx(ctx.db.raw, { id: issue.id, title, body });
  } else if (
    status !== existing.status ||
    parentId !== existing.parent_id ||
    meta !== existing.meta
  ) {
    syncIssueGraphAndTemporalByIdInTx(ctx.db.raw, { id: issue.id, title, body });
  }
  const hasExplicitNewMetaResult =
    (typeof issue.meta?.result === 'string' && issue.meta.result !== prevMeta.result) ||
    (typeof rawMetaPatch?.result === 'string' && rawMetaPatch.result !== prevMeta.result);
  const bodyOrResultProvided = issue.body !== undefined || hasExplicitNewMetaResult;
  const deliverablesRelevantChanged =
    title !== existing.title ||
    body !== existing.body ||
    meta !== existing.meta ||
    nextOwnerExposedAt !== existingExposedAt ||
    (bodyOrResultProvided && Boolean(preHashedFiles && preHashedFiles.size > 0));
  const deliverableSync = deliverablesRelevantChanged
    ? syncIssueDeliverablesDetailedInTx(
        ctx.db.raw,
        {
          id: issue.id,
          title,
          body,
          updatedAt: now,
          meta,
          rootId: resolveDefaultCreator(ctx),
        },
        preExtractedBodies,
        preCheckedLocalPaths ? { preCheckedLocalPaths } : undefined,
        bodyOrResultProvided ? preHashedFiles : undefined,
      )
    : { count: 0, newOrUpdatedCount: 0 };

  let autoResolvedRequestCount = 0;
  if (reassignedWithoutRequest) {
    const resolvedBy =
      resolvedCaller?.callerActorId ??
      (typeof assigneeId === 'string' && assigneeId.trim() ? assigneeId.trim() : null) ??
      resolveDefaultCreator(ctx);
    const autoRes = autoResolveOpenOwnerRequestsInTx(ctx, {
      issueId: issue.id,
      reason: 'obsolete',
      resolvedBy,
      sourceSeq: null,
      now,
    });
    autoResolvedRequestCount = autoRes.resolved.length;
  }

  let closeInfo: AtomicIssueCloseResult | null = null;
  let recordedCloseBy: string | null = null;
  if (isTransitioningClose && targetClosedStatus && resolvedCloseBy) {
    const closeSummary =
      typeof issue.closeSummary === 'string'
        ? issue.closeSummary
        : hasExplicitNewMetaResult && typeof issue.meta?.result === 'string'
          ? issue.meta.result
          : '';
    recordedCloseBy = resolvedCloseBy;
    closeInfo = recordAtomicIssueCloseInTx(
      ctx,
      {
        issueId: issue.id,
        status: targetClosedStatus,
        summary: closeSummary,
        closedBy: resolvedCloseBy,
        callerActorId: resolvedCaller?.callerActorId ?? null,
        isExposed: nextOwnerExposedAt !== null,
        idempotencyKey: issue.idempotencyKey ?? null,
        rootId: resolveDefaultCreator(ctx),
        preExtractedBodies,
        preHashedFiles,
        preCheckedLocalPaths,
      },
      now,
    );
  } else if (existingClosed && targetClosedStatus && existing.status === targetClosedStatus) {
    const latest = getLatestIssueCloseEvent(ctx.db.raw, issue.id);
    if (latest) {
      closeInfo = {
        closeEventId: latest.id,
        closeInboxSeq: latest.inboxSeq,
        resolvedRequestCount: 0,
        deduplicated: true,
      };
    }
  }

  if (targetClosed && nextOwnerExposedAt !== null && nextMetaObj.closedUnread !== true) {
    const deliverableActorId =
      resolvedCaller?.callerActorId ??
      explicitUpdatedBy ??
      explicitClosedBy ??
      resolvedCloseBy;
    if (!isTrustedOwnerSenderId(deliverableActorId)) {
      const closeNewOrUpdatedCount = closeInfo?.newOrUpdatedDeliverableCount ?? 0;
      const bodyNewOrUpdatedCount = bodyOrResultProvided ? deliverableSync.newOrUpdatedCount : 0;
      const shouldCheckDeliverableUnread =
        bodyNewOrUpdatedCount > 0 ||
        closeNewOrUpdatedCount > 0 ||
        (isTransitioningClose && !existingClosed);
      if (shouldCheckDeliverableUnread) {
        const unreadCutoverRow = ctx.db.raw
          .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
          .get(UNREAD_CUTOVER_KEY) as { val?: string } | undefined;
        const parsedCutover = Number(unreadCutoverRow?.val ?? 0);
        const unreadCutoverAt =
          Number.isFinite(parsedCutover) && parsedCutover > 0 ? Math.trunc(parsedCutover) : 0;
        const delivRow = ctx.db.raw
          .prepare(
            `SELECT COALESCE(MAX(at), 0) AS max_at
             FROM deliverables
             WHERE source_kind = 'issue'
               AND source_id = ?
               AND removed_from_source = 0
               AND (human_exposed_at IS NOT NULL OR message_id NOT LIKE 'inbox:%')`,
          )
          .get(issue.id) as { max_at?: number } | undefined;
        const latestDelivAt = Math.trunc(Number(delivRow?.max_at ?? 0));
        const ownerStateRow = ctx.stmts.stmtSelectOwnerIssueState.get(issue.id) as
          | { last_read_at?: number }
          | undefined;
        const prevLastReadAt = Number(ownerStateRow?.last_read_at ?? 0);
        if (
          latestDelivAt > 0 &&
          latestDelivAt > prevLastReadAt &&
          (unreadCutoverAt === 0 || latestDelivAt >= unreadCutoverAt)
        ) {
          nextMetaObj = { ...nextMetaObj, closedUnread: true };
          ctx.db.raw
            .prepare(`UPDATE issues SET meta = ? WHERE id = ?`)
            .run(JSON.stringify(nextMetaObj), issue.id);
          syncIssueGraphAndTemporalByIdInTx(ctx.db.raw, { id: issue.id, title, body });
        }
      }
    }
  }

  // Authenticated actor callers ALWAYS attribute `by` to callerActorId (never spoofable).
  const mutationActorId = resolvedCaller
    ? resolvedCaller.callerActorId
    : recordedCloseBy ?? explicitUpdatedBy ?? explicitClosedBy ?? resolveRootActorId(ctx);
  const syncActionKind =
    existingClosed && !targetClosed
      ? 'reopen'
      : targetClosed && (!existingClosed || existing.status !== targetClosedStatus || issue.status !== undefined)
        ? 'close'
        : 'update';

  const seq = ctx.db.appendSyncAction(
    'issue',
    issue.id,
    'upsert',
    {
      id: issue.id,
      num: existing.num,
      title,
      status,
      priority,
      assigneeId,
      createdBy: existing.created_by,
      by: mutationActorId,
      action: syncActionKind,
      participants: participantsList,
      deferUntil,
      ownerSignal: effectiveSignal,
      notifyAt: nextNotifyAt,
      ownerExposedAt: nextOwnerExposedAt,
      ...(recordedCloseBy ? { closedBy: recordedCloseBy } : {}),
      ...(closeInfo ? { closeEventId: closeInfo.closeEventId, closeInboxSeq: closeInfo.closeInboxSeq } : {}),
    },
    now,
  );

  let ownerRequest: OwnerRequestRecord | null = null;
  if (needsReplyBool && !targetClosed && (issue.needsReply || !hasOpenAnyOwnerRequestsInTx(ctx.db.raw, issue.id))) {
    const requestText = body.trim() || title.trim();
    ownerRequest = registerIssueNeedsReplyInTx(ctx, {
      kind: 'issue_say',
      issueId: issue.id,
      senderId: requestSenderId,
      text: requestText,
      now,
    }).request;
  }

  if (!existingClosed && targetClosed) {
    handleIssueClosedCascadesInTx(ctx, issue.id, parentId, now, tx);
  }

  if (!targetClosed && (deferUntil !== null || nextMetaObj.stage === 'parked')) {
    tx?.onCommit(() => ctx.timers.onIssueScheduled(deferUntil, nextMetaObj));
  }
  const updateResult = {
    id: issue.id,
    seq,
    ...(ownerRequest
      ? { requestRef: ownerRequest.requestRef, requestInboxSeq: ownerRequest.inboxSeq }
      : {}),
    ...(closeInfo
      ? {
          closeEventId: closeInfo.closeEventId,
          closeInboxSeq: closeInfo.closeInboxSeq,
          resolvedRequestCount: closeInfo.resolvedRequestCount,
          deduplicated: closeInfo.deduplicated,
        }
      : autoResolvedRequestCount > 0
        ? { resolvedRequestCount: autoResolvedRequestCount }
        : {}),
  };
  if (trimmedIdemKey && explicitCloseStatus === null) {
    ctx.stmts.stmtInsertBatchIdem.run(
      issueUpdateBatchIdemKey(trimmedIdemKey),
      isNonPlatformCaller ? resolvedCaller!.callerActorId : resolveRootActorId(ctx),
      JSON.stringify({
        result: updateResult,
        _idemMeta: {
          op: 'issue.update',
          callerScope: idemCallerScope,
          fingerprint: idemFingerprint,
        },
      }),
      now,
    );
  } else if (
    trimmedIdemKey &&
    explicitCloseStatus !== null &&
    existingClosed &&
    existing.status === targetClosedStatus
  ) {
    ctx.stmts.stmtInsertBatchIdem.run(
      issueUpdateBatchIdemKey(trimmedIdemKey),
      isNonPlatformCaller ? resolvedCaller!.callerActorId : resolveRootActorId(ctx),
      JSON.stringify({
        result: updateResult,
        _idemMeta: {
          op: 'issue.close',
          callerScope: idemCallerScope,
          issueId: issue.id,
          status: explicitCloseStatus,
          summary: resolveRequestedCloseSummary(''),
          closeReason:
            typeof rawMetaPatch?.closeReason === 'string'
              ? rawMetaPatch.closeReason
              : typeof nextMetaObj.closeReason === 'string'
                ? nextMetaObj.closeReason
                : null,
        },
      }),
      now,
    );
  }
  return updateResult;
}

export function execIssueClose(
  ctx: KernelHandlerContext,
  input: IssueCloseInput,
  now: number,
  tx?: GroupCommitTx,
  caller?: KernelCallerIdentity,
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  preHashedFiles?: ReadonlyMap<string, string | null>,
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>,
): {
  id: string;
  seq: number;
  closeEventId?: number;
  closeInboxSeq?: number | null;
  resolvedRequestCount?: number;
  deduplicated?: boolean;
} {
  const issueId = typeof input?.issueId === 'string' ? input.issueId.trim() : '';
  if (!issueId) {
    throw makeBadRequest('issue.close requires non-empty issueId');
  }
  if (input.status !== 'done' && input.status !== 'cancelled') {
    throw makeBadRequest(`issue.close requires status "done" or "cancelled", got "${String(input.status)}"`);
  }
  return execIssueUpdate(
    ctx,
    {
      id: issueId,
      status: input.status,
      ...(input.summary !== undefined ? { closeSummary: input.summary } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.closedBy !== undefined ? { closedBy: input.closedBy } : {}),
      ...(input.exposeToOwner !== undefined ? { exposeToOwner: input.exposeToOwner } : {}),
    },
    now,
    tx,
    preExtractedBodies,
    caller,
    false,
    preHashedFiles,
    preCheckedLocalPaths,
  );
}

export function maybePromoteDelegatedIssueToDoing(
  ctx: KernelHandlerContext,
  opts: {
    kind: string;
    status: string;
    issueId: string | null;
    fallbackAssigneeId: string | null;
  },
  now: number,
  tx?: GroupCommitTx,
): boolean {
  return promoteDelegatedIssueToDoingInTx(
    ctx,
    opts,
    now,
    tx,
    (c) => resolveDefaultCreator(c),
    execIssueUpdate,
  );
}
