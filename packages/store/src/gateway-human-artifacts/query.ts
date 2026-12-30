import type { DatabaseSync } from 'node:sqlite';
import { withPinnedDbSchema } from '../db.ts';
import {
  basenameCrossPlatform,
  canonicalizeDeliverablePath,
  checkSecretRelativePath,
  extractFileLinksFromText,
  inferFileFormat,
  isDeliverableFilePathCandidate,
  mapFormatToArtifactKind,
  type DeliverablePathNormOptions,
  type WireHumanArtifactItem,
} from '../deliverable-links.ts';
import { batchLoadOpenOwnerRequests } from '../owner-rail-ro.ts';
import type { ReadOnlyStoreContext } from '../watermarks.ts';
import {
  artifactMarkdown,
  extractAliasLabel,
  matchesArtifactQueryNeedle,
  queryDeliverablesFtsMatchesForArtifacts,
  stripHostPrefixForSecretCheck,
} from './extraction-and-fts.ts';
import {
  advanceResumableArtifactProjection,
  hydrateAndSliceArtifactPage,
} from './projection-advance.ts';
import {
  buildArtifactNormOptsKey,
  getOrResetHumanArtifactsProjectionCache,
  lookupSinglePathInBaseCorpus,
  storeBaseCorpus,
  storePathProjectionEntry,
  storeResumableArtifactProjection,
} from './projection-cache.ts';
import { loadScopedArtifactCandidates } from './scoped-candidates.ts';
import {
  completeArtifactCorpus,
  loadArtifactSources,
  recentArtifactIssues,
} from './source-queries.ts';
import {
  ENTITY_REF_RE,
  isClosedStatus,
  normalizeArtifactStatusFilter,
  type ArtifactSourceCandidate,
  type HumanArtifactQuery,
  type ResumableArtifactProjection,
  type TextArtifactSourceCandidate,
} from './types.ts';

/**
 * List bare deliverable paths and `![[...]]` embeds inside Owner-exposed issues
 * (both open/in-progress and closed), aligned with canonical `deliverables`
 * (`removed_from_source = 0`, `human_exposed_at`), `issues.owner_exposed_at`,
 * `issue_close_events.summary`, and Owner-visible non-quiet `issue_say` replies.
 */
export function queryHumanEmbeddedArtifacts(
  ctx: ReadOnlyStoreContext,
  opts: HumanArtifactQuery & { normOpts?: DeliverablePathNormOptions } = {},
): WireHumanArtifactItem[] {
  return withPinnedDbSchema(ctx.db, () => readHumanEmbeddedArtifacts(ctx.db, opts));
}

