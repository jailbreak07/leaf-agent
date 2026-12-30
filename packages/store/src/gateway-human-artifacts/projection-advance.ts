import type { DatabaseSync } from 'node:sqlite';
import {
  basenameCrossPlatform,
  canonicalizeDeliverablePath,
  checkSecretRelativePath,
  extractFileLinksFromText,
  inferFileFormat,
  isDeliverableFilePathCandidate,
  mapFormatToArtifactKind,
  type WireHumanArtifactItem,
} from '../deliverable-links.ts';
import { batchLoadOpenOwnerRequests } from '../owner-rail-ro.ts';
import {
  artifactMarkdown,
  candidatePathFilter,
  extractAliasLabel,
  extractSafeQSqlToken,
  matchesArtifactQueryNeedle,
  matchesPreExtractedMentionNeedle,
  stripHostPrefixForSecretCheck,
} from './extraction-and-fts.ts';
import {
  getBaseCorpusCandidateMentions,
  releaseResumableProjectionBodies,
} from './projection-cache.ts';
import { completeArtifactCorpus, queryOpenPendingIssueIds } from './source-queries.ts';
import {
  ENTITY_REF_RE,
  isClosedStatus,
  type ArtifactSourceCandidate,
  type PreExtractedArtifactMention,
  type ResumableArtifactProjection,
  type TextArtifactSourceCandidate,
} from './types.ts';

