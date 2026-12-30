import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UploadSecurityError, artifactDraftTools, openVerifiedRegularFile } from '../../../platform/src/index.ts';
import { queryLiveDbEpoch, type DeliverableOriginResult } from '../../../store/src/index.ts';
import { isLoopbackAddress } from '../config.ts';
import { isTrustedProxyRequest, resolveClientIp, sendError, sendJson } from '../auth.ts';
import {
  isWithinRoot,
  parseAndVerifyDeliverableCap,
  resolveSafeWorkFilePath,
  type DeliverableCapScope,
  type ParsedDeliverableCap,
  type WorkFileResolveOptions,
} from '../deliverables.ts';
import {
  admitAuth,
  assertOriginCsrfHeaders,
  checkAuth,
  isAllowedLoopbackHostHeader,
  readJsonBody,
  safeDecodeURIComponent,
  type RouteContext,
  type RouteRequest,
} from './context.ts';
import { invalidateResponseCacheDomain } from './response-cache.ts';
import { invalidateSyncReadDomains } from './sync-and-sse.ts';
import { getSyncEpoch } from './sync-vnext-compat.ts';
import { readBoundedRegularFileNoFollow, writeUploadPart } from './upload-io.ts';
import { checkIssueDbEpoch, isSchedulableActorStatus, resolveReturnTarget, sendKernelErrorIfBadRequest } from './issues-verbs.ts';

export const PAGE_REPLY_MAX_CHARS = 20_000;
const PAGE_STATE_MAX_BYTES = 32 * 1024;
const PAGE_STATE_FILE_MAX_BYTES = PAGE_STATE_MAX_BYTES + 1024;
const PAGE_REPLY_RATE_LIMIT_MAX = 10;
const PAGE_REPLY_RATE_LIMIT_WINDOW_MS = 60_000;
const PAGE_REPLY_RATE_LIMIT_MAX_BUCKETS = 1024;
const PAGE_STATE_WRITE_RATE_LIMIT_MAX = 120;
const PAGE_STATE_WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
const PAGE_STATE_WRITE_RATE_LIMIT_MAX_BUCKETS = 1024;
const INBOX_ORIGIN_RE = /^inbox:(\d+)$/;
const ISSUE_ID_RE = /^I\d{1,12}$/;
const REPLY_IMAGE_URL_RE = /^\/api\/images\/(?![.]{1,2}$)[^/\s?#\\]+$/;
const REPLY_FILE_URL_RE = /^\/api\/files\/(?![.]{1,2}$)[^/\s?#\\]+$/;
const REPLY_TO_CONTROL_RE = /[\x00-\x1f\x7f]/;
const MAX_PAGE_REPLY_ATTACHMENTS = 64;
const MAX_PAGE_REPLY_TO_CHARS = 256;

const pageReplyBucketsByStore = new WeakMap<RouteContext['store'], Map<string, number[]>>();
const pageStateWriteBucketsByStore = new WeakMap<RouteContext['store'], Map<string, number[]>>();
const pageStateEpochCache = new WeakMap<RouteContext['store'], { dv: number; epoch: string }>();
const pageStateWrites = new Map<string, Promise<void>>();

type PageStatePart = 'page' | 'fields';

export interface DeliverablePageStateScope {
  readonly issueId?: string | null;
  readonly version?: number | null;
}

interface PersistedPageStateRecord {
  readonly state: Record<string, unknown>;
  readonly revision?: number;
}

function checkPageStateWriteRateLimit(store: RouteContext['store'], actorKey: string): boolean {
  let buckets = pageStateWriteBucketsByStore.get(store);
  if (!buckets) {
    buckets = new Map();
    pageStateWriteBucketsByStore.set(store, buckets);
  }
  const now = Date.now();
  const cutoff = now - PAGE_STATE_WRITE_RATE_LIMIT_WINDOW_MS;
  const recent = (buckets.get(actorKey) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= PAGE_STATE_WRITE_RATE_LIMIT_MAX) {
    buckets.set(actorKey, recent);
    return false;
  }
  recent.push(now);
  if (!buckets.has(actorKey) && buckets.size >= PAGE_STATE_WRITE_RATE_LIMIT_MAX_BUCKETS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey !== undefined) buckets.delete(oldestKey);
  }
  buckets.set(actorKey, recent);
  return true;
}

function checkPageReplyRateLimit(store: RouteContext['store'], actorKey: string, target: string): boolean {
  let buckets = pageReplyBucketsByStore.get(store);
  if (!buckets) {
    buckets = new Map();
    pageReplyBucketsByStore.set(store, buckets);
  }
  const now = Date.now();
  const cutoff = now - PAGE_REPLY_RATE_LIMIT_WINDOW_MS;
  const key = `${actorKey}\0${target}`;
  const recent = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= PAGE_REPLY_RATE_LIMIT_MAX) {
    buckets.set(key, recent);
    return false;
  }
  recent.push(now);
  if (!buckets.has(key) && buckets.size >= PAGE_REPLY_RATE_LIMIT_MAX_BUCKETS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey !== undefined) buckets.delete(oldestKey);
  }
  buckets.set(key, recent);
  return true;
}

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

