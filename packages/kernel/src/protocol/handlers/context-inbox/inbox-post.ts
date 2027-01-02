import { appendPassiveInbox, canSpeakForIssue, changeIssueLead } from '../issue-sessions.ts';
import { resolveIssueIdRedirect, settleIssueInputs } from '../issue-handoff.ts';
import {
  DISCOVERY_PROJECTS_KEY,
  isIdempotentInboxDedup,
  isOwnerInboxMessage,
  readDiscoveryProjects,
} from '../../../../../store/src/index.ts';
import type { GroupCommitTx } from '../../../store/group-commit.ts';
import { normalizeReadUrgency } from '../../../store/schema.ts';
import { indexInboxInTx, type PreExtractedDeliverableBody } from '../../../store/search-index-writer.ts';
import type { WakeupReason } from '../../../scheduler/turn-scheduler.ts';
import type { InboxPostInput, WorkerIssueBindingReceipt } from '../../types.ts';
import {
  makeBadRequest,
  makeCodedError,
  resolveInboxTargetActorId,
  type KernelHandlerContext,
} from '../handler-context.ts';
import { parseInboxPayloadObject, resolveAndValidateDelegateInboxIssues } from '../delegate-issue-gate.ts';
import { normalizeInlineResolveBindings } from '../issue-requests.ts';
import { makePermissionDeniedError, resolveCallerIdentity, type KernelCallerIdentity } from '../subtree-authz.ts';
import {
  assertInboxTargetActive,
  assertPostCallerAndPayloadAuthorized,
  assertPostExecutionLeaseInTx,
  resolveAndAuthorizePostTargets,
} from './inbox-authz-and-lease.ts';
import {
  checkIdempotentInboxDedupInTx,
  deleteSupersededDedupInboxInTx,
  obsoleteSupersededOwnerRequestsInTx,
  trimStr,
} from './inbox-dedup-and-idempotency.ts';
import {
  resolveIssueReplyInTx,
  resolveOwnerRequestsOnInboxPostInTx,
  validateAndPrepareOwnerSignalAndNeedsReply,
} from './inbox-issue-routing.ts';
import {
  syncInboxPostDeliverablesInTx,
  syncIssueExposureAndOwnerStateInTx,
} from './inbox-issue-state-sync.ts';
import {
  buildFireInboxWakeupCallback,
  propagateAutopilotRoundInTx,
  resolveInboxSchedule,
  resolveWorkerReturnReadUrgencyInTx,
} from './inbox-scheduling-and-wakeup.ts';
import { applyWorkerDelivery } from './inbox-worker-delivery.ts';
import { assertOpenIssueExists } from '../delegate-issue-gate.ts';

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
  const inspectedPayloadObj = parseInboxPayloadObject(msg.payload);
  const hasCallerSuppliedSchedule = Boolean(
    inspectedPayloadObj &&
      Object.prototype.hasOwnProperty.call(inspectedPayloadObj, '_schedule') &&
      inspectedPayloadObj._schedule !== undefined,
  );
  msg = assertPostCallerAndPayloadAuthorized(
    msg,
    resolvedCaller,
    callerId,
    inspectedPayloadObj,
    hasCallerSuppliedSchedule,
  );

  // Gateway routing hints are private to this write. A replay can reference a
  // recipient that no longer exists, so resolve the target after deduplication.
  const isFromOwner = isOwnerInboxMessage(msg);
  const replyRoute =
    msg.kind === 'issue_say' &&
    isFromOwner &&
    (inspectedPayloadObj?.issueReplyRoute === 'assignee' || inspectedPayloadObj?.issueReplyRoute === 'explicit')
      ? inspectedPayloadObj.issueReplyRoute
      : undefined;
  const requestedReadUrgency = normalizeReadUrgency(msg.readUrgency);
  let readUrgency = requestedReadUrgency;
  const targetRes = resolveAndAuthorizePostTargets(
    ctx,
    msg,
    resolvedCaller,
    replyRoute,
    isFromOwner,
    readUrgency,
  );
  let { targetActorId } = targetRes;
  const { preflight, missingTarget } = targetRes;
  const allowTerminal = (msg as { allowTerminal?: boolean }).allowTerminal === true;

  const payloadTurnId =
    typeof inspectedPayloadObj?.turnId === 'string' && inspectedPayloadObj.turnId.trim()
      ? inspectedPayloadObj.turnId.trim()
      : undefined;
  const leaseActorId = callerId || (typeof msg.senderId === 'string' ? msg.senderId.trim() : '');
  assertPostExecutionLeaseInTx(ctx, msg, leaseActorId, now, payloadTurnId);

  const isDelegateInbox = typeof msg.kind === 'string' && msg.kind.trim().toLowerCase() === 'delegate';
  // Persist the same object we validate, including issueIds when adding replyTo.
  if (isDelegateInbox) msg = { ...msg, kind: 'delegate', payload: inspectedPayloadObj ?? msg.payload };
  // Both direct CLI writes and boundary posts reach here after lease validation.
  // Only persist the join key. The final steps may arrive after this post.
  const reportTurnId =
    targetActorId !== leaseActorId &&
    msg.senderId === leaseActorId &&
    (msg.kind === 'message' || msg.kind === 'issue_say' || msg.kind === 'report')
      ? msg.turnId
      : undefined;
  let payloadObj =
    inspectedPayloadObj && (isDelegateInbox || reportTurnId || replyRoute || typeof msg.payload === 'object')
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
    ? resolveAndValidateDelegateInboxIssues(ctx, { refId: msg.refId, payload: msg.payload })
    : null;
  const delegateIssueId = delegateResolved?.primaryIssueId ?? null;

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
  const originalIssueRefId = rawRefId && /^i\d+$/i.test(rawRefId) ? rawRefId.toUpperCase() : null;
  const candidateRefId = rawRefId && /^i\d+$/i.test(rawRefId)
    ? isFromOwner ? resolveIssueIdRedirect(ctx, originalIssueRefId!) : originalIssueRefId!
    : rawRefId;
  if (payloadObj && rawRefId && candidateRefId !== rawRefId.toUpperCase() && isFromOwner) {
    payloadObj.issueId = candidateRefId;
  }
  const existingRefIssue = candidateRefId
    ? (ctx.stmts.stmtSelectIssueIdExists.get(candidateRefId) as { id: string } | undefined)
    : undefined;
  const resolvedIssueRefId =
    existingRefIssue?.id ?? (rawRefId && /^i\d+$/i.test(rawRefId) ? rawRefId.toUpperCase() : null);
  const isIssueSay = msg.kind === 'issue_say' && resolvedIssueRefId !== null;
  const normalizedRefId = isIssueSay ? resolvedIssueRefId : delegateIssueId ?? resolvedIssueRefId ?? rawRefId;
  const isCcMessage = payloadObj?.cc === true || payloadObj?.cc === 1 || payloadObj?.cc === '1';
  const rawResolveRequests = Array.isArray(msg.resolveRequests)
    ? msg.resolveRequests
    : Array.isArray(payloadObj?.resolveRequests)
      ? (payloadObj!.resolveRequests as InboxPostInput['resolveRequests'])
      : undefined;
  const isInlineActorCaller = Boolean(callerId) || !isFromOwner;
  const bindings = normalizeInlineResolveBindings(
    rawResolveRequests,
    isIssueSay ? normalizedRefId : null,
    isInlineActorCaller ? 'obsolete' : 'answered',
  );
  if (resolvedCaller && !resolvedCaller.isRoot && targetActorId === 'user' &&
      bindings.some(binding => binding.issueId !== normalizedRefId)) {
    throw makePermissionDeniedError('PERMISSION_DENIED: A lead can only resolve requests on the issue it is replying to');
  }
  if (isIssueSay && !isFromOwner && resolvedClientMutationId && bindings.length) {
    // Only the primary carries the resolution. Keep a copy on its receipt
    // even once the referenced requests have been closed.
    payloadObj ??= { text: typeof msg.payload === 'string' ? msg.payload : '' };
    payloadObj.resolveRequests = bindings;
  }
  if (isIdempotentDedup && effectiveDedupKey) {
    const dedupHit = checkIdempotentInboxDedupInTx(ctx, {
      msg,
      payloadObj,
      isFromOwner,
      isIssueSay,
      isCcMessage,
      targetActorId,
      preflight,
      effectiveDedupKey,
      effectiveDedupSender,
      resolvedClientMutationId,
      normalizedRefId,
      resolvedReplyTo,
      requestedReadUrgency,
      bindings,
      dedupRefId: originalIssueRefId,
      redirectedIssueRef: Boolean(originalIssueRefId && candidateRefId && originalIssueRefId !== candidateRefId),
    });
    if (dedupHit) return dedupHit;
  }

  if (missingTarget) throw missingTarget;
  if (replyRoute === 'explicit') targetActorId = resolveInboxTargetActorId(ctx.stmts, msg.targetActorId, msg.senderId);
  if (!allowTerminal) {
    // Only a fresh, explicitly addressed post may revive an old idle archive.
    // Receipt lookup and sender/lease checks above must finish first.
    const direct =
      directInboxRequest &&
      tx &&
      wakeupReason === 'inbox' &&
      msg.kind === 'message' &&
      (msg.deliverAt === undefined || msg.deliverAt <= now) &&
      msg.targetActorId.trim() === targetActorId &&
      !preflight.length &&
      !inspectedPayloadObj?.cc &&
      !inspectedPayloadObj?.broadcast &&
      !hasCallerSuppliedSchedule &&
      !inspectedPayloadObj?.when &&
      (!resolvedCaller || resolvedCaller.isRoot);
    if (replyRoute !== 'assignee') assertInboxTargetActive(ctx, targetActorId, direct ? now : undefined);
    for (const id of preflight) assertInboxTargetActive(ctx, id);
  }

  const signalPrep = validateAndPrepareOwnerSignalAndNeedsReply(ctx, {
    msg,
    payloadObj,
    resolvedCaller,
    isIssueSay,
    isFromOwner,
    targetActorId,
    normalizedRefId,
    rawResolveRequests,
  });
  payloadObj = signalPrep.payloadObj;
  const { needsReply, pendingRequestIssueId, pendingRequestNum, resolvedSignal } = signalPrep;

  const schedPrep = resolveInboxSchedule(ctx, {
    msg,
    payloadObj,
    inspectedPayloadObj,
    hasCallerSuppliedSchedule,
    resolvedCaller,
    targetActorId,
    preflight,
    now,
    tx,
  });
  payloadObj = schedPrep.payloadObj;
  const { deliverAt, conditionalSchedule, immediatePeriodic } = schedPrep;

  const isFutureScheduled = deliverAt > now;
  const isSystemRecallNotice =
    (payloadObj?.messageType ?? inspectedPayloadObj?.messageType) === 'system_recall_notice';
  const primaryReply =
    isFromOwner &&
    !!existingRefIssue &&
    !isCcMessage &&
    !isFutureScheduled &&
    !isSystemRecallNotice &&
    (isIssueSay || msg.kind === 'user_message' || msg.kind === 'deliverable_reply');
  if (replyRoute && !existingRefIssue) throw makeCodedError('NOT_FOUND', `Issue not found: ${msg.refId}`);
  if (replyRoute && !primaryReply) throw makeBadRequest('Only immediate primary replies can specify issueReplyRoute');
  const issueReply =
    primaryReply && isIssueSay
      ? resolveIssueReplyInTx(ctx, existingRefIssue.id, targetActorId, replyRoute, now, tx)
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
  readUrgency = resolveWorkerReturnReadUrgencyInTx(ctx, {
    msg,
    payloadObj,
    canonicalSenderId,
    targetActorId,
    normalizedRefId,
    isSelfEchoIssueSay,
    isFromOwner,
    isFutureScheduled,
    conditionalSchedule,
    isCcMessage,
    readUrgency,
    now,
  });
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
  const supersededDedupSeqs =
    effectiveDedupKey && !isIdempotentDedup
      ? deleteSupersededDedupInboxInTx(ctx, targetActorId, effectiveDedupKey, effectiveDedupSender, normalizedRefId)
      : [];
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
  if (
    msg.senderId === 'user' &&
    msg.kind === 'user_message' &&
    typeof inspectedPayloadObj?.stopDiscoveryId === 'string' &&
    readDiscoveryProjects(ctx.db.raw, targetActorId)?.id === inspectedPayloadObj.stopDiscoveryId
  ) {
    ctx.db.raw.prepare('DELETE FROM kernel_meta WHERE key = ?').run(DISCOVERY_PROJECTS_KEY);
  }
  propagateAutopilotRoundInTx(ctx, {
    inboxSeq,
    kind: msg.kind,
    targetActorId,
    canonicalSenderId,
    effectiveReadUrgency,
    isFutureScheduled,
    conditionalSchedule,
    isCcMessage,
    now,
  });
  obsoleteSupersededOwnerRequestsInTx(
    ctx,
    supersededDedupSeqs,
    callerId || msg.senderId,
    inboxSeq,
    needsReply,
    now,
  );
  const { explicitSeenSeq, isImOwnerReply, imDeliveredCeilingSeq, resolvedOwnerRequestMaxSeq } =
    resolveOwnerRequestsOnInboxPostInTx(ctx, {
      msg,
      payloadObj,
      inspectedPayloadObj,
      inboxSeq,
      now,
      deliverAt,
      isFutureScheduled,
      isFromOwner,
      isSystemRecallNotice,
      primaryReply,
      isInlineActorCaller,
      callerId,
      existingRefIssue,
      normalizedRefId,
      needsReply,
      pendingRequestIssueId,
      pendingRequestNum,
      bindings,
      issueReply,
      tx,
      preExtractedBodies,
    });

  indexInboxInTx(ctx.db.raw, {
    seq: inboxSeq,
    senderId: msg.senderId,
    targetActorId,
    refId: normalizedRefId,
    kind: msg.kind,
    payload: payloadStr,
    isNew: true,
  });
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
      ...(needsReply && pendingRequestNum !== null ? { needsReply: true, requestRef: `Q${pendingRequestNum}` } : {}),
    },
    now,
  );

  const leadOutput = isIssueSay && targetActorId === 'user' && !!normalizedRefId &&
    canSpeakForIssue(ctx, normalizedRefId, msg.senderId);
  syncIssueExposureAndOwnerStateInTx(ctx, {
    msg,
    leadOutput,
    payloadObj,
    resolvedCaller,
    targetActorId,
    resolvedIssueRefId,
    normalizedRefId,
    resolvedSignal,
    isFutureScheduled,
    isFromOwner,
    isCcMessage,
    isIssueSay,
    primaryReply,
    isSystemRecallNotice,
    explicitSeenSeq,
    isImOwnerReply,
    imDeliveredCeilingSeq,
    resolvedOwnerRequestMaxSeq,
    now,
  });
  syncInboxPostDeliverablesInTx(ctx, {
    msg,
    payloadObj,
    inboxSeq,
    targetActorId,
    normalizedRefId,
    isCcMessage,
    now,
    preExtractedBodies,
    preHashedFiles,
    preCheckedLocalPaths,
  });

  // Incoming replies can already be queued for the new lead while the
  // outbound speaking fence still applies to its previous turn.
  const routeCopy = issueReply?.toLead || (replyRoute && payloadObj?.source !== 'deliverable_page_reply');
  if (isIssueSay && normalizedRefId && !isCcMessage && (leadOutput || routeCopy)) {
    const root = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
    if (root && root.id !== targetActorId) {
      // The primary's unique mutation receipt guards this write. A copy
      // must never create a second question or settle any Owner requests.
      appendPassiveInbox(ctx, root.id, msg.senderId, msg.kind, normalizedRefId, {
        ...(payloadObj ?? { text: msg.payload }), cc: true, routedTo: targetActorId, primarySeq: inboxSeq,
        ...(isImOwnerReply && effectiveDedupKey ? { dedupKey: `${effectiveDedupKey}:cc` } : {}),
      }, now);
    }
  }

  const issueBinding =
    !conditionalSchedule && deliverAt <= now && !isCcMessage && readUrgency !== 'next'
      ? applyWorkerDelivery(ctx, targetActorId, msg.senderId, msg.kind, normalizedRefId, payloadObj ?? msg.payload, now, tx)
      : undefined;

  if (primaryReply && normalizedRefId) {
    ctx.db.raw.prepare('INSERT INTO issue_reply_inputs(input_seq,issue_id,delivery_seq) VALUES(?,?,?)')
      .run(inboxSeq, normalizedRefId, inboxSeq);
  }
  if (isIssueSay && normalizedRefId && !isCcMessage && !isFromOwner && targetActorId === 'user' &&
      !conditionalSchedule && !isFutureScheduled && resolvedSignal !== 'quiet' && !needsReply && !payloadObj?.cancelled &&
      (canSpeakForIssue(ctx, normalizedRefId, canonicalSenderId) ||
        (canonicalSenderId === (ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined)?.id &&
          !(ctx.stmts.stmtSelectIssue.get(normalizedRefId) as { lead_actor_id?: string | null } | undefined)?.lead_actor_id))) {
    settleIssueInputs(ctx, normalizedRefId, msg.senderId, inboxSeq);
  }
  if (payloadObj?.assign === true) {
    const root = ctx.stmts.stmtSelectRootActor.get();
    if ((resolvedCaller && !resolvedCaller.isRoot) || !root || canonicalSenderId !== root.id) {
      throw makePermissionDeniedError('PERMISSION_DENIED: only the coordinator may assign an issue from ctx post');
    }
    if (!normalizedRefId || !/^I\d+$/.test(normalizedRefId) || msg.kind !== 'message' || isCcMessage ||
        targetActorId === 'user' || targetActorId === root.id || preflight.length || readUrgency === 'next' ||
        conditionalSchedule || isFutureScheduled || payloadObj.when) {
      throw makeBadRequest('Assignment requires an immediate message to one worker with an issue reference');
    }
    assertOpenIssueExists(ctx, normalizedRefId, 'inbox.post(assign)');
    changeIssueLead(ctx, normalizedRefId, targetActorId, now, 'update', tx);
  }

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
    ctx.timers.rearmPeriodicInboxInTx(
      {
        seq: inboxSeq,
        target_actor_id: targetActorId,
        sender_id: msg.senderId,
        kind: msg.kind,
        ref_id: normalizedRefId,
        read_urgency: readUrgency,
        dedup_key: effectiveDedupKey ?? null,
      },
      immediatePeriodic,
      deliverAt,
      now,
      tx,
    );
  }
  if ((effectiveReadUrgency === 'soon' && !conditionalSchedule && !isFutureScheduled) || supersededDedupSeqs.length) {
    ctx.timers.reconcileSoonInTx(targetActorId, now, tx);
  }

  const fireWakeup = buildFireInboxWakeupCallback(ctx, {
    msg,
    payloadObj,
    inboxSeq,
    targetActorId,
    normalizedRefId,
    effectiveDedupKey,
    isIdempotentDedup,
    supersededDedupSeqs,
    isSelfEchoIssueSay,
    conditionalSchedule,
    deliverAt,
    now,
    readUrgency,
    wakeupReason,
  });
  if (tx) {
    tx.onCommit(fireWakeup);
  } else {
    fireWakeup();
  }

  return {
    inboxSeq,
    syncSeq,
    targetActorId,
    ...(normalizedRefId ? { issueId: normalizedRefId } : {}),
    ...(issueBinding ? { issueBinding } : {}),
  };
}