function advanceBaseCorpusProjection(
  db: DatabaseSync,
  proj: ResumableArtifactProjection,
  needCount: number,
  nowMs: number,
): void {
  if (proj.exhausted) return;
  const corpus = proj.baseCorpus;
  if (!corpus) {
    releaseResumableProjectionBodies(proj);
    return;
  }

  const {
    items,
    seenPaths,
    closedSlots,
    kindFilter,
    formatFilter,
    needle,
    needleTokens,
    ftsMatches,
    statusFilter,
    issueId,
  } = proj;

  let pendingIssueIds: Set<string> | null = null;
  if (statusFilter === 'pending' || statusFilter === 'open') {
    if (corpus.pendingIssueIds === null) {
      corpus.pendingIssueIds = queryOpenPendingIssueIds(db, nowMs);
    }
    pendingIssueIds = corpus.pendingIssueIds;
    if (statusFilter === 'pending' && pendingIssueIds.size === 0) {
      proj.exhausted = true;
      closedSlots.clear();
      return;
    }
  }

  const maybePushMention = (m: PreExtractedArtifactMention, replaceClosedOnly: boolean): void => {
    if (statusFilter === 'closed') {
      if (!m.isClosed) return;
    } else if (statusFilter === 'pending') {
      if (m.isClosed || !pendingIssueIds!.has(m.item.issueId)) return;
    } else if (statusFilter === 'open') {
      if (m.isClosed || pendingIssueIds!.has(m.item.issueId)) return;
    }
    const slot = m.isClosed ? undefined : closedSlots.get(m.dedupKey);
    if (replaceClosedOnly) {
      if (slot === undefined) return;
    } else if (slot === undefined && seenPaths.has(m.dedupKey)) {
      return;
    }
    if (kindFilter && m.item.kind !== kindFilter) return;
    if (formatFilter && m.formatLower !== formatFilter) return;
    if (needle && !matchesPreExtractedMentionNeedle(m, needle, needleTokens, ftsMatches)) return;

    if (slot !== undefined) {
      items[slot] = m.item;
      closedSlots.delete(m.dedupKey);
      return;
    }
    seenPaths.add(m.dedupKey);
    if (m.isClosed && statusFilter === 'all' && issueId === undefined) {
      closedSlots.set(m.dedupKey, items.length);
    }
    items.push(m.item);
  };

  if (corpus.allMentions !== null && proj.scanMode === 'candidate') {
    const offsets = corpus.candidateMentionStartOffsets!;
    proj.scanIdx = offsets[Math.min(proj.scanIdx, offsets.length - 1)]!;
    proj.scanMode = 'mention';
  }

  if (proj.scanMode === 'mention' && corpus.allMentions !== null) {
    const allMentions = corpus.allMentions;
    while (items.length < needCount && proj.scanIdx < allMentions.length) {
      maybePushMention(allMentions[proj.scanIdx++]!, false);
    }
    if (proj.scanIdx >= allMentions.length) {
      proj.exhausted = true;
      closedSlots.clear();
      return;
    }
    const openIndices = corpus.openMentionIndices;
    if (closedSlots.size > 0 && openIndices && openIndices.length > 0) {
      const lastOpenIdx = openIndices[openIndices.length - 1]!;
      if (lastOpenIdx < proj.scanIdx) {
        closedSlots.clear();
      } else {
        let lo = 0;
        let hi = openIndices.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (openIndices[mid]! < proj.scanIdx) lo = mid + 1;
          else hi = mid;
        }
        for (let i = lo; i < openIndices.length; i += 1) {
          if (closedSlots.size === 0) break;
          maybePushMention(allMentions[openIndices[i]!]!, true);
        }
        closedSlots.clear();
      }
    }
    return;
  }

  const candidates = corpus.candidates;
  if (!candidates) {
    proj.exhausted = true;
    closedSlots.clear();
    return;
  }

  // A text candidate cannot match a literal alphanumeric token absent
  // from its source, issue id and title. Keep canonical rewrites, inline
  // code, file aliases and full-text matches on the full extraction path.
  const token = !ftsMatches?.issuePaths.size && !ftsMatches?.bodyCanonicalPaths.size &&
    /^[a-z0-9]+$/.test(needle) ? extractSafeQSqlToken(needle, corpus.normOpts) : null;
  while (items.length < needCount && proj.scanIdx < candidates.length) {
    const candidate = candidates[proj.scanIdx]!;
    if (corpus.recent && candidate.at <= corpus.recent.cutoff) break;
    const cIdx = proj.scanIdx++;
    if (token && candidate.sourceKind !== 'deliverable' && !candidate.text.includes('\x60') &&
        !candidate.text.toLowerCase().includes(token) && !candidate.title.toLowerCase().includes(token) &&
        !candidate.id.toLowerCase().includes(token)) continue;
    const mentions = getBaseCorpusCandidateMentions(corpus, cIdx);
    for (let j = 0; j < mentions.length; j += 1) {
      maybePushMention(mentions[j]!, false);
    }
    if (corpus.allMentions !== null) {
      const offsets = corpus.candidateMentionStartOffsets!;
      proj.scanIdx = offsets[Math.min(proj.scanIdx, offsets.length - 1)]!;
      proj.scanMode = 'mention';
      break;
    }
  }

  if (items.length < needCount && corpus.recent) {
    // Only candidates strictly newer than the cutoff have been consumed.
    // Their order and offsets survive expansion, including timestamp ties.
    completeArtifactCorpus(db, nowMs, corpus);
    return advanceBaseCorpusProjection(db, proj, needCount, nowMs);
  }

  if (proj.scanMode === 'mention' && corpus.allMentions !== null) {
    const allMentions = corpus.allMentions;
    while (items.length < needCount && proj.scanIdx < allMentions.length) {
      maybePushMention(allMentions[proj.scanIdx++]!, false);
    }
    if (proj.scanIdx >= allMentions.length) {
      proj.exhausted = true;
      closedSlots.clear();
      return;
    }
    const openIndices = corpus.openMentionIndices;
    if (closedSlots.size > 0 && openIndices && openIndices.length > 0) {
      const lastOpenIdx = openIndices[openIndices.length - 1]!;
      if (lastOpenIdx < proj.scanIdx) {
        closedSlots.clear();
      } else {
        let lo = 0;
        let hi = openIndices.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (openIndices[mid]! < proj.scanIdx) lo = mid + 1;
          else hi = mid;
        }
        for (let i = lo; i < openIndices.length; i += 1) {
          if (closedSlots.size === 0) break;
          maybePushMention(allMentions[openIndices[i]!]!, true);
        }
        closedSlots.clear();
      }
    }
    return;
  }

  if (proj.scanIdx >= candidates.length) {
    proj.exhausted = !corpus.recent;
    closedSlots.clear();
    return;
  }

  const openIndices = corpus.openCandidateIndices;
  if (closedSlots.size > 0 && openIndices && openIndices.length > 0) {
    const lastOpenIdx = openIndices[openIndices.length - 1]!;
    if (lastOpenIdx < proj.scanIdx) {
      closedSlots.clear();
    } else {
      let lo = 0;
      let hi = openIndices.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (openIndices[mid]! < proj.scanIdx) lo = mid + 1;
        else hi = mid;
      }
      const matches = candidatePathFilter(closedSlots.keys(), corpus.normOpts);
      for (let i = lo; i < openIndices.length; i += 1) {
        if (closedSlots.size === 0) break;
        const openIdx = openIndices[i]!;
        if (!matches(candidates[openIdx]!)) continue;
        if (corpus.allMentions !== null) {
          const offsets = corpus.candidateMentionStartOffsets!;
          const start = offsets[openIdx]!;
          const end = offsets[openIdx + 1]!;
          for (let mIdx = start; mIdx < end; mIdx += 1) {
            maybePushMention(corpus.allMentions[mIdx]!, true);
          }
        } else {
          const mentions = getBaseCorpusCandidateMentions(corpus, openIdx);
          for (let j = 0; j < mentions.length; j += 1) {
            maybePushMention(mentions[j]!, true);
          }
        }
      }
      closedSlots.clear();
    }
  }
}

