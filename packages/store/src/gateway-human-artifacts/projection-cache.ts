import type { DatabaseSync } from 'node:sqlite';
import { readDbVersionSnapshot } from '../db.ts';
import {
  basenameCrossPlatform,
  canonicalizeDeliverablePath,
  extractFileLinksFromText,
  inferFileFormat,
  isDeliverableFilePathCandidate,
  type DeliverablePathNormOptions,
  type WireHumanArtifactItem,
} from '../deliverable-links.ts';
import { batchLoadOpenOwnerRequests, queryNextScheduledOwnerInboxDeliverAt } from '../owner-rail-ro.ts';
import {
  artifactMarkdown,
  buildPreExtractedMention,
  candidatePathFilter,
  extractAliasLabel,
  extractSafePathNeedle,
  finalizeBaseCorpusMentions,
  matchesPreExtractedMentionNeedle,
  queryDeliverablesFtsMatchesForArtifacts,
} from './extraction-and-fts.ts';
import { readArtifactsFreshnessToken } from './freshness.ts';
import { queryOpenPendingIssueIds } from './source-queries.ts';
import {
  ENTITY_REF_RE,
  isClosedStatus,
  type HumanArtifactsBaseCorpus,
  type HumanArtifactsProjectionCache,
  type NormalizedArtifactStatusFilter,
  type PreExtractedArtifactMention,
  type ResumableArtifactProjection,
  type TextArtifactSourceCandidate,
} from './types.ts';

const MAX_CACHED_ARTIFACT_PROJECTIONS = 16;
const MAX_PARTIAL_CACHED_PROJECTIONS = 4;
const MAX_CACHED_BASE_CORPUS = 4;
const MAX_CACHED_PATH_PROJECTIONS = 128;

const humanArtifactsProjectionCacheByDb = new WeakMap<DatabaseSync, HumanArtifactsProjectionCache>();

export function clearHumanArtifactsProjectionCache(db: DatabaseSync): void {
  humanArtifactsProjectionCacheByDb.delete(db);
}