function parsePageStatePart(raw: unknown): PageStatePart | null {
  if (raw === undefined || raw === null || raw === '') return 'page';
  return raw === 'page' || raw === 'fields' ? raw : null;
}

function resolveDeliverableTarget(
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

function getActiveActor(ctx: RouteContext, actorId: string | null | undefined) {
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

export function resolveDeliverablePageStateEpoch(store: RouteContext['store']): string {
  const dv = store.getDataVersion();
  const cached = pageStateEpochCache.get(store);
  if (cached && cached.dv === dv) return cached.epoch;
  const rawDbEpoch = queryLiveDbEpoch(store.db);
  const dbEpoch = rawDbEpoch && rawDbEpoch.trim() ? rawDbEpoch.trim() : null;
  const resolved = dbEpoch ?? getSyncEpoch(store).epoch;
  pageStateEpochCache.set(store, { dv, epoch: resolved });
  return resolved;
}

export function resolveDeliverablePageStatePath(
  settingsPath: string,
  target: string,
  part: PageStatePart | 'draft',
  dbEpoch?: string | null,
  scope?: DeliverablePageStateScope,
): string {
  const dir = path.join(path.dirname(path.resolve(settingsPath)), 'page-state');
  let hashInput: string;
  if (part === 'draft') {
    hashInput = `${target}\0${part}`;
  } else if (scope && typeof scope.version === 'number' && Number.isSafeInteger(scope.version) && scope.version >= 1) {
    hashInput = `${dbEpoch ?? ''}\0${scope.issueId ?? ''}\0${scope.version}\0${target}\0${part}`;
  } else {
    const scopedTarget = dbEpoch ? `${dbEpoch}\0${target}` : target;
    hashInput = `${scopedTarget}\0${part}`;
  }
  const key = crypto.createHash('sha256').update(hashInput, 'utf8').digest('hex');
  return path.join(dir, `${key}.json`);
}

export function clearDeliverablePageState(settingsPath: string): number {
  const dir = path.join(path.dirname(path.resolve(settingsPath)), 'page-state');
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return 0;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return 0;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!name.endsWith('.json') && !name.endsWith('.tmp') && !name.startsWith('.tmp')) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isFile() && !st.isSymbolicLink()) {
        fs.unlinkSync(full);
        removed += 1;
      }
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const pendingPath of [...draftWrites.keys()]) {
    if (path.dirname(pendingPath) === dir) draftWrites.delete(pendingPath);
  }
  for (const pendingPath of [...pageStateWrites.keys()]) {
    if (path.dirname(pendingPath) === dir) pageStateWrites.delete(pendingPath);
  }
  return removed;
}

function pageStateFilePath(
  settingsPath: string,
  target: string,
  part: PageStatePart | 'draft',
  dbEpoch?: string | null,
  scope?: DeliverablePageStateScope,
): string {
  return resolveDeliverablePageStatePath(settingsPath, target, part, dbEpoch, scope);
}

async function readPersistedPageStateRecord(
  filePath: string,
  limit = PAGE_STATE_FILE_MAX_BYTES,
): Promise<{ readonly record: PersistedPageStateRecord | null; readonly notFound: boolean }> {
  const readRes = await readBoundedRegularFileNoFollow(path.dirname(filePath), path.basename(filePath), limit);
  if (!readRes.ok) {
    return { record: null, notFound: readRes.status === 404 };
  }
  try {
    const raw = JSON.parse(readRes.data.toString('utf8')) as unknown;
    if (
      raw && typeof raw === 'object' && !Array.isArray(raw) && 'state' in raw &&
      (raw as { state: unknown }).state && typeof (raw as { state: unknown }).state === 'object' &&
      !Array.isArray((raw as { state: unknown }).state)
    ) {
      const obj = raw as { state: Record<string, unknown>; revision?: unknown };
      const revision =
        typeof obj.revision === 'number' && Number.isSafeInteger(obj.revision) && obj.revision >= 1
          ? obj.revision
          : undefined;
      return {
        record: {
          state: obj.state,
          ...(revision !== undefined ? { revision } : {}),
        },
        notFound: false,
      };
    }
  } catch { /* Invalid JSON */ }
  return { record: null, notFound: false };
}