function readHumanEmbeddedArtifacts(
  db: DatabaseSync,
  opts: HumanArtifactQuery & { normOpts?: DeliverablePathNormOptions },
): WireHumanArtifactItem[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 500)) + (opts.lookahead ? 1 : 0);
  const offset = Math.max(0, opts.offset ?? 0);
  const target = opts.path === undefined ? undefined : canonicalizeDeliverablePath(opts.path, opts.normOpts);
  const needle = opts.q?.trim().toLowerCase() ?? '';
  const kindFilter = opts.kind?.trim().toLowerCase() ?? '';
  const formatFilter = opts.format?.trim().toLowerCase() ?? '';
  const statusFilter = normalizeArtifactStatusFilter(opts.status);
  const nowMs = opts.nowMs ?? Date.now();
  const projectionCache = getOrResetHumanArtifactsProjectionCache(db, nowMs);
  const normKey = projectionCache !== null ? buildArtifactNormOptsKey(opts.normOpts) : '';
  const pathProjectionKey =
    projectionCache !== null && target !== undefined
      ? `${normKey}\0${statusFilter}\0${kindFilter}\0${formatFilter}\0${needle}\0${opts.issueId ?? ''}\0${target}`
      : '';

  if (projectionCache !== null && target !== undefined) {
    const cachedPathItems = projectionCache.pathEntries.get(pathProjectionKey);
    if (cachedPathItems !== undefined) {
      // Refresh LRU position and return cloned items so caller mutations never corrupt cache.
      projectionCache.pathEntries.delete(pathProjectionKey);
      projectionCache.pathEntries.set(pathProjectionKey, cachedPathItems);
      return cachedPathItems.slice(offset, offset + limit).map((it) => ({ ...it }));
    }

    const warmBaseCorpus = projectionCache.baseCorpusByNormKey.get(normKey);
    if (warmBaseCorpus) {
      const filters = { statusFilter, kindFilter, formatFilter, needle, rawQuery: opts.q ?? '', issueId: opts.issueId, nowMs };
      let items = lookupSinglePathInBaseCorpus(db, warmBaseCorpus, target, filters);
      const winner = items[0];
      // Missing sources are closed. Only a miss or a closed winner no
      // newer than the cutoff can be affected by them.
      if (warmBaseCorpus.recent && (!winner ||
          (isClosedStatus(winner.issueStatus) && winner.updatedAt <= warmBaseCorpus.recent.cutoff))) {
        completeArtifactCorpus(db, nowMs, warmBaseCorpus);
        items = lookupSinglePathInBaseCorpus(db, warmBaseCorpus, target, filters);
      }
      storePathProjectionEntry(projectionCache, pathProjectionKey, items);
      return items.slice(offset, offset + limit).map(it => ({ ...it }));
    }
  }

  const canUseProjectionCache = target === undefined;
  const projectionKey =
    canUseProjectionCache && projectionCache !== null
      ? `${normKey}\0${statusFilter}\0${kindFilter}\0${formatFilter}\0${needle}\0${opts.issueId ?? ''}`
      : '';
  if (canUseProjectionCache && projectionCache !== null) {
    const cachedProj = projectionCache.entries.get(projectionKey);
    if (cachedProj) {
      // Refresh LRU position.
      projectionCache.entries.delete(projectionKey);
      projectionCache.entries.set(projectionKey, cachedProj);
      advanceResumableArtifactProjection(db, cachedProj, offset + limit, nowMs);
      return hydrateAndSliceArtifactPage(db, cachedProj, offset, limit, nowMs);
    }

    // Decoupled base corpus cache for library-wide queries (`issueId === undefined && path === undefined`):
    // share the DB-epoch/watermark-keyed exposed corpus across `?q=`, `?kind=`, `?format=`, and `?status=`
    // filters so interactive search keystrokes and format toggles avoid rescanning SQLite or re-parsing bodies.
    if (opts.issueId === undefined) {
      let baseCorpus = projectionCache.baseCorpusByNormKey.get(normKey);
      if (!baseCorpus) {
        const firstPage = offset === 0 && statusFilter === 'all' && !kindFilter && !formatFilter && !needle;
        const recent = firstPage ? recentArtifactIssues(db, limit) : null;
        baseCorpus = loadArtifactSources(db, nowMs, opts.normOpts, recent ?? undefined);
      }
      storeBaseCorpus(projectionCache, normKey, baseCorpus);

      const needleTokens = needle ? needle.split(/\s+/).filter(Boolean) : [];
      const ftsMatches = needle
        ? queryDeliverablesFtsMatchesForArtifacts(db, opts.q ?? '', opts.normOpts)
        : null;
      const proj: ResumableArtifactProjection = {
        items: [],
        seenPaths: new Set<string>(),
        closedSlots: new Map<string, number>(),
        exhausted: false,
        scanIdx: 0,
        scanMode: baseCorpus.allMentions !== null ? 'mention' : 'candidate',
        baseCorpus,
        candidates: null,
        openCandidateIndices: null,
        textCandidatesByIssue: null,
        aliasByIssuePath: null,
        aliasesParsedIssues: null,
        textEmbedsCache: null,
        retiredBodyKeys: null,
        openReqCountByIssue: baseCorpus.openReqCountByIssue,
        normOpts: opts.normOpts,
        kindFilter,
        formatFilter,
        needle,
        needleTokens,
        ftsMatches,
        statusFilter,
        issueId: undefined,
      };
      advanceResumableArtifactProjection(db, proj, offset + limit, nowMs);
      storeResumableArtifactProjection(projectionCache, projectionKey, proj);
      return hydrateAndSliceArtifactPage(db, proj, offset, limit, nowMs);
    }
  }

  const scoped = loadScopedArtifactCandidates(db, {
    issueId: opts.issueId,
    target,
    statusFilter,
    needle,
    rawQuery: opts.q ?? '',
    normOpts: opts.normOpts,
    nowMs,
    hasProjectionCache: projectionCache !== null,
  });
  if (scoped === null) return [];

  const { candidates, openCandidateIndices, textCandidatesByIssue, retiredBodyKeys, needleTokens, ftsMatches } = scoped;

  if (canUseProjectionCache) {
    const proj: ResumableArtifactProjection = {
      items: [],
      seenPaths: new Set<string>(),
      closedSlots: new Map<string, number>(),
      exhausted: false,
      scanIdx: 0,
      scanMode: 'candidate',
      baseCorpus: null,
      candidates,
      openCandidateIndices,
      textCandidatesByIssue,
      aliasByIssuePath: new Map<string, string>(),
      aliasesParsedIssues: new Set<string>(),
      textEmbedsCache: new Map(),
      retiredBodyKeys,
      openReqCountByIssue: new Map<string, number>(),
      normOpts: opts.normOpts,
      kindFilter,
      formatFilter,
      needle,
      needleTokens,
      ftsMatches,
      statusFilter,
      issueId: opts.issueId,
    };
    advanceResumableArtifactProjection(db, proj, offset + limit, nowMs);
    if (projectionCache !== null) {
      storeResumableArtifactProjection(projectionCache, projectionKey, proj);
    }
    return hydrateAndSliceArtifactPage(db, proj, offset, limit, nowMs);
  }

  const aliasByIssuePath = new Map<string, string>();
  const aliasesParsedIssues = new Set<string>();
  const textEmbedsCache = new Map<TextArtifactSourceCandidate, ReturnType<typeof extractFileLinksFromText>>();

  const parseTextCandidateEmbeds = (candidate: TextArtifactSourceCandidate) => {
    let embeds = textEmbedsCache.get(candidate);
    if (embeds) return embeds;
    embeds = extractFileLinksFromText(artifactMarkdown(candidate.text), opts.normOpts).filter((f) => f.kind === 'embed');
    textEmbedsCache.set(candidate, embeds);
    for (const file of embeds) {
      const alias = extractAliasLabel(file.ref, file.name);
      if (alias !== file.name) {
        const key = `${candidate.id}\0${canonicalizeDeliverablePath(file.deliverable?.path || file.path, opts.normOpts)}`;
        if (!aliasByIssuePath.has(key)) aliasByIssuePath.set(key, alias);
      }
    }
    return embeds;
  };

  const ensureIssueAliasesParsed = (issueId: string) => {
    if (aliasesParsedIssues.has(issueId)) return;
    aliasesParsedIssues.add(issueId);
    for (const c of textCandidatesByIssue.get(issueId) ?? []) {
      if (c.text.includes('![[') && c.text.includes('|')) parseTextCandidateEmbeds(c);
    }
  };

  const seenPaths = new Set<string>();
  const items: WireHumanArtifactItem[] = [];
  // The newest matching mention fixes the path's page and position. An older active
  // issue can still replace a closed owner in that slot, even after the page fills.
  const closedSlots = new Map<string, number>();
  const pageSize = 1;

  const maybePushItem = (
    candidate: ArtifactSourceCandidate,
    rawPath: string,
    canonicalPath: string,
    dedupKey: string,
    name: string,
    label: string,
    format: string,
  ) => {
    if (target !== undefined && target !== dedupKey) return;
    const closed = isClosedStatus(candidate.status);
    const slot = closed ? undefined : closedSlots.get(dedupKey);
    if (slot === undefined && (items.length >= pageSize || seenPaths.has(dedupKey))) return;
    if (
      checkSecretRelativePath(rawPath) ||
      checkSecretRelativePath(stripHostPrefixForSecretCheck(rawPath)) ||
      checkSecretRelativePath(canonicalPath) ||
      checkSecretRelativePath(dedupKey)
    ) {
      return;
    }

    const kind = mapFormatToArtifactKind(format, rawPath);
    if (kindFilter && kind !== kindFilter) return;
    if (formatFilter && format.toLowerCase() !== formatFilter) return;
    const item: WireHumanArtifactItem = {
      id: `${candidate.id}:${canonicalPath}`,
      path: canonicalPath,
      rawPath,
      name,
      label,
      kind,
      format,
      issueId: candidate.id,
      issueTitle: candidate.title,
      issueStatus: candidate.status,
      updatedAt: candidate.at,
    };

    if (needle && !matchesArtifactQueryNeedle(item, dedupKey, needle, needleTokens, ftsMatches)) {
      return;
    }

    if (slot !== undefined) {
      items[slot] = item;
      closedSlots.delete(dedupKey);
      return;
    }
    seenPaths.add(dedupKey);
    if (seenPaths.size <= offset) return;
    if (closed && statusFilter === 'all' && opts.issueId === undefined) closedSlots.set(dedupKey, items.length);
    items.push(item);
  };

  for (const candidate of candidates) {
    if (items.length >= pageSize) {
      if (closedSlots.size === 0) break;
      if (isClosedStatus(candidate.status)) continue;
    }
    if (candidate.sourceKind === 'deliverable') {
      const cleanPath = candidate.filePath.split('#')[0]?.trim() ?? '';
      if (!cleanPath || ENTITY_REF_RE.test(cleanPath) || !isDeliverableFilePathCandidate(cleanPath)) continue;
      const canonicalPath = opts.normOpts ? canonicalizeDeliverablePath(cleanPath, opts.normOpts) : cleanPath;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, opts.normOpts);
      const { format } = inferFileFormat(cleanPath);
      const name = candidate.fileName || basenameCrossPlatform(cleanPath) || cleanPath;
      ensureIssueAliasesParsed(candidate.id);
      const label = aliasByIssuePath.get(`${candidate.id}\0${dedupKey}`) ?? name;
      maybePushItem(candidate, cleanPath, canonicalPath, dedupKey, name, label, format);
      continue;
    }

    for (const file of parseTextCandidateEmbeds(candidate)) {
      const canonicalPath = file.deliverable?.path || file.path;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, opts.normOpts);
      if (candidate.sourceKind === 'issue' && retiredBodyKeys?.has(`${candidate.id}\0${dedupKey}`)) continue;
      maybePushItem(candidate, file.path, canonicalPath, dedupKey, file.name, extractAliasLabel(file.ref, file.name), file.format);
    }
  }

  if (items.length === 0) {
    if (projectionCache !== null && target !== undefined && offset === 0) {
      storePathProjectionEntry(projectionCache, pathProjectionKey, []);
    }
    return items;
  }
  const activeIssueIds = [...new Set(items.filter((it) => !isClosedStatus(it.issueStatus)).map((it) => it.issueId))];
  if (activeIssueIds.length > 0) {
    const openReqsByIssue = batchLoadOpenOwnerRequests(db, activeIssueIds, nowMs);
    for (const it of items) {
      const count = openReqsByIssue.get(it.issueId)?.length ?? 0;
      if (count > 0) it.openRequestCount = count;
    }
  }
  if (projectionCache !== null && target !== undefined && offset === 0) {
    storePathProjectionEntry(
      projectionCache,
      pathProjectionKey,
      items.map((it) => ({ ...it })),
    );
  }
  return items;
}
