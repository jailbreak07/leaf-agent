import fs from 'node:fs';
import path from 'node:path';
import { UploadSecurityError, openVerifiedRegularFile } from '../../../../platform/src/index.ts';
import type { DeliverableOriginResult } from '../../../../store/src/index.ts';
import { sendError } from '../../auth.ts';
import {
  isWithinRoot,
  parseAndVerifyDeliverableCap,
  resolveSafeWorkFilePath,
  type DeliverableCapScope,
  type ParsedDeliverableCap,
  type WorkFileResolveOptions,
} from '../../deliverables.ts';
import { safeDecodeURIComponent, type RouteContext, type RouteRequest } from '../context.ts';
import { isSchedulableActorStatus } from '../issues-verbs.ts';

const INBOX_ORIGIN_RE = /^inbox:(\d+)$/;
export const ISSUE_ID_RE = /^I\d{1,12}$/;

export interface VerifyDeliverableCapOptions {
  nowMs?: number;
  shard?: string | null;
  requireAuth?: boolean;
  isScopeActive?: (scope: DeliverableCapScope, nowMs: number) => boolean;
  callerScope?: DeliverableCapScope | null;
}

function capScopesMatch(a: DeliverableCapScope, b: DeliverableCapScope): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'local' && b.kind === 'local') return true;
  return a.kind !== 'local' && b.kind !== 'local' && a.id === b.id;
}

export function resolveVerifiedDeliverableCap(
  sessionSecret: string,
  decodedPath: string,
  version: number,
  providedCap: string,
  opts?: VerifyDeliverableCapOptions,
): ParsedDeliverableCap | null {
  const nowMs = opts?.nowMs ?? Date.now();
  const parsed = parseAndVerifyDeliverableCap(sessionSecret, decodedPath, version, providedCap, nowMs, opts?.shard);
  if (!parsed) return null;
  if (opts?.requireAuth && parsed.scope.kind === 'local') return null;
  if (opts?.isScopeActive && !opts.isScopeActive(parsed.scope, nowMs)) return null;
  if (opts?.callerScope && !capScopesMatch(parsed.scope, opts.callerScope)) return null;
  return parsed;
}

export function verifyDeliverableCap(...args: Parameters<typeof resolveVerifiedDeliverableCap>): boolean {
  return resolveVerifiedDeliverableCap(...args) !== null;
}

export function checkOptionalQueryCap(r: RouteRequest, rawPath: string, rawVersion: string): boolean {
  if (!r.url.searchParams.has('cap')) return true;
  const capPath = safeDecodeURIComponent(rawPath);
  const capVersion = Number.parseInt(safeDecodeURIComponent(rawVersion), 10);
  const providedCap = r.url.searchParams.get('cap') ?? '';
  const nowMs = r.ctx.now ? r.ctx.now() : Date.now();
  const callerScope = r.ctx.auth.resolveRequestDeliverableCapScope(r.req, r.ctx.env);
  if (
    !verifyDeliverableCap(r.ctx.config.sessionSecret, capPath, capVersion, providedCap, {
      nowMs,
      shard: r.ctx.config.deliverableShard,
      requireAuth: r.ctx.config.requireAuth,
      isScopeActive: (scope, atMs) => r.ctx.auth.isDeliverableCapScopeActive(scope, atMs),
      callerScope,
    })
  ) {
    sendError(r.res, 403, 'FORBIDDEN', '不支持的交付物权限声明');
    return false;
  }
  return true;
}

