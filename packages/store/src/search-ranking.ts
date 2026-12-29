/**
 * MMR / diversity ranking with parent-issue eviction protection.
 *
 * Guarantees that child deliverables, attachments, or sub-issues with high lexical overlap
 * NEVER penalize or evict their parent issue during Maximal Marginal Relevance (MMR) selection.
 */

import type { RoFindHit } from './gateway-search-scopes.ts';

export interface RankedHitEntry<T extends RoFindHit = RoFindHit> {
  readonly item: T;
  readonly score: number;
  readonly ts?: number;
  readonly order?: number;
}

export interface MmrDiversityOptions {
  /** Relevance vs diversity trade-off in `(0, 1]` (default: `0.72`). */
  readonly lambda?: number;
  /** Max items to select via MMR (default: all items). */
  readonly limit?: number;
  /** Optional explicit `childKey -> parentIssueKey` map (e.g. from `search_edges`). */
  readonly childToParentMap?: ReadonlyMap<string, string>;
  /** Parent issue keys (`issue:<id>`) explicitly protected by 1-hop graph traversal. */
  readonly parentProtectionKeys?: ReadonlySet<string>;
}

const TOKEN_SPLIT_RE = /[^a-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}_]+/iu;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

interface MmrTokenBag {
  readonly set: ReadonlySet<string>;
  readonly list: readonly string[];
}

function tokenizeForMmr(hit: RoFindHit): MmrTokenBag {
  const raw = `${hit.title ?? ''} ${hit.snippet ?? ''} ${hit.file_name ?? ''} ${hit.name ?? ''}`
    .slice(0, 1024)
    .toLowerCase();
  const tokens = new Set<string>();
  const list: string[] = [];
  const add = (tok: string) => {
    if (!tokens.has(tok)) {
      tokens.add(tok);
      list.push(tok);
    }
  };
  for (const part of raw.split(TOKEN_SPLIT_RE)) {
    if (!part) continue;
    if (CJK_RE.test(part)) {
      const chars = [...part];
      for (let i = 0; i < chars.length; i += 1) {
        add(chars[i]!);
        if (i + 1 < chars.length) {
          add(`${chars[i]!}${chars[i + 1]!}`);
        }
      }
    } else if (part.length >= 2) {
      add(part);
    }
    if (tokens.size >= 96) break;
  }
  return { set: tokens, list };
}

function jaccardSimilarity(a: MmrTokenBag, b: MmrTokenBag): number {
  const sizeA = a.list.length;
  const sizeB = b.list.length;
  if (sizeA === 0 || sizeB === 0) return 0;
  const smallList = sizeA <= sizeB ? a.list : b.list;
  const largeSet = sizeA <= sizeB ? b.set : a.set;
  let intersection = 0;
  for (let i = 0; i < smallList.length; i += 1) {
    if (largeSet.has(smallList[i]!)) intersection += 1;
  }
  if (intersection === 0) return 0;
  return intersection / (sizeA + sizeB - intersection);
}

/**
 * Resolves the parent issue key (`issue:<id>`) for a child deliverable, attachment,
 * inbox message referencing an issue, or explicit graph child entry.
 */
export function resolveParentIssueKeyForHit(
  hit: RoFindHit,
  childToParentMap?: ReadonlyMap<string, string>,
): string | null {
  const hitKey = `${hit.kind}:${hit.id}`;
  const explicit = childToParentMap?.get(hitKey);
  if (explicit) return explicit;
  if (hit.kind === 'deliverable' && hit.file_path) {
    const byPath = childToParentMap?.get(`deliverable:${hit.file_path}`);
    if (byPath) return byPath;
  }
  if (
    hit.kind === 'deliverable' &&
    hit.source_id &&
    (hit.source_kind === 'issue' || /^I\d+$/i.test(hit.source_id))
  ) {
    return `issue:${hit.source_id.toUpperCase()}`;
  }
  if (hit.kind === 'inbox' && hit.ref_id && /^I\d+$/i.test(hit.ref_id.trim())) {
    return `issue:${hit.ref_id.trim().toUpperCase()}`;
  }
  return null;
}

