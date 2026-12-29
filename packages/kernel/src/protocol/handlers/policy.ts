// Root-only kernel RPC handlers for Tier 0 hot-reloadable non-secret runtime policy (`policy.json`).
// Enforces `actor.kind === 'root'` + HMAC `verifyRootToken`, closed schema validation,
// secret-guard rejection, CAS `expectedRevision`, and structured audit logging.

import {
  buildPolicyPatchFromPath,
  PolicyError,
  redactSecrets,
  type PolicyDiffResult,
  type PolicyPatch,
  type PolicySnapshot,
} from '../../../../platform/src/index.ts';
import { verifyRootToken } from '../root-policy.ts';
import type { KernelHandlerContext } from './handler-context.ts';

export interface PolicyGetParams {
  actorId?: string;
  rootToken?: string;
}

export interface PolicyMutationParams {
  actorId?: string;
  rootToken?: string;
  patch?: PolicyPatch | Record<string, unknown>;
  path?: string;
  value?: unknown;
  unset?: boolean;
  expectedRevision?: number;
  mode?: 'merge' | 'replace';
}

function makeKernelError(code: string, message: string, data?: unknown): Error {
  const err = new Error(message) as Error & { code?: string; data?: unknown };
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
}

function emitPolicyAudit(
  ctx: KernelHandlerContext,
  entry: {
    op: 'policy.get' | 'policy.set' | 'policy.diff';
    actorId: string;
    actorKind: string;
    allowed: boolean;
    reason: string;
    revision?: number;
    changedPaths?: string[];
  },
): void {
  try {
    ctx.logStream.write(
      `${JSON.stringify({
        event: `kernel.${entry.op}`,
        ts: Date.now(),
        actorId: entry.actorId,
        actorKind: entry.actorKind,
        allowed: entry.allowed,
        reason: redactSecrets(entry.reason),
        ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
        ...(entry.changedPaths !== undefined ? { changedPaths: entry.changedPaths } : {}),
      })}\n`,
    );
  } catch {
    // Never crash kernel on audit log write failure
  }
}

function resolveActorRow(
  ctx: KernelHandlerContext,
  actorId: string,
): { id: string; kind: string | null } | undefined {
  return ctx.db.raw
    .prepare('SELECT id, kind FROM actors WHERE id = ?')
    .get(actorId) as { id: string; kind: string | null } | undefined;
}

/**
 * Enforces strict root-only authorization (`actor.kind === 'root'` + HMAC `verifyRootToken`).
 * Workers, command actors, and forged/missing tokens are always denied fail-closed.
 */
function assertRootPolicyAuth(
  ctx: KernelHandlerContext,
  op: 'policy.get' | 'policy.set' | 'policy.diff',
  rawActorId: string | undefined,
  rootToken: string | undefined,
): { actorId: string; actorKind: 'root' } {
  const claimedActorId = typeof rawActorId === 'string' ? rawActorId.trim() : '';
  const tokenSecret = ctx.rootTokenSecret ?? ctx.runtimeEnv.LEAF_ROOT_TOKEN_SECRET?.trim() ?? null;

  function deny(actorId: string, actorKind: string, reason: string): never {
    emitPolicyAudit(ctx, { op, actorId, actorKind, allowed: false, reason });
    throw makeKernelError(
      'FORBIDDEN',
      `${op} is restricted to root actors with a valid root token (caller=${actorId}, kind=${actorKind}, reason=${reason})`,
      { op, actorId, actorKind, reason },
    );
  }

  // Fail-closed HMAC-SHA256 root token verification.
  const tokenResult = verifyRootToken(rootToken, tokenSecret);
  if (!tokenResult.ok) {
    const claimedRow = claimedActorId ? resolveActorRow(ctx, claimedActorId) : undefined;
    deny(
      claimedActorId || 'unknown',
      claimedRow?.kind?.trim().toLowerCase() || 'unknown',
      tokenResult.reason,
    );
  }

  const tokenActorId = tokenResult.actorId;
  const callerRow = resolveActorRow(ctx, tokenActorId);
  const callerKind = callerRow?.kind?.trim().toLowerCase() || 'unknown';

  if (claimedActorId && claimedActorId !== tokenActorId) {
    deny(tokenActorId, callerKind, 'actor_id_mismatch');
  }

  // Hard invariant: ONLY `actor.kind === 'root'` may invoke policy RPCs (never worker or command).
  if (!callerRow || callerKind !== 'root') {
    const reason = !callerRow
      ? 'actor_not_found'
      : callerKind === 'worker'
        ? 'worker_forbidden'
        : 'root_actor_required';
    deny(tokenActorId, callerKind, reason);
  }

  return { actorId: tokenActorId, actorKind: 'root' };
}

