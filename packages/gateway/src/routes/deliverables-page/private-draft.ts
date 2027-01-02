import crypto from 'node:crypto';
import path from 'node:path';
import { artifactDraftTools } from '../../../../platform/src/index.ts';
import type { DeliverableOriginResult } from '../../../../store/src/index.ts';
import { isLoopbackAddress } from '../../config.ts';
import { isSecureRequest, isTrustedProxyRequest, sendError, sendJson } from '../../auth.ts';
import { isAllowedLoopbackHostHeader, readJsonBody, type RouteRequest } from '../context.ts';
import { getSyncEpoch } from '../sync-vnext-compat.ts';
import { writeUploadPart } from '../upload-io.ts';
import {
  DRAFT_LIMIT,
  awaitPendingDraftWrite,
  readPersistedPageState,
  resolveDeliverablePageStatePath,
  runSerializedDraftWrite,
} from './state-store.ts';
import { resolvePageReplyOrigin } from './target-and-cap.ts';

// A port change creates a new localStorage origin. Only a local browser can
// opt into a private draft backup. Never use the artifact's public page/fields
// slots, which are shared by all readers and all issues referencing the file.
const FORWARDING_HEADER_RE = /^(?:forwarded$|x-forwarded-|x-real-ip$)/i;

function isAllowedProxyHostHeader(hostHeader: string): boolean {
  if (!hostHeader || /[\s/?#@\\]/.test(hostHeader)) return false;
  try {
    const parsed = new URL(`https://${hostHeader}`);
    return Boolean(parsed.host && !parsed.username && !parsed.password && parsed.pathname === '/' && !parsed.search && !parsed.hash);
  } catch {
    return false;
  }
}

function localDraftProfile({ ctx, req, res, url }: RouteRequest, create: boolean) {
  if (!isLoopbackAddress(req.socket.remoteAddress) || url.searchParams.has('cap')) return null;
  const hasForwardingHeader = Object.keys(req.headers).some((k) => FORWARDING_HEADER_RE.test(k));
  const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string'
    ? req.headers['x-forwarded-host'].split(',')[0]?.trim() ?? ''
    : '';
  const directLoopbackHost = !hasForwardingHeader && isAllowedLoopbackHostHeader(req.headers.host);
  const trustedForwardedHost = Boolean(
    hasForwardingHeader &&
    isTrustedProxyRequest(req, ctx.config.trustProxy) &&
    !Object.keys(req.headers).some((k) => /^forwarded$|^x-real-ip$/i.test(k)) &&
    (forwardedHost ? isAllowedProxyHostHeader(forwardedHost) : isAllowedLoopbackHostHeader(req.headers.host)),
  );
  if (!directLoopbackHost && !trustedForwardedHost) return null;
  const { session, sessionTokenId } = ctx.auth.inspectDetailed(req, ctx.env);
  if (trustedForwardedHost) {
    if (!(session.role === 'owner' && sessionTokenId)) return null;
  } else if (session.role !== 'local' && !(session.role === 'owner' && sessionTokenId)) {
    return null;
  }
  let id = req.headers.cookie?.match(/(?:^|;\s*)leaf_draft=([a-f0-9]{48})(?:;|$)/)?.[1];
  if (!id && create) {
    id = crypto.randomBytes(24).toString('hex');
    const secureAttr = isSecureRequest(req, ctx.config.trustProxy) ? '; Secure' : '';
    res.appendHeader('Set-Cookie', `leaf_draft=${id}; Path=/api/deliverables/; HttpOnly; SameSite=Strict; Max-Age=2592000${secureAttr}`);
  }
  return id ? `${sessionTokenId ?? 'local'}\0${id}` : null;
}

export function standaloneDraftScope(r: RouteRequest) {
  const { ctx, req } = r;
  const role = ctx.auth.inspectDetailed(req, ctx.env).session.role;
  if (role !== 'owner' && role !== 'local') return null;
  return { dbEpoch: getSyncEpoch(ctx.store).dbEpoch, backup: !!localDraftProfile(r, true) };
}

export async function handlePrivateDraft(r: RouteRequest, meta: DeliverableOriginResult): Promise<void> {
  const { ctx, req, res, method, url } = r;
  const issueIds = url.searchParams.getAll('issueId'), profile = localDraftProfile(r, false);
  const { dbEpoch } = getSyncEpoch(ctx.store);
  // An unbound file has its own draft and must stay unbound across the request.
  const issueId = issueIds[0] ?? null;
  if (
    !profile ||
    req.headers['x-leaf-draft'] !== dbEpoch ||
    issueIds.length > 1 ||
    !resolvePageReplyOrigin(ctx, meta, issueId)
  ) {
    sendError(res, 403, 'FORBIDDEN', 'Private draft unavailable');
    return;
  }
  const key = issueId ? 'leaf:draft:issue:' + issueId : 'leaf:draft:page:' + meta.target;
  const file = resolveDeliverablePageStatePath(ctx.config.settingsPath, `${profile}\0${dbEpoch}\0${key}`, 'draft');
  const read = () => readPersistedPageState(file, DRAFT_LIMIT + 1024);
  if (method === 'GET') {
    await awaitPendingDraftWrite(file);
    sendJson(res, 200, { ok: true, state: await read() });
    return;
  }
  const { raw, revision } = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, DRAFT_LIMIT));
  if (
    typeof raw !== 'string' ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision <= 0 ||
    artifactDraftTools.containsSecret(raw, artifactDraftTools.decodeDraft(key, raw))
  ) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid draft');
    return;
  }
  // Serialize compare-and-write per draft. An old PUT arriving after a clear
  // must never resurrect the sent text. Keep a revision even when raw is empty.
  await runSerializedDraftWrite(file, async () => {
    const prior = await read();
    if (Number(prior?.revision) >= revision) return;
    await writeUploadPart(path.dirname(file), path.basename(file), JSON.stringify({ state: { raw, revision } }), false, 0o600);
  });
  sendJson(res, 200, { ok: true });
}