/**
 * Applies Maximal Marginal Relevance (MMR) diversity re-ranking with strict parent-issue
 * protection:
 * 1. An `issue` candidate NEVER incurs redundancy penalty against any already-selected child
 *    deliverable, attachment, inbox ref, or sub-issue that belongs to it.
 * 2. When a child deliverable/attachment is already selected, its parent issue receives a
 *    co-retention floor bonus so the deliverable cannot displace its own parent issue out of Top-K.
 */
export function applyMmrDiversityRanking<T extends RoFindHit>(
  ranked: readonly RankedHitEntry<T>[],
  opts: MmrDiversityOptions = {},
): RankedHitEntry<T>[] {
  if (ranked.length <= 1) return [...ranked];
  const lambda =
    typeof opts.lambda === 'number' && Number.isFinite(opts.lambda)
      ? Math.max(0.1, Math.min(1.0, opts.lambda))
      : 0.72;
  const targetCount = Math.min(
    ranked.length,
    opts.limit !== undefined && opts.limit > 0 ? Math.trunc(opts.limit) : ranked.length,
  );
  if (lambda >= 1.0) {
    return ranked.slice(0, targetCount);
  }

  let maxScore = 0;
  for (const entry of ranked) {
    if (entry.score > maxScore) maxScore = entry.score;
  }
  if (maxScore <= 0) return ranked.slice(0, targetCount);

  const n = ranked.length;
  const tokensByIdx = new Array<MmrTokenBag>(n);
  const hitKeys = new Array<string>(n);
  const parentOfIdx = new Array<string | null>(n);
  const normRels = new Float64Array(n);
  const candIsIssue = new Uint8Array(n);
  const protectedBase = new Uint8Array(n);
  const invMaxScore = 1 / maxScore;

  for (let i = 0; i < n; i += 1) {
    const entry = ranked[i]!;
    const key = `${entry.item.kind}:${entry.item.id}`;
    tokensByIdx[i] = tokenizeForMmr(entry.item);
    hitKeys[i] = key;
    parentOfIdx[i] = resolveParentIssueKeyForHit(entry.item, opts.childToParentMap);
    normRels[i] = entry.score * invMaxScore;
    if (entry.item.kind === 'issue') {
      candIsIssue[i] = 1;
      if (opts.parentProtectionKeys?.has(key)) {
        protectedBase[i] = 1;
      }
    }
  }

  const selectedIndices: number[] = [];
  const selectedFlags = new Uint8Array(n);
  const maxSimByIdx = new Float64Array(n);
  const selectedChildParentKeys = new Set<string>();
  const oneMinusLambda = 1 - lambda;

  // Incremental O(k * N) MMR: maintain running `maxSimByIdx[i]` against already-selected items
  // instead of recomputing all pairs at each step.
  for (let step = 0; step < targetCount; step += 1) {
    let bestIdx = -1;
    let bestObj = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < n; i += 1) {
      if (selectedFlags[i] === 1) continue;
      // Co-retention bonus when a child deliverable/attachment was already picked for this parent issue
      const parentCoRetentionBonus =
        candIsIssue[i] === 1 &&
        (protectedBase[i] === 1 || selectedChildParentKeys.has(hitKeys[i]!))
          ? 0.06
          : 0;

      const obj = lambda * normRels[i]! - oneMinusLambda * maxSimByIdx[i]! + parentCoRetentionBonus;
      if (obj > bestObj + 1e-12) {
        bestObj = obj;
        bestIdx = i;
      }
    }

    if (bestIdx < 0) break;
    selectedIndices.push(bestIdx);
    selectedFlags[bestIdx] = 1;
    const pickedParent = parentOfIdx[bestIdx];
    if (pickedParent) {
      selectedChildParentKeys.add(pickedParent);
    }

    if (step + 1 < targetCount) {
      const pickedTokens = tokensByIdx[bestIdx]!;
      for (let i = 0; i < n; i += 1) {
        if (selectedFlags[i] === 1) continue;
        // Parent-issue eviction protection: NEVER penalize a parent issue for overlapping
        // with its own already-selected child deliverable/attachment/sub-issue.
        if (candIsIssue[i] === 1 && pickedParent === hitKeys[i]) {
          continue;
        }
        const sim = jaccardSimilarity(tokensByIdx[i]!, pickedTokens);
        if (sim > maxSimByIdx[i]!) {
          maxSimByIdx[i] = sim;
        }
      }
    }
  }

  return selectedIndices.map((idx) => ranked[idx]!);
}