export function advanceResumableArtifactProjection(
  db: DatabaseSync,
  proj: ResumableArtifactProjection,
  needCount: number,
  nowMs: number,
): void {
  if (proj.exhausted) return;
  if (proj.baseCorpus !== null) {
    advanceBaseCorpusProjection(db, proj, needCount, nowMs);
    return;
  }
  const candidates = proj.candidates;
  if (!candidates) {
    releaseResumableProjectionBodies(proj);
    return;
  }
  const {
    items,
    seenPaths,
    closedSlots,
    normOpts,
    kindFilter,
    formatFilter,
    needle,
    needleTokens,
    ftsMatches,
    statusFilter,
    issueId,
    retiredBodyKeys,
  } = proj;
  const textCandidatesByIssue = proj.textCandidatesByIssue!;
  const aliasByIssuePath = proj.aliasByIssuePath!;
  const aliasesParsedIssues = proj.aliasesParsedIssues!;
  const textEmbedsCache = proj.textEmbedsCache!;

  const parseTextCandidateEmbeds = (candidate: TextArtifactSourceCandidate) => {
    let embeds = textEmbedsCache.get(candidate);
    if (embeds) return embeds;
    embeds = extractFileLinksFromText(artifactMarkdown(candidate.text), normOpts).filter((f) => f.kind === 'embed');
    textEmbedsCache.set(candidate, embeds);
    for (const file of embeds) {
      const alias = extractAliasLabel(file.ref, file.name);
      if (alias !== file.name) {
        const key = `${candidate.id}\0${canonicalizeDeliverablePath(file.deliverable?.path || file.path, normOpts)}`;
        if (!aliasByIssuePath.has(key)) aliasByIssuePath.set(key, alias);
      }
    }
    return embeds;
  };

  const ensureIssueAliasesParsed = (targetIssueId: string) => {
    if (aliasesParsedIssues.has(targetIssueId)) return;
    aliasesParsedIssues.add(targetIssueId);
    for (const c of textCandidatesByIssue.get(targetIssueId) ?? []) {
      if (c.text.includes('![[') && c.text.includes('|')) parseTextCandidateEmbeds(c);
    }
  };

  const maybePushItem = (
    candidate: ArtifactSourceCandidate,
    rawPath: string,
    canonicalPath: string,
    dedupKey: string,
    name: string,
    label: string,
    format: string,
    replaceClosedOnly: boolean,
  ) => {
    const closed = isClosedStatus(candidate.status);
    const slot = closed ? undefined : closedSlots.get(dedupKey);
    if (replaceClosedOnly) {
      if (slot === undefined) return;
    } else if (slot === undefined && seenPaths.has(dedupKey)) {
      return;
    }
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
    if (closed && statusFilter === 'all' && issueId === undefined) closedSlots.set(dedupKey, items.length);
    items.push(item);
  };

  const processCandidate = (candidate: ArtifactSourceCandidate, replaceClosedOnly: boolean) => {
    if (candidate.sourceKind === 'deliverable') {
      const cleanPath = candidate.filePath.split('#')[0]?.trim() ?? '';
      if (!cleanPath || ENTITY_REF_RE.test(cleanPath) || !isDeliverableFilePathCandidate(cleanPath)) return;
      const canonicalPath = normOpts ? canonicalizeDeliverablePath(cleanPath, normOpts) : cleanPath;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, normOpts);
      if (replaceClosedOnly && !closedSlots.has(dedupKey)) return;
      const { format } = inferFileFormat(cleanPath);
      const name = candidate.fileName || basenameCrossPlatform(cleanPath) || cleanPath;
      ensureIssueAliasesParsed(candidate.id);
      const label = aliasByIssuePath.get(`${candidate.id}\0${dedupKey}`) ?? name;
      maybePushItem(candidate, cleanPath, canonicalPath, dedupKey, name, label, format, replaceClosedOnly);
      return;
    }

    for (const file of parseTextCandidateEmbeds(candidate)) {
      const canonicalPath = file.deliverable?.path || file.path;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, normOpts);
      if (replaceClosedOnly && !closedSlots.has(dedupKey)) continue;
      if (candidate.sourceKind === 'issue' && retiredBodyKeys?.has(`${candidate.id}\0${dedupKey}`)) continue;
      maybePushItem(
        candidate,
        file.path,
        canonicalPath,
        dedupKey,
        file.name,
        extractAliasLabel(file.ref, file.name),
        file.format,
        replaceClosedOnly,
      );
    }
  };

  // Phase 1: sequentially advance through sorted candidates until `items` covers `needCount`.
  while (items.length < needCount && proj.scanIdx < candidates.length) {
    const candidate = candidates[proj.scanIdx++]!;
    processCandidate(candidate, false);
  }

  if (proj.scanIdx >= candidates.length) {
    releaseResumableProjectionBodies(proj);
    return;
  }

  // Phase 2: finalize any closed-issue slots against remaining older non-closed candidates in O(open).
  const openIndices = proj.openCandidateIndices;
  if (closedSlots.size > 0 && openIndices && openIndices.length > 0) {
    const lastOpenIdx = openIndices[openIndices.length - 1]!;
    if (lastOpenIdx < proj.scanIdx) {
      closedSlots.clear();
    } else {
      // Binary search for the first open candidate at or after `proj.scanIdx`.
      let lo = 0;
      let hi = openIndices.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (openIndices[mid]! < proj.scanIdx) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < openIndices.length; i += 1) {
        if (closedSlots.size === 0) break;
        processCandidate(candidates[openIndices[i]!]!, true);
      }
      // Every slot currently in `closedSlots` has now been verified against all remaining open candidates.
      closedSlots.clear();
    }
  }
}

export function hydrateAndSliceArtifactPage(
  db: DatabaseSync,
  proj: ResumableArtifactProjection,
  offset: number,
  limit: number,
  nowMs: number,
): WireHumanArtifactItem[] {
  const slice = proj.items.slice(offset, offset + limit);
  if (slice.length === 0) return [];
  const missingActiveIds = new Set<string>();
  for (const it of slice) {
    if (!isClosedStatus(it.issueStatus) && !proj.openReqCountByIssue.has(it.issueId)) {
      missingActiveIds.add(it.issueId);
    }
  }
  if (missingActiveIds.size > 0) {
    const openReqsByIssue = batchLoadOpenOwnerRequests(db, [...missingActiveIds], nowMs);
    for (const id of missingActiveIds) {
      proj.openReqCountByIssue.set(id, openReqsByIssue.get(id)?.length ?? 0);
    }
  }
  return slice.map((it) => {
    if (isClosedStatus(it.issueStatus)) return { ...it };
    const count = proj.openReqCountByIssue.get(it.issueId) ?? 0;
    return count > 0 ? { ...it, openRequestCount: count } : { ...it };
  });
}
