import { createHash } from 'node:crypto';
import {
  MAX_BATCH_ISSUE_SUMMARY_IDS,
  hasArtifactMarker,
  isClosedIssueStatus,
  normalizeDeferUntil,
  normalizeInboxSeq,
  normalizeIssueStatus,
  parseParticipants,
} from '../../../store/src/index.ts';
import { runTimedCachedSend } from '../../../platform/src/index.ts';
import { sendError, sendJson } from '../auth.ts';
import type { GatewayRoStore } from '../ro-store.ts';
import { getSyncEpoch } from './sync-vnext-compat.ts';
import {
  admitAuth,
  checkAuth,
  parseOptionalInt,
  readJsonBody,
  safeDecodeURIComponent,
  type RouteRequest,
} from './context.ts';
import { handleIssueDiff } from './issue-diff.ts';
import {
  admitTaskCwd,
  extractIssueFiler,
  handleIssueReadState,
  handleIssueVerb,
  hasOpenOwnerRequests,
  isOwnerProtectedIssue,
  isOwnerRole,
  issueMetaPatch,
  issueIdempotencyKey,
  isUserOrOwnerAssignee,
  parsePriority,
  resolveHttpCloseActor,
  sendKernelErrorIfBadRequest,
  stripLegacySources,
  checkIssueDbEpoch,
  validateIssuePayload,
  type IssueVerb,
} from './issues-verbs.ts';
import {
  advanceResponseCacheDomainDataVersion,
  invalidateResponseCacheDomain,
  sendCachedJson,
} from './response-cache.ts';
import { invalidateSyncReadDomains } from './sync-and-sse.ts';

const BATCH_ISSUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ISSUE_CREATE_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const ISSUE_CREATE_IDEMPOTENCY_MAX = 512;
interface IssueCreateCacheEntry {
  expiresAt: number;
  fingerprint: string;
  result?: Promise<{ id: string; seq: number }>;
  created?: { id: string; seq: number };
  nextDep: number;
}
const issueCreateIdempotencyByStore = new WeakMap<GatewayRoStore, Map<string, IssueCreateCacheEntry>>();

const META_CREATOR_KEYS = ['created_by', 'createdBy', 'filer', 'filedBy', 'filed_by'] as const;
function hasUserOrOwnerMetaCreator(meta: Record<string, unknown> | null | undefined): boolean {
  if (!meta) return false;
  return META_CREATOR_KEYS.some((k) => isUserOrOwnerAssignee(meta[k]));
}

function hasExplicitOwnerSignalField(body: Record<string, unknown>): boolean {
  return Object.hasOwn(body, 'ownerSignal') || Object.hasOwn(body, 'owner_signal');
}