export function buildArtifactNormOptsKey(normOpts?: DeliverablePathNormOptions): string {
  if (!normOpts) return '';
  const host = normOpts.canonicalHost ?? '';
  if (!normOpts.aliases) return host;
  const entries = Object.entries(normOpts.aliases).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${host}|${JSON.stringify(entries)}`;
}

export function releaseResumableProjectionBodies(proj: ResumableArtifactProjection): void {
  proj.exhausted = true;
  proj.closedSlots.clear();
  proj.candidates = null;
  proj.openCandidateIndices = null;
  proj.textCandidatesByIssue = null;
  proj.aliasByIssuePath = null;
  proj.aliasesParsedIssues = null;
  proj.textEmbedsCache = null;
  proj.retiredBodyKeys = null;
}

export function getOrResetHumanArtifactsProjectionCache(
  db: DatabaseSync,
  nowMs: number,
): HumanArtifactsProjectionCache | null {
  if (Boolean((db as unknown as { isTransaction?: boolean }).isTransaction)) return null;
  const snap = readDbVersionSnapshot(db);
  if (!snap) return null;
  const freshnessToken = readArtifactsFreshnessToken(db, snap);
  let cache = humanArtifactsProjectionCacheByDb.get(db);
  const versionMatch = cache?.freshnessToken === freshnessToken;
  const clockValid =
    cache !== undefined &&
    nowMs >= cache.minNowMs &&
    nowMs < cache.maxValidNowMs;
  if (cache && versionMatch && clockValid) {
    return cache;
  }
  const nextDeliverAt = queryNextScheduledOwnerInboxDeliverAt(db, nowMs);
  cache = {
    freshnessToken,
    minNowMs: nowMs,
    maxValidNowMs: nextDeliverAt ?? Infinity,
    baseCorpusByNormKey: new Map(),
    entries: new Map(),
    pathEntries: new Map(),
  };
  humanArtifactsProjectionCacheByDb.set(db, cache);
  return cache;
}

export function storeBaseCorpus(
  cache: HumanArtifactsProjectionCache,
  normKey: string,
  corpus: HumanArtifactsBaseCorpus,
): void {
  cache.baseCorpusByNormKey.delete(normKey);
  while (cache.baseCorpusByNormKey.size >= MAX_CACHED_BASE_CORPUS) {
    const oldest = cache.baseCorpusByNormKey.keys().next().value;
    if (oldest === undefined) break;
    cache.baseCorpusByNormKey.delete(oldest);
  }
  cache.baseCorpusByNormKey.set(normKey, corpus);
}

export function storePathProjectionEntry(
  cache: HumanArtifactsProjectionCache,
  key: string,
  items: WireHumanArtifactItem[],
): void {
  cache.pathEntries.delete(key);
  while (cache.pathEntries.size >= MAX_CACHED_PATH_PROJECTIONS) {
    const oldest = cache.pathEntries.keys().next().value;
    if (oldest === undefined) break;
    cache.pathEntries.delete(oldest);
  }
  cache.pathEntries.set(key, items);
}

export function storeResumableArtifactProjection(
  cache: HumanArtifactsProjectionCache,
  key: string,
  proj: ResumableArtifactProjection,
): void {
  cache.entries.delete(key);
  if (!proj.exhausted) {
    let partialCount = 0;
    for (const entry of cache.entries.values()) {
      if (!entry.exhausted) partialCount += 1;
    }
    if (partialCount >= MAX_PARTIAL_CACHED_PROJECTIONS) {
      for (const [oldKey, oldEntry] of cache.entries) {
        if (!oldEntry.exhausted) {
          cache.entries.delete(oldKey);
          partialCount -= 1;
          if (partialCount < MAX_PARTIAL_CACHED_PROJECTIONS) break;
        }
      }
    }
  }
  while (cache.entries.size >= MAX_CACHED_ARTIFACT_PROJECTIONS) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    cache.entries.delete(oldest);
  }
  cache.entries.set(key, proj);
}

function getBaseCorpusMentionsByDedupKey(
  corpus: HumanArtifactsBaseCorpus,
): Map<string, PreExtractedArtifactMention[]> | null {
  if (corpus.allMentions === null) return null;
  if (corpus.mentionsByDedupKey !== null) return corpus.mentionsByDedupKey;
  const map = new Map<string, PreExtractedArtifactMention[]>();
  for (let i = 0; i < corpus.allMentions.length; i += 1) {
    const m = corpus.allMentions[i]!;
    let list = map.get(m.dedupKey);
    if (!list) {
      list = [];
      map.set(m.dedupKey, list);
    }
    list.push(m);
  }
  corpus.mentionsByDedupKey = map;
  return map;
}

function hydrateCachedSinglePathItems(
  db: DatabaseSync,
  items: readonly WireHumanArtifactItem[],
  openReqCountByIssue: Map<string, number>,
  nowMs: number,
): WireHumanArtifactItem[] {
  if (items.length === 0) return [];
  const missingActiveIssueIds: string[] = [];
  for (const it of items) {
    if (!isClosedStatus(it.issueStatus) && !openReqCountByIssue.has(it.issueId)) {
      missingActiveIssueIds.push(it.issueId);
    }
  }
  if (missingActiveIssueIds.length > 0) {
    const unique = [...new Set(missingActiveIssueIds)];
    const openReqsByIssue = batchLoadOpenOwnerRequests(db, unique, nowMs);
    for (const id of unique) {
      openReqCountByIssue.set(id, openReqsByIssue.get(id)?.length ?? 0);
    }
  }
  return items.map((it) => {
    const count = !isClosedStatus(it.issueStatus) ? (openReqCountByIssue.get(it.issueId) ?? 0) : 0;
    return count > 0 ? { ...it, openRequestCount: count } : { ...it };
  });
}

export function getBaseCorpusCandidateMentions(
  corpus: HumanArtifactsBaseCorpus,
  candidateIdx: number,
): readonly PreExtractedArtifactMention[] {
  const extracted = corpus.extractedByCandidateIdx!;
  const existing = extracted[candidateIdx];
  if (existing !== undefined) return existing;

  const candidates = corpus.candidates!;
  const candidate = candidates[candidateIdx]!;
  const normOpts = corpus.normOpts;
  const textCandidatesByIssue = corpus.textCandidatesByIssue!;
  const aliasByIssuePath = corpus.aliasByIssuePath!;
  const aliasesParsedIssues = corpus.aliasesParsedIssues!;
  const textEmbedsCache = corpus.textEmbedsCache!;
  const retiredBodyKeys = corpus.retiredBodyKeys;

  const parseTextCandidateEmbeds = (c: TextArtifactSourceCandidate) => {
    let embeds = textEmbedsCache.get(c);
    if (embeds) return embeds;
    embeds = extractFileLinksFromText(artifactMarkdown(c.text), normOpts).filter((f) => f.kind === 'embed');
    textEmbedsCache.set(c, embeds);
    return embeds;
  };

  const ensureIssueAliasesParsed = (targetIssueId: string) => {
    if (aliasesParsedIssues.has(targetIssueId)) return;
    aliasesParsedIssues.add(targetIssueId);
    for (const c of textCandidatesByIssue.get(targetIssueId) ?? []) {
      if (!c.text.includes('![[') || !c.text.includes('|')) continue;
      // Path lookup may visit candidates out of order. Resolve aliases in
      // source order, independent of which path was queried first.
      for (const file of parseTextCandidateEmbeds(c)) {
        const alias = extractAliasLabel(file.ref, file.name);
        if (alias === file.name) continue;
        const key = `${c.id}\0${canonicalizeDeliverablePath(file.deliverable?.path || file.path, normOpts)}`;
        if (!aliasByIssuePath.has(key)) aliasByIssuePath.set(key, alias);
      }
    }
  };

  const mentions: PreExtractedArtifactMention[] = [];
  if (candidate.sourceKind === 'deliverable') {
    const cleanPath = candidate.filePath.split('#')[0]?.trim() ?? '';
    if (cleanPath && !ENTITY_REF_RE.test(cleanPath) && isDeliverableFilePathCandidate(cleanPath)) {
      const canonicalPath = normOpts ? canonicalizeDeliverablePath(cleanPath, normOpts) : cleanPath;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, normOpts);
      const { format } = inferFileFormat(cleanPath);
      const name = candidate.fileName || basenameCrossPlatform(cleanPath) || cleanPath;
      ensureIssueAliasesParsed(candidate.id);
      const label = aliasByIssuePath.get(`${candidate.id}\0${dedupKey}`) ?? name;
      const m = buildPreExtractedMention(candidate, cleanPath, canonicalPath, dedupKey, name, label, format);
      if (m) mentions.push(m);
    }
  } else {
    for (const file of parseTextCandidateEmbeds(candidate)) {
      const canonicalPath = file.deliverable?.path || file.path;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, normOpts);
      if (candidate.sourceKind === 'issue' && retiredBodyKeys?.has(`${candidate.id}\0${dedupKey}`)) continue;
      const m = buildPreExtractedMention(
        candidate,
        file.path,
        canonicalPath,
        dedupKey,
        file.name,
        extractAliasLabel(file.ref, file.name),
        file.format,
      );
      if (m) mentions.push(m);
    }
  }

  extracted[candidateIdx] = mentions;
  corpus.extractedCandidateCount += 1;
  if (!corpus.recent && corpus.extractedCandidateCount === candidates.length) {
    finalizeBaseCorpusMentions(corpus);
  }
  return mentions;
}

function mentionsForPath(corpus: HumanArtifactsBaseCorpus, target: string): readonly PreExtractedArtifactMention[] {
  const indexed = getBaseCorpusMentionsByDedupKey(corpus);
  if (indexed) return indexed.get(target) ?? [];
  const matches = candidatePathFilter([target], corpus.normOpts);
  const found: PreExtractedArtifactMention[] = [];
  for (const [i, candidate] of corpus.candidates!.entries()) {
    if (!matches(candidate)) continue;
    const mentions = getBaseCorpusCandidateMentions(corpus, i);
    // The final outstanding candidate may be followed by entries parsed
    // during pagination. In that case the complete index is now available.
    if (corpus.allMentions) return getBaseCorpusMentionsByDedupKey(corpus)!.get(target) ?? [];
    for (const m of mentions) if (m.dedupKey === target) found.push(m);
  }
  return found;
}

export function lookupSinglePathInBaseCorpus(
  db: DatabaseSync,
  corpus: HumanArtifactsBaseCorpus,
  target: string,
  opts: {
    statusFilter: NormalizedArtifactStatusFilter;
    kindFilter: string;
    formatFilter: string;
    needle: string;
    rawQuery: string;
    issueId?: string;
    nowMs: number;
  },
): WireHumanArtifactItem[] {
  const mentions = mentionsForPath(corpus, target);
  if (mentions.length === 0) return [];

  let pendingIssueIds: Set<string> | null = null;
  if (opts.statusFilter === 'pending' || opts.statusFilter === 'open') {
    if (corpus.pendingIssueIds === null) {
      corpus.pendingIssueIds = queryOpenPendingIssueIds(db, opts.nowMs);
    }
    pendingIssueIds = corpus.pendingIssueIds;
    if (opts.statusFilter === 'pending' && pendingIssueIds.size === 0) return [];
  }

  const needleTokens = opts.needle ? opts.needle.split(/\s+/).filter(Boolean) : [];
  const ftsMatches = opts.needle && extractSafePathNeedle(target, corpus.normOpts) === null
    ? queryDeliverablesFtsMatchesForArtifacts(db, opts.rawQuery, corpus.normOpts)
    : null;

  let winner: PreExtractedArtifactMention | null = null;
  let winnerIsClosedSlot = false;
  for (let i = 0; i < mentions.length; i += 1) {
    const m = mentions[i]!;
    if (opts.issueId !== undefined && m.item.issueId !== opts.issueId) continue;
    if (opts.statusFilter === 'closed') {
      if (!m.isClosed) continue;
    } else if (opts.statusFilter === 'pending') {
      if (m.isClosed || !pendingIssueIds!.has(m.item.issueId)) continue;
    } else if (opts.statusFilter === 'open') {
      if (m.isClosed || pendingIssueIds!.has(m.item.issueId)) continue;
    }
    if (opts.kindFilter && m.item.kind !== opts.kindFilter) continue;
    if (opts.formatFilter && m.formatLower !== opts.formatFilter) continue;
    if (opts.needle && !matchesPreExtractedMentionNeedle(m, opts.needle, needleTokens, ftsMatches)) continue;

    if (winner === null) {
      winner = m;
      winnerIsClosedSlot = m.isClosed && opts.statusFilter === 'all' && opts.issueId === undefined;
      if (!winnerIsClosedSlot) break;
    } else if (winnerIsClosedSlot && !m.isClosed) {
      winner = m;
      winnerIsClosedSlot = false;
      break;
    }
  }
  if (!winner) return [];
  return hydrateCachedSinglePathItems(db, [winner.item], corpus.openReqCountByIssue, opts.nowMs);
}
