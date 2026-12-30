import type { DatabaseSync } from 'node:sqlite';
import type { ActorPostCompactLightMetrics } from '../actor-watermark.ts';
import {
  parsePostCompactCandidateRow,
  queryExactViewEntries,
  queryFallbackCompactedRows,
  queryFallbackUncompactedRows,
  queryPreCompactSessionIds,
  queryTop1ModelWindowRows,
  queryTop1UncompactedRows,
} from './post-compact-queries.ts';
import {
  MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS,
  type BatchedLatestCompactBoundary,
  type ExactViewEntryProbe,
  type ParsedPostCompactCandidate,
  type RawPostCompactCandidateRow,
  type ViewEntryProbePair,
} from './types.ts';

function emptyPostCompactMetrics(
  compactCount: number,
  latestCompactBoundaryId: string,
): ActorPostCompactLightMetrics {
  return {
    compactCount,
    latestCompactBoundaryId,
    contextWindowTokens: null,
    modelContextWindowTokens: null,
    latestCommittedTurnId: null,
    latestCommittedCreatedAt: null,
    latestPostCompactSessionId: null,
  };
}

function settledGenesisMetrics(
  compactCount: number,
  baseCand: ParsedPostCompactCandidate,
  modelContextWindowTokens: number | null,
): ActorPostCompactLightMetrics {
  return {
    compactCount,
    latestCompactBoundaryId: 'genesis',
    contextWindowTokens: baseCand.ctxTokens,
    modelContextWindowTokens,
    latestCommittedTurnId: baseCand.turnId,
    latestCommittedCreatedAt: Number.isFinite(baseCand.createdAt) ? baseCand.createdAt : null,
    latestPostCompactSessionId: baseCand.sid,
  };
}

function reduceUncompactedWithoutViewCheck(
  rawRows: readonly RawPostCompactCandidateRow[],
  compactCount: number,
): ActorPostCompactLightMetrics {
  let contextWindowTokens: number | null = null;
  let modelContextWindowTokens: number | null = null;
  let latestCommittedTurnId: string | null = null;
  let latestCommittedCreatedAt: number | null = null;
  let latestPostCompactSessionId: string | null = null;
  let scannedValidRows = 0;

  for (const raw of rawRows) {
    if (
      contextWindowTokens !== null &&
      latestPostCompactSessionId !== null &&
      modelContextWindowTokens === null &&
      raw.meta !== null &&
      !raw.meta.includes('contextWindowTokens') &&
      !raw.meta.includes('\\u')
    ) {
      continue;
    }
    const cand = parsePostCompactCandidateRow(raw, undefined, compactCount);
    if (!cand) continue;
    const wantsCtx =
      contextWindowTokens === null &&
      cand.ctxTokens !== null &&
      (latestPostCompactSessionId === null || cand.sid === latestPostCompactSessionId);
    const wantsModelWindow = modelContextWindowTokens === null && cand.modelWindowTokens !== null;
    const wantsSid = latestPostCompactSessionId === null && cand.sid !== null;
    if (!wantsCtx && !wantsModelWindow && !wantsSid) continue;

    scannedValidRows += 1;
    if (wantsCtx) {
      contextWindowTokens = cand.ctxTokens;
      latestCommittedTurnId = cand.turnId;
      latestCommittedCreatedAt = Number.isFinite(cand.createdAt) ? cand.createdAt : null;
    }
    if (wantsModelWindow) modelContextWindowTokens = cand.modelWindowTokens;
    if (wantsSid) latestPostCompactSessionId = cand.sid;

    const doneModelWindow =
      modelContextWindowTokens !== null || scannedValidRows >= MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS;
    if (contextWindowTokens !== null && latestPostCompactSessionId !== null && doneModelWindow) {
      break;
    }
  }

  return {
    compactCount,
    latestCompactBoundaryId: 'genesis',
    contextWindowTokens,
    modelContextWindowTokens,
    latestCommittedTurnId,
    latestCommittedCreatedAt,
    latestPostCompactSessionId,
  };
}

