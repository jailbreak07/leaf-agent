import fs from 'node:fs';
import path from 'node:path';
import {
  isPathWithinOrEqual,
  isTrustedOwnerSenderId,
  parseActorWorkspaceBindingJson,
  validateActorWorkspaceBinding,
  validateDelegateModelSyntax,
  type ActorWorkspaceBinding,
} from '../../../../platform/src/index.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { normalizeIssueId, requireValidIssueId } from '../../../../store/src/index.ts';
import {
  TERMINAL_ACTOR_STATUSES,
  isCanonicalActorStatus,
  isTerminalActorStatus,
  normalizeActorHoldReason,
  stripStaleFaultStatusLine,
  type ActorHoldReason,
} from '../../store/schema.ts';
import type { ActorListFilter, ActorPatchInput, ActorRecord, ActorUpsertInput } from '../types.ts';
import {
  actorCodedError,
  execActorHold,
  execActorKill,
  execActorQuarantine,
  execActorResume,
  execHoldAffectedAndNotifyMaster,
} from './actors-state.ts';
import { maybePromoteDelegatedIssueToDoing } from './issues.ts';
import {
  assertOpenIssueExists,
  bindActorIssuesInTx,
  selectActorBoundIssueIds,
  selectAllActorBoundIssueIds,
} from './delegate-issue-gate.ts';
import {
  deactivateActorViewEntriesAndUnpin,
  guardRunningHostBindings,
  hostBindingChange,
  precomputeRunningHostScopes,
  type PreparedBindings,
  type KernelHandlerContext,
} from './handler-context.ts';
import {
  makePermissionDeniedError,
  requirePlatformCaller,
  resolveVisibleActorIds,
  type KernelCallerIdentity,
} from './subtree-authz.ts';

export {
  execActorHold,
  execActorKill,
  execActorQuarantine,
  execActorResume,
  execHoldAffectedAndNotifyMaster,
};

export type ActorRecordWithHoldReason = ActorRecord & { holdReason?: ActorHoldReason | null };

interface ActorDbRow {
  id: string;
  kind: 'root' | 'worker';
  name: string;
  parent_id: string | null;
  project_id: string | null;
  status: string;
  model: string | null;
  work_dir: string | null;
  budget_cents: number;
  spent_cents: number;
  description: string | null;
  status_line: string | null;
  issue_id: string | null;
  hold_reason?: string | null;
  workspace_json?: string | null;
  context_generation?: number | null;
  updated_at: number;
}

const SELECT_ACTOR_COLUMNS =
  'id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, description, status_line, issue_id, hold_reason, workspace_json, context_generation, updated_at';

function selectActorRowById(ctx: KernelHandlerContext, actorId: string): ActorDbRow | undefined {
  return ctx.db.raw
    .prepare(`SELECT ${SELECT_ACTOR_COLUMNS} FROM actors WHERE id = ? LIMIT 1`)
    .get(actorId) as ActorDbRow | undefined;
}