function buildPatchAndUnset(params: PolicyMutationParams): {
  patch: PolicyPatch | Record<string, unknown>;
  unsetPaths?: string[];
} {
  const hasDotPath = typeof params.path === 'string' && params.path.trim().length > 0;
  const hasPatch = params.patch !== undefined;
  if (!hasDotPath && !hasPatch) {
    throw makeKernelError('INVALID_PARAMS', 'Requires either "patch" object or "path" dot-path');
  }
  if (hasDotPath && hasPatch) {
    throw makeKernelError('INVALID_PARAMS', 'Specify either "patch" or "path", not both');
  }

  if (hasDotPath) {
    const dotPath = params.path!.trim();
    if (params.unset) {
      return { patch: {}, unsetPaths: [dotPath] };
    }
    if (params.value === undefined) {
      throw makeKernelError('INVALID_PARAMS', `Missing "value" for policy path "${dotPath}"`);
    }
    return { patch: buildPolicyPatchFromPath(dotPath, params.value) };
  }

  if (!params.patch || typeof params.patch !== 'object' || Array.isArray(params.patch)) {
    throw makeKernelError('INVALID_PARAMS', '"patch" must be a plain JSON object');
  }
  return { patch: params.patch };
}

function mapPolicyError(err: unknown): never {
  if (err instanceof PolicyError) {
    throw makeKernelError(err.code, err.message, err.data);
  }
  throw err;
}

export function execPolicyGet(ctx: KernelHandlerContext, params: PolicyGetParams): PolicySnapshot {
  const auth = assertRootPolicyAuth(ctx, 'policy.get', params.actorId, params.rootToken);
  const snapshot = ctx.policyStore.getSnapshot({ force: true });
  emitPolicyAudit(ctx, {
    op: 'policy.get',
    actorId: auth.actorId,
    actorKind: auth.actorKind,
    allowed: true,
    reason: 'authorized_root',
    revision: snapshot.revision,
  });
  return snapshot;
}

export function execPolicyDiff(
  ctx: KernelHandlerContext,
  params: PolicyMutationParams,
): PolicyDiffResult {
  const auth = assertRootPolicyAuth(ctx, 'policy.diff', params.actorId, params.rootToken);
  try {
    const { patch, unsetPaths } = buildPatchAndUnset(params);
    const result = ctx.policyStore.diff(patch, { mode: params.mode, unsetPaths });
    emitPolicyAudit(ctx, {
      op: 'policy.diff',
      actorId: auth.actorId,
      actorKind: auth.actorKind,
      allowed: true,
      reason: 'authorized_root',
      revision: result.revision,
      changedPaths: result.changes.map((c) => c.path),
    });
    return result;
  } catch (err) {
    mapPolicyError(err);
  }
}

export function execPolicySet(
  ctx: KernelHandlerContext,
  params: PolicyMutationParams,
): PolicySnapshot & { changes: PolicyDiffResult['changes'] } {
  const auth = assertRootPolicyAuth(ctx, 'policy.set', params.actorId, params.rootToken);
  try {
    const { patch, unsetPaths } = buildPatchAndUnset(params);
    const updated = ctx.policyStore.update(patch, {
      expectedRevision: params.expectedRevision,
      actorId: auth.actorId,
      mode: params.mode,
      unsetPaths,
    });
    emitPolicyAudit(ctx, {
      op: 'policy.set',
      actorId: auth.actorId,
      actorKind: auth.actorKind,
      allowed: true,
      reason: 'policy_updated',
      revision: updated.revision,
      changedPaths: updated.changes.map((c) => c.path),
    });
    return updated;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitPolicyAudit(ctx, {
      op: 'policy.set',
      actorId: auth.actorId,
      actorKind: auth.actorKind,
      allowed: false,
      reason: msg,
    });
    mapPolicyError(err);
  }
}