export function resolveDeliverableTarget(
  ctx: RouteContext,
  rawPath: string,
  rawVersion: string,
  workFileOpts: WorkFileResolveOptions,
):
  | {
      ok: true;
      decodedPath: string;
      version: number;
      target: string;
      delivMeta: DeliverableOriginResult;
    }
  | { ok: false; status: number; code: string; error: string } {
  const decodedPath = safeDecodeURIComponent(rawPath);
  const decodedVersion = safeDecodeURIComponent(rawVersion);
  const version = /^\d+$/.test(decodedVersion) ? Number.parseInt(decodedVersion, 10) : NaN;
  if (!Number.isSafeInteger(version) || version < 1) {
    return { ok: false, status: 404, code: 'NOT_FOUND', error: `Deliverable version not found: ${decodedVersion}` };
  }
  const resolved = resolveSafeWorkFilePath(decodedPath, workFileOpts);
  if (!resolved.ok) return resolved;

  const targetPath = resolved.candidatePath ?? resolved.realPath;
  const allowRoots = new Set<string>([resolved.root, ...workFileOpts.roots]);
  if (workFileOpts.aliases) {
    for (const target of Object.values(workFileOpts.aliases)) {
      try {
        if (isWithinRoot(fs.realpathSync(target), resolved.root)) allowRoots.add(path.resolve(target));
      } catch { /* ignore */ }
    }
  }
  try {
    const opened = openVerifiedRegularFile(targetPath, {
      allowRoots: [...allowRoots],
      maxBytes: Number.MAX_SAFE_INTEGER,
      homeDir: workFileOpts.home,
    });
    try {
      // Verified non-symlink leaf/ancestors, regular file, nlink === 1, and Linux /proc/self/fd target.
    } finally {
      try { fs.closeSync(opened.fd); } catch { /* ignore */ }
    }
  } catch (err) {
    if (err instanceof UploadSecurityError) {
      if (err.code === 'NOT_FOUND') {
        return { ok: false, status: 404, code: 'NOT_FOUND', error: `Deliverable not found: ${decodedPath}` };
      }
      if (err.code === 'NOT_REGULAR_FILE') {
        return { ok: false, status: 400, code: 'BAD_REQUEST', error: `${decodedPath} is not a regular file` };
      }
      return { ok: false, status: 403, code: 'forbidden', error: err.message };
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, status: 403, code: 'forbidden', error: 'Permission denied' };
    }
    return { ok: false, status: 404, code: 'NOT_FOUND', error: `Deliverable not found: ${decodedPath}` };
  }

  const delivMeta = ctx.store.getDeliverableOrigin(decodedPath, {
    aliases: ctx.config.workPathAliases,
    workFileRoots: workFileOpts.roots,
  });
  if (version > Math.max(1, delivMeta.versions ?? 1)) {
    return { ok: false, status: 404, code: 'NOT_FOUND', error: `Deliverable version ${version} not found for ${decodedPath}` };
  }
  return { ok: true, decodedPath, version, target: delivMeta.target, delivMeta };
}

export function getActiveActor(ctx: RouteContext, actorId: string | null | undefined) {
  if (!actorId || actorId === 'user') return null;
  const actor = ctx.store.getAgent(actorId);
  return actor && isSchedulableActorStatus(actor.status) ? actor : null;
}

function resolveOriginIssue(ctx: RouteContext, originMessage: string | undefined) {
  if (!originMessage) return null;
  if (originMessage.startsWith('body:')) {
    const issueId = originMessage.slice('body:'.length).trim();
    return issueId ? ctx.store.getIssueById(issueId) : null;
  }
  const inboxMatch = INBOX_ORIGIN_RE.exec(originMessage);
  if (inboxMatch) {
    const seq = Number.parseInt(inboxMatch[1]!, 10);
    if (Number.isSafeInteger(seq) && seq > 0) {
      const inboxRow = ctx.store.getInboxRowBySeq(seq);
      const refId = typeof inboxRow?.ref_id === 'string' ? inboxRow.ref_id.trim() : '';
      if (refId && !/^\d+$/.test(refId)) {
        return ctx.store.getIssueById(refId);
      }
    }
  }
  return null;
}

// An omitted issue is a legacy link. Resolve it only if unambiguous, then let
// the host pin that decision (including an explicit null for non-issue files).
export function resolvePageReplyOrigin(ctx: RouteContext, meta: DeliverableOriginResult, requested?: string | null) {
  const refs = meta.issueMessages;
  if (!refs) {
    // Older inbox-only records can still identify their issue via ref_id.
    const issue = resolveOriginIssue(ctx, meta.message);
    if (requested !== undefined && requested !== (issue?.id ?? null)) return null;
    return { message: meta.message, issue };
  }
  if (requested === null || (requested === undefined && refs.size !== 1)) return null;
  const id = requested ?? refs.keys().next().value;
  if (!id || !ISSUE_ID_RE.test(id)) return null;
  const message = refs.get(id);
  if (!message) return null;
  const issue = ctx.store.getIssueById(id);
  return issue?.id === id ? { message, issue } : null;
}

export function resolvePageStateIssueId(
  ctx: RouteContext,
  url: URL,
  delivMeta: DeliverableOriginResult,
): string | null {
  const requested = url.searchParams.get('issueId')?.trim();
  if (requested && ISSUE_ID_RE.test(requested)) {
    return requested;
  }
  return resolvePageReplyOrigin(ctx, delivMeta)?.issue?.id ?? null;
}