async function readPersistedPageState(filePath: string, limit = PAGE_STATE_FILE_MAX_BYTES): Promise<Record<string, unknown> | null> {
  return (await readPersistedPageStateRecord(filePath, limit)).record?.state ?? null;
}

async function writePersistedPageStateAsync(
  filePath: string,
  state: Record<string, unknown>,
  revision?: number,
): Promise<void> {
  const resolved = path.resolve(filePath);
  const payload = `${JSON.stringify({
    state,
    ...(revision !== undefined ? { revision } : {}),
    updatedAt: Date.now(),
  })}\n`;
  await writeUploadPart(path.dirname(resolved), path.basename(resolved), payload, false, 0o600);
}

async function runSerializedPageStateWrite<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath);
  const prev = pageStateWrites.get(key) ?? Promise.resolve();
  let result!: T;
  let caught: unknown;
  let failed = false;
  const next = prev.catch(() => {}).then(async () => {
    try {
      result = await fn();
    } catch (err) {
      caught = err;
      failed = true;
    }
  });
  pageStateWrites.set(key, next);
  try {
    await next;
  } finally {
    if (pageStateWrites.get(key) === next) {
      pageStateWrites.delete(key);
    }
  }
  if (failed) throw caught;
  return result;
}

function resolvePageStateIssueId(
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

function checkOptionalQueryCap(r: RouteRequest, rawPath: string, rawVersion: string): boolean {
  if (!r.url.searchParams.has('cap')) return true;
  const capPath = safeDecodeURIComponent(rawPath);
  const capVersion = Number.parseInt(safeDecodeURIComponent(rawVersion), 10);
  const providedCap = r.url.searchParams.get('cap') ?? '';
  const nowMs = r.ctx.now ? r.ctx.now() : Date.now();
  const callerScope = r.ctx.auth.resolveRequestDeliverableCapScope(r.req, r.ctx.env);
  if (
    !verifyDeliverableCap(r.ctx.config.sessionSecret, capPath, capVersion, providedCap, {
      nowMs,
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
  if (!targetRes.ok) { sendError(res, targetRes.status, targetRes.code, targetRes.error); return true; }

  const body = await readJsonBody(req, ctx.config.maxBodyBytes);
  const extraReplyKeys = Object.keys(body).filter(
    (k) => !['text', 'cut', 'issueId', 'clientMutationId', 'images', 'files', 'replyTo', 'dbEpoch', 'db_epoch'].includes(k),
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
  if (!text) { sendError(res, 400, 'BAD_REQUEST', 'text is required'); return true; }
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
    ? resolveReturnTarget(ctx.store, issue, rootId, 'reply')
    : getActiveActor(ctx, authorId)?.id ?? getActiveActor(ctx, delivMeta.origin?.project)?.id ?? rootId;
  let posted;
  try {
    posted = await ctx.bridge.postInbox({
      targetActorId, senderId: 'user',
      kind: issue ? 'issue_say' : 'deliverable_reply',
      refId: issue?.id ?? message ?? target,
      readUrgency: 'now',
      ...(replyTo ? { replyTo } : {}),
      payload: {
        text, file: decodedPath, deliverablePath: target, version, about: message ?? null,
        source: 'deliverable_page_reply',
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(issue ? { issueId: issue.id, issueNum: issue.num, issueReplyRoute: 'assignee' } : {}),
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
    ok: true, to, input: `inbox:${posted.inboxSeq}`, inboxSeq: posted.inboxSeq, seq: posted.syncSeq,
    ...(clientMutationId ? { clientMutationId } : {}), ...(issue ? { issue: issue.id } : {}),
    routed: { to, why, ...(!issue && authorId ? { author: authorId } : {}), ...(recipient?.name ? { name: recipient.name } : {}) },
  });
  return true;
}

// A port change creates a new localStorage origin. Only a local browser can
// opt into a private draft backup. Never use the artifact's public page/fields
// slots, which are shared by all readers and all issues referencing the file.
const DRAFT_LIMIT = 256 * 1024;
const draftWrites = new Map<string, Promise<void>>();

const FORWARDING_HEADER_RE = /^(?:forwarded$|x-forwarded-|x-real-ip$)/i;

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
    res.appendHeader('Set-Cookie', `leaf_draft=${id}; Path=/api/deliverables/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
  }
  return id ? `${sessionTokenId ?? 'local'}\0${id}` : null;
}

function isAllowedProxyHostHeader(hostHeader: string): boolean {
  if (!hostHeader || /[\s/?#@\\]/.test(hostHeader)) return false;
  try {
    const parsed = new URL(`https://${hostHeader}`);
    return Boolean(parsed.host && !parsed.username && !parsed.password && parsed.pathname === '/' && !parsed.search && !parsed.hash);
  } catch {
    return false;
  }
}

export function standaloneDraftScope(r: RouteRequest) {
  const { ctx, req } = r;
  const role = ctx.auth.inspectDetailed(req, ctx.env).session.role;
  if (role !== 'owner' && role !== 'local') return null;
  return { dbEpoch: getSyncEpoch(ctx.store).dbEpoch, backup: !!localDraftProfile(r, true) };
}

async function handlePrivateDraft(r: RouteRequest, meta: DeliverableOriginResult) {
  const { ctx, req, res, method, url } = r;
  const issueIds = url.searchParams.getAll('issueId'), profile = localDraftProfile(r, false);
  const { dbEpoch } = getSyncEpoch(ctx.store);
  // An unbound file has its own draft and must stay unbound across the request.
  const issueId = issueIds[0] ?? null;
  if (!profile || req.headers['x-leaf-draft'] !== dbEpoch || issueIds.length > 1 ||
      !resolvePageReplyOrigin(ctx, meta, issueId)) {
    sendError(res, 403, 'FORBIDDEN', 'Private draft unavailable');
    return;
  }
  const key = issueId ? 'leaf:draft:issue:' + issueId : 'leaf:draft:page:' + meta.target;
  const file = pageStateFilePath(ctx.config.settingsPath, `${profile}\0${dbEpoch}\0${key}`, 'draft');
  const read = () => readPersistedPageState(file, DRAFT_LIMIT + 1024);
  if (method === 'GET') {
    await draftWrites.get(file);
    sendJson(res, 200, { ok: true, state: await read() });
    return;
  }
  const { raw, revision } = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, DRAFT_LIMIT));
  if (typeof raw !== 'string' || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0 ||
      artifactDraftTools.containsSecret(raw, artifactDraftTools.decodeDraft(key, raw))) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid draft');
    return;
  }
  // Serialize compare-and-write per draft. An old PUT arriving after a clear
  // must never resurrect the sent text. Keep a revision even when raw is empty.
  const write = (draftWrites.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const prior = await read();
    if (Number(prior?.revision) >= revision) return;
    await writeUploadPart(path.dirname(file), path.basename(file), JSON.stringify({ state: { raw, revision } }), false, 0o600);
  });
  draftWrites.set(file, write);
  try { await write; } finally { if (draftWrites.get(file) === write) draftWrites.delete(file); }
  sendJson(res, 200, { ok: true });
}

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
  if (!targetRes.ok) { sendError(res, targetRes.status, targetRes.code, targetRes.error); return true; }

  if (draft) {
    await handlePrivateDraft(r, targetRes.delivMeta);
    return true;
  }
  const pageStateEpoch = resolveDeliverablePageStateEpoch(ctx.store);
  const scopedIssueId = resolvePageStateIssueId(ctx, url, targetRes.delivMeta);
  const stateScope: DeliverablePageStateScope = { issueId: scopedIssueId, version: targetRes.version };
  if (method === 'GET') {
    const part = parsePageStatePart(url.searchParams.get('part'));
    if (!part) { sendError(res, 400, 'BAD_REQUEST', 'part must be "page" or "fields"'); return true; }
    const filePath = pageStateFilePath(ctx.config.settingsPath, targetRes.target, part, pageStateEpoch, stateScope);
    await pageStateWrites.get(path.resolve(filePath));
    let readRes = await readPersistedPageStateRecord(filePath);
    if (readRes.notFound) {
      const legacyPath = pageStateFilePath(ctx.config.settingsPath, targetRes.target, part, pageStateEpoch);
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
  if (!part) { sendError(res, 400, 'BAD_REQUEST', 'part must be "page" or "fields"'); return true; }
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
  const filePath = pageStateFilePath(ctx.config.settingsPath, targetRes.target, part, pageStateEpoch, stateScope);
  const legacyPath = pageStateFilePath(ctx.config.settingsPath, targetRes.target, part, pageStateEpoch);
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
