import fs from 'node:fs';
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
import { assertWorkspaceWorkDirConsistency, isPathWithinOrEqualBestEffort, mapActorRow, preResolveActorWorkspacePaths, requireValidIssueIds, selectActorRowById, pathsMatchBestEffort } from './read.ts';
import { assertValidActorModelSyntax } from './upsert.ts';
const PATCH_COLUMN_MAP: ReadonlyArray<[keyof ActorPatchInput, string]> = [
  ['name', 'name'],
  ['model', 'model'],
  ['description', 'description'],
  ['statusLine', 'status_line'],
  ['workDir', 'work_dir'],
  ['status', 'status'],
  ['budgetCents', 'budget_cents'],
];

export function execActorPatch(
  ctx: KernelHandlerContext,
  actorId: string,
  patch: ActorPatchInput,
  tx: GroupCommitTx,
  now: number = Date.now(),
  caller?: KernelCallerIdentity,
  preResolvedRealpaths?: ReadonlyMap<string, string | null>,
  precomputedHostScopes?: PreparedBindings,
): { id: string; updatedFields: string[]; actor: ActorRecord; seq: number } {
  requirePlatformCaller(ctx.db.raw, caller, 'actor.patch');
  const trimmedActorId = typeof actorId === 'string' ? actorId.trim() : '';
  const existingRow = trimmedActorId ? selectActorRowById(ctx, trimmedActorId) : undefined;
  if (!existingRow) throw actorCodedError(`Actor not found: ${actorId}`, 'ACTOR_NOT_FOUND');


  if ((patch as Record<string, unknown>).readOnly === true) {
    throw actorCodedError(
      'Actor readOnly=true is no longer supported; bind a --work-dir or --worktree workspace instead',
      'INVALID_ARGUMENT',
    );
  }
  if (patch.model !== undefined) assertValidActorModelSyntax(patch.model, 'actor.model');
  if (patch.status !== undefined && !isCanonicalActorStatus(patch.status)) {
    throw actorCodedError(`Unsupported actor status: ${String(patch.status)}`, 'INVALID_ARGUMENT');
  }

  const setClauses: string[] = [];
  const params: Array<string | number | null> = [];
  const updatedFields: string[] = [];
  const syncPayload: Record<string, unknown> = { id: trimmedActorId };

  for (const [key, column] of PATCH_COLUMN_MAP) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const val = patch[key];
    if (val === undefined) continue;
    setClauses.push(`${column} = ?`);
    params.push(val as string | number | null);
    updatedFields.push(key);
    syncPayload[key] = val;
  }

  const hasExplicitWorkspace = Object.prototype.hasOwnProperty.call(patch, 'workspace') && patch.workspace !== undefined;
  const hasExplicitWorkDir = Object.prototype.hasOwnProperty.call(patch, 'workDir') && patch.workDir !== undefined;
  if (hasExplicitWorkspace) {
    if (patch.workspace === null) {
      setClauses.push('workspace_json = NULL');
      updatedFields.push('workspace');
      syncPayload.workspace = null;
    } else {
      const validatedWs = validateActorWorkspaceBinding(patch.workspace);
      if (hasExplicitWorkDir) {
        assertWorkspaceWorkDirConsistency(validatedWs, patch.workDir ?? null, preResolvedRealpaths);
      }
      setClauses.push('workspace_json = ?');
      params.push(JSON.stringify(validatedWs));
      updatedFields.push('workspace');
      syncPayload.workspace = validatedWs;
      if (!hasExplicitWorkDir) {
        const derivedDir = validatedWs.kind === 'none' ? null : validatedWs.root;
        setClauses.push('work_dir = ?');
        params.push(derivedDir);
        updatedFields.push('workDir');
        syncPayload.workDir = derivedDir;
      }
    }
  } else if (hasExplicitWorkDir) {
    // Keep authoritative workspace_json consistent when callers patch workDir without workspace,
    // while strictly refusing to silently downgrade worktree isolation or drop an explicit writeScope.
    const nextWorkDir = patch.workDir ?? null;
    const existingWs = parseActorWorkspaceBindingJson(existingRow.workspace_json);
    const hasProtectedBinding =
      existingWs?.kind === 'worktree' ||
      (existingWs?.kind === 'dir' && existingWs.writeScope !== undefined);
    let derivedWs: ActorWorkspaceBinding | null | undefined;
    if (
      nextWorkDir !== null &&
      (existingWs?.kind === 'worktree'
        ? isPathWithinOrEqualBestEffort(nextWorkDir, existingWs.root, preResolvedRealpaths)
        : existingWs?.kind === 'dir' && pathsMatchBestEffort(existingWs.root, nextWorkDir, preResolvedRealpaths))
    ) {
      derivedWs = undefined; // preserve existing binding unchanged
    } else if (hasProtectedBinding) {
      throw actorCodedError(
        `Cannot patch workDir without explicit workspace on actor "${trimmedActorId}" bound to ${existingWs.kind} workspace (refusing to downgrade worktree isolation or drop writeScope)`,
        'INVALID_ARGUMENT',
      );
    } else if (nextWorkDir === null) {
      derivedWs = null;
    } else {
      derivedWs = { kind: 'dir', root: nextWorkDir };
    }
    if (derivedWs !== undefined) {
      setClauses.push(derivedWs === null ? 'workspace_json = NULL' : 'workspace_json = ?');
      if (derivedWs !== null) params.push(JSON.stringify(derivedWs));
      syncPayload.workspace = derivedWs;
    }
  }
  if (hasExplicitWorkspace || hasExplicitWorkDir) {
    setClauses.push('read_only = 0');
  }
  const hasExplicitPatchIssueId = Object.prototype.hasOwnProperty.call(patch, 'issueId') && patch.issueId !== undefined;
  const hasExplicitPatchIssueIds = Object.prototype.hasOwnProperty.call(patch, 'issueIds') && patch.issueIds !== undefined;
  const parsedPatchIssueIds = hasExplicitPatchIssueIds ? requireValidIssueIds(patch.issueIds) : null;
  let patchedPrimaryIssueId: string | null | undefined;
  if (hasExplicitPatchIssueId) {
    patchedPrimaryIssueId = requireValidIssueId(patch.issueId);
    setClauses.push('issue_id = ?');
    params.push(patchedPrimaryIssueId);
    updatedFields.push('issueId');
    syncPayload.issueId = patchedPrimaryIssueId;
  } else if (parsedPatchIssueIds !== null) {
    patchedPrimaryIssueId = parsedPatchIssueIds[0] ?? null;
    setClauses.push('issue_id = ?');
    params.push(patchedPrimaryIssueId);
    updatedFields.push('issueId');
    syncPayload.issueId = patchedPrimaryIssueId;
  }
  if (parsedPatchIssueIds !== null) {
    updatedFields.push('issueIds');
    syncPayload.issueIds = parsedPatchIssueIds;
  }
  const hasExplicitHoldReason = Object.prototype.hasOwnProperty.call(patch, 'holdReason');
  const effectiveNextStatus = patch.status ?? existingRow.status;
  if (effectiveNextStatus !== 'held') {
    if (hasExplicitHoldReason || patch.status !== undefined || existingRow.hold_reason !== null) {
      setClauses.push('hold_reason = NULL');
      if (hasExplicitHoldReason) updatedFields.push('holdReason');
      syncPayload.holdReason = null;
    }
  } else if (hasExplicitHoldReason) {
    const normHold = normalizeActorHoldReason((patch as { holdReason?: unknown }).holdReason);
    setClauses.push('hold_reason = ?');
    params.push(normHold);
    updatedFields.push('holdReason');
    syncPayload.holdReason = normHold;
  }
  if (
    patch.status !== undefined &&
    isTerminalActorStatus(patch.status) &&
    !Object.prototype.hasOwnProperty.call(patch, 'statusLine') &&
    existingRow.status_line !== null &&
    stripStaleFaultStatusLine(existingRow.status_line) === null
  ) {
    setClauses.push('status_line = NULL');
    syncPayload.statusLine = null;
  }

  const change = hostBindingChange(ctx, existingRow, {
    ...existingRow,
    work_dir: syncPayload.workDir === undefined ? existingRow.work_dir : syncPayload.workDir as string | null,
    issue_id: patchedPrimaryIssueId === undefined ? existingRow.issue_id : patchedPrimaryIssueId,
  });
  if (setClauses.length > 0) {
    setClauses.push('updated_at = ?');
    params.push(now, trimmedActorId);
    ctx.db.raw.prepare(`UPDATE actors SET ${setClauses.join(', ')} WHERE id = ?`).run(...params);
  }
  guardRunningHostBindings(ctx, tx, change, precomputedHostScopes);
  let newlyBoundPatchIssueIds: string[] = [];
  if (parsedPatchIssueIds !== null) {
    const combined = patchedPrimaryIssueId
      ? [patchedPrimaryIssueId, ...parsedPatchIssueIds]
      : parsedPatchIssueIds;
    newlyBoundPatchIssueIds = bindActorIssuesInTx(ctx.db.raw, trimmedActorId, combined, now, 'replace');
  } else if (hasExplicitPatchIssueId) {
    if (patchedPrimaryIssueId === null) {
      bindActorIssuesInTx(ctx.db.raw, trimmedActorId, [], now, 'replace');
    } else if (patchedPrimaryIssueId) {
      newlyBoundPatchIssueIds = bindActorIssuesInTx(ctx.db.raw, trimmedActorId, [patchedPrimaryIssueId], now, 'add');
    }
  }
  for (const boundIssueId of newlyBoundPatchIssueIds) {
    maybePromoteDelegatedIssueToDoing(
      ctx,
      {
        kind: existingRow.kind,
        status: patch.status ?? existingRow.status,
        issueId: boundIssueId,
        fallbackAssigneeId: existingRow.parent_id ?? existingRow.project_id ?? trimmedActorId,
      },
      now,
      tx,
    );
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'budgetCents') && patch.budgetCents !== undefined) {
    const nextBudget = patch.budgetCents;
    const persistedSpent = Number(existingRow.spent_cents);
    tx.onCommit(() => {
      ctx.ledger.upsertActor(trimmedActorId, nextBudget, persistedSpent);
    });
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'status') && patch.status !== undefined) {
    if (existingRow.kind === 'worker' && patch.status === 'running') {
      tx.onCommit(() => {
        ctx.timers.onWorkerActivated(now);
      });
    }
    ctx.timers.onActorExited(trimmedActorId, patch.status, now, tx);
    if (isTerminalActorStatus(patch.status)) {
      deactivateActorViewEntriesAndUnpin(ctx, trimmedActorId, now);
    }
  }

  const seq = ctx.db.appendSyncAction('actor', trimmedActorId, 'upsert', syncPayload, now);
  const updatedRow = selectActorRowById(ctx, trimmedActorId)!;
  const updatedBoundIssues = selectActorBoundIssueIds(ctx.db.raw, trimmedActorId, updatedRow.issue_id ?? null);
  return { id: trimmedActorId, updatedFields, actor: mapActorRow(updatedRow, updatedBoundIssues), seq };
}
