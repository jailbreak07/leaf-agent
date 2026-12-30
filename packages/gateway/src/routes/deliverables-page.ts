import { resolveClientIp, sendError, sendJson } from '../auth.ts';
import type { WorkFileResolveOptions } from '../deliverables.ts';
import { assertOriginCsrfHeaders, checkAuth, readJsonBody, type RouteRequest } from './context.ts';
import { PAGE_REPLY_MAX_CHARS, handleDeliverablePageReply } from './deliverables-page/page-reply.ts';
import { handlePrivateDraft, standaloneDraftScope } from './deliverables-page/private-draft.ts';
import {
  PAGE_STATE_MAX_BYTES,
  awaitPendingPageStateWrite,
  checkPageStateWriteRateLimit,
  clearDeliverablePageState,
  parsePageStatePart,
  readPersistedPageStateRecord,
  resolveDeliverablePageStateEpoch,
  resolveDeliverablePageStatePath,
  runSerializedPageStateWrite,
  writePersistedPageStateAsync,
  type DeliverablePageStateScope,
} from './deliverables-page/state-store.ts';
import {
  checkOptionalQueryCap,
  resolveDeliverableTarget,
  resolvePageReplyOrigin,
  resolvePageStateIssueId,
  resolveVerifiedDeliverableCap,
  verifyDeliverableCap,
  type VerifyDeliverableCapOptions,
} from './deliverables-page/target-and-cap.ts';

export {
  PAGE_REPLY_MAX_CHARS,
  clearDeliverablePageState,
  handleDeliverablePageReply,
  resolveDeliverablePageStateEpoch,
  resolveDeliverablePageStatePath,
  resolvePageReplyOrigin,
  resolveVerifiedDeliverableCap,
  standaloneDraftScope,
  verifyDeliverableCap,
  type DeliverablePageStateScope,
  type VerifyDeliverableCapOptions,
};

export async function handleDeliverablePageState(
  r: RouteRequest,
  rawPath: string,
  rawVersion: string,
  workFileOpts: WorkFileResolveOptions,
): Promise<boolean> {
  const { ctx, req, res, method, url } = r;
  const draft = url.searchParams.get('part') === 'draft';
  if (!checkAuth(ctx, req, res, draft ? 'owner' : method === 'GET' ? 'read' : 'user')) return true;
  if (draft || method === 'PUT' || method === 'POST') {
    assertOriginCsrfHeaders(req, { trustProxy: ctx.config.trustProxy });
  }
  if (!checkOptionalQueryCap(r, rawPath, rawVersion)) return true;
  const targetRes = resolveDeliverableTarget(ctx, rawPath, rawVersion, workFileOpts);
  if (!targetRes.ok) {
    sendError(res, targetRes.status, targetRes.code, targetRes.error);
    return true;
  }

  if (draft) {
    await handlePrivateDraft(r, targetRes.delivMeta);
    return true;
  }
  const pageStateEpoch = resolveDeliverablePageStateEpoch(ctx.store);
  const scopedIssueId = resolvePageStateIssueId(ctx, url, targetRes.delivMeta);
  const stateScope: DeliverablePageStateScope = { issueId: scopedIssueId, version: targetRes.version };
  if (method === 'GET') {
    const part = parsePageStatePart(url.searchParams.get('part'));
    if (!part) {
      sendError(res, 400, 'BAD_REQUEST', 'part must be "page" or "fields"');
      return true;
    }
    const filePath = resolveDeliverablePageStatePath(ctx.config.settingsPath, targetRes.target, part, pageStateEpoch, stateScope);
    await awaitPendingPageStateWrite(filePath);
    let readRes = await readPersistedPageStateRecord(filePath);
    if (readRes.notFound) {
      const legacyPath = resolveDeliverablePageStatePath(ctx.config.settingsPath, targetRes.target, part, pageStateEpoch);
      if (legacyPath !== filePath) {
        readRes = await readPersistedPageStateRecord(legacyPath);
      }
    }
    const record = readRes.record;
    sendJson(res, 200, {
      ok: true,
      state: record?.state ?? null,
      ...(record?.revision !== undefined ? { revision: record.revision } : {}),
    });
    return true;
  }

  const body = await readJsonBody(req, ctx.config.maxBodyBytes);
  const extraKeys = Object.keys(body).filter((k) => k !== 'state' && k !== 'part' && k !== 'revision');
  if (extraKeys.length > 0) {
    sendError(res, 400, 'BAD_REQUEST', `Page state body only accepts { part?, state, revision? }; unexpected: ${extraKeys.join(', ')}`);
    return true;
  }
  const part = parsePageStatePart(body.part);
  if (!part) {
    sendError(res, 400, 'BAD_REQUEST', 'part must be "page" or "fields"');
    return true;
  }
  if (!body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
    sendError(res, 400, 'BAD_REQUEST', 'state must be a JSON object');
    return true;
  }
  let requestedRevision: number | undefined;
  if (body.revision !== undefined) {
    if (typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision < 1) {
      sendError(res, 400, 'BAD_REQUEST', 'revision must be a positive integer');
      return true;
    }
    requestedRevision = body.revision;
  }
  const { sessionTokenId } = ctx.auth.inspectDetailed(req, ctx.env);
  const rateActorKey = sessionTokenId
    ? `session:${sessionTokenId}`
    : `ip:${resolveClientIp(req, ctx.config.trustProxy)}`;
  if (!checkPageStateWriteRateLimit(ctx.store, rateActorKey)) {
    sendError(res, 429, 'RATE_LIMITED', 'Too many page state updates; please try again shortly');
    return true;
  }
  const stateObj = body.state as Record<string, unknown>;
  const stateBytes = Buffer.byteLength(JSON.stringify(stateObj), 'utf8');
  if (stateBytes > PAGE_STATE_MAX_BYTES) {
    sendError(res, 413, 'PAYLOAD_TOO_LARGE', `Page state exceeds maximum size of ${PAGE_STATE_MAX_BYTES} bytes (got ${stateBytes})`);
    return true;
  }
  const filePath = resolveDeliverablePageStatePath(ctx.config.settingsPath, targetRes.target, part, pageStateEpoch, stateScope);
  const legacyPath = resolveDeliverablePageStatePath(ctx.config.settingsPath, targetRes.target, part, pageStateEpoch);
  const writeOutcome = await runSerializedPageStateWrite(filePath, async () => {
    let existingRes = await readPersistedPageStateRecord(filePath);
    if (existingRes.notFound && legacyPath !== filePath) {
      existingRes = await readPersistedPageStateRecord(legacyPath);
    }
    const existing = existingRes.record;
    const currentRevision = existing?.revision ?? 0;
    if (requestedRevision !== undefined && requestedRevision <= currentRevision) {
      return {
        conflict: true as const,
        currentRevision,
        state: existing?.state ?? null,
      };
    }
    const nextRevision =
      requestedRevision !== undefined
        ? requestedRevision
        : existing?.revision !== undefined
          ? existing.revision + 1
          : undefined;
    await writePersistedPageStateAsync(filePath, stateObj, nextRevision);
    return {
      conflict: false as const,
      revision: nextRevision,
    };
  });
  if (writeOutcome.conflict) {
    sendJson(res, 409, {
      ok: false,
      code: 'CONFLICT',
      error: 'Stale page state revision',
      currentRevision: writeOutcome.currentRevision,
      state: writeOutcome.state,
    });
    return true;
  }
  sendJson(res, 200, {
    ok: true,
    state: stateObj,
    ...(writeOutcome.revision !== undefined ? { revision: writeOutcome.revision } : {}),
  });
  return true;
}
