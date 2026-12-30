export interface RrfCandidateList<T> {
  /** Logical source/scope name (e.g. 'issues', 'inbox', 'docs', 'memories', 'deliverables', 'messages'). */
  source: string;
  /** Weight multiplier for this ranked list (default: 1.0). */
  weight?: number;
  /** Items already sorted in descending relevance order (index 0 = rank 1). */
  items: readonly T[];
}

export interface RrfFuseOptions<T> {
  /** RRF smoothing constant k (default: 60). */
  k?: number;
  /** Unique deduplication key for each item across ranked lists. */
  getKey: (item: T) => string;
  /** Optional timestamp (ms) extractor used only as a subtle recency tie-breaker. */
  getTimestamp?: (item: T) => number;
  /** Optional max number of fused items to return. */
  limit?: number;
}

export interface RrfFusedItem<T> {
  item: T;
  score: number;
  sources: string[];
}

/**
 * Pure Reciprocal Rank Fusion (RRF, default k = 60).
 * Combines multiple pre-ranked candidate lists (e.g. across DB scopes, streaming `rg`,
 * and future Phase-2 vector KNN) without sequential bucket starvation.
 */
export function fuseRankedLists<T>(
  lists: readonly RrfCandidateList<T>[],
  opts: RrfFuseOptions<T>,
): RrfFusedItem<T>[] {
  const k = opts.k ?? 60;
  const byKey = new Map<
    string,
    { item: T; score: number; sources: string[]; ts: number; order: number }
  >();
  let orderCounter = 0;

  for (const list of lists) {
    const weight = list.weight ?? 1.0;
    if (weight <= 0 || list.items.length === 0) continue;
    for (let rank = 0; rank < list.items.length; rank += 1) {
      const item = list.items[rank]!;
      const key = opts.getKey(item);
      const contrib = weight / (k + rank + 1);
      const existing = byKey.get(key);
      if (existing) {
        existing.score += contrib;
        if (!existing.sources.includes(list.source)) {
          existing.sources.push(list.source);
        }
      } else {
        byKey.set(key, {
          item,
          score: contrib,
          sources: [list.source],
          ts: opts.getTimestamp ? opts.getTimestamp(item) : 0,
          order: orderCounter,
        });
        orderCounter += 1;
      }
    }
  }

  const fused = [...byKey.values()];
  fused.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 1e-12) return scoreDiff;
    if (b.ts !== a.ts) return b.ts - a.ts;
    return a.order - b.order;
  });

  const sliced = opts.limit !== undefined ? fused.slice(0, Math.max(0, opts.limit)) : fused;
  return sliced.map((entry) => ({
    item: entry.item,
    score: entry.score,
    sources: entry.sources,
  }));
}