export async function handleIssues(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;

  if (pathname === '/api/issues') {
    if (method === 'GET') {
      if (!checkAuth(ctx, req, res, 'read')) return true;
      const statusParam = url.searchParams.get('status') ?? undefined;
      const hasIdsParam = url.searchParams.has('ids');
      let batchIds: string[] | undefined;
      if (hasIdsParam) {
        const rawTokens = url.searchParams.getAll('ids').flatMap((part) => part.split(','));
        const deduped: string[] = [];
        const seen = new Set<string>();
        let nonEmptyCount = 0;
        for (const raw of rawTokens) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          nonEmptyCount += 1;
          if (nonEmptyCount > MAX_BATCH_ISSUE_SUMMARY_IDS) {
            sendError(res, 400, 'BAD_REQUEST', `ids filter supports at most ${MAX_BATCH_ISSUE_SUMMARY_IDS} issue ids`);
            return true;
          }
          if (!BATCH_ISSUE_ID_RE.test(trimmed)) {
            sendError(res, 400, 'BAD_REQUEST', `Invalid issue id in ids filter: ${trimmed}`);
            return true;
          }
          if (!seen.has(trimmed)) {
            seen.add(trimmed);
            deduped.push(trimmed);
          }
        }
        if (deduped.length === 0) {
          sendError(res, 400, 'BAD_REQUEST', 'ids filter must contain at least one valid issue id');
          return true;
        }
        batchIds = deduped;
      }
      const explicitState = url.searchParams.get('state');
      const stateRaw = explicitState ?? (batchIds ? 'all' : 'open');
      const sortRaw = url.searchParams.get('sort');
      const sort = sortRaw === 'updated' || sortRaw === 'priority' ? sortRaw : undefined;
      const includeBodyRaw = url.searchParams.get('includeBody')?.trim().toLowerCase();
      const includeBody = includeBodyRaw === '1' || includeBodyRaw === 'true';
      const normalizedState = (
        stateRaw === 'closed' || stateRaw === 'handled' || stateRaw === 'all' || stateRaw === 'active' || normalizeIssueStatus(stateRaw)
          ? stateRaw
          : 'open'
      ) as 'open' | 'active' | 'closed' | 'handled' | 'all' | 'todo' | 'doing' | 'done' | 'cancelled';
      const filter: Parameters<typeof ctx.store.listIssues>[0] = {
        state: normalizedState,
        status: statusParam, sort,
        q: url.searchParams.get('q') ?? undefined,
        assignee: url.searchParams.get('assignee') ?? undefined,
        parent: url.searchParams.get('parent') ?? undefined,
        cursor: parseOptionalInt(url.searchParams.get('cursor') ?? url.searchParams.get('after')),
        limit: parseOptionalInt(url.searchParams.get('limit')),
        ...(includeBody ? { includeBody: true } : {}),
      };
      const cacheKey = batchIds
        ? `issues|batch|${JSON.stringify([
            batchIds, filter.state, filter.status ?? null, filter.sort ?? null, filter.q ?? null,
            filter.assignee ?? null, filter.parent ?? null, includeBody ? 1 : 0,
          ])}`
        : `issues|${JSON.stringify([
            filter.state, filter.status ?? null, filter.sort ?? null, filter.q ?? null,
            filter.assignee ?? null, filter.parent ?? null, filter.cursor ?? null, filter.limit ?? null,
            includeBody ? 1 : 0,
          ])}`;
      // `status` is the effective list filter when supplied. Only the
      // effective handled query uses the Owner-rail fast path, and its response also
      // exposes global `at`/open/closed counts, so include data_version in the
      // token those summary fields share with internal issue mutations.
      const effectiveFilter = (filter.status ?? filter.state ?? (batchIds ? 'all' : 'open')).trim().toLowerCase();
      const handledFreshness = effectiveFilter === 'handled';
      const handledFreshnessToken = handledFreshness
        ? `${ctx.store.getOwnerRailFreshnessToken()}|db:${ctx.store.getDataVersion()}`
        : undefined;
      const computeList = batchIds
        ? () =>
            ctx.store.listIssuesByIds({
              ids: batchIds,
              state: filter.state,
              status: filter.status,
              sort: filter.sort,
              q: filter.q,
              assignee: filter.assignee,
              parent: filter.parent,
              ...(includeBody ? { includeBody: true } : {}),
            })
        : () => ctx.store.listIssues(filter);
      await runTimedCachedSend(r.timings, res, computeList, (compute) =>
        sendCachedJson(ctx.store, res, cacheKey, compute, {
          req,
          domain: 'issues',
          ...(handledFreshnessToken ? {
            ignoreDataVersion: true,
            freshnessToken: handledFreshnessToken,
          } : {}),
          getExpiresAt: () => ctx.store.getNextScheduledOwnerInboxDeliverAt(ctx.now?.() ?? Date.now()),
          ...(ctx.now ? { now: ctx.now } : {}),
        }),
      );
      return true;
    }

    if (method === 'POST') {
      const session = admitAuth(ctx, req, res, 'user');
      if (!session) return true;
      const body = await readJsonBody(req, ctx.config.maxBodyBytes);
      if (!checkIssueDbEpoch(r, body)) return true;
      if (!admitTaskCwd(r, session, body.taskCwd)) return true;
      const validationError = validateIssuePayload(body, 'create');
      if (validationError) { sendError(res, 400, 'BAD_REQUEST', validationError); return true; }
      const title = (body.title as string).trim();
      const explicitNum = typeof body.num === 'number' && Number.isInteger(body.num) && body.num > 0 ? body.num : undefined;
      const explicitId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined;
      const meta = stripLegacySources(
        body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta)
          ? (body.meta as Record<string, unknown>) : undefined,
      );
      if (typeof body.stage === 'string') meta.stage = body.stage;

      const createdByRaw =
        (typeof body.created_by === 'string' && body.created_by.trim()) ||
        (typeof body.createdBy === 'string' && body.createdBy.trim()) ||
        extractIssueFiler(meta) ||
        (isOwnerRole(session) ? 'user' : undefined);
      const hasAssignee = body.assignee_id !== undefined || body.assignee !== undefined;
      const assigneeId = hasAssignee
        ? (typeof body.assignee_id === 'string' ? body.assignee_id : typeof body.assignee === 'string' ? body.assignee : null)
        : undefined;
      const hasOwnerSignal = hasExplicitOwnerSignalField(body);
      if (
        !isOwnerRole(session) &&
        (isUserOrOwnerAssignee(assigneeId) ||
          isUserOrOwnerAssignee(createdByRaw) ||
          hasUserOrOwnerMetaCreator(meta) ||
          hasOwnerSignal)
      ) {
        sendError(res, 403, 'FORBIDDEN', 'Owner session required to create owner-level issues');
        return true;
      }
      if (hasOwnerSignal) {
        sendError(
          res,
          400,
          'BAD_REQUEST',
          'ownerSignal is not allowed on issue creation; use POST /api/issues/:id/say (or ctx issue say --to user [--needs-reply]) to notify or ask Owner',
        );
        return true;
      }
      const deferRaw = body.defer_until !== undefined ? body.defer_until : body.deferUntil;
      const statusNorm = normalizeIssueStatus((body.status ?? body.state) as string | undefined) ?? undefined;

      const input = {
        ...(explicitId !== undefined ? { id: explicitId } : {}),
        ...(explicitNum !== undefined ? { num: explicitNum } : {}),
        title, body: typeof body.body === 'string' ? body.body : '',
        ...(statusNorm !== undefined ? { status: statusNorm } : {}),
        priority: body.priority !== undefined ? (parsePriority(body.priority) ?? 2) : 2,
        ...(assigneeId !== undefined ? { assigneeId } : {}),
        parentId: typeof body.parent_id === 'string' ? body.parent_id : typeof body.parent === 'string' ? body.parent : null,
        ...(createdByRaw ? { createdBy: createdByRaw } : {}),
        ...(Array.isArray(body.participants) ? { participants: parseParticipants(body.participants) } : {}),
        ...(deferRaw !== undefined ? { deferUntil: normalizeDeferUntil(deferRaw) } : {}),
        meta,
      };
      const deps = (Array.isArray(body.blockedBy) ? body.blockedBy : [])
        .filter((dep): dep is string => typeof dep === 'string' && !!dep.trim()).map(dep => dep.trim());
      const create = async (entry?: IssueCreateCacheEntry) => {
        const prevDv = ctx.store.getDataVersion();
        const watermarkBefore = ctx.store.getHumanArtifactsMutationWatermark();
        // Dependency writes are separate kernel operations. If one fails after
        // creation, a retry must resume on the same issue.
        const created = entry?.created ?? await ctx.bridge.createIssue(input);
        if (entry) entry.created = created;
        for (let i = entry?.nextDep ?? 0; i < deps.length; i++) {
          created.seq = (await ctx.bridge.addIssueDep(created.id, deps[i]!)).seq;
          if (entry) entry.nextDep = i + 1;
        }
        const resultText = typeof body.result === 'string' ? body.result : typeof meta.result === 'string' ? meta.result : '';
        if (hasArtifactMarker(input.body) || hasArtifactMarker(resultText)) {
          invalidateResponseCacheDomain(ctx.store, 'issues');
        } else {
          invalidateResponseCacheDomain(ctx.store, 'issues', { preserveArtifacts: true });
          const nextDv = ctx.store.getDataVersion();
          if (nextDv !== prevDv && watermarkBefore === ctx.store.getHumanArtifactsMutationWatermark()) {
            advanceResponseCacheDomainDataVersion(ctx.store, 'artifacts', prevDv, nextDv);
          }
        }
        invalidateSyncReadDomains(ctx.store);
        return created;
      };
      const key = issueIdempotencyKey(body);
      let result: Promise<{ id: string; seq: number }>;
      if (!key) result = create();
      else {
        if (key.length > 512) { sendError(res, 400, 'BAD_REQUEST', 'idempotencyKey must be at most 512 characters'); return true; }
        const scope = [getSyncEpoch(ctx.store).dbEpoch, session.role, ctx.auth.inspectDetailed(req, ctx.env).sessionTokenId, key];
        const cacheKey = JSON.stringify(scope);
        const fingerprint = createHash('sha256').update(JSON.stringify([input, deps])).digest('hex');
        let cache = issueCreateIdempotencyByStore.get(ctx.store);
        if (!cache) issueCreateIdempotencyByStore.set(ctx.store, cache = new Map());
        let entry = cache.get(cacheKey);
        if (entry && entry.expiresAt > Date.now()) {
          if (entry.fingerprint !== fingerprint) {
            sendError(res, 409, 'CONFLICT', 'Idempotency key already used for another issue');
            return true;
          }
        } else {
          cache.delete(cacheKey);
          // Share the in-flight write as well as its receipt. Never evict an unsettled write.
          if (cache.size >= ISSUE_CREATE_IDEMPOTENCY_MAX) {
            const oldest = Array.from(cache).find(([, entry]) => Number.isFinite(entry.expiresAt));
            if (!oldest) { sendError(res, 503, 'UNAVAILABLE', 'Too many pending issue creations'); return true; }
            cache.delete(oldest[0]);
          }
          entry = { expiresAt: Infinity, fingerprint, nextDep: 0 };
          cache.set(cacheKey, entry);
        }
        if (!entry.result) {
          const pending = entry;
          pending.expiresAt = Infinity;
          pending.result = create(pending).catch(err => {
            if (!pending.created) cache.delete(cacheKey);
            else pending.result = undefined;
            throw err;
          }).finally(() => { pending.expiresAt = Date.now() + ISSUE_CREATE_IDEMPOTENCY_TTL_MS; });
        }
        result = entry.result!;
      }
      let createdId: string, lastSeq: number;
      try {
        ({ id: createdId, seq: lastSeq } = await result);
      } catch (err) {
        if (sendKernelErrorIfBadRequest(res, err)) return true;
        throw err;
      }
      const createdBase = ctx.store.getIssueById(createdId);
      const createdDetail = createdBase ? ctx.store.getIssueDetail(createdId) : null;
      const createdIssue = createdBase
        ? { ...createdBase, blockedBy: createdDetail?.blockedBy ?? [], blocks: createdDetail?.blocks ?? [] }
        : null;
      sendJson(res, 201, { ok: true, seq: lastSeq, issue: createdIssue });
      return true;
    }
  }

  if (pathname === '/api/issues/owner-rail' && method === 'GET') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const limitPending = parseOptionalInt(url.searchParams.get('limitPending'));
    const limitRecent = parseOptionalInt(url.searchParams.get('limitRecent'));
    const limitClosedRecent = parseOptionalInt(url.searchParams.get('limitClosedRecent'));
    const offsetRecent = parseOptionalInt(url.searchParams.get('offsetRecent'));
    const includeAllClosedParam = url.searchParams.get('includeAllClosed');
    const includeAllClosed = includeAllClosedParam === '1' || includeAllClosedParam === 'true' ? true : undefined;
    const nowMs = ctx.now ? ctx.now() : Date.now();
    const cacheKey = `ownerRail|${JSON.stringify([
      limitPending ?? null,
      limitRecent ?? null,
      limitClosedRecent ?? null,
      offsetRecent ?? null,
      includeAllClosed ?? null,
    ])}`;
    await runTimedCachedSend(
      r.timings,
      res,
      () =>
        ctx.store.getOwnerLeftRail({
          ...(limitPending !== undefined ? { limitPending } : {}),
          ...(limitRecent !== undefined ? { limitRecent } : {}),
          ...(limitClosedRecent !== undefined ? { limitClosedRecent } : {}),
          ...(offsetRecent !== undefined ? { offsetRecent } : {}),
          ...(includeAllClosed !== undefined ? { includeAllClosed } : {}),
          nowMs,
        }),
      (compute) =>
        sendCachedJson(ctx.store, res, cacheKey, compute, {
          req,
          domain: 'issues',
          ignoreDataVersion: true,
          freshnessToken: ctx.store.getOwnerRailFreshnessToken(),
          maxBytes: 4 * 1024 * 1024,
          ...(ctx.now ? { now: ctx.now } : {}),
          getExpiresAt: () => ctx.store.getNextScheduledOwnerInboxDeliverAt(nowMs),
        }),
    );
    return true;
  }

  const issueDiffMatch = /^\/api\/issues\/([^/]+)\/diff$/.exec(pathname);
  if (issueDiffMatch && (method === 'GET' || method === 'POST')) {
    return handleIssueDiff(r, safeDecodeURIComponent(issueDiffMatch[1]!));
  }

  const issueReadStateMatch = /^\/api\/issues\/([^/]+)\/(read|unread)$/.exec(pathname);
  if (issueReadStateMatch && method === 'POST') {
    return handleIssueReadState(r, safeDecodeURIComponent(issueReadStateMatch[1]!), issueReadStateMatch[2] as 'read' | 'unread');
  }

  const issueLeadMatch = /^\/api\/issues\/([^/]+)\/lead$/.exec(pathname);
  if (issueLeadMatch && method === 'POST') {
    const session = admitAuth(ctx, req, res, 'owner');
    if (!session) return true;
    const issueId = safeDecodeURIComponent(issueLeadMatch[1]!);
    const existing = ctx.store.getIssueById(issueId);
    if (!existing) {
      sendError(res, 404, 'NOT_FOUND', `Issue not found: ${issueId}`);
      return true;
    }
    const body = await readJsonBody(req, ctx.config.maxBodyBytes);
    const raw = body.actorId;
    if (raw !== null && (typeof raw !== 'string' || !raw.trim())) {
      sendError(res, 400, 'BAD_REQUEST', 'actorId must be a worker id or null');
      return true;
    }
    try {
      const updated = await ctx.bridge.updateIssue({
        id: issueId,
        leadActorId: raw === null ? null : raw.trim(),
      });
      invalidateResponseCacheDomain(ctx.store, 'issues');
      invalidateSyncReadDomains(ctx.store);
      sendJson(res, 200, { ok: true, seq: updated.seq, issue: ctx.store.getIssueById(issueId) });
    } catch (err) {
      if (sendKernelErrorIfBadRequest(res, err)) return true;
      throw err;
    }
    return true;
  }

  const issueVerbMatch = /^\/api\/issues\/([^/]+)\/(say|close|reopen)$/.exec(pathname);
  if (issueVerbMatch && method === 'POST') {
    return handleIssueVerb(r, safeDecodeURIComponent(issueVerbMatch[1]!), issueVerbMatch[2] as IssueVerb);
  }

  const issueMatch = /^\/api\/issues\/([^/]+)$/.exec(pathname);
  if (issueMatch) {
    const issueIdParam = safeDecodeURIComponent(issueMatch[1]!);
    if (method === 'GET') {
      if (!checkAuth(ctx, req, res, 'read')) return true;
      const existing = ctx.store.getIssueById(issueIdParam);
      if (!existing) { sendError(res, 404, 'NOT_FOUND', `Issue not found: ${issueIdParam}`); return true; }
      const rawRepliesParam = url.searchParams.get('replies')?.trim().toLowerCase();
      const repliesMode =
        rawRepliesParam === 'none' || rawRepliesParam === '0' || url.searchParams.get('includeReplies') === '0'
          ? 'none' : rawRepliesParam === 'summary' ? 'summary' : 'full';
      const rawRepliesLimit = parseOptionalInt(url.searchParams.get('repliesLimit') ?? url.searchParams.get('limit'));
      const repliesLimit = rawRepliesLimit !== undefined ? Math.max(0, Math.min(rawRepliesLimit, 500)) : undefined;
      const rawBeforeSeq = parseOptionalInt(url.searchParams.get('beforeSeq') ?? url.searchParams.get('before'));
      const normalizedBeforeSeq = rawBeforeSeq !== undefined ? normalizeInboxSeq(rawBeforeSeq) : 0;
      const beforeSeq = normalizedBeforeSeq > 0 ? normalizedBeforeSeq : undefined;
      const workFileRoots = ctx.config.fileReadRoots ?? ctx.config.workFileRoots;
      const rootsKey = workFileRoots?.join('|') ?? '';
      const cacheKey = `issueDetail|${existing.id}|${repliesMode}|${repliesLimit ?? ''}|${beforeSeq ?? ''}|${rootsKey}`;
      const inspectSession = workFileRoots?.length
        ? ctx.store.createIssueDetailInspectSession({
            roots: workFileRoots,
            aliases: ctx.config.workPathAliases,
          })
        : undefined;
      const detailCacheOpts: Parameters<typeof ctx.store.getIssueDetail>[1] = {
        workFileRoots,
        workPathAliases: ctx.config.workPathAliases,
        repliesMode,
        repliesLimit,
        beforeSeq,
        ...(inspectSession ? { inspectSession } : {}),
      };
      await runTimedCachedSend(
        r.timings, res,
        () => ctx.store.getIssueDetail(existing.id, {
          ...detailCacheOpts,
          timings: r.timings,
        }),
        (compute) => sendCachedJson(ctx.store, res, cacheKey, compute, {
          req, domain: 'issues', coalesceMs: 0,
          ignoreDataVersion: true,
          freshnessToken: ctx.store.getIssueDetailFreshnessToken(existing.id, detailCacheOpts),
          getPostComputeFreshnessToken: () => ctx.store.getCachedIssueDetailToken(existing.id, detailCacheOpts),
          ...(rootsKey ? { maxAgeMs: 5_000 } : {}),
          getExpiresAt: () => ctx.store.getNextScheduledOwnerInboxDeliverAt(Date.now(), existing.id),
        }),
      );
      return true;
    }

    if (method === 'PUT' || method === 'PATCH') {
      const session = admitAuth(ctx, req, res, 'user');
      if (!session) return true;
      const body = await readJsonBody(req, ctx.config.maxBodyBytes);
      if (!checkIssueDbEpoch(r, body)) return true;
      const existing = ctx.store.getIssueById(issueIdParam);
      if (!existing) { sendError(res, 404, 'NOT_FOUND', `Issue not found: ${issueIdParam}`); return true; }
      const validationError = validateIssuePayload(body, 'update');
      if (validationError) { sendError(res, 400, 'BAD_REQUEST', validationError); return true; }

      const bodyMeta = body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta)
        ? (body.meta as Record<string, unknown>) : null;
      const rawStatus = typeof body.status === 'string' ? body.status : typeof body.state === 'string' ? body.state : undefined;
      const nextStatus = rawStatus !== undefined ? (normalizeIssueStatus(rawStatus, bodyMeta ?? existing.meta) ?? undefined) : undefined;
      const nextPriority = body.priority !== undefined ? (parsePriority(body.priority) ?? undefined) : undefined;
      const nextAssignee = body.assignee_id !== undefined
        ? (body.assignee_id as string | null)
        : body.assignee !== undefined ? (body.assignee as string | null) : undefined;
      const hasOwnerSignal = hasExplicitOwnerSignalField(body);

      const currentDeps = Array.isArray(body.blockedBy)
        ? new Set(ctx.store.getIssueDetail(existing.id)?.blockedBy ?? [])
        : null;
      const desiredDeps = Array.isArray(body.blockedBy)
        ? new Set((body.blockedBy as string[]).map((d) => d.trim()).filter(Boolean))
        : null;

      if (!isOwnerRole(session)) {
        if (
          isOwnerProtectedIssue(ctx.store, existing) ||
          isUserOrOwnerAssignee(nextAssignee) ||
          hasOwnerSignal
        ) {
          sendError(res, 403, 'FORBIDDEN', 'Owner session required to modify, assign, or escalate owner-level issues');
          return true;
        }

        const removedDeps = new Set<string>();
        if (currentDeps && desiredDeps) {
          for (const dep of currentDeps) {
            if (!desiredDeps.has(dep)) removedDeps.add(dep);
          }
        }
        if (Array.isArray(body.removeBlockedBy)) {
          for (const dep of body.removeBlockedBy) {
            if (typeof dep === 'string' && dep.trim()) removedDeps.add(dep.trim());
          }
        }
        if (bodyMeta && Object.hasOwn(bodyMeta, 'blockedBy') && Array.isArray(existing.meta?.blockedBy)) {
          const nextMetaDeps = Array.isArray(bodyMeta.blockedBy)
            ? new Set(
                bodyMeta.blockedBy
                  .filter((d): d is string => typeof d === 'string')
                  .map((d) => d.trim())
                  .filter(Boolean),
              )
            : new Set<string>();
          for (const dep of existing.meta.blockedBy) {
            if (typeof dep === 'string' && dep.trim() && !nextMetaDeps.has(dep.trim())) {
              removedDeps.add(dep.trim());
            }
          }
        }
        for (const depId of removedDeps) {
          const blockerIssue = ctx.store.getIssueById(depId);
          if (
            (blockerIssue && isOwnerProtectedIssue(ctx.store, blockerIssue)) ||
            (!blockerIssue && hasOpenOwnerRequests(ctx.store, depId))
          ) {
            sendError(
              res,
              403,
              'FORBIDDEN',
              'Owner session required to remove owner-protected blocker dependencies',
            );
            return true;
          }
        }
      }

      if (hasOwnerSignal) {
        sendError(
          res,
          400,
          'BAD_REQUEST',
          'ownerSignal is not allowed on issue update; use POST /api/issues/:id/say (or ctx issue say --to user [--needs-reply]) to notify or ask Owner',
        );
        return true;
      }

      const deferRaw = body.defer_until !== undefined ? body.defer_until : body.deferUntil;
      const normalizedDefer = deferRaw !== undefined ? normalizeDeferUntil(deferRaw) : undefined;
      const nextMeta = { ...bodyMeta };
      const unset: string[] = [];
      if (typeof body.stage === 'string') nextMeta.stage = body.stage;
      else if (body.stage === null) unset.push('stage');
      if (body.due !== undefined) {
        if (body.due === null || (typeof body.due === 'string' && !body.due.trim())) unset.push('due');
        else nextMeta.due = typeof body.due === 'string' ? body.due.trim() : body.due;
      }
      if (body.why === null || typeof body.why === 'string') {
        if (body.why === null || !body.why.trim()) unset.push('why');
        else nextMeta.why = body.why.trim();
      }
      if (body.result !== undefined) {
        if (body.result === null) unset.push('result');
        else nextMeta.result = body.result;
      }

      const isClosingViaPut = nextStatus !== undefined && isClosedIssueStatus(nextStatus);
      const putCloseSummary = isClosingViaPut
        ? typeof body.summary === 'string'
          ? body.summary
          : typeof body.result === 'string'
            ? body.result
            : typeof bodyMeta?.result === 'string'
              ? bodyMeta.result
              : ''
        : undefined;
      const prevDv = ctx.store.getDataVersion();
      const watermarkBefore = ctx.store.getHumanArtifactsMutationWatermark();
      const nextTitle = typeof body.title === 'string' ? body.title.trim() : undefined;
      const newTextHasArtifactMarker =
        (typeof body.body === 'string' && hasArtifactMarker(body.body)) ||
        (typeof putCloseSummary === 'string' && hasArtifactMarker(putCloseSummary)) ||
        (typeof body.result === 'string' && hasArtifactMarker(body.result)) ||
        (typeof bodyMeta?.result === 'string' && hasArtifactMarker(bodyMeta.result));
      const existingHasArtifacts =
        newTextHasArtifactMarker ||
        hasArtifactMarker(existing.body ?? '') ||
        (typeof existing.meta?.result === 'string' && hasArtifactMarker(existing.meta.result)) ||
        ctx.store.issueHasDeliverableReferences(existing.id);
      const patchAffectsArtifacts =
        newTextHasArtifactMarker ||
        (existingHasArtifacts &&
          ((nextTitle !== undefined && nextTitle !== existing.title) ||
            (typeof body.body === 'string' && body.body !== (existing.body ?? '')) ||
            (nextStatus !== undefined && nextStatus !== existing.status) ||
            body.result !== undefined ||
            (bodyMeta !== null && Object.hasOwn(bodyMeta, 'result')) ||
            isClosingViaPut));

      const mutationActor = resolveHttpCloseActor(session);
      let updated: { id: string; seq: number };
      try {
        updated = await ctx.bridge.updateIssue({
          id: existing.id,
          title: nextTitle,
          body: typeof body.body === 'string' ? body.body : undefined,
          status: nextStatus, priority: nextPriority,
          assigneeId: nextAssignee,
          parentId: body.parent_id !== undefined ? (body.parent_id as string | null) : body.parent !== undefined ? (body.parent as string | null) : undefined,
          ...(Array.isArray(body.participants) ? { participants: parseParticipants(body.participants) } : {}),
          ...(deferRaw !== undefined ? { deferUntil: normalizedDefer } : {}),
          updatedBy: mutationActor,
          ...(isClosingViaPut
            ? {
                closedBy: mutationActor,
                closeSummary: putCloseSummary ?? '',
              }
            : {}),
          ...(bodyMeta || unset.length || Object.keys(nextMeta).length || nextStatus === 'todo' || nextStatus === 'doing'
            ? issueMetaPatch(nextMeta, unset) : {}),
        });
      } catch (err) {
        if (sendKernelErrorIfBadRequest(res, err)) return true;
        throw err;
      }

      let lastSeq = updated.seq;
      if (currentDeps && desiredDeps) {
        for (const dep of desiredDeps) if (!currentDeps.has(dep)) lastSeq = (await ctx.bridge.addIssueDep(existing.id, dep)).seq;
        for (const dep of currentDeps) if (!desiredDeps.has(dep)) lastSeq = (await ctx.bridge.removeIssueDep(existing.id, dep)).seq;
      }
      for (const dep of Array.isArray(body.addBlockedBy) ? body.addBlockedBy : []) {
        if (typeof dep === 'string' && dep.trim()) lastSeq = (await ctx.bridge.addIssueDep(existing.id, dep.trim())).seq;
      }
      for (const dep of Array.isArray(body.removeBlockedBy) ? body.removeBlockedBy : []) {
        if (typeof dep === 'string' && dep.trim()) lastSeq = (await ctx.bridge.removeIssueDep(existing.id, dep.trim())).seq;
      }

      if (patchAffectsArtifacts) {
        invalidateResponseCacheDomain(ctx.store, 'issues');
      } else {
        invalidateResponseCacheDomain(ctx.store, 'issues', { preserveArtifacts: true });
        const nextDv = ctx.store.getDataVersion();
        if (nextDv !== prevDv && watermarkBefore === ctx.store.getHumanArtifactsMutationWatermark()) {
          advanceResponseCacheDomainDataVersion(ctx.store, 'artifacts', prevDv, nextDv);
        }
      }
      invalidateSyncReadDomains(ctx.store);
      const baseIssue = ctx.store.getIssueById(existing.id);
      const detail = baseIssue ? ctx.store.getIssueDetail(existing.id) : null;
      const issue = baseIssue ? { ...baseIssue, blockedBy: detail?.blockedBy ?? [], blocks: detail?.blocks ?? [] } : null;
      sendJson(res, 200, { ok: true, seq: lastSeq, issue });
      return true;
    }
  }

  return false;
}
