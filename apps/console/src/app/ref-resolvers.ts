import { describeRefSource, stripMarkdown } from "@/core/markdown/ref-core.ts";
import { definedFields } from "@/core/state/utils.ts";
import { coldCache, fetchColdRecord, type ColdCache } from "@/data/cold-cache.ts";
import { issueDetailCacheKey, issueDetailPath, normalizeWireIssueSummary } from "@/data/issue-feeds.ts";
import { syncStore, type SyncStore } from "@/data/sync-store.ts";
import { registerMarkdownRefResolvers, type RefRecordPreview } from "@/ui/markdown/ref-registry.ts";

function cleanSnippet(raw: string, maxLen = 140): string {
	const cleaned = stripMarkdown(raw);
	return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}…` : cleaned;
}

export function createColdRecordPreviewLoader(cache: ColdCache = coldCache) {
	return async (recordId: string, signal?: AbortSignal): Promise<RefRecordPreview | null> => {
		const rec = await fetchColdRecord(recordId, cache, { signal, noteFallback: true });
		if (!rec) return null;
		const rawTitle = rec.title ? cleanSnippet(rec.title, 72) : "";
		const summary = rec.expired ? "该记录内容已归档，点击查看详情" : cleanSnippet(rec.text || rec.summary || "") || rawTitle || "点击查看关联记录完整内容";
		const title = rawTitle && rawTitle !== summary ? rawTitle : undefined;
		return {
			id: rec.name,
			sourceLabel: describeRefSource(recordId, { kind: rec.kind, source: rec.refs?.source ?? rec.author }),
			summary,
			...definedFields({ title, at: rec.at }),
			expired: Boolean(rec.expired),
		};
	};
}

export function installMarkdownRefResolvers(cache: ColdCache = coldCache, store: SyncStore = syncStore): void {
	registerMarkdownRefResolvers({
		loadRecordPreview: createColdRecordPreviewLoader(cache),
		resolveIssueTitle: (issueId) => store.issues.get(issueId)?.title ?? store.getOwnerRailItemById(issueId)?.title,
		loadIssueTitle: async (id) => {
			const data = await cache.fetchJson<unknown>(issueDetailCacheKey(id), issueDetailPath(id));
			return normalizeWireIssueSummary(data)?.title;
		},
	});
}
