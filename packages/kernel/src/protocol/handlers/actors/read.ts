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

export type ActorRecordWithHoldReason = ActorRecord & { holdReason?: ActorHoldReason | null };

export interface ActorDbRow {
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

export function selectActorRowById(ctx: KernelHandlerContext, actorId: string): ActorDbRow | undefined {
  return ctx.db.raw
    .prepare(`SELECT ${SELECT_ACTOR_COLUMNS} FROM actors WHERE id = ? LIMIT 1`)
    .get(actorId) as ActorDbRow | undefined;
}

export function requireValidIssueIds(raw: unknown): string[] {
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

export function mapActorRow(row: ActorDbRow, boundIssueIds?: readonly string[]): ActorRecordWithHoldReason {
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

export function resolveRealpathBestEffort(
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

export function pathsMatchBestEffort(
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

export function isPathWithinOrEqualBestEffort(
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

export function assertWorkspaceWorkDirConsistency(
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

