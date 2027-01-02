import fs from 'node:fs';
import { changeIssueLead, rememberSessionBinding } from '../issue-sessions.ts';
import path from 'node:path';
import {
  isPathWithinOrEqual,
  isTrustedOwnerSenderId,
  parseActorWorkspaceBindingJson,
  validateActorWorkspaceBinding,
  validateDelegateModelSyntax,
  type ActorWorkspaceBinding,
} from '../../../../../platform/src/index.ts';
import type { GroupCommitTx } from '../../../store/group-commit.ts';
import { normalizeIssueId, requireValidIssueId } from '../../../../../store/src/index.ts';
import {
  TERMINAL_ACTOR_STATUSES,
  isCanonicalActorStatus,
  isTerminalActorStatus,
  normalizeActorHoldReason,
  stripStaleFaultStatusLine,
  type ActorHoldReason,
} from '../../../store/schema.ts';
import type { ActorListFilter, ActorPatchInput, ActorRecord, ActorUpsertInput } from '../../types.ts';
import {
  actorCodedError,
  execActorHold,
  execActorKill,
  execActorQuarantine,
  execActorResume,
  execHoldAffectedAndNotifyMaster,
} from '../actors-state.ts';
import { maybePromoteDelegatedIssueToDoing } from '../issues.ts';
import {
  assertOpenIssueExists,
  bindActorIssuesInTx,
  selectActorBoundIssueIds,
  selectAllActorBoundIssueIds,
} from '../delegate-issue-gate.ts';
import {
  deactivateActorViewEntriesAndUnpin,
  guardRunningHostBindings,
  hostBindingChange,
  precomputeRunningHostScopes,
  type PreparedBindings,
  type KernelHandlerContext,
} from '../handler-context.ts';
import {
  makePermissionDeniedError,
  requirePlatformCaller,
  resolveVisibleActorIds,
  type KernelCallerIdentity,
} from '../subtree-authz.ts';

export {
  execActorHold,
  execActorKill,
  execActorQuarantine,
  execActorResume,
  execHoldAffectedAndNotifyMaster,
};
import { assertWorkspaceWorkDirConsistency, isPathWithinOrEqualBestEffort, mapActorRow, preResolveActorWorkspacePaths, requireValidIssueIds, selectActorRowById, pathsMatchBestEffort, type ActorDbRow } from './read.ts';
export function assertValidActorModelSyntax(rawModel: string | null | undefined, fieldName: string): void {
  const checked = validateDelegateModelSyntax(rawModel);
  if (checked && !checked.ok) {
    throw actorCodedError(`${fieldName}: ${checked.error}`, 'INVALID_ARGUMENT');
  }
}

/** Predict the post-write binding. Authoritative validation and fencing still
 * happen in the serialized handler, including on concurrent queued updates. */
export function precomputeActorHostBindings(
  ctx: KernelHandlerContext, actorId: string, input: Partial<ActorUpsertInput>,
): PreparedBindings | undefined {
  if (typeof actorId !== 'string' || !actorId.trim() || !input) return;
  const id = actorId.trim();
  try {
    const before = ctx.stmts.stmtSelectActorById.get(id) as ActorDbRow | undefined;
    const workspace = input.workspace && validateActorWorkspaceBinding(input.workspace);
    const workDir = input.workDir !== undefined ? input.workDir :
      workspace ? (workspace.kind === 'none' ? null : workspace.root) :
        input.workspace === null && 'id' in input ? null : before?.work_dir ?? null;
    const issueId = input.issueId !== undefined ? requireValidIssueId(input.issueId) :
      input.issueIds !== undefined ? requireValidIssueIds(input.issueIds)[0] ?? null : before?.issue_id ?? null;
    const change = hostBindingChange(ctx, before, {
      id, kind: input.kind ?? before?.kind ?? 'worker',
      parent_id: input.parentId !== undefined ? input.parentId?.trim() || null : before?.parent_id ?? null,
      project_id: input.projectId !== undefined ? input.projectId?.trim() || null : before?.project_id ?? null,
      work_dir: workDir, issue_id: issueId,
    });
    return precomputeRunningHostScopes(ctx, change);
  } catch {
    // Invalid payloads and transient read errors are handled by the authoritative write.
    return undefined;
  }
}