function requireValidIssueIds(raw: unknown): string[] {
  if (raw === null) return [];
  if (!Array.isArray(raw)) {
    throw actorCodedError(
      `Invalid issueIds ${JSON.stringify(raw)} (expected string[] or null)`,
      'INVALID_ARGUMENT',
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const norm = requireValidIssueId(item);
    if (!norm) {
      throw actorCodedError(
        `Invalid issueId ${JSON.stringify(item)} in issueIds (expected I<positive-int>)`,
        'INVALID_ARGUMENT',
      );
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function mapActorRow(row: ActorDbRow, boundIssueIds?: readonly string[]): ActorRecordWithHoldReason {
  const workspace = parseActorWorkspaceBindingJson(row.workspace_json);
  const mergedIssueIds: string[] = [];
  const seenIssues = new Set<string>();
  const primaryNorm = normalizeIssueId(row.issue_id);
  if (primaryNorm) {
    seenIssues.add(primaryNorm);
    mergedIssueIds.push(primaryNorm);
  }
  if (boundIssueIds) {
    for (const id of boundIssueIds) {
      const norm = normalizeIssueId(id);
      if (norm && !seenIssues.has(norm)) {
        seenIssues.add(norm);
        mergedIssueIds.push(norm);
      }
    }
  }
  return {
    id: row.id, kind: row.kind, name: row.name,
    parentId: row.parent_id, projectId: row.project_id, issueId: row.issue_id ?? null,
    ...(mergedIssueIds.length > 0 ? { issueIds: mergedIssueIds } : {}),
    status: row.status,
    holdReason: normalizeActorHoldReason(row.hold_reason),
    model: row.model, workDir: row.work_dir,
    budgetCents: Number(row.budget_cents), spentCents: Number(row.spent_cents),
    description: row.description ?? null, statusLine: row.status_line ?? null,
    ...(workspace !== null ? { workspace } : {}),
    ...(row.context_generation !== undefined && row.context_generation !== null
      ? { contextGeneration: Number(row.context_generation) }
      : {}),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Pre-resolves canonical realpaths for actor workspace/workDir candidates strictly OUTSIDE
 * SQLite `BEGIN IMMEDIATE` so `execActorUpsert` / `execActorPatch` avoid blocking syscalls
 * while holding the writer lock.
 */
export function preResolveActorWorkspacePaths(
  paths: Iterable<string | null | undefined>,
): Map<string, string | null> {
  const resolved = new Map<string, string | null>();
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const abs = path.resolve(trimmed);
    if (resolved.has(abs)) continue;
    try {
      resolved.set(abs, fs.realpathSync(abs));
    } catch {
      resolved.set(abs, null);
    }
  }
  return resolved;
}

function resolveRealpathBestEffort(
  absPath: string,
  preResolved?: ReadonlyMap<string, string | null>,
): string | null {
  if (preResolved?.has(absPath)) {
    return preResolved.get(absPath) ?? null;
  }
  try {
    return fs.realpathSync(absPath);
  } catch {
    return null;
  }
}

function pathsMatchBestEffort(
  a: string,
  b: string,
  preResolved?: ReadonlyMap<string, string | null>,
): boolean {
  const resA = path.resolve(a);
  const resB = path.resolve(b);
  if (resA === resB) return true;
  const realA = resolveRealpathBestEffort(resA, preResolved);
  const realB = resolveRealpathBestEffort(resB, preResolved);
  return realA !== null && realB !== null && realA === realB;
}

function isPathWithinOrEqualBestEffort(
  target: string,
  root: string,
  preResolved?: ReadonlyMap<string, string | null>,
): boolean {
  if (pathsMatchBestEffort(target, root, preResolved)) return true;
  const resTarget = path.resolve(target);
  const resRoot = path.resolve(root);
  if (isPathWithinOrEqual(resTarget, resRoot)) {
    const realTarget = resolveRealpathBestEffort(resTarget, preResolved);
    const realRoot = resolveRealpathBestEffort(resRoot, preResolved);
    if (realTarget === null || realRoot === null) return true;
    return isPathWithinOrEqual(realTarget, realRoot);
  }
  const realTarget = resolveRealpathBestEffort(resTarget, preResolved);
  const realRoot = resolveRealpathBestEffort(resRoot, preResolved);
  if (realTarget === null || realRoot === null) return false;
  return isPathWithinOrEqual(realTarget, realRoot);
}

function assertWorkspaceWorkDirConsistency(
  workspace: ActorWorkspaceBinding,
  explicitWorkDir: string | null | undefined,
  preResolved?: ReadonlyMap<string, string | null>,
): void {
  if (explicitWorkDir === undefined) return;
  if (workspace.kind === 'none') {
    if (explicitWorkDir !== null && explicitWorkDir.trim().length > 0) {
      throw actorCodedError(
        `Explicit workDir ${JSON.stringify(explicitWorkDir)} is incompatible with workspace.kind="none"`,
        'INVALID_ARGUMENT',
      );
    }
    return;
  }
  if (explicitWorkDir === null || explicitWorkDir.trim().length === 0) {
    throw actorCodedError(
      `Explicit workDir cannot be null/empty when workspace.root is ${JSON.stringify(workspace.root)}`,
      'INVALID_ARGUMENT',
    );
  }
  const matches =
    workspace.kind === 'worktree'
      ? isPathWithinOrEqualBestEffort(explicitWorkDir.trim(), workspace.root, preResolved)
      : pathsMatchBestEffort(explicitWorkDir.trim(), workspace.root, preResolved);
  if (!matches) {
    throw actorCodedError(
      `Mismatched explicit workDir ${JSON.stringify(explicitWorkDir)} vs workspace.root ${JSON.stringify(workspace.root)}`,
      'INVALID_ARGUMENT',
    );
  }
}

export function execActorGet(
  ctx: KernelHandlerContext,
  actorId: string,
  caller?: KernelCallerIdentity,
): ActorRecordWithHoldReason | null {
  const { resolvedCaller, allowedActorIds } = resolveVisibleActorIds(ctx.db.raw, caller);
  const targetId = typeof actorId === 'string' ? actorId.trim() : '';
  if (allowedActorIds !== null) {
    if (!targetId || !allowedActorIds.has(targetId)) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: actor "${resolvedCaller!.callerActorId}" cannot query actor.get for "${targetId || 'unknown'}"`,
      );
    }
  }
  const row = selectActorRowById(ctx, targetId);
  if (!row) return null;
  const boundIssueIds = selectActorBoundIssueIds(ctx.db.raw, row.id, row.issue_id ?? null);
  return mapActorRow(row, boundIssueIds);
}

export function execActorList(
  ctx: KernelHandlerContext,
  filter?: ActorListFilter,
  caller?: KernelCallerIdentity,
): { actors: ActorRecordWithHoldReason[] } {
  const { resolvedCaller, allowedActorIds } = resolveVisibleActorIds(ctx.db.raw, caller);
  if (allowedActorIds !== null) {
    if (filter?.parentId !== undefined) {
      const targetParent = typeof filter.parentId === 'string' ? filter.parentId.trim() : '';
      if (!targetParent || !allowedActorIds.has(targetParent)) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: actor "${resolvedCaller!.callerActorId}" cannot query actor.list with parentId "${targetParent || String(filter.parentId)}"`,
        );
      }
    }
    if (filter?.projectId !== undefined) {
      const targetProject = typeof filter.projectId === 'string' ? filter.projectId.trim() : '';
      if (!targetProject || !allowedActorIds.has(targetProject)) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: actor "${resolvedCaller!.callerActorId}" cannot query actor.list with projectId "${targetProject || String(filter.projectId)}"`,
        );
      }
    }
  }
  const hasIssueFilter = filter?.issueId !== undefined;
  const normIssueFilter = hasIssueFilter ? normalizeIssueId(filter.issueId) : undefined;
  if (hasIssueFilter && normIssueFilter === undefined) return { actors: [] };
  const excluded = filter?.activeOnly === true ? TERMINAL_ACTOR_STATUSES : [];
  const where = excluded.length ? `WHERE status NOT IN (${excluded.map(() => '?').join(', ')})` : '';
  const rows = ctx.db.raw
    .prepare(`SELECT ${SELECT_ACTOR_COLUMNS} FROM actors ${where} ORDER BY updated_at DESC, id ASC`)
    .all(...excluded) as unknown as ActorDbRow[];
  // Active-only scans should also avoid loading historical issue bindings.
  const boundByActor = excluded.length ? null : selectAllActorBoundIssueIds(ctx.db.raw);
  const actors: ActorRecord[] = [];
  for (const row of rows) {
    if (allowedActorIds !== null && !allowedActorIds.has(row.id)) continue;
    if (filter?.kind !== undefined && row.kind !== filter.kind) continue;
    if (filter?.parentId !== undefined && row.parent_id !== filter.parentId) continue;
    if (filter?.projectId !== undefined && row.project_id !== filter.projectId) continue;
    const bound = boundByActor ? boundByActor.get(row.id) ?? [] : selectActorBoundIssueIds(ctx.db.raw, row.id);
    if (
      hasIssueFilter &&
      (row.issue_id ?? null) !== normIssueFilter &&
      !bound.includes(normIssueFilter!)
    ) {
      continue;
    }
    if (filter?.status !== undefined && row.status !== filter.status) continue;
    actors.push(mapActorRow(row, bound));
  }
  return { actors };
}

function assertValidActorModelSyntax(rawModel: string | null | undefined, fieldName: string): void {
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
