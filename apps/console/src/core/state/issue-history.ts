import type { WireIssueHistoryItem } from "../protocol/types.ts";

interface DenoisedHistoryItem extends WireIssueHistoryItem {
	/** Number of raw entries collapsed into this row (1 = not collapsed). */
	count: number;
	/** Earliest timestamp within a collapsed run (equals `ts` when `count === 1`). */
	firstTs: number;
}

/** Stable JSON (recursively sorted object keys) so key order never affects grouping. */
function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "";
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const rec = value as Record<string, unknown>;
	const keys = Object.keys(rec)
		.filter((k) => rec[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(",")}}`;
}

function groupKey(item: WireIssueHistoryItem): string {
	const summary = item.summary.replace(/\s+/g, " ").trim().toLowerCase();
	let meta = "";
	if (item.meta && Object.keys(item.meta).length > 0) {
		try {
			meta = stableStringify(item.meta);
		} catch {
			meta = `\u0001${item.id}`; // unserializable meta: never merge
		}
	}
	return `${item.kind.toLowerCase()}\u0000${item.actorId ?? ""}\u0000${summary}\u0000${meta}`;
}

/** Drop empty summaries and fold adjacent identical kind/actor/summary/meta runs at their latest timestamp. */
export function denoiseIssueHistory(history: readonly WireIssueHistoryItem[]): DenoisedHistoryItem[] {
	const out: DenoisedHistoryItem[] = [];
	let prevKey: string | null = null;
	for (const item of history) {
		const summary = item.summary?.trim() ?? "";
		if (!summary) {
			// A skipped event still breaks adjacency: never merge across it.
			prevKey = null;
			continue;
		}
		const key = groupKey(item);
		const last = out[out.length - 1];
		if (last && key === prevKey) {
			last.count += 1;
			if (item.ts > last.ts) last.ts = item.ts;
			if (item.ts > 0 && (last.firstTs <= 0 || item.ts < last.firstTs)) last.firstTs = item.ts;
			continue;
		}
		out.push({ ...item, summary, count: 1, firstTs: item.ts });
		prevKey = key;
	}
	return out;
}