export function execActorUpsert(
  ctx: KernelHandlerContext,
  actor: ActorUpsertInput,
  tx: GroupCommitTx,
  now: number = Date.now(),
  caller?: KernelCallerIdentity,
  preResolvedRealpaths?: ReadonlyMap<string, string | null>,
  precomputedHostScopes?: PreparedBindings,
): { id: string; seq: number } {
  requirePlatformCaller(ctx.db.raw, caller, 'actor.upsert');
  if ('readOnly' in actor && actor.readOnly === true) {
    throw actorCodedError(
      'Actor readOnly=true is no longer supported; bind a --work-dir or --worktree workspace instead',
      'INVALID_ARGUMENT',
    );
  }
  assertValidActorModelSyntax(actor.model, 'actor.model');
  const actorId = typeof actor.id === 'string' ? actor.id.trim() : '';
  if (!actorId) {
    throw actorCodedError('actor.upsert requires non-empty actor.id', 'INVALID_ARGUMENT');
  }
  if (isTrustedOwnerSenderId(actorId)) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: actor.upsert cannot use reserved owner actor id "${actorId}"`,
    );
  }
  const existingRow = selectActorRowById(ctx, actorId);
  const effectiveKind = actor.kind ?? existingRow?.kind ?? 'worker';
  if (effectiveKind !== 'root' && effectiveKind !== 'worker') {
    throw actorCodedError('Unsupported actor kind', 'INVALID_ARGUMENT');
  }
  const status = actor.status ?? 'idle';
  if (!isCanonicalActorStatus(status)) {
    throw actorCodedError(`Unsupported actor status: ${String(status)}`, 'INVALID_ARGUMENT');
  }
  const parentId =
    actor.parentId !== undefined
      ? (typeof actor.parentId === 'string' ? (actor.parentId.trim() || null) : null)
      : (existingRow?.parent_id ?? null);
  const projectId =
    actor.projectId !== undefined
      ? (typeof actor.projectId === 'string' ? (actor.projectId.trim() || null) : null)
      : (existingRow?.project_id ?? null);
  const budgetCents = actor.budgetCents ?? (existingRow ? Number(existingRow.budget_cents) : -1);
  const spentCents = actor.spentCents ?? 0;
  const description = actor.description !== undefined ? actor.description : (existingRow?.description ?? null);
  const rawStatusLine = actor.statusLine !== undefined ? actor.statusLine : (existingRow?.status_line ?? null);
  const statusLine =
    actor.statusLine === undefined && isTerminalActorStatus(status)
      ? stripStaleFaultStatusLine(rawStatusLine)
      : rawStatusLine;
  const rawHoldReason = (actor as { holdReason?: unknown }).holdReason;
  const holdReason: ActorHoldReason | null =
    status === 'held'
      ? (rawHoldReason !== undefined
          ? normalizeActorHoldReason(rawHoldReason)
          : normalizeActorHoldReason(existingRow?.hold_reason))
      : null;
  // Omitted workspace fields preserve the actor's binding on metadata updates.
  let effectiveWorkDir = actor.workDir !== undefined ? actor.workDir :
    actor.workspace === null ? null : existingRow?.work_dir ?? null;
  let workspaceObj: ActorWorkspaceBinding | null = null;
  let workspaceJson: string | null = null;
  if (actor.workspace !== undefined) {
    if (actor.workspace === null) {
      workspaceObj = null;
      workspaceJson = null;
    } else {
      workspaceObj = validateActorWorkspaceBinding(actor.workspace);
      if (actor.workDir !== undefined) {
        assertWorkspaceWorkDirConsistency(workspaceObj, actor.workDir, preResolvedRealpaths);
      } else {
        effectiveWorkDir = workspaceObj.kind === 'none' ? null : workspaceObj.root;
      }
      workspaceJson = JSON.stringify(workspaceObj);
    }
  } else {
    const existingWs = parseActorWorkspaceBindingJson(existingRow?.workspace_json);
    const dirChanged = effectiveWorkDir !== (existingRow?.work_dir ?? null);
    if (effectiveWorkDir === null) {
      workspaceObj = null;
    } else if (!dirChanged && existingWs && (existingWs.kind === 'worktree' || existingWs.kind === 'dir')) {
      workspaceObj = existingWs;
    } else {
      workspaceObj = { kind: 'dir', root: effectiveWorkDir };
    }
    workspaceJson = workspaceObj ? JSON.stringify(workspaceObj) : null;
  }
  const hasExplicitIssueIds = actor.issueIds !== undefined;
  const explicitIssueIds = hasExplicitIssueIds ? requireValidIssueIds(actor.issueIds) : null;
  const issueId = actor.issueId !== undefined
    ? requireValidIssueId(actor.issueId)
    : explicitIssueIds !== null
      ? (explicitIssueIds[0] ?? null)
      : existingRow
        ? (existingRow.issue_id ?? null)
        : null;
  const combinedBoundIssueIds: string[] = [];
  const seenCombined = new Set<string>();
  if (issueId) {
    seenCombined.add(issueId);
    combinedBoundIssueIds.push(issueId);
  }
  if (explicitIssueIds) {
    for (const id of explicitIssueIds) {
      if (!seenCombined.has(id)) {
        seenCombined.add(id);
        combinedBoundIssueIds.push(id);
      }
    }
  }
  const change = hostBindingChange(ctx, existingRow, {
    id: actorId, kind: effectiveKind, parent_id: parentId, project_id: projectId,
    work_dir: effectiveWorkDir, issue_id: issueId,
  });
  if (actor.requireOpenIssue) {
    assertOpenIssueExists(ctx, actor.issueId !== undefined ? actor.issueId : explicitIssueIds?.[0], 'actor.upsert(delegate)');
    for (const id of combinedBoundIssueIds.slice(1)) {
      assertOpenIssueExists(ctx, id, 'actor.upsert(delegate)');
    }
  }
  const issueRole = actor.issueRole ?? 'helper';
  if (!['helper', 'lead', 'candidate', 'ephemeral'].includes(issueRole) ||
      (issueRole !== 'helper' && (effectiveKind !== 'worker' || combinedBoundIssueIds.length === 0))) {
    throw actorCodedError('An issue session requires at least one bound worker issue', 'INVALID_ARGUMENT');
  }

  ctx.stmts.stmtUpsertActor.run(
    actorId, effectiveKind, actor.name, parentId, projectId,
    status, actor.model ?? null, effectiveWorkDir, budgetCents, spentCents,
    description, statusLine, issueId, workspaceJson, now,
  );
  ctx.db.raw.prepare(`UPDATE actors SET hold_reason = ? WHERE id = ?`).run(holdReason, actorId);

  guardRunningHostBindings(ctx, tx, change, precomputedHostScopes);
  let newlyBoundIssueIds: string[] = [];
  if (hasExplicitIssueIds) {
    const bindMode = actor.requireOpenIssue && existingRow ? 'add' : 'replace';
    newlyBoundIssueIds = bindActorIssuesInTx(ctx.db.raw, actorId, combinedBoundIssueIds, now, bindMode);
  } else if (actor.issueId === null || actor.issueId === '') {
    bindActorIssuesInTx(ctx.db.raw, actorId, [], now, 'replace');
  } else if (actor.issueId !== undefined && issueId !== null) {
    newlyBoundIssueIds = bindActorIssuesInTx(ctx.db.raw, actorId, [issueId], now, 'add');
  }
  if (issueRole !== 'helper') {
    for (const boundIssueId of combinedBoundIssueIds) {
      rememberSessionBinding(ctx, boundIssueId, actorId, issueRole, now);
      if (issueRole === 'lead') changeIssueLead(ctx, boundIssueId, actorId, now, 'delegate', tx);
    }
  }

  const row = ctx.stmts.stmtSelectActorSpent.get(actorId) as { spent_cents: number };
  const persistedSpent = Number(row.spent_cents);

  tx.onCommit(() => {
    ctx.ledger.upsertActor(actorId, budgetCents, persistedSpent);
    if (effectiveKind === 'worker' && status === 'running') {
      ctx.timers.onWorkerActivated(now);
    }
  });

  ctx.timers.onActorExited(actorId, status, now, tx, status === 'held' ? { holdReason } : undefined);
  if (isTerminalActorStatus(status)) {
    deactivateActorViewEntriesAndUnpin(ctx, actorId, now);
  }
  for (const boundIssueId of newlyBoundIssueIds) {
    maybePromoteDelegatedIssueToDoing(
      ctx,
      {
        kind: effectiveKind,
        status,
        issueId: boundIssueId,
        fallbackAssigneeId: parentId ?? projectId ?? actorId,
      },
      now,
      tx,
    );
  }

  const clearedFaultStatusLine =
    actor.statusLine === undefined &&
    existingRow?.status_line !== undefined &&
    existingRow.status_line !== null &&
    statusLine === null;
  const holdReasonChanged = normalizeActorHoldReason(existingRow?.hold_reason) !== holdReason;

  const seq = ctx.db.appendSyncAction(
    'actor',
    actorId,
    'upsert',
    {
      id: actorId, kind: effectiveKind, name: actor.name, status, budgetCents, spentCents: persistedSpent,
      ...(parentId !== null || actor.parentId === null ? { parentId } : {}),
      ...(projectId !== null || actor.projectId === null ? { projectId } : {}),
      ...(description !== null ? { description } : {}),
      ...(statusLine !== null || clearedFaultStatusLine ? { statusLine } : {}),
      ...(holdReason !== null || holdReasonChanged ? { holdReason } : {}),
      ...(workspaceObj !== null || actor.workspace === null ? { workspace: workspaceObj } : {}),
      ...(issueId !== null || actor.issueId === null || actor.issueId === '' ? { issueId } : {}),
    },
    now,
  );

  return { id: actorId, seq };
}