export function batchQueryActorPostCompactMetricsLight(
  db: DatabaseSync,
  assistantActorIds: readonly string[],
  compactCountByActor: ReadonlyMap<string, number>,
  latestCompactByActor: ReadonlyMap<string, BatchedLatestCompactBoundary>,
  activeViewEntriesByActor: ReadonlyMap<string, number>,
  activeViewPosByActor: Map<string, Map<string, number>>,
): Map<string, ActorPostCompactLightMetrics> {
  const out = new Map<string, ActorPostCompactLightMetrics>();
  if (assistantActorIds.length === 0) return out;

  const compactedIds: string[] = [];
  const uncompactedIds: string[] = [];
  for (const actorId of assistantActorIds) {
    if (latestCompactByActor.has(actorId)) compactedIds.push(actorId);
    else uncompactedIds.push(actorId);
  }

  const rawRowsByActor = new Map<string, RawPostCompactCandidateRow[]>();
  const pushRow = (r: RawPostCompactCandidateRow) => {
    let list = rawRowsByActor.get(r.actor_id);
    if (!list) {
      list = [];
      rawRowsByActor.set(r.actor_id, list);
    }
    list.push(r);
  };

  // Fast-path batched Top-1 probe: for each uncompacted actor, seek ONLY the single newest
  // candidate assistant row via `idx_messages_actor_created` (`LIMIT 1`), avoiding scanning
  // hundreds of historical rows per actor when the newest row already settles ctx + sid.
  const fallbackCompactedIds: string[] = [...compactedIds];
  const fallbackUncompactedIds: string[] = [];
  const needModelWindowOnly = new Map<string, ParsedPostCompactCandidate>();
  const inactiveViewEntriesByActor = new Map<string, Set<string>>();

  const mergeInactiveViewProbe = (rows: Map<string, Map<string, ExactViewEntryProbe>>) => {
    for (const [actorId, byEntry] of rows) {
      let set = inactiveViewEntriesByActor.get(actorId);
      if (!set) {
        set = new Set<string>();
        inactiveViewEntriesByActor.set(actorId, set);
      }
      for (const entryId of byEntry.keys()) set.add(entryId);
    }
  };
  const mergeActiveViewProbe = (rows: Map<string, Map<string, ExactViewEntryProbe>>) => {
    for (const [actorId, byEntry] of rows) {
      let posMap = activeViewPosByActor.get(actorId);
      if (!posMap) {
        posMap = new Map<string, number>();
        activeViewPosByActor.set(actorId, posMap);
      }
      for (const [entryId, row] of byEntry) {
        if (row.position !== null && Number.isFinite(row.position)) {
          const prev = posMap.get(entryId);
          if (prev === undefined || row.position > prev) posMap.set(entryId, row.position);
        }
      }
    }
  };
  const probeExactViewPairs = (pairs: readonly ViewEntryProbePair[]) => {
    if (pairs.length === 0) return;
    mergeActiveViewProbe(queryExactViewEntries(db, pairs, true));
  };
  const probeInactiveViewPairs = (pairs: readonly ViewEntryProbePair[]) => {
    if (pairs.length === 0) return;
    mergeInactiveViewProbe(queryExactViewEntries(db, pairs, false));
  };

  try {
    if (uncompactedIds.length > 0) {
      const top1ByActor = queryTop1UncompactedRows(db, uncompactedIds);
      const parsedTop1ByActor = new Map<string, ParsedPostCompactCandidate>();
      const top1ViewPairs: ViewEntryProbePair[] = [];
      for (const actorId of uncompactedIds) {
        const compactCount = compactCountByActor.get(actorId) ?? 0;
        const top1 = top1ByActor.get(actorId);
        if (!top1) {
          out.set(actorId, emptyPostCompactMetrics(compactCount, 'genesis'));
          continue;
        }
        const cand = parsePostCompactCandidateRow(top1, undefined, compactCount);
        if (!cand || cand.ctxTokens === null || cand.sid === null) {
          fallbackUncompactedIds.push(actorId);
          continue;
        }
        parsedTop1ByActor.set(actorId, cand);
        if ((activeViewEntriesByActor.get(actorId) ?? 0) > 0) {
          top1ViewPairs.push({ actorId, entryId: cand.id });
        }
      }

      // Probe only the candidate IDs that can affect the active/inactive view guard.
      // Actors with no active entries accept an absent view row by design.
      probeExactViewPairs(top1ViewPairs);
      probeInactiveViewPairs(
        top1ViewPairs.filter((pair) => !activeViewPosByActor.get(pair.actorId)?.has(pair.entryId)),
      );
      for (const actorId of uncompactedIds) {
        const cand = parsedTop1ByActor.get(actorId);
        if (!cand) continue;
        const compactCount = compactCountByActor.get(actorId) ?? 0;
        const hasActiveEntries = (activeViewEntriesByActor.get(actorId) ?? 0) > 0;
        const activeOk = !hasActiveEntries || activeViewPosByActor.get(actorId)?.has(cand.id) === true;
        if (activeOk) {
          if (cand.modelWindowTokens !== null) {
            out.set(actorId, settledGenesisMetrics(compactCount, cand, cand.modelWindowTokens));
          } else {
            needModelWindowOnly.set(actorId, cand);
          }
        } else if (inactiveViewEntriesByActor.get(actorId)?.has(cand.id)) {
          fallbackUncompactedIds.push(actorId);
        } else if (cand.modelWindowTokens !== null) {
          out.set(actorId, settledGenesisMetrics(compactCount, cand, cand.modelWindowTokens));
        } else {
          needModelWindowOnly.set(actorId, cand);
        }
      }
    }

    if (needModelWindowOnly.size > 0) {
      const mwTop1ByActor = queryTop1ModelWindowRows(db, [...needModelWindowOnly.keys()]);
      const parsedModelWindowByActor = new Map<string, ParsedPostCompactCandidate>();
      const modelWindowViewPairs: ViewEntryProbePair[] = [];
      for (const [actorId, baseCand] of needModelWindowOnly) {
        const compactCount = compactCountByActor.get(actorId) ?? 0;
        const mwRaw = mwTop1ByActor.get(actorId);
        if (!mwRaw) {
          out.set(actorId, settledGenesisMetrics(compactCount, baseCand, null));
          continue;
        }
        const mwCand = parsePostCompactCandidateRow(mwRaw, undefined, compactCount);
        if (mwCand && mwCand.modelWindowTokens !== null) {
          parsedModelWindowByActor.set(actorId, mwCand);
          if ((activeViewEntriesByActor.get(actorId) ?? 0) > 0) {
            modelWindowViewPairs.push({ actorId, entryId: mwCand.id });
          }
        }
      }

      probeExactViewPairs(modelWindowViewPairs);
      probeInactiveViewPairs(
        modelWindowViewPairs.filter((pair) => !activeViewPosByActor.get(pair.actorId)?.has(pair.entryId)),
      );
      for (const [actorId, baseCand] of needModelWindowOnly) {
        const compactCount = compactCountByActor.get(actorId) ?? 0;
        const mwCand = parsedModelWindowByActor.get(actorId);
        const hasActiveEntries = (activeViewEntriesByActor.get(actorId) ?? 0) > 0;
        const activeOk = !hasActiveEntries || activeViewPosByActor.get(actorId)?.has(mwCand?.id ?? '') === true;
        if (mwCand && activeOk && mwCand.modelWindowTokens !== null) {
          out.set(actorId, settledGenesisMetrics(compactCount, baseCand, mwCand.modelWindowTokens));
        } else if (mwCand && !activeOk && !inactiveViewEntriesByActor.get(actorId)?.has(mwCand.id)) {
          out.set(actorId, settledGenesisMetrics(compactCount, baseCand, mwCand.modelWindowTokens));
        } else {
          fallbackUncompactedIds.push(actorId);
        }
      }
    }

    if (fallbackCompactedIds.length > 0) {
      queryFallbackCompactedRows(db, fallbackCompactedIds, latestCompactByActor, pushRow);
    }

    if (fallbackUncompactedIds.length > 0) {
      queryFallbackUncompactedRows(db, fallbackUncompactedIds, pushRow);
    }
  } catch {
    // Older/minimal DB lacking turn_id or meta columns
    for (const actorId of assistantActorIds) {
      if (out.has(actorId)) continue;
      const compactCount = compactCountByActor.get(actorId) ?? 0;
      out.set(actorId, emptyPostCompactMetrics(compactCount, latestCompactByActor.get(actorId)?.id ?? 'genesis'));
    }
    return out;
  }

  // First pass: sort per actor (newest first), parse metadata, and discover which actors
  // actually require exact inactive view_entries or pre-compact session ID lookups.
  const candidatesByActor = new Map<string, ParsedPostCompactCandidate[]>();
  const actorsNeedingPreCompactSids: string[] = [];

  for (const actorId of assistantActorIds) {
    if (out.has(actorId)) continue;
    const compactCount = compactCountByActor.get(actorId) ?? 0;
    const latestCompact = latestCompactByActor.get(actorId);
    const rawRows = rawRowsByActor.get(actorId);
    if (!rawRows || rawRows.length === 0) {
      out.set(actorId, emptyPostCompactMetrics(compactCount, latestCompact?.id ?? 'genesis'));
      continue;
    }

    rawRows.sort((a, b) => b.created_at - a.created_at || b.seq - a.seq);
    const hasActiveEntries = (activeViewEntriesByActor.get(actorId) ?? 0) > 0;
    const needsViewCheck = latestCompact ? latestCompact.active_view_pos !== null : hasActiveEntries;
    const activePosMap = needsViewCheck ? activeViewPosByActor.get(actorId) : undefined;

    if (needsViewCheck) {
      const viewProbePairs: ViewEntryProbePair[] = [];
      for (const raw of rawRows) {
        const cand = parsePostCompactCandidateRow(raw, latestCompact, compactCount);
        if (cand && !activePosMap?.has(cand.id)) {
          viewProbePairs.push({ actorId, entryId: cand.id });
        }
      }
      probeExactViewPairs(viewProbePairs);
      probeInactiveViewPairs(
        viewProbePairs.filter((pair) => !activeViewPosByActor.get(pair.actorId)?.has(pair.entryId)),
      );
    }

    if (!needsViewCheck && !latestCompact) {
      // Fast path: no view_entries or pre-compact session filtering needed.
      out.set(actorId, reduceUncompactedWithoutViewCheck(rawRows, compactCount));
      continue;
    }

    const parsedList: ParsedPostCompactCandidate[] = [];
    let needsInactive = false;
    let needsPreCompact = false;
    let seenValidWithoutInactiveOrPre = 0;
    let hasCtxCandidate = false;
    let hasSidCandidate = false;
    let firstSidCandidate: string | null = null;
    let hasModelWindowCandidate = false;

    for (const raw of rawRows) {
      if (
        hasCtxCandidate &&
        hasSidCandidate &&
        !hasModelWindowCandidate &&
        raw.meta !== null &&
        !raw.meta.includes('contextWindowTokens') &&
        !raw.meta.includes('\\u')
      ) {
        continue;
      }
      const cand = parsePostCompactCandidateRow(raw, latestCompact, compactCount);
      if (!cand) continue;

      if (needsViewCheck) {
        const maxPos = activePosMap?.get(cand.id);
        if (maxPos !== undefined) {
          if (latestCompact && latestCompact.active_view_pos !== null && maxPos <= latestCompact.active_view_pos) {
            continue;
          }
        } else {
          needsInactive = true;
        }
      }

      if (latestCompact && cand.sid !== null) {
        needsPreCompact = true;
      }
      parsedList.push(cand);

      if (!needsInactive && !needsPreCompact) {
        const wantsCtx =
          !hasCtxCandidate &&
          cand.ctxTokens !== null &&
          (firstSidCandidate === null || cand.sid === firstSidCandidate);
        const wantsModel = !hasModelWindowCandidate && cand.modelWindowTokens !== null;
        const wantsSid = !hasSidCandidate && cand.sid !== null;
        if (wantsCtx || wantsModel || wantsSid) {
          seenValidWithoutInactiveOrPre += 1;
          if (wantsCtx) hasCtxCandidate = true;
          if (wantsModel) hasModelWindowCandidate = true;
          if (wantsSid) {
            hasSidCandidate = true;
            firstSidCandidate = cand.sid;
          }
          if (
            hasCtxCandidate &&
            hasSidCandidate &&
            (hasModelWindowCandidate || seenValidWithoutInactiveOrPre >= MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS)
          ) {
            break;
          }
        }
      }
    }

    candidatesByActor.set(actorId, parsedList);
    if (needsPreCompact) actorsNeedingPreCompactSids.push(actorId);
  }

  const preCompactSidsByActor = queryPreCompactSessionIds(db, actorsNeedingPreCompactSids, latestCompactByActor);

  // Second pass: reduce remaining actors with pre-fetched view_entries and pre-compact session IDs.
  for (const [actorId, parsedList] of candidatesByActor) {
    const compactCount = compactCountByActor.get(actorId) ?? 0;
    const latestCompact = latestCompactByActor.get(actorId);
    const hasActiveEntries = (activeViewEntriesByActor.get(actorId) ?? 0) > 0;
    const needsViewCheck = latestCompact ? latestCompact.active_view_pos !== null : hasActiveEntries;
    const activePosMap = needsViewCheck ? activeViewPosByActor.get(actorId) : undefined;
    const inactiveSet = inactiveViewEntriesByActor.get(actorId);
    const preCompactSids = preCompactSidsByActor.get(actorId);

    let contextWindowTokens: number | null = null;
    let modelContextWindowTokens: number | null = null;
    let latestCommittedTurnId: string | null = null;
    let latestCommittedCreatedAt: number | null = null;
    let latestPostCompactSessionId: string | null = null;
    let scannedValidRows = 0;

    for (const cand of parsedList) {
      const wantsCtx =
        contextWindowTokens === null &&
        cand.ctxTokens !== null &&
        (latestPostCompactSessionId === null || cand.sid === latestPostCompactSessionId);
      const wantsModelWindow = modelContextWindowTokens === null && cand.modelWindowTokens !== null;
      const wantsSid = latestPostCompactSessionId === null && cand.sid !== null;
      if (!wantsCtx && !wantsModelWindow && !wantsSid) continue;

      if (needsViewCheck) {
        const maxPos = activePosMap?.get(cand.id);
        if (maxPos !== undefined) {
          if (latestCompact && latestCompact.active_view_pos !== null && maxPos <= latestCompact.active_view_pos) {
            continue;
          }
        } else if (inactiveSet?.has(cand.id)) {
          continue;
        }
      }

      if (latestCompact && cand.sid !== null && preCompactSids?.has(cand.sid)) {
        continue;
      }

      scannedValidRows += 1;
      if (wantsCtx) {
        contextWindowTokens = cand.ctxTokens;
        latestCommittedTurnId = cand.turnId;
        latestCommittedCreatedAt = Number.isFinite(cand.createdAt) ? cand.createdAt : null;
      }
      if (wantsModelWindow) modelContextWindowTokens = cand.modelWindowTokens;
      if (wantsSid) latestPostCompactSessionId = cand.sid;

      const doneModelWindow =
        modelContextWindowTokens !== null || scannedValidRows >= MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS;
      if (contextWindowTokens !== null && latestPostCompactSessionId !== null && doneModelWindow) {
        break;
      }
    }

    out.set(actorId, {
      compactCount,
      latestCompactBoundaryId: latestCompact?.id ?? 'genesis',
      contextWindowTokens,
      modelContextWindowTokens,
      latestCommittedTurnId,
      latestCommittedCreatedAt,
      latestPostCompactSessionId,
    });
  }

  return out;
}
