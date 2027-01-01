import { resolveClientIp, sendError, sendJson } from '../../auth.ts';
import type { WorkFileResolveOptions } from '../../deliverables.ts';
import { admitAuth, assertOriginCsrfHeaders, readJsonBody, type RouteRequest } from '../context.ts';
import { checkIssueDbEpoch, resolveReturnTarget, sendKernelErrorIfBadRequest } from '../issues-verbs.ts';
import { invalidateResponseCacheDomain } from '../response-cache.ts';
import { invalidateSyncReadDomains } from '../sync-and-sse.ts';
import { checkPageReplyRateLimit } from './state-store.ts';
import {
  ISSUE_ID_RE,
  checkOptionalQueryCap,
  getActiveActor,
  resolveDeliverableTarget,
  resolvePageReplyOrigin,
} from './target-and-cap.ts';

export const PAGE_REPLY_MAX_CHARS = 20_000;
const REPLY_IMAGE_URL_RE = /^\/api\/images\/(?![.]{1,2}$)[^/\s?#\\]+$/;
const REPLY_FILE_URL_RE = /^\/api\/files\/(?![.]{1,2}$)[^/\s?#\\]+$/;
const REPLY_TO_CONTROL_RE = /[\x00-\x1f\x7f]/;
const MAX_PAGE_REPLY_ATTACHMENTS = 64;
const MAX_PAGE_REPLY_TO_CHARS = 256;

export async function handleDeliverablePageReply(
  r: RouteRequest,
  rawPath: string,
  rawVersion: string,
  workFileOpts: WorkFileResolveOptions,
): Promise<boolean> {
  const { ctx, req, res } = r;
  const session = admitAuth(ctx, req, res, 'owner');
  if (!session) return true;
  assertOriginCsrfHeaders(req, { trustProxy: ctx.config.trustProxy });
  if (!checkOptionalQueryCap(r, rawPath, rawVersion)) return true;
  const targetRes = resolveDeliverableTarget(ctx, rawPath, rawVersion, workFileOpts);
  if (!targetRes.ok) {
    sendError(res, targetRes.status, targetRes.code, targetRes.error);
    return true;
  }

  const body = await readJsonBody(req, ctx.config.maxBodyBytes);
  const extraReplyKeys = Object.keys(body).filter(
    (k) => ![
      'text', 'cut', 'issueId', 'clientMutationId', 'images', 'files', 'replyTo',
      'dbEpoch', 'db_epoch', 'route', 'seenRequestSeqs',
    ].includes(k),
  );
  if (extraReplyKeys.length > 0) {
    sendError(res, 400, 'BAD_REQUEST', `Unexpected page reply fields: ${extraReplyKeys.join(', ')}`);
    return true;
  }
  const hasClientDbEpoch =
    req.headers['x-leaf-db-epoch'] !== undefined ||
    Object.hasOwn(body, 'dbEpoch') ||
    Object.hasOwn(body, 'db_epoch');
  if (hasClientDbEpoch && !checkIssueDbEpoch(r, body)) return true;
  const { issueId, clientMutationId: rawId } = body;
  if (issueId != null && (typeof issueId !== 'string' || !ISSUE_ID_RE.test(issueId))) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid issueId');
    return true;
  }
  if (rawId !== undefined && (typeof rawId !== 'string' || !rawId.trim() || rawId.length > 512)) {
    sendError(res, 400, 'BAD_REQUEST', 'clientMutationId must be a non-empty string (<= 512 chars)');
    return true;
  }
  const clientMutationId = rawId?.trim();
  if (body.cut !== undefined && typeof body.cut !== 'boolean') {
    sendError(res, 400, 'BAD_REQUEST', 'cut must be a boolean');
    return true;
  }
  if (body.route !== undefined && body.route !== 'root') {
    sendError(res, 400, 'BAD_REQUEST', "route must be 'root'");
    return true;
  }
  if (
    body.seenRequestSeqs !== undefined &&
    (!Array.isArray(body.seenRequestSeqs) ||
      !body.seenRequestSeqs.every((seq): seq is number => Number.isSafeInteger(seq) && seq > 0))
  ) {
    sendError(res, 400, 'BAD_REQUEST', 'seenRequestSeqs must be an array of positive safe integers');
    return true;
  }
  let images: string[] = [];
  if (body.images !== undefined) {
    if (
      !Array.isArray(body.images) ||
      body.images.length > MAX_PAGE_REPLY_ATTACHMENTS ||
      !body.images.every((u): u is string => typeof u === 'string' && REPLY_IMAGE_URL_RE.test(u))
    ) {
      sendError(res, 400, 'BAD_REQUEST', 'Invalid images');
      return true;
    }
    images = body.images;
  }
  let files: string[] = [];
  if (body.files !== undefined) {
    if (
      !Array.isArray(body.files) ||
      body.files.length > MAX_PAGE_REPLY_ATTACHMENTS ||
      !body.files.every((u): u is string => typeof u === 'string' && REPLY_FILE_URL_RE.test(u))
    ) {
      sendError(res, 400, 'BAD_REQUEST', 'Invalid files');
      return true;
    }
    files = body.files;
  }
  let replyTo: string | null = null;
  if (body.replyTo !== undefined && body.replyTo !== null) {
    if (
      typeof body.replyTo !== 'string' ||
      !body.replyTo.trim() ||
      body.replyTo.trim().length > MAX_PAGE_REPLY_TO_CHARS ||
      REPLY_TO_CONTROL_RE.test(body.replyTo)
    ) {
      sendError(res, 400, 'BAD_REQUEST', 'Invalid replyTo');
      return true;
    }
    replyTo = body.replyTo.trim();
  }
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) {
    sendError(res, 400, 'BAD_REQUEST', 'text is required');
    return true;
  }
  if (text.length > PAGE_REPLY_MAX_CHARS) {
    sendError(
      res,
      400,
      'BAD_REQUEST',
      `Reply text exceeds maximum length of ${PAGE_REPLY_MAX_CHARS} characters`,
      { maxChars: PAGE_REPLY_MAX_CHARS, length: text.length },
    );
    return true;
  }

  const { decodedPath, version, target, delivMeta } = targetRes;
  const actorKey = `${session.role}:${resolveClientIp(req, ctx.config.trustProxy)}`;
  if (!checkPageReplyRateLimit(ctx.store, actorKey, target)) {
    sendError(res, 429, 'RATE_LIMITED', 'Too many page replies; please wait before replying again');
    return true;
  }
  const origin = resolvePageReplyOrigin(ctx, delivMeta, issueId);
  if (!origin) {
    sendError(res, 409, 'CONFLICT', '无法确认来源工单，请从目标工单重新打开交付物');
    return true;
  }

  const { issue, message } = origin;
  const rootId = ctx.store.getRootActorId();
  const authorId = delivMeta.origin?.agent ?? delivMeta.from;
  const targetActorId = issue
    ? body.route === 'root' ? rootId : issue.lead_actor_id ?? resolveReturnTarget(ctx.store, issue, rootId, 'reply')
    : getActiveActor(ctx, authorId)?.id ?? getActiveActor(ctx, delivMeta.origin?.project)?.id ?? rootId;
  let posted;
  try {
    posted = await ctx.bridge.postInbox({
      targetActorId,
      senderId: 'user',
      kind: issue ? 'issue_say' : 'deliverable_reply',
      refId: issue?.id ?? message ?? target,
      ...(issue && Array.isArray(body.seenRequestSeqs) ? { seenRequestSeqs: body.seenRequestSeqs } : {}),
      readUrgency: 'now',
      ...(replyTo ? { replyTo } : {}),
      payload: {
        text,
        file: decodedPath,
        deliverablePath: target,
        version,
        about: message ?? null,
        source: 'deliverable_page_reply',
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(issue ? { issueId: issue.id, issueNum: issue.num, issueReplyRoute: body.route === 'root' ? 'explicit' : 'assignee' } : {}),
        ...(clientMutationId ? { clientMutationId } : {}),
        ...(typeof body.cut === 'boolean' ? { cut: body.cut } : {}),
      },
    });
  } catch (err) {
    if (sendKernelErrorIfBadRequest(res, err)) return true;
    throw err;
  }
  // On replay the Kernel returns the original recipient, even after reassignment.
  const to = posted.targetActorId ?? targetActorId;
  const recipient = ctx.store.getAgent(to);
  const why = issue ? 'issue' : to === authorId ? 'author' : to === delivMeta.origin?.project ? 'project' : 'root';
  if (issue || (message && ctx.store.getIssueById(message))) invalidateResponseCacheDomain(ctx.store, 'issues');
  invalidateSyncReadDomains(ctx.store);
  sendJson(res, 200, {
    ok: true,
    to,
    input: `inbox:${posted.inboxSeq}`,
    inboxSeq: posted.inboxSeq,
    seq: posted.syncSeq,
    ...(clientMutationId ? { clientMutationId } : {}),
    ...(issue ? { issue: issue.id } : {}),
    routed: {
      to,
      why,
      ...(!issue && authorId ? { author: authorId } : {}),
      ...(recipient?.name ? { name: recipient.name } : {}),
    },
  });
  return true;
}
